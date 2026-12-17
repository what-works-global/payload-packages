import type { Client, Transaction } from '@libsql/client'

import type { ForeignKey, SqlTable } from '../sql/plan.js'

import { MIGRATIONS, quote } from '../sql/names.js'

export type Reader = Pick<Client | Transaction, 'execute'>

export type LiteTable = {
  columns: ({ isBlob: boolean } & SqlTable['columns'][number])[]
  /** The statements that make it, exactly as the database keeps them. */
  indexes: string[]
  primaryKey: string[]
  sql: string
} & SqlTable

export type LiteCatalog = Map<string, LiteTable>

/** Everything this tool adds to a target. None of it is ever copied. */
export const JOURNAL = '__db_copy'
export const NEW = '__new_'
export const OLD = '__old_'

export const isOwn = (name: string): boolean =>
  name === JOURNAL || name.startsWith(NEW) || name.startsWith(OLD)

export const rowsOf = async (
  reader: Reader,
  sql: string,
  args: (number | string)[] = [],
): Promise<Record<string, any>[]> =>
  (await reader.execute({ args, sql })).rows as unknown as Record<string, any>[]

export const tableNames = async (reader: Reader, prefix = ''): Promise<string[]> =>
  (await rowsOf(reader, `SELECT name FROM sqlite_master WHERE type = 'table'`))
    .map(({ name }) => String(name))
    .filter((name) => name.startsWith(prefix))

export const readCatalog = async (reader: Reader): Promise<LiteCatalog> => {
  const tables: LiteCatalog = new Map()
  for (const { name, sql } of await rowsOf(
    reader,
    `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL ORDER BY name`,
  )) {
    // SQLite's, Turso's and other tools' own.
    if (!isOwn(name) && !/^(?:sqlite_|libsql_|_litestream_|_cf_)/.test(name)) {
      tables.set(name, {
        name,
        columns: [],
        foreignKeys: [],
        indexes: [],
        primaryKey: [],
        sql,
      })
    }
  }
  for (const table of tables.values()) {
    const keys: [number, string][] = []
    for (const column of await rowsOf(reader, `PRAGMA table_xinfo(${quote(table.name)})`)) {
      table.columns.push({
        name: column.name,
        isBlob: /blob/i.test(column.type),
        isGenerated: Number(column.hidden) > 1,
        isNumber: /int|num|real/i.test(column.type),
        notNull: Boolean(Number(column.notnull)),
      })
      if (Number(column.pk)) {
        keys.push([Number(column.pk), column.name])
      }
    }
    table.primaryKey = keys.sort(([a], [b]) => a - b).map(([, name]) => name)
    const links = new Map<number, ForeignKey>()
    for (const row of await rowsOf(reader, `PRAGMA foreign_key_list(${quote(table.name)})`)) {
      const id = Number(row.id)
      const link = links.get(id) ?? {
        columns: [],
        onDelete: String(row.on_delete).toLowerCase() as ForeignKey['onDelete'],
        refColumns: [],
        refTable: row.table,
      }
      link.columns[Number(row.seq)] = row.from
      link.refColumns[Number(row.seq)] = row.to ?? 'id'
      links.set(id, link)
    }
    table.foreignKeys = [...links.values()]
  }
  for (const { sql, tbl_name: table } of await rowsOf(
    reader,
    `SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY rowid`,
  )) {
    tables.get(table)?.indexes.push(sql)
  }
  return tables
}

/**
 * Recognises a database that has two addresses, by how it's laid out inside and what
 * Payload has noted about it. Nothing here changes when people use the site, so it can't
 * look like two databases just because a record was saved between one look and the next.
 *
 * Two that were filled separately never match, because Payload notes the moment it made
 * its tables, and a copy doesn't either, because it's marked as one.
 */
export const fingerprint = async (reader: Reader): Promise<string> => {
  const parts = await rowsOf(
    reader,
    `SELECT type, name, rootpage, sql FROM sqlite_master WHERE name NOT LIKE '_litestream%' ORDER BY type, name`,
  )
  const version = await rowsOf(reader, 'PRAGMA user_version')
  const migrations = parts.some(({ name, type }) => type === 'table' && name === MIGRATIONS)
    ? await rowsOf(
        reader,
        `SELECT id, name, batch, created_at FROM ${quote(MIGRATIONS)} ORDER BY id`,
      )
    : []
  return JSON.stringify([parts, version, migrations], (_, value: unknown) =>
    typeof value === 'bigint' ? String(value) : value,
  )
}
