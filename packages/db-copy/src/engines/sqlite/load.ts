import type { Client, InStatement, InValue } from '@libsql/client'

import type { LiteCatalog, LiteTable, Reader } from './catalog.js'

import { DbCopyError } from '../../errors.js'
import { quote } from '../sql/names.js'
import { brokenWhere, isRequired, type Matching, matchingOf, type SqlPlan } from '../sql/plan.js'
import { NEW, rowsOf } from './catalog.js'

export const columnsOf = (table: LiteTable): string[] =>
  table.columns.filter(({ isGenerated }) => !isGenerated).map(({ name }) => name)

/**
 * Makes a plain table to hold another's rows. Its columns have no types, so SQLite keeps
 * every value exactly as it's given.
 */
export const holdingTable = (name: string, columns: string[]): string =>
  `CREATE TABLE ${quote(name)} (${columns.map(quote).join(', ')})`

/** How many rows to read at once. */
const PAGE = 500
/** The most values SQLite takes in one statement. */
const MOST_VALUES = 30_000

const ROW = '__db_copy_row'

/** Copies a table's rows into a holding table and returns how many there were. */
export const copyRows = async ({
  assertRunning,
  from,
  into,
  table,
  to,
  where,
}: {
  /** Throws if the copy has been stopped. */
  assertRunning: () => void
  from: Reader
  /** What to call the holding table, if not after the table itself. */
  into?: string
  table: LiteTable
  to: Client
  where?: string
}): Promise<number> => {
  const holding = into ?? `${NEW}${table.name}`
  const names = columnsOf(table)
  const blobs = new Set(table.columns.filter(({ isBlob }) => isBlob).map(({ name }) => name))
  await to.execute(holdingTable(holding, names))
  // Binary values go across as text: the driver can return more bytes than it should.
  const selected = names.map((name) =>
    blobs.has(name) ? `hex(${quote(name)}) AS ${quote(name)}` : quote(name),
  )
  const isNull = [...blobs].map((name) => `${quote(name)} IS NULL AS ${quote(`${ROW}_${name}`)}`)
  let last = '-9223372036854775808'
  let total = 0
  for (;;) {
    assertRunning()
    const rows = await rowsOf(
      from,
      `SELECT CAST(rowid AS TEXT) AS ${quote(ROW)}, ${[...selected, ...isNull].join(', ')}
       FROM ${quote(table.name)} WHERE rowid > CAST(? AS INTEGER)${where ? ` AND ${where}` : ''}
       ORDER BY rowid LIMIT ${PAGE}`,
      [last],
    )
    if (!rows.length) {
      return total
    }
    const size = Math.max(1, Math.floor(MOST_VALUES / names.length))
    const statements: InStatement[] = []
    for (let start = 0; start < rows.length; start += size) {
      const args: InValue[] = []
      const values = rows.slice(start, start + size).map(
        (row) =>
          `(${names
            .map((name) => {
              if (blobs.has(name)) {
                return Number(row[`${ROW}_${name}`]) ? 'NULL' : `X'${row[name]}'`
              }
              args.push(row[name] as InValue)
              return '?'
            })
            .join(', ')})`,
      )
      statements.push({
        args,
        sql: `INSERT INTO ${quote(holding)} (${names.map(quote).join(', ')}) VALUES ${values.join(', ')}`,
      })
    }
    await to.batch(statements, 'write')
    total += rows.length
    last = String(rows[rows.length - 1][ROW])
  }
}

type Key = LiteTable['foreignKeys'][number]

/**
 * Brings the ids and dates of a table that isn't being copied, so copied rows that link to
 * it can be checked against the target's own. Nothing else about those records comes.
 */
export const copyIdentities = async ({
  name,
  assertRunning,
  columns,
  from,
  table,
  to,
}: {
  assertRunning: () => void
  /** The ones links use. */
  columns: string[]
  from: Reader
  name: string
  table: LiteTable
  to: Client
}): Promise<void> => {
  const wanted = new Set(['created_at', ...columns])
  await copyRows({
    assertRunning,
    from,
    into: name,
    table: { ...table, columns: table.columns.filter((column) => wanted.has(column.name)) },
    to,
  })
}

/** What deleting the other record would have done to the one linking to it. */
export const clearing = (at: string, key: Key, where: string): string =>
  key.onDelete === 'cascade'
    ? `DELETE FROM ${quote(at)} WHERE ${where}`
    : `UPDATE ${quote(at)} SET ${key.columns.map((column) => `${quote(column)} = NULL`).join(', ')} WHERE ${where}`

/** Finds rows with a broken link, where `twins` is the other database's version of the table. */
export const brokenIn = (
  at: string,
  key: Key,
  { matching, records, twins }: { matching: Matching; records?: string; twins?: string },
): string =>
  brokenWhere({
    at: quote(at),
    key,
    matching,
    records: records ? quote(records) : null,
    twins: twins ? quote(twins) : null,
  })

/** Clears links in the loaded rows that won't lead anywhere once they're in place. */
export const clearBrokenLinks = async (
  client: Client,
  {
    plan,
    source,
    target,
    twins,
  }: { plan: SqlPlan; source: LiteCatalog; target: LiteCatalog; twins: Map<string, string> },
): Promise<void> => {
  const loads = new Map(plan.create.map(({ table, where }) => [table, where]))
  // Removing a row can break a link to it, so this goes round until nothing changes.
  for (let changed = true, round = 0; changed; round++) {
    changed = false
    if (round > 100) {
      throw new DbCopyError("The links between these tables couldn't be worked out.")
    }
    for (const { table: name, where } of plan.create) {
      if (where === null) {
        continue
      }
      const table = source.get(name) as LiteTable
      for (const key of table.foreignKeys) {
        const { refTable } = key
        const at = `${NEW}${name}`
        const broken = brokenIn(
          at,
          key,
          loads.has(refTable)
            ? {
                matching: 'id',
                records: loads.get(refTable) === null ? undefined : `${NEW}${refTable}`,
              }
            : {
                matching: matchingOf({ columns: key.refColumns, refTable }, source, target),
                records: refTable,
                twins: twins.get(refTable),
              },
        )
        if (isRequired(table, key)) {
          if ((await rowsOf(client, `SELECT 1 FROM ${quote(at)} WHERE ${broken} LIMIT 1`)).length) {
            throw new DbCopyError(
              `"${name}" needs its "${refTable}", and some of them wouldn't be there. Give both the same rule. Nothing was changed.`,
            )
          }
          continue
        }
        const { rowsAffected } = await client.execute(clearing(at, key, broken))
        changed ||= key.onDelete === 'cascade' && rowsAffected > 0
      }
    }
  }
}
