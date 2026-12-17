import type { Client } from 'pg'

import type { ForeignKey, SqlInventory, SqlTable } from '../sql/plan.js'

import { DbCopyError } from '../../errors.js'
import { quote } from '../sql/names.js'

/** Everything needed to make a table again somewhere else. */
export type PgTable = {
  columns: ({
    collation?: string
    default?: string
    /** The schema's own enum it uses, if any. */
    enum?: string
    generated?: string
    identity?: 'always' | 'by default'
    type: string
  } & SqlTable['columns'][number])[]
  /** Primary keys, unique rules and checks. Links are in `foreignKeys`. */
  constraints: { definition: string; name: string }[]
  foreignKeys: ({ definition: string; name: string } & ForeignKey)[]
  hasRowSecurity: boolean
  indexes: string[]
  primaryKey: string[]
  sequences: { column: string; definition: string; name: string }[]
} & SqlTable

/** An extension can bring tables of its own. They belong to it, and can't be dropped or moved. */
export const isExtensions = (alias: string): string =>
  `EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_class'::regclass AND x.objid = ${alias}.oid AND x.deptype = 'e')`

export type PgCatalog = {
  enums: Map<string, string[]>
  tables: Map<string, PgTable>
}

const ON_DELETE: Record<string, ForeignKey['onDelete']> = {
  a: 'no action',
  c: 'cascade',
  d: 'set default',
  n: 'set null',
  r: 'restrict',
}

type Row = Record<string, any>

/**
 * Reads the definition of every table in a schema.
 *
 * The schema is put on the search path first, so Postgres writes the schema's own names
 * without it. The same definitions then work in any schema that's on the path.
 */
export const readCatalog = async (client: Client, schema: string): Promise<PgCatalog> => {
  await client.query(`SET LOCAL search_path TO ${quote(schema)}`)
  const rows = async (text: string): Promise<Row[]> => (await client.query(text, [schema])).rows

  const inSchema = '(SELECT oid FROM pg_namespace WHERE nspname = $1)'

  const enums = new Map(
    (
      await rows(`
        SELECT t.typname AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
        FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
        WHERE t.typnamespace = ${inSchema} GROUP BY t.typname`)
    ).map(({ name, labels }): [string, string[]] => [name, labels]),
  )

  const tables = new Map<string, PgTable>()
  for (const { name, isInherited, kind, security } of await rows(`
    SELECT c.relname AS name, c.relkind::text AS kind, c.relrowsecurity AS security,
      EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid) AS "isInherited"
    FROM pg_class c WHERE c.relnamespace = ${inSchema} AND c.relkind IN ('r', 'p')
      AND NOT ${isExtensions('c')} ORDER BY c.relname`)) {
    if (kind === 'p' || isInherited) {
      throw new DbCopyError(`"${name}" is split across partitions, which can't be copied yet.`)
    }
    tables.set(name, {
      name,
      columns: [],
      constraints: [],
      foreignKeys: [],
      hasRowSecurity: security,
      indexes: [],
      primaryKey: [],
      sequences: [],
    })
  }

  for (const row of await rows(`
    SELECT c.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
      a.attnotnull AS "notNull", pg_get_expr(d.adbin, d.adrelid) AS "default",
      a.attidentity::text AS identity, a.attgenerated::text AS generated,
      CASE WHEN t.typnamespace = ${inSchema} AND t.typtype = 'e' THEN t.typname
           WHEN e.typnamespace = ${inSchema} AND e.typtype = 'e' THEN e.typname END AS enum,
      CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation
           THEN (SELECT quote_ident(n.nspname) || '.' || quote_ident(o.collname)
                 FROM pg_collation o JOIN pg_namespace n ON n.oid = o.collnamespace
                 WHERE o.oid = a.attcollation) END AS collation
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r' AND c.relnamespace = ${inSchema}
    JOIN pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_type e ON e.oid = t.typelem AND t.typelem <> 0
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`)) {
    tables.get(row.table)?.columns.push({
      name: row.name,
      type: row.type,
      collation: row.collation ?? undefined,
      default: row.generated ? undefined : (row.default ?? undefined),
      enum: row.enum ?? undefined,
      generated: row.generated
        ? `(${row.default}) ${row.generated === 'v' ? 'VIRTUAL' : 'STORED'}`
        : undefined,
      identity: row.identity === 'a' ? 'always' : row.identity === 'd' ? 'by default' : undefined,
      isGenerated: Boolean(row.generated),
      isNumber: /^(?:bigint|integer|smallint|numeric)/.test(row.type),
      notNull: row.notNull,
    })
  }

  for (const row of await rows(`
    SELECT c.relname AS "table", k.conname AS name, k.contype::text AS kind,
      pg_get_constraintdef(k.oid, true) AS definition, k.confdeltype::text AS "onDelete",
      r.relname AS "refTable", r.relnamespace = c.relnamespace AS "isHere",
      (SELECT array_agg(a.attname::text ORDER BY u.n) FROM unnest(k.conkey) WITH ORDINALITY u(num, n)
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.num) AS columns,
      (SELECT array_agg(a.attname::text ORDER BY u.n) FROM unnest(k.confkey) WITH ORDINALITY u(num, n)
        JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num) AS "refColumns"
    FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid AND c.relkind = 'r' AND c.relnamespace = ${inSchema}
    LEFT JOIN pg_class r ON r.oid = k.confrelid
    WHERE k.contype IN ('p', 'u', 'c', 'x', 'f') ORDER BY k.conname`)) {
    const table = tables.get(row.table)
    if (row.kind !== 'f') {
      table?.constraints.push({ name: row.name, definition: row.definition })
      if (row.kind === 'p' && table) {
        table.primaryKey = row.columns
      }
    } else if (row.isHere) {
      table?.foreignKeys.push({
        name: row.name,
        columns: row.columns,
        definition: row.definition,
        onDelete: ON_DELETE[row.onDelete],
        refColumns: row.refColumns,
        refTable: row.refTable,
      })
    } else {
      throw new DbCopyError(
        `"${row.table}" links to a table in another schema, which can't be copied yet.`,
      )
    }
  }

  for (const { definition, table } of await rows(`
    SELECT c.relname AS "table", pg_get_indexdef(i.indexrelid, 0, true) AS definition
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid AND c.relkind = 'r' AND c.relnamespace = ${inSchema}
    WHERE NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x'))
    ORDER BY i.indexrelid`)) {
    tables.get(table)?.indexes.push(definition)
  }

  // The counters behind automatic ids. Identity columns bring their own.
  for (const row of await rows(`
    SELECT t.relname AS "table", a.attname AS "column", s.relname AS name,
      format('AS %s INCREMENT BY %s MINVALUE %s MAXVALUE %s START WITH %s CACHE %s %s',
        format_type(q.seqtypid, NULL), q.seqincrement, q.seqmin, q.seqmax, q.seqstart, q.seqcache,
        CASE WHEN q.seqcycle THEN 'CYCLE' ELSE 'NO CYCLE' END) AS definition
    FROM pg_class s JOIN pg_sequence q ON q.seqrelid = s.oid
    JOIN pg_depend d ON d.objid = s.oid AND d.deptype = 'a' AND d.classid = 'pg_class'::regclass
    JOIN pg_class t ON t.oid = d.refobjid AND t.relkind = 'r' AND t.relnamespace = ${inSchema}
    JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
    WHERE s.relkind = 'S'`)) {
    tables.get(row.table)?.sequences.push({
      name: row.name,
      column: row.column,
      definition: row.definition,
    })
  }
  return { enums, tables }
}

export const inventoryOf = ({ tables }: PgCatalog): SqlInventory => tables

/** Views that show a table's records. They'd go on showing the old ones after a swap. */
export const viewsOver = async (
  client: Client,
  schema: string,
  tables: string[],
): Promise<{ table: string; view: string }[]> =>
  (
    await client.query(
      `SELECT DISTINCT v.relname AS view, t.relname AS "table"
       FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid AND d.classid = 'pg_rewrite'::regclass
       JOIN pg_class v ON v.oid = r.ev_class AND v.relkind IN ('v', 'm')
       JOIN pg_class t ON t.oid = d.refobjid AND t.relkind = 'r'
       WHERE t.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND t.relname = ANY($2)`,
      [schema, tables],
    )
  ).rows as { table: string; view: string }[]

type Identity = { isReplica: boolean; number: string; started: string; system: null | string }

/**
 * What tells one database from every other, however it's reached: the ID its server was
 * set up with, when that server started, to the microsecond, and the database's number.
 */
const identityOf = async (client: Client): Promise<Identity> => {
  const { rows } = await client.query(
    `SELECT pg_is_in_recovery() AS "isReplica", pg_postmaster_start_time()::text AS started,
       (SELECT oid FROM pg_database WHERE datname = current_database())::text AS number,
       has_function_privilege('pg_control_system()', 'EXECUTE') AS "canAsk"`,
  )
  const { canAsk, ...identity } = rows[0] as { canAsk: boolean } & Omit<Identity, 'system'>
  const system = canAsk
    ? ((await client.query('SELECT system_identifier::text AS id FROM pg_control_system()'))
        .rows[0] as { id: string })
    : null
  return { ...identity, system: system?.id ?? null }
}

/**
 * Whether two connections lead to the same database.
 *
 * A read replica is a server of its own, so only the ID gives it away. A server restored
 * from a snapshot has the same ID and isn't the same database, so the ID only counts when
 * one of the two is a replica. If it can't be read, a replica could belong to anything.
 */
export const isSameDatabase = async (one: Client, other: Client): Promise<boolean> => {
  const [a, b] = [await identityOf(one), await identityOf(other)]
  if (a.number !== b.number) {
    return false
  }
  if (a.started === b.started) {
    return true
  }
  return (a.isReplica || b.isReplica) && (!a.system || !b.system || a.system === b.system)
}

/** Whether a server behind a local address says it's somewhere else, through a tunnel. */
export const seemsHosted = async (client: Client): Promise<boolean> => {
  const { rows } = await client.query(
    `SELECT host(inet_server_addr()) AS address, EXISTS (
       SELECT 1 FROM pg_roles WHERE rolname IN ('rds_superuser', 'cloudsqlsuperuser', 'azure_pg_admin', 'neon_superuser')
     ) AS "isHosted"`,
  )
  const { address, isHosted } = rows[0] as { address: null | string; isHosted: boolean }
  // Docker's own networks are private ones.
  const isPrivate =
    !address || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|::1$|f[cd])/i.test(address)
  return isHosted || !isPrivate
}

/** The extensions a set of tables needs, for types, indexes and automatic values. */
export const extensionsUsed = async (
  client: Client,
  schema: string,
  tables: string[],
): Promise<{ name: string; schema: string }[]> =>
  (
    await client.query(
      `WITH mine AS (
         SELECT c.oid FROM pg_class c WHERE c.relname = ANY($2)
           AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
       ), parts AS (
         SELECT 'pg_class'::regclass AS kind, oid FROM mine
         UNION ALL SELECT 'pg_class'::regclass, indexrelid FROM pg_index WHERE indrelid IN (SELECT oid FROM mine)
         UNION ALL SELECT 'pg_attrdef'::regclass, oid FROM pg_attrdef WHERE adrelid IN (SELECT oid FROM mine)
       )
       SELECT DISTINCT e.extname AS name, n.nspname AS schema
       FROM parts p
       JOIN pg_depend used ON used.classid = p.kind AND used.objid = p.oid
       JOIN pg_depend d ON d.classid = used.refclassid AND d.objid = used.refobjid
         AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
       JOIN pg_extension e ON e.oid = d.refobjid JOIN pg_namespace n ON n.oid = e.extnamespace`,
      [schema, tables],
    )
  ).rows as { name: string; schema: string }[]

/** The schema an extension is in, or undefined if the database doesn't have it. */
export const extensionSchema = async (client: Client, name: string): Promise<string | undefined> =>
  (
    (
      await client.query(
        `SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
         WHERE e.extname = $1`,
        [name],
      )
    ).rows[0] as { schema: string } | undefined
  )?.schema

export const addExtension = async (
  client: Client,
  { name, schema }: { name: string; schema: string },
): Promise<void> => {
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`)
    await client.query(`CREATE EXTENSION ${quote(name)} WITH SCHEMA ${quote(schema)}`)
  } catch (error) {
    throw new DbCopyError(
      `The target needs the Postgres extension "${name}", and it couldn't be added: ${(error as Error).message}`,
    )
  }
}

/** Tables in other schemas that link to these. They'd go on pointing at the old ones. */
export const linkedFromElsewhere = async (
  client: Client,
  schema: string,
  tables: string[],
): Promise<{ from: string; to: string }[]> =>
  (
    await client.query(
      `SELECT n.nspname || '.' || c.relname AS from, r.relname AS to
       FROM pg_constraint k
       JOIN pg_class r ON r.oid = k.confrelid JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE k.contype = 'f' AND n.nspname NOT IN ($1, '__db_copy_old', '__db_copy_new')
         AND r.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND r.relname = ANY($2)`,
      [schema, tables],
    )
  ).rows as { from: string; to: string }[]

/** Whether a login can read every row of a table. */
export const canRead = async (client: Client, schema: string, table: string): Promise<boolean> => {
  const { rows } = await client.query(
    `SELECT has_table_privilege(c.oid, 'SELECT') AND NOT row_security_active(c.oid) AS yes FROM pg_class c
     WHERE c.relname = $2 AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)`,
    [schema, table],
  )
  return Boolean((rows[0] as { yes: boolean } | undefined)?.yes)
}

/** Tables with triggers or access policies, which Payload doesn't make and a copy loses. */
export const withExtras = async (
  client: Client,
  schema: string,
  tables: string[],
): Promise<string[]> =>
  (
    await client.query(
      `SELECT c.relname AS name FROM pg_class c
       WHERE c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND c.relname = ANY($2)
         AND (EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal)
           OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid))
       ORDER BY 1`,
      [schema, tables],
    )
  ).rows.map(({ name }: { name: string }) => name)

/** So both ends write dates and numbers the same way, whatever their settings. */
export const useSameFormats = async (client: Client): Promise<void> => {
  await client.query(
    `SET LOCAL datestyle = 'ISO'; SET LOCAL intervalstyle = 'postgres'; SET LOCAL extra_float_digits = 3;
     SET LOCAL statement_timeout = 0; SET LOCAL idle_in_transaction_session_timeout = 0`,
  )
}

/**
 * What a login could change in a schema, including as any other role it can become. Empty
 * means it can only read.
 */
export const writePrivileges = async (client: Client, schema: string): Promise<string[]> => {
  const { rows } = await client.query(
    `WITH mine AS (
       SELECT oid, rolsuper FROM pg_roles WHERE pg_has_role(current_user, oid, 'MEMBER')
     ), tables AS (
       SELECT c.oid, c.relowner FROM pg_class c
       WHERE c.relkind IN ('r', 'p') AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
     )
     SELECT
       (SELECT bool_or(rolsuper) FROM mine) AS superuser,
       EXISTS (SELECT 1 FROM tables t JOIN mine m ON m.oid = t.relowner) AS owner,
       EXISTS (SELECT 1 FROM tables t, mine m WHERE has_table_privilege(m.oid, t.oid, 'INSERT')) AS insert,
       EXISTS (SELECT 1 FROM tables t, mine m WHERE has_table_privilege(m.oid, t.oid, 'UPDATE')
         OR has_any_column_privilege(m.oid, t.oid, 'UPDATE')) AS update,
       EXISTS (SELECT 1 FROM tables t, mine m WHERE has_table_privilege(m.oid, t.oid, 'DELETE')) AS delete,
       EXISTS (SELECT 1 FROM tables t, mine m WHERE has_table_privilege(m.oid, t.oid, 'TRUNCATE')) AS truncate`,
    [schema],
  )
  const found = rows[0] as Record<string, boolean | null>
  return Object.keys(found).filter((name) => found[name])
}
