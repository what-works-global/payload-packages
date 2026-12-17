import type { Client } from 'pg'
import type { from as CopyFrom, to as CopyTo } from 'pg-copy-streams'

import { pipeline } from 'node:stream/promises'

import type { NewTable, SqlPlan } from '../sql/plan.js'
import type { PgCatalog, PgTable } from './catalog.js'

import { DbCopyError } from '../../errors.js'
import { quote } from '../sql/names.js'

/** Where new tables are made, next to the ones they replace. */
export const NEW_SCHEMA = '__db_copy_new'
/** Where the replaced ones wait, in case they're wanted back. */
export const OLD_SCHEMA = '__db_copy_old'

const text = (value: string): string => `'${value.replaceAll("'", "''")}'`

/** The enums only new or replaced tables use. One that a staying table uses is shared. */
export const sharedEnums = (target: PgCatalog, stay: string[]): Set<string> =>
  new Set(
    stay.flatMap((name) =>
      (target.tables.get(name)?.columns ?? []).flatMap((column) => column.enum ?? []),
    ),
  )

const columnDefinition = (column: PgTable['columns'][number]): string =>
  [
    quote(column.name),
    column.type,
    column.collation ? `COLLATE ${column.collation}` : '',
    column.generated ? `GENERATED ALWAYS AS ${column.generated}` : '',
    column.identity ? `GENERATED ${column.identity.toUpperCase()} AS IDENTITY` : '',
    column.default ? `DEFAULT ${column.default}` : '',
    column.notNull ? 'NOT NULL' : '',
  ]
    .filter(Boolean)
    .join(' ')

/** Makes the new tables, empty, in a schema of their own. */
export const createTables = async ({
  create,
  schema,
  shared,
  source,
  target,
}: {
  create: NewTable[]
  schema: string
  shared: Set<string>
  source: PgCatalog
  target: Client
}): Promise<string[]> => {
  await target.query(`CREATE SCHEMA ${quote(NEW_SCHEMA)}`)
  // New names are made in the first, and anything shared or added by an extension is found
  // in the second.
  await target.query(`SET LOCAL search_path TO ${quote(NEW_SCHEMA)}, ${quote(schema)}`)
  const tables = create.map(({ table }) => source.tables.get(table) as PgTable)
  const enums = [
    ...new Set(tables.flatMap(({ columns }) => columns.flatMap((column) => column.enum ?? []))),
  ].filter((name) => !shared.has(name))
  for (const name of enums) {
    const labels = (source.enums.get(name) ?? []).map(text).join(', ')
    await target.query(`CREATE TYPE ${quote(name)} AS ENUM (${labels})`)
  }
  for (const table of tables) {
    for (const { name, definition } of table.sequences) {
      await target.query(`CREATE SEQUENCE ${quote(name)} ${definition}`)
    }
    await target.query(
      `CREATE TABLE ${quote(table.name)} (${table.columns.map(columnDefinition).join(', ')})`,
    )
    for (const { name, column } of table.sequences) {
      await target.query(
        `ALTER SEQUENCE ${quote(name)} OWNED BY ${quote(table.name)}.${quote(column)}`,
      )
    }
  }
  return enums
}

export type CopyStreams = { from: typeof CopyFrom; to: typeof CopyTo }

/** Streams rows across, the way Postgres's own dump does, and makes sure they all arrive. */
const stream = async (
  { from, streams, to }: { from: Client; streams: CopyStreams; to: Client },
  select: string,
  into: string,
): Promise<number> => {
  const output = from.query(streams.to(`COPY (${select}) TO STDOUT`))
  const input = to.query(streams.from(`COPY ${into} FROM STDIN`))
  await pipeline(output, input)
  if (output.rowCount !== input.rowCount) {
    throw new DbCopyError(
      `${output.rowCount} rows were sent to ${into}, and ${input.rowCount} arrived. Nothing was changed.`,
    )
  }
  return input.rowCount ?? 0
}

export const copyRecords = ({
  from,
  schema,
  streams,
  table,
  to,
  where,
}: {
  from: Client
  schema: string
  streams: CopyStreams
  table: PgTable
  to: Client
  where?: string
}): Promise<number> => {
  const columns = table.columns
    .filter(({ isGenerated }) => !isGenerated)
    .map(({ name }) => quote(name))
    .join(', ')
  return stream(
    { from, streams, to },
    `SELECT ${columns} FROM ${quote(schema)}.${quote(table.name)}${where ? ` WHERE ${where}` : ''}`,
    `${quote(NEW_SCHEMA)}.${quote(table.name)} (${columns})`,
  )
}

/**
 * Brings the ids and dates of a table that isn't being copied, so copied records that link
 * to it can be checked against the target's own. Nothing else about those records comes.
 */
export const copyIdentities = async ({
  name,
  columns,
  from,
  schema,
  streams,
  table,
  to,
}: {
  /** The ones links use. */
  columns: string[]
  from: Client
  /** What to call it, in the schema for new tables. */
  name: string
  schema: string
  streams: CopyStreams
  table: PgTable
  to: Client
}): Promise<string> => {
  const wanted = [...new Set(['created_at', ...columns])]
  const types = wanted.map(
    (column) =>
      `${quote(column)} ${table.columns.find((candidate) => candidate.name === column)?.type}`,
  )
  const place = `${quote(NEW_SCHEMA)}.${quote(name)}`
  await to.query(`CREATE TABLE ${place} (${types.join(', ')})`)
  await stream(
    { from, streams, to },
    `SELECT ${wanted.map(quote).join(', ')} FROM ${quote(schema)}.${quote(table.name)}`,
    place,
  )
  await to.query(`CREATE INDEX ON ${place} (${columns.map(quote).join(', ')})`)
  return place
}

/** Adds the rules, indexes and counters that only make sense once the records are in. */
export const finishTables = async (
  create: NewTable[],
  source: PgCatalog,
  target: Client,
): Promise<void> => {
  for (const { table: name } of create) {
    const table = source.tables.get(name) as PgTable
    for (const constraint of table.constraints) {
      await target.query(
        `ALTER TABLE ${quote(name)} ADD CONSTRAINT ${quote(constraint.name)} ${constraint.definition}`,
      )
    }
    for (const index of table.indexes) {
      await target.query(index)
    }
    const counted = [
      ...table.sequences.map(({ column }) => column),
      ...table.columns.filter(({ identity }) => identity).map((column) => column.name),
    ]
    for (const column of counted) {
      // From the records, not the source's counter: a login that can only read tables isn't
      // allowed to see it.
      await target.query(
        `SELECT setval(pg_get_serial_sequence(${text(`${quote(NEW_SCHEMA)}.${quote(name)}`)}, ${text(column)}),
           COALESCE(MAX(${quote(column)}), 1), MAX(${quote(column)}) IS NOT NULL) FROM ${quote(name)}`,
      )
    }
    if (table.hasRowSecurity) {
      await target.query(`ALTER TABLE ${quote(name)} ENABLE ROW LEVEL SECURITY`)
    }
  }
}

export type Link = {
  /** Finds the rows whose link is broken, with the table called `t`. */
  broken: string
  /** Whether the row can't exist without it. */
  isRequired: boolean
  key: PgTable['foreignKeys'][number]
  table: string
}

/**
 * Does to each broken link what deleting the other record would have done: blanks it, or
 * removes the row if that's all it was for.
 */
export const clearBrokenLinks = async ({
  client,
  links,
  own,
  save,
}: {
  client: Client
  links: Link[]
  /** The schema holding the linking tables. */
  own: string
  /** Called before a table is changed. */
  save?: (link: Link) => Promise<void>
}): Promise<void> => {
  // Removing a row can break a link to it, so this goes round until nothing changes.
  for (let changed = true, round = 0; changed; round++) {
    changed = false
    if (round > 100) {
      throw new DbCopyError("The links between these tables couldn't be worked out.")
    }
    for (const link of links) {
      const { broken, isRequired, key, table } = link
      const at = `${quote(own)}.${quote(table)}`
      if (isRequired) {
        const { rows } = await client.query(`SELECT 1 FROM ${at} t WHERE ${broken} LIMIT 1`)
        if (rows.length) {
          throw new DbCopyError(
            `"${table}" needs its "${key.refTable}", and some of them wouldn't be there. Give both the same rule. Nothing was changed.`,
          )
        }
        continue
      }
      await save?.(link)
      const { rowCount } = await client.query(
        key.onDelete === 'cascade'
          ? `DELETE FROM ${at} t WHERE ${broken}`
          : `UPDATE ${at} t SET ${key.columns.map((column) => `${quote(column)} = NULL`).join(', ')} WHERE ${broken}`,
      )
      changed ||= key.onDelete === 'cascade' && Boolean(rowCount)
    }
  }
}

/** Postgres can't have a link to a table that's about to be replaced by another. */
export const changingTables = (plan: SqlPlan): Set<string> =>
  new Set([...plan.create.map(({ table }) => table), ...plan.remove])
