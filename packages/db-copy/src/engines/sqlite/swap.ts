import type { Client, InStatement } from '@libsql/client'

import { randomUUID } from 'node:crypto'

import type { LiteCatalog, LiteTable, Reader } from './catalog.js'

import { DbCopyError } from '../../errors.js'
import { quote } from '../sql/names.js'
import { crossingLinks, isRequired, type Matching, type SqlPlan } from '../sql/plan.js'
import { JOURNAL, NEW, OLD, readCatalog, rowsOf, tableNames } from './catalog.js'
import { brokenIn, clearing, columnsOf, holdingTable } from './load.js'

/**
 * Marks a database as a copy. It's kept in `user_version`, a number SQLite sets aside for
 * whoever owns the database, and which Payload doesn't use. A table would do, but Payload
 * offers to delete any it doesn't know when it checks its tables in development.
 * `@whatworks/payload-shared-uploads` looks for it.
 */
export const COPY_MARK = 0x64_62_63_70

type Key = LiteTable['foreignKeys'][number]
type SwapRecord = {
  at: string
  created: string[]
  /** Links from tables that stayed. */
  links: { isRequired: boolean; key: Key; matching: Matching; table: string }[]
  moved: { columns: string[]; indexes: string[]; name: string; sql: string }[]
  /** Kept rows as they were before one of their links was cleared. */
  saved: {
    at: string
    columns: string[]
    /** Whether clearing it removed the whole row. */
    isRow: boolean
    key: Key
    /** Everything the row links to. */
    keys: Key[]
    primaryKey: string[]
    table: string
  }[]
  /** Tables that weren't touched. */
  stay: string[]
  /** What `user_version` was. */
  version: number
}

const list = (columns: string[]): string => columns.map(quote).join(', ')

export const ensureJournal = `CREATE TABLE IF NOT EXISTS ${quote(JOURNAL)} (id TEXT PRIMARY KEY, data TEXT NOT NULL)`

export const readJournal = async (reader: Reader, id: string): Promise<unknown> => {
  if (!(await tableNames(reader, JOURNAL)).includes(JOURNAL)) {
    return null
  }
  const [row] = await rowsOf(reader, `SELECT data FROM ${quote(JOURNAL)} WHERE id = ?`, [id])
  return row ? (JSON.parse(String(row.data)) as unknown) : null
}

export const writeJournal = (id: string, data: unknown): InStatement => ({
  args: [id, JSON.stringify(data)],
  sql: `INSERT OR REPLACE INTO ${quote(JOURNAL)} (id, data) VALUES (?, ?)`,
})

export const readSwap = (reader: Reader): Promise<null | SwapRecord> =>
  readJournal(reader, 'swap') as Promise<null | SwapRecord>

const versionOf = async (reader: Reader): Promise<number> =>
  Number((await rowsOf(reader, 'PRAGMA user_version'))[0]?.user_version ?? 0)

export const isMarked = async (reader: Reader): Promise<boolean> =>
  (await versionOf(reader)) === COPY_MARK

const dropAll = async (client: Client, prefix: string): Promise<void> => {
  const names = await tableNames(client, prefix)
  if (names.length) {
    await client.migrate(names.map((name) => `DROP TABLE ${quote(name)}`))
  }
}

export const dropLoaded = (client: Client): Promise<void> => dropAll(client, NEW)

/**
 * A statement that fails, and so undoes everything with it, if something is found. SQLite
 * has no `if`, but the notes table refuses an empty note.
 */
const stopIf = (found: string): string =>
  `INSERT INTO ${quote(JOURNAL)} (id, data) SELECT 'stop', NULL WHERE ${found}`

const isStopped = (error: unknown): boolean =>
  /NOT NULL constraint failed: __db_copy\.data/.test((error as Error).message)

/** Removes the notes table once there's nothing in it, so a database isn't left with it. */
export const tidyJournal = async (client: Client): Promise<void> => {
  if (!(await tableNames(client, JOURNAL)).includes(JOURNAL)) {
    return
  }
  try {
    // Together, in case another run writes its lock in between.
    await client.migrate([
      stopIf(`EXISTS (SELECT 1 FROM ${quote(JOURNAL)})`),
      `DROP TABLE ${quote(JOURNAL)}`,
    ])
  } catch (error) {
    if (!isStopped(error)) {
      throw error
    }
  }
}

const STALE_AFTER = 120_000
const BEAT_EVERY = 15_000

const TAKEN_OVER =
  'This copy stopped for too long, perhaps because the computer was asleep, and another one has taken over. Nothing was changed.'

export type Lock = {
  /** Throws if another run has taken over, as it can once this one hasn't been heard from. */
  assertHeld: () => Promise<void>
  /** A statement that stops the swap if another run has taken over. */
  guard: string
  release: () => Promise<void>
}

/** Stops two copies into one database at once. A lock nobody is refreshing is taken over. */
export const lock = async (client: Client): Promise<Lock> => {
  const id = randomUUID()
  const isOurs = `id = 'lock' AND json_extract(data, '$.run') = '${id}'`
  const data = () => JSON.stringify({ at: Date.now(), run: id })
  await client.execute(ensureJournal)
  const { rowsAffected } = await client.execute({
    args: [data(), Date.now() - STALE_AFTER],
    sql: `INSERT INTO ${quote(JOURNAL)} (id, data) VALUES ('lock', ?) ON CONFLICT (id) DO UPDATE
          SET data = excluded.data WHERE json_extract(${quote(JOURNAL)}.data, '$.at') < ?`,
  })
  if (!rowsAffected) {
    throw new DbCopyError(
      "Another copy into this database is running. If it isn't, try again in two minutes.",
    )
  }
  const beat = setInterval(() => {
    client
      .execute({ args: [data()], sql: `UPDATE ${quote(JOURNAL)} SET data = ? WHERE ${isOurs}` })
      .catch(() => {})
  }, BEAT_EVERY)
  beat.unref()
  return {
    assertHeld: async () => {
      if (!(await rowsOf(client, `SELECT 1 FROM ${quote(JOURNAL)} WHERE ${isOurs}`)).length) {
        throw new DbCopyError(TAKEN_OVER)
      }
    },
    guard: stopIf(`NOT EXISTS (SELECT 1 FROM ${quote(JOURNAL)} WHERE ${isOurs})`),
    release: async () => {
      clearInterval(beat)
      await client.execute(`DELETE FROM ${quote(JOURNAL)} WHERE ${isOurs}`)
      await tidyJournal(client)
    },
  }
}

export const dropPrevious = async (client: Client): Promise<void> => {
  await dropAll(client, OLD)
  if (await readSwap(client)) {
    await client.execute(`DELETE FROM ${quote(JOURNAL)} WHERE id = 'swap'`)
  }
  await tidyJournal(client)
}

/**
 * Puts the loaded rows in place, in one transaction.
 *
 * SQLite keeps index names and links for the whole database, so a table can't be renamed
 * out of the way without changing what points at it. Each one is copied aside, dropped, and
 * made again from the source's own statements.
 */
export const swapIn = async ({
  client,
  guard,
  plan,
  source,
  target,
  twins,
}: {
  client: Client
  guard: string
  plan: SqlPlan
  source: LiteCatalog
  target: LiteCatalog
  /** Where the source's ids and dates were put, for tables that stay. */
  twins: Map<string, string>
}): Promise<void> => {
  const created = plan.create.map(({ table }) => table)
  const changing = new Set([...created, ...plan.remove])
  const moved = [...changing].flatMap((name) => target.get(name) ?? [])
  const statements: InStatement[] = [
    ensureJournal,
    guard,
    ...(await tableNames(client, OLD)).map((name) => `DROP TABLE ${quote(name)}`),
  ]

  for (const table of moved) {
    const columns = columnsOf(table)
    const aside = `${OLD}${table.name}`
    statements.push(
      holdingTable(aside, columns),
      `INSERT INTO ${quote(aside)} SELECT ${list(columns)} FROM ${quote(table.name)}`,
      `DROP TABLE ${quote(table.name)}`,
    )
  }
  for (const { table: name, where } of plan.create) {
    const table = source.get(name) as LiteTable
    const columns = list(columnsOf(table))
    statements.push(table.sql)
    if (where !== null) {
      statements.push(
        `INSERT INTO ${quote(name)} (${columns}) SELECT ${columns} FROM ${quote(`${NEW}${name}`)}`,
        `DROP TABLE ${quote(`${NEW}${name}`)}`,
      )
    }
    statements.push(...table.indexes)
  }

  // Copied rows that link to tables that stayed, which could have changed since loading.
  const { toReplaced, toStaying } = crossingLinks(plan, source, target)
  for (const { key, matching, table, where } of toStaying) {
    if (where !== null && !isRequired(table, key)) {
      const places = { matching, records: key.refTable, twins: twins.get(key.refTable) }
      statements.push(clearing(table.name, key, brokenIn(table.name, key, places)))
    }
  }
  statements.push(...[...twins.values()].map((name) => `DROP TABLE ${quote(name)}`))
  // And the other way: kept rows that link to tables that were replaced.
  const saved: SwapRecord['saved'] = []
  for (const { key, matching, table } of toReplaced) {
    const { name } = table
    const broken = brokenIn(name, key, {
      matching,
      records: created.includes(key.refTable) ? key.refTable : undefined,
      twins: target.has(key.refTable) ? `${OLD}${key.refTable}` : undefined,
    })
    const at = `${OLD}_kept_${saved.length}`
    const columns = columnsOf(table)
    saved.push({
      at,
      columns,
      isRow: key.onDelete === 'cascade',
      key,
      keys: table.foreignKeys,
      primaryKey: table.primaryKey,
      table: name,
    })
    statements.push(
      holdingTable(at, columns),
      `INSERT INTO ${quote(at)} SELECT ${list(columns)} FROM ${quote(name)} WHERE ${broken}`,
      clearing(name, key, broken),
    )
  }

  const record: SwapRecord = {
    at: new Date().toISOString(),
    created,
    links: toReplaced.map(({ key, matching, table }) => ({
      isRequired: isRequired(table, key),
      key,
      matching,
      table: table.name,
    })),
    moved: moved.map((table) => ({
      name: table.name,
      columns: columnsOf(table),
      indexes: table.indexes,
      sql: table.sql,
    })),
    saved,
    stay: plan.stay,
    version: await versionOf(client),
  }
  statements.push(writeJournal('swap', record), `PRAGMA user_version = ${COPY_MARK}`)
  try {
    await client.migrate(statements)
  } catch (error) {
    throw isStopped(error) ? new DbCopyError(TAKEN_OVER) : error
  }
}

/** Tables made since a copy, usually by a migration that ran after it. */
export const addedSince = async (
  reader: Reader,
  { created, moved, stay }: SwapRecord,
): Promise<string[]> => {
  const known = new Set([...created, ...moved.map(({ name }) => name), ...stay])
  return [...(await readCatalog(reader)).keys()].filter((name) => !known.has(name))
}

/** Undoes the last swap, in one transaction. */
export const undo = async (client: Client): Promise<void> => {
  const record = await readSwap(client)
  if (!record) {
    throw new DbCopyError("There's nothing to put back.")
  }
  const { links, moved, saved, stay, version } = record
  const current = [...(await readCatalog(client)).keys()]
  const gone = current.filter((name) => !stay.includes(name))
  const back = [...stay, ...moved.map(({ name }) => name)]

  // Kept rows can have been linked to something the copy brought. This has to come while
  // both versions are here to compare.
  const breaking = links.map((link) => ({
    ...link,
    broken: brokenIn(link.table, link.key, {
      matching: link.matching,
      records: moved.some(({ name }) => name === link.key.refTable)
        ? `${OLD}${link.key.refTable}`
        : undefined,
      twins: current.includes(link.key.refTable) ? link.key.refTable : undefined,
    }),
  }))
  for (const { broken, isRequired: isNeeded, key, table } of breaking) {
    if (
      isNeeded &&
      (await rowsOf(client, `SELECT 1 FROM ${quote(table)} WHERE ${broken} LIMIT 1`)).length
    ) {
      throw new DbCopyError(
        `"${table}" has records that need a "${key.refTable}" the copy brought, so it can't be undone while they're there. Nothing was changed.`,
      )
    }
  }
  const equal = (columns: string[]) =>
    columns.map((column) => `t.${quote(column)} = s.${quote(column)}`).join(' AND ')

  await client.migrate([
    ...breaking
      .filter((link) => !link.isRequired)
      .map(({ broken, key, table }) => clearing(table, key, broken)),
    ...gone.map((name) => `DROP TABLE ${quote(name)}`),
    ...moved.flatMap(({ name, columns, indexes, sql }) => [
      sql,
      `INSERT INTO ${quote(name)} (${list(columns)}) SELECT ${list(columns)} FROM ${quote(`${OLD}${name}`)}`,
      ...indexes,
      `DROP TABLE ${quote(`${OLD}${name}`)}`,
    ]),
    ...saved.flatMap(({ at, columns, isRow, key, keys, primaryKey, table }) => [
      ...(isRow
        ? [
            // Only if everything it links to is still there. Its own record may have been deleted.
            `INSERT OR IGNORE INTO ${quote(table)} (${list(columns)}) SELECT ${list(columns)} FROM ${quote(at)} WHERE ${[
              '1',
              ...keys
                .filter(({ refTable }) => back.includes(refTable))
                .map(
                  (link) =>
                    `NOT (${brokenIn(at, link, { matching: 'id', records: link.refTable })})`,
                ),
            ].join(' AND ')}`,
          ]
        : primaryKey.length
          ? [
              // Only this link, and only where nobody has set it since.
              `UPDATE ${quote(table)} AS t SET ${key.columns.map((column) => `${quote(column)} = s.${quote(column)}`).join(', ')}
               FROM ${quote(at)} AS s WHERE ${equal(primaryKey)}
               AND ${key.columns.map((column) => `t.${quote(column)} IS NULL`).join(' AND ')}`,
            ]
          : []),
      `DROP TABLE ${quote(at)}`,
    ]),
    `DELETE FROM ${quote(JOURNAL)} WHERE id = 'swap'`,
    `PRAGMA user_version = ${version}`,
  ])
}
