import type { Client } from 'pg'

import type { PgCatalog, PgTable } from './catalog.js'

import { DbCopyError } from '../../errors.js'
import { quote } from '../sql/names.js'
import { brokenWhere, crossingLinks, isRequired, type Matching, type SqlPlan } from '../sql/plan.js'
import {
  changingTables,
  clearBrokenLinks,
  type Link,
  NEW_SCHEMA,
  OLD_SCHEMA,
  sharedEnums,
} from './build.js'
import { isExtensions } from './catalog.js'

/** Holds this tool's notes. It's a schema of its own, so Payload never sees it. */
const JOURNAL_SCHEMA = '__db_copy'
const JOURNAL = `${quote(JOURNAL_SCHEMA)}.journal`

type SavedLink = {
  isRequired: boolean
  key: PgTable['foreignKeys'][number]
  matching: Matching
  table: string
}

type SwapRecord = {
  at: string
  /** Tables and enums the copy brought. */
  created: { enums: string[]; tables: string[] }
  /** Links from tables that stayed, so they can be tied back to the old ones. */
  links: SavedLink[]
  /** Tables and enums set aside. */
  moved: { enums: string[]; tables: string[] }
  /** Kept records as they were before one of their links was cleared. */
  saved: {
    at: string
    columns: string[]
    /** Whether clearing it removed the whole row. */
    isRow: boolean
    key: PgTable['foreignKeys'][number]
    /** Everything the row links to. */
    keys: PgTable['foreignKeys']
    primaryKey: string[]
    table: string
  }[]
  schema: string
  /** Tables and enums that weren't touched. */
  stay: { enums: string[]; tables: string[] }
  /** Whether it was already a copy. */
  wasMarked: boolean
}

const read = async (client: Client, id: string): Promise<unknown> => {
  const { rows } = await client.query('SELECT to_regclass($1) IS NOT NULL AS found', [JOURNAL])
  if (!(rows[0] as { found: boolean }).found) {
    return null
  }
  const found = await client.query(`SELECT data FROM ${JOURNAL} WHERE id = $1`, [id])
  return (found.rows[0] as { data: unknown } | undefined)?.data ?? null
}

const write = async (client: Client, id: string, data: unknown): Promise<void> => {
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${quote(JOURNAL_SCHEMA)}`)
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${JOURNAL} (id text PRIMARY KEY, data jsonb NOT NULL)`,
  )
  await client.query(
    `INSERT INTO ${JOURNAL} VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
    [id, JSON.stringify(data)],
  )
}

export const readSwap = (client: Client): Promise<null | SwapRecord> =>
  read(client, 'swap') as Promise<null | SwapRecord>

/**
 * Marks a database as a copy. It's a comment on the schema, because any login can read
 * those, and the app's isn't always the one that made the copy.
 * `@whatworks/payload-shared-uploads` looks for it.
 */
const COPY_MARK = 'This database is a copy.'

export const isMarked = async (client: Client): Promise<boolean> => {
  const { rows } = await client.query(
    `SELECT 1 FROM pg_namespace WHERE nspname = $1 AND obj_description(oid, 'pg_namespace') = $2`,
    [JOURNAL_SCHEMA, COPY_MARK],
  )
  return rows.length > 0
}

export const dropPrevious = async (client: Client): Promise<void> => {
  await client.query(`DROP SCHEMA IF EXISTS ${quote(OLD_SCHEMA)} CASCADE`)
  if (await readSwap(client)) {
    await client.query(`DELETE FROM ${JOURNAL} WHERE id = 'swap'`)
  }
}

const tablesIn = async (client: Client, schema: string): Promise<string[]> =>
  (
    await client.query(
      `SELECT c.relname AS name FROM pg_class c WHERE c.relkind = 'r' AND NOT ${isExtensions('c')}
       AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) ORDER BY 1`,
      [schema],
    )
  ).rows.map(({ name }: { name: string }) => name)

/** Enums that nothing uses, other than the ones named. */
const unusedEnums = async (client: Client, schema: string, except: string[]): Promise<string[]> =>
  (
    await client.query(
      `SELECT t.typname AS name FROM pg_type t
       WHERE t.typtype = 'e' AND t.typname <> ALL($2)
         AND t.typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
         AND NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
           WHERE NOT a.attisdropped AND a.atttypid IN (t.oid, t.typarray))`,
      [schema, except],
    )
  ).rows.map(({ name }: { name: string }) => name)

/** Tables made since a copy, usually by a migration that ran after it. */
export const addedSince = async (
  client: Client,
  { created, moved, schema, stay }: SwapRecord,
): Promise<string[]> => {
  const known = new Set([...created.tables, ...moved.tables, ...stay.tables])
  return (await tablesIn(client, schema)).filter((name) => !known.has(name))
}

const move = async (
  client: Client,
  { enums, tables }: { enums: string[]; tables: string[] },
  from: string,
  to: string,
): Promise<void> => {
  for (const name of tables) {
    await client.query(`ALTER TABLE ${quote(from)}.${quote(name)} SET SCHEMA ${quote(to)}`)
  }
  for (const name of enums) {
    await client.query(`ALTER TYPE ${quote(from)}.${quote(name)} SET SCHEMA ${quote(to)}`)
  }
}

type Grant = { canShare: boolean; column: null | string; what: string; who: string }

const GRANT = `CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS who,
  a.privilege_type AS what, a.is_grantable AS "canShare"`

/** Who can use a table or a counter, apart from its owner. */
const grantsOn = async (client: Client, name: string): Promise<Grant[]> =>
  (
    await client.query(
      `SELECT ${GRANT}, NULL AS column FROM pg_class c, aclexplode(c.relacl) a
       WHERE c.oid = $1::regclass AND a.grantee <> c.relowner
       UNION ALL
       SELECT ${GRANT}, quote_ident(t.attname) FROM pg_class c
       JOIN pg_attribute t ON t.attrelid = c.oid AND NOT t.attisdropped, aclexplode(t.attacl) a
       WHERE c.oid = $1::regclass AND a.grantee <> c.relowner`,
      [name],
    )
  ).rows as Grant[]

/** Who new tables or counters in a schema are shared with, for one that replaces nothing. */
const defaultGrants = async (
  client: Client,
  schema: string,
  kind: 'SEQUENCE' | 'TABLE',
): Promise<Grant[]> =>
  (
    await client.query(
      `SELECT ${GRANT}, NULL AS column FROM pg_default_acl d, aclexplode(d.defaclacl) a
       WHERE d.defaclnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
         AND d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
         AND d.defaclobjtype = $2 AND a.grantee <> d.defaclrole`,
      [schema, kind === 'TABLE' ? 'r' : 'S'],
    )
  ).rows as Grant[]

const share = async (
  client: Client,
  kind: 'SEQUENCE' | 'TABLE',
  name: string,
  grants: Grant[],
): Promise<void> => {
  // A new one can come with default permissions that someone had taken away.
  for (const who of new Set((await grantsOn(client, name)).map((grant) => grant.who))) {
    await client.query(`REVOKE ALL ON ${kind} ${name} FROM ${who}`)
  }
  for (const { canShare, column, what, who } of grants) {
    await client.query(
      `GRANT ${what}${column ? ` (${column})` : ''} ON ${kind} ${name} TO ${who}${canShare ? ' WITH GRANT OPTION' : ''}`,
    )
  }
}

/** The counter behind a column's automatic number, if it has one. */
const counterOf = async (client: Client, table: string, column: string): Promise<null | string> => {
  const { rows } = await client.query(
    `SELECT pg_get_serial_sequence($1, attname) AS name FROM pg_attribute
     WHERE attrelid = $1::regclass AND attname = $2 AND NOT attisdropped`,
    [table, column],
  )
  return (rows[0] as { name: null | string } | undefined)?.name ?? null
}

/**
 * Gives a new table and its counters the owner and permissions of the ones they replace, or
 * the schema's usual ones if they replace nothing. Without the counters' an app that doesn't
 * own its tables could change records but not add any.
 */
const keepPermissions = async (
  client: Client,
  schema: string,
  table: PgTable,
  replaces: boolean,
): Promise<void> => {
  const now = `${quote(schema)}.${quote(table.name)}`
  const before = `${quote(OLD_SCHEMA)}.${quote(table.name)}`
  await share(
    client,
    'TABLE',
    now,
    replaces ? await grantsOn(client, before) : await defaultGrants(client, schema, 'TABLE'),
  )
  for (const { name: column } of table.columns) {
    const counter = await counterOf(client, now, column)
    if (counter) {
      const old = replaces ? await counterOf(client, before, column) : null
      await share(
        client,
        'SEQUENCE',
        counter,
        old ? await grantsOn(client, old) : await defaultGrants(client, schema, 'SEQUENCE'),
      )
    }
  }
  if (!replaces) {
    return
  }
  const { rows } = await client.query(
    `SELECT pg_get_userbyid(o.relowner) AS owner, o.relowner <> n.relowner AS "isOther",
       o.relrowsecurity AND NOT n.relrowsecurity AS "needsSecurity"
     FROM pg_class o, pg_class n WHERE o.oid = $1::regclass AND n.oid = $2::regclass`,
    [before, now],
  )
  const { isOther, needsSecurity, owner } = rows[0] as {
    isOther: boolean
    needsSecurity: boolean
    owner: string
  }
  if (needsSecurity) {
    await client.query(`ALTER TABLE ${now} ENABLE ROW LEVEL SECURITY`)
  }
  if (isOther) {
    // Its counters go with it.
    await client.query(`ALTER TABLE ${now} OWNER TO ${quote(owner)}`)
  }
}

/**
 * Puts the new tables in place of the old ones. It runs in the transaction that loaded
 * them, so the app sees either all of the old data or all of the new.
 */
export const swapIn = async ({
  client,
  plan,
  schema,
  sourceCatalog,
  targetCatalog,
  twins,
}: {
  client: Client
  plan: SqlPlan
  schema: string
  sourceCatalog: PgCatalog
  targetCatalog: PgCatalog
  /** Where the source's ids and dates were put, for tables that stay. */
  twins: Map<string, string>
}): Promise<void> => {
  const changing = changingTables(plan)
  const shared = sharedEnums(targetCatalog, plan.stay)
  const enumsOf = (catalog: PgCatalog, tables: string[]): string[] => [
    ...new Set(
      tables.flatMap((name) =>
        (catalog.tables.get(name)?.columns ?? []).flatMap((column) => column.enum ?? []),
      ),
    ),
  ]
  const tables = plan.create.map(({ table }) => table)
  const created = {
    enums: enumsOf(sourceCatalog, tables).filter((name) => !shared.has(name)),
    tables,
  }
  const movedTables = [...changing].filter((name) => targetCatalog.tables.has(name))
  const moved = {
    enums: [
      ...new Set([
        // Left behind by a table that's long gone, but in the way of a new one.
        ...created.enums.filter((name) => targetCatalog.enums.has(name)),
        ...enumsOf(targetCatalog, movedTables),
      ]),
    ].filter((name) => !shared.has(name)),
    tables: movedTables,
  }

  await dropPrevious(client)
  await client.query(`CREATE SCHEMA ${quote(OLD_SCHEMA)}`)
  const crossing = crossingLinks(plan, sourceCatalog.tables, targetCatalog.tables)
  const links = crossing.toReplaced.map(
    ({ key, matching, table }): SavedLink => ({
      isRequired: isRequired(table, key),
      key,
      matching,
      table: table.name,
    }),
  )
  for (const { key, table } of links) {
    await client.query(
      `ALTER TABLE ${quote(schema)}.${quote(table)} DROP CONSTRAINT ${quote(key.name)}`,
    )
  }
  await move(client, moved, schema, OLD_SCHEMA)
  await move(client, created, NEW_SCHEMA, schema)
  for (const name of tables) {
    const table = sourceCatalog.tables.get(name) as PgTable
    await keepPermissions(client, schema, table, movedTables.includes(name))
  }

  // Copied records that link to tables that stayed. Those could have changed since the
  // copied ones were loaded, so they're checked again here.
  await client.query(`SET LOCAL search_path TO ${quote(schema)}`)
  const toStaying = stayingLinks({ plan, schema, sourceCatalog, targetCatalog, twins })
  await clearBrokenLinks({ client, links: toStaying, own: schema })
  await addLinks(client, schema, toStaying)
  await client.query(`DROP SCHEMA ${quote(NEW_SCHEMA)} CASCADE`)

  // And the other way: kept records that link to tables that were replaced.
  const saved: SwapRecord['saved'] = []
  const at = (place: string, names: string[], name: string) =>
    names.includes(name) ? `${quote(place)}.${quote(name)}` : null
  const toReplaced = links.map(
    (link): Link => ({
      ...link,
      broken: brokenWhere({
        at: 't',
        key: link.key,
        matching: link.matching,
        records: at(schema, tables, link.key.refTable),
        twins: at(OLD_SCHEMA, movedTables, link.key.refTable),
      }),
    }),
  )
  await clearBrokenLinks({
    client,
    links: toReplaced,
    own: schema,
    save: async ({ broken, key, table: name }) => {
      const place = `__kept_${saved.length}`
      const { rowCount } = await client.query(
        `CREATE TABLE ${quote(OLD_SCHEMA)}.${quote(place)} AS
         SELECT t.* FROM ${quote(schema)}.${quote(name)} t WHERE ${broken}`,
      )
      if (!rowCount) {
        await client.query(`DROP TABLE ${quote(OLD_SCHEMA)}.${quote(place)}`)
        return
      }
      const table = targetCatalog.tables.get(name) as PgTable
      saved.push({
        at: place,
        columns: table.columns.filter(({ isGenerated }) => !isGenerated).map((item) => item.name),
        isRow: key.onDelete === 'cascade',
        key,
        keys: table.foreignKeys,
        primaryKey: table.primaryKey,
        table: name,
      })
    },
  })
  await addLinks(
    client,
    schema,
    toReplaced.filter(({ key }) => tables.includes(key.refTable)),
  )

  const record: SwapRecord = {
    at: new Date().toISOString(),
    created,
    links,
    moved,
    saved,
    schema,
    stay: {
      enums: [...targetCatalog.enums.keys()].filter((name) => !moved.enums.includes(name)),
      tables: plan.stay,
    },
    wasMarked: await isMarked(client),
  }
  await write(client, 'swap', record)
  await client.query(`COMMENT ON SCHEMA ${quote(JOURNAL_SCHEMA)} IS '${COPY_MARK}'`)
}

/** Links from copied records to tables that stay, and how to tell which are broken. */
export const stayingLinks = ({
  plan,
  schema,
  sourceCatalog,
  targetCatalog,
  twins,
}: {
  plan: SqlPlan
  schema: string
  sourceCatalog: PgCatalog
  targetCatalog: PgCatalog
  twins: Map<string, string>
}): Link[] =>
  crossingLinks(plan, sourceCatalog.tables, targetCatalog.tables).toStaying.map(
    ({ key, matching, table }) => ({
      broken: brokenWhere({
        at: 't',
        key,
        matching,
        records: `${quote(schema)}.${quote(key.refTable)}`,
        twins: twins.get(key.refTable) ?? null,
      }),
      isRequired: isRequired(table, key),
      key,
      table: table.name,
    }),
  )

const addLinks = async (
  client: Client,
  schema: string,
  links: { key: PgTable['foreignKeys'][number]; table: string }[],
): Promise<void> => {
  for (const { key, table } of links) {
    await client.query(
      `ALTER TABLE ${quote(schema)}.${quote(table)} ADD CONSTRAINT ${quote(key.name)} ${key.definition}`,
    )
  }
}

/** Undoes the last swap. Like the swap, it runs in a transaction its caller commits. */
export const undo = async (client: Client): Promise<void> => {
  const record = await readSwap(client)
  if (!record) {
    throw new DbCopyError("There's nothing to put back.")
  }
  const { links, moved, saved, schema, stay, wasMarked } = record
  const at = (name: string) => `${quote(schema)}.${quote(name)}`
  const current = await tablesIn(client, schema)
  await client.query(`SET LOCAL search_path TO ${quote(schema)}`)
  for (const { key, table } of links) {
    await client.query(`ALTER TABLE ${at(table)} DROP CONSTRAINT IF EXISTS ${quote(key.name)}`)
  }
  // Kept records can have been linked to something the copy brought. This has to come while
  // both versions are here to compare.
  await clearBrokenLinks({
    client,
    links: links.map((link) => ({
      ...link,
      broken: brokenWhere({
        at: 't',
        key: link.key,
        matching: link.matching,
        records: moved.tables.includes(link.key.refTable)
          ? `${quote(OLD_SCHEMA)}.${quote(link.key.refTable)}`
          : null,
        twins: current.includes(link.key.refTable) ? at(link.key.refTable) : null,
      }),
    })),
    own: schema,
  })
  const gone = current.filter((name) => !stay.tables.includes(name))
  if (gone.length) {
    await client.query(`DROP TABLE ${gone.map(at).join(', ')}`)
  }
  for (const name of await unusedEnums(client, schema, stay.enums)) {
    await client.query(`DROP TYPE ${at(name)}`)
  }
  await move(client, moved, OLD_SCHEMA, schema)

  const back = await tablesIn(client, schema)
  for (const { at: place, columns, isRow, key, keys, primaryKey, table } of saved) {
    const from = `${quote(OLD_SCHEMA)}.${quote(place)}`
    if (isRow) {
      // Only if everything it links to is still there. Its own record may have been deleted.
      const present = keys.filter(({ refTable }) => back.includes(refTable))
      const isWhole = present.map(
        (link) =>
          `NOT (${brokenWhere({ at: 's', key: link, matching: 'id', records: at(link.refTable), twins: null })})`,
      )
      const names = columns.map(quote).join(', ')
      await client.query(
        `INSERT INTO ${at(table)} (${names}) OVERRIDING SYSTEM VALUE SELECT ${names} FROM ${from} s
         ${isWhole.length ? `WHERE ${isWhole.join(' AND ')}` : ''} ON CONFLICT DO NOTHING`,
      )
    } else if (primaryKey.length) {
      // Only this link, and only where nobody has set it since.
      await client.query(
        `UPDATE ${at(table)} t SET ${key.columns.map((column) => `${quote(column)} = s.${quote(column)}`).join(', ')}
         FROM ${from} s WHERE ${primaryKey.map((column) => `t.${quote(column)} = s.${quote(column)}`).join(' AND ')}
         AND ${key.columns.map((column) => `t.${quote(column)} IS NULL`).join(' AND ')}`,
      )
    }
  }
  await addLinks(
    client,
    schema,
    links.filter(({ key }) => back.includes(key.refTable)),
  )
  await dropPrevious(client)
  if (!wasMarked) {
    await client.query(`COMMENT ON SCHEMA ${quote(JOURNAL_SCHEMA)} IS NULL`)
  }
}
