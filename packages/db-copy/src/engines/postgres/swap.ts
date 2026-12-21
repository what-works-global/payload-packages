import type { Client } from 'pg'

import type { PgCatalog, PgTable } from './catalog.js'

import { DbCopyError } from '../../errors.js'
import { quote } from '../sql/names.js'
import { brokenWhere, crossingLinks, isRequired, type Matching, type SqlPlan } from '../sql/plan.js'
import {
  batch,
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
  await batch(client, [
    ...tables.map((name) => `ALTER TABLE ${quote(from)}.${quote(name)} SET SCHEMA ${quote(to)}`),
    ...enums.map((name) => `ALTER TYPE ${quote(from)}.${quote(name)} SET SCHEMA ${quote(to)}`),
  ])
}

type Grant = { canShare: boolean; column: null | string; what: string; who: string }

const GRANT = `CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS who,
  a.privilege_type AS what, a.is_grantable AS "canShare"`

/** Who can use each table or counter named, apart from its owner, in one request. */
const grantsOn = async (client: Client, names: string[]): Promise<Map<string, Grant[]>> => {
  const found = new Map(names.map((name): [string, Grant[]] => [name, []]))
  if (!names.length) {
    return found
  }
  const { rows } = await client.query(
    `SELECT r.name AS item, ${GRANT}, NULL AS column
       FROM unnest($1::text[]) r(name) JOIN pg_class c ON c.oid = r.name::regclass, aclexplode(c.relacl) a
       WHERE a.grantee <> c.relowner
     UNION ALL
     SELECT r.name, ${GRANT}, quote_ident(t.attname)
       FROM unnest($1::text[]) r(name) JOIN pg_class c ON c.oid = r.name::regclass
       JOIN pg_attribute t ON t.attrelid = c.oid AND NOT t.attisdropped, aclexplode(t.attacl) a
       WHERE a.grantee <> c.relowner`,
    [[...found.keys()]],
  )
  for (const { item, ...grant } of rows as ({ item: string } & Grant)[]) {
    found.get(item)?.push(grant)
  }
  return found
}

/** Who new tables and counters in a schema are shared with, for ones that replace nothing. */
const defaultGrants = async (
  client: Client,
  schema: string,
): Promise<Record<'SEQUENCE' | 'TABLE', Grant[]>> => {
  const { rows } = await client.query(
    `SELECT d.defaclobjtype AS kind, ${GRANT}, NULL AS column FROM pg_default_acl d, aclexplode(d.defaclacl) a
     WHERE d.defaclnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
       AND d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
       AND d.defaclobjtype IN ('r', 'S') AND a.grantee <> d.defaclrole`,
    [schema],
  )
  const of = (kind: string) =>
    (rows as ({ kind: string } & Grant)[])
      .filter((row) => row.kind === kind)
      .map(({ kind: _, ...grant }) => grant)
  return { SEQUENCE: of('S'), TABLE: of('r') }
}

/** The statements that give something exactly these permissions, and no others. */
const share = (
  kind: 'SEQUENCE' | 'TABLE',
  name: string,
  current: Grant[],
  grants: Grant[],
): string[] => [
  // A new one can come with default permissions that someone had taken away.
  ...[...new Set(current.map((grant) => grant.who))].map(
    (who) => `REVOKE ALL ON ${kind} ${name} FROM ${who}`,
  ),
  ...grants.map(
    ({ canShare, column, what, who }) =>
      `GRANT ${what}${column ? ` (${column})` : ''} ON ${kind} ${name} TO ${who}${canShare ? ' WITH GRANT OPTION' : ''}`,
  ),
]

/** The counter behind each column's automatic number, for each table named. */
const countersOf = async (
  client: Client,
  tables: string[],
): Promise<Map<string, Map<string, string>>> => {
  const found = new Map(tables.map((name): [string, Map<string, string>] => [name, new Map()]))
  if (!tables.length) {
    return found
  }
  const { rows } = await client.query(
    `SELECT r.name AS item, a.attname AS column, pg_get_serial_sequence(r.name, a.attname) AS counter
     FROM unnest($1::text[]) r(name)
     JOIN pg_attribute a ON a.attrelid = r.name::regclass AND a.attnum > 0 AND NOT a.attisdropped
     WHERE pg_get_serial_sequence(r.name, a.attname) IS NOT NULL`,
    [tables],
  )
  for (const { column, counter, item } of rows as {
    column: string
    counter: string
    item: string
  }[]) {
    found.get(item)?.set(column, counter)
  }
  return found
}

/**
 * Gives new tables and their counters the owner and permissions of the ones they replace, or
 * the schema's usual ones if they replace nothing. Without the counters' an app that doesn't
 * own its tables could change records but not add any. Everything is read in a few requests
 * and changed in one, because a site can have thousands of these.
 */
const keepPermissions = async (
  client: Client,
  schema: string,
  tables: { replaces: boolean; table: PgTable }[],
): Promise<void> => {
  const now = (name: string) => `${quote(schema)}.${quote(name)}`
  const before = (name: string) => `${quote(OLD_SCHEMA)}.${quote(name)}`
  const replacing = tables.filter(({ replaces }) => replaces).map(({ table }) => table.name)
  const counters = await countersOf(client, [
    ...tables.map(({ table }) => now(table.name)),
    ...replacing.map(before),
  ])
  const counterOf = (table: string, column: string) => counters.get(table)?.get(column) ?? null
  const pairs = tables.flatMap(({ replaces, table }) =>
    table.columns.flatMap(({ name: column }) => {
      const counter = counterOf(now(table.name), column)
      return counter
        ? [{ counter, old: replaces ? counterOf(before(table.name), column) : null }]
        : []
    }),
  )
  const grants = await grantsOn(client, [
    ...tables.map(({ table }) => now(table.name)),
    ...replacing.map(before),
    ...pairs.flatMap(({ counter, old }) => (old ? [counter, old] : [counter])),
  ])
  const usual = await defaultGrants(client, schema)
  const grantsOf = (name: string) => grants.get(name) ?? []
  const { rows: owners } = await client.query(
    `SELECT p.now, pg_get_userbyid(o.relowner) AS owner, o.relowner <> n.relowner AS "isOther",
       o.relrowsecurity AND NOT n.relrowsecurity AS "needsSecurity"
     FROM unnest($1::text[], $2::text[]) p(now, before)
     JOIN pg_class o ON o.oid = p.before::regclass JOIN pg_class n ON n.oid = p.now::regclass`,
    [replacing.map(now), replacing.map(before)],
  )
  const ownerOf = new Map(
    (owners as { isOther: boolean; needsSecurity: boolean; now: string; owner: string }[]).map(
      (row) => [row.now, row],
    ),
  )

  await batch(
    client,
    tables.flatMap(({ replaces, table }) => {
      const name = now(table.name)
      const counted = table.columns.flatMap(({ name: column }) => {
        const counter = counterOf(name, column)
        if (!counter) {
          return []
        }
        const old = replaces ? counterOf(before(table.name), column) : null
        return share('SEQUENCE', counter, grantsOf(counter), old ? grantsOf(old) : usual.SEQUENCE)
      })
      const owner = ownerOf.get(name)
      return [
        ...share(
          'TABLE',
          name,
          grantsOf(name),
          replaces ? grantsOf(before(table.name)) : usual.TABLE,
        ),
        ...counted,
        ...(owner?.needsSecurity ? [`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`] : []),
        // Its counters go with it.
        ...(owner?.isOther ? [`ALTER TABLE ${name} OWNER TO ${quote(owner.owner)}`] : []),
      ]
    }),
  )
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
  await batch(
    client,
    links.map(
      ({ key, table }) =>
        `ALTER TABLE ${quote(schema)}.${quote(table)} DROP CONSTRAINT ${quote(key.name)}`,
    ),
  )
  await move(client, moved, schema, OLD_SCHEMA)
  await move(client, created, NEW_SCHEMA, schema)
  await keepPermissions(
    client,
    schema,
    tables.map((name) => ({
      replaces: movedTables.includes(name),
      table: sourceCatalog.tables.get(name) as PgTable,
    })),
  )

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
  await batch(
    client,
    links.map(
      ({ key, table }) =>
        `ALTER TABLE ${quote(schema)}.${quote(table)} ADD CONSTRAINT ${quote(key.name)} ${key.definition}`,
    ),
  )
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
  await batch(
    client,
    links.map(
      ({ key, table }) => `ALTER TABLE ${at(table)} DROP CONSTRAINT IF EXISTS ${quote(key.name)}`,
    ),
  )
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
  await batch(
    client,
    (await unusedEnums(client, schema, stay.enums)).map((name) => `DROP TYPE ${at(name)}`),
  )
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
