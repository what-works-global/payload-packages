import type { Client as PgClient } from 'pg'

import * as streams from 'pg-copy-streams'

import type { Engine, OpenArgs, Session, Summary } from '../../engine.js'

import { loadDriver } from '../../driver.js'
import { sourceOf } from '../../engine.js'
import { DbCopyError } from '../../errors.js'
import { redact } from '../index.js'
import { wholeVersionsNote } from '../rules.js'
import { MIGRATIONS, quote } from '../sql/names.js'
import {
  brokenWhere,
  type Cleared,
  clearedLink,
  crossingLinks,
  explainKept,
  explainRequired,
  isRequired,
  linksBetween,
  type Matching,
  mergeCleared,
  planTables,
  requiredLinks,
  type SqlPlan,
} from '../sql/plan.js'
import {
  batch,
  changingTables,
  clearBrokenLinks,
  copyIdentities,
  copyRecords,
  createTables,
  finishTables,
  NEW_SCHEMA,
  sharedEnums,
} from './build.js'
import {
  addExtension,
  canRead,
  extensionSchema,
  extensionsUsed,
  inventoryOf,
  isSameDatabase,
  linkedFromElsewhere,
  type PgCatalog,
  type PgTable,
  readCatalog,
  seemsHosted,
  useSameFormats,
  viewsOver,
  withExtras,
  writePrivileges,
} from './catalog.js'
import { addedSince, dropPrevious, isMarked, readSwap, stayingLinks, swapIn, undo } from './swap.js'
import {
  complete,
  databaseName,
  describe,
  hasLocalAddress,
  hostsOf,
  matches,
  matchesPin,
  pointsAtSame,
  secretsIn,
  VARIABLES,
} from './uri.js'

/** Postgres's own message, with what to do about it where that isn't obvious. */
const explained = (error: unknown): unknown => {
  const { code, message } = error as { code?: string; message: string }
  if (code === '42501' && message.includes('row-level security')) {
    return new DbCopyError(
      `The login for the source isn't allowed to see every row: ${message}. Let it, with: ALTER ROLE <its name> BYPASSRLS`,
    )
  }
  if (code === '55P03') {
    return new DbCopyError(
      'Something else was using these tables, so after 30 seconds it gave up and nothing was changed. Try again.',
    )
  }
  return error
}

/** Any number will do, as long as every copy uses the same one. */
const LOCK = 727_230_671

/**
 * One snapshot for the whole copy, so every table is from the same moment, in a transaction
 * that isn't allowed to write.
 */
export const readOnly = async (client: PgClient): Promise<void> => {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await useSameFormats(client)
  // Otherwise a login that isn't allowed to see some rows would quietly copy none.
  await client.query('SET LOCAL row_security = off')
}

const open = async ({
  config,
  directory,
  patience = '30s',
  run,
}: {
  /** How long to wait for a table. Shorter in tests. */ patience?: string
} & OpenArgs): Promise<Session> => {
  const { Client } = loadDriver<typeof import('pg')>('pg', directory, [
    ['@payloadcms/db-postgres'],
    ['@payloadcms/db-vercel-postgres'],
  ])
  const schema = config.schema ?? 'public'
  let clients: PgClient[] = []
  const closeAll = async () => {
    const open = clients
    clients = []
    await Promise.allSettled(open.map((client) => client.end()))
  }
  const connect = async (uri: string, what: string): Promise<PgClient> => {
    const client = new Client({
      application_name: 'db-copy',
      connectionString: complete(uri),
      connectionTimeoutMillis: 15_000,
    })
    // A lost connection also fails whatever was using it, which is where it's reported.
    client.on('error', () => {})
    try {
      await client.connect()
      clients.push(client)
      return client
    } catch (error) {
      await closeAll()
      throw new DbCopyError(
        `Couldn't connect to ${what} (${describe(uri)}): ${redact((error as Error).message, [uri])}`,
      )
    }
  }
  // Undoing a copy has no source, and never asks for one.
  let source!: PgClient
  let target!: PgClient
  const connectAll = async () => {
    if (run.source) {
      source = await connect(run.source, `"${run.sourceName}"`)
      await readOnly(source)
    }
    target = await connect(run.target, `"${run.targetName}"`)
  }
  await connectAll()
  /** Everything that changes the target happens in one transaction. */
  let isChanging = false
  let hasLoaded = false
  /** Extensions the new tables need and the target doesn't have. */
  let extensions: { name: string; schema: string }[] = []
  /** Where the source's ids and dates were put, for tables that stay. */
  const twins = new Map<string, string>()

  const rollBack = async () => {
    if (isChanging) {
      isChanging = false
      // Postgres does it by itself if the connection has gone.
      await target.query('ROLLBACK').catch(() => {})
    }
  }
  const commit = async () => {
    await target.query('COMMIT')
    isChanging = false
  }
  const has = async (client: PgClient, table: string, where = 'true'): Promise<boolean> => {
    try {
      const { rows } = await client.query(
        `SELECT 1 FROM ${quote(schema)}.${quote(table)} WHERE ${where} LIMIT 1`,
      )
      return rows.length > 0
    } catch (error) {
      throw explained(error)
    }
  }

  let planned: { plan: SqlPlan; sourceCatalog: PgCatalog; targetCatalog: PgCatalog } | undefined
  const ready = () => {
    if (!planned) {
      throw new Error('plan() has to be called first')
    }
    return planned
  }

  type Found = { date: null | string; id: string }
  /** The records with these ids, and when each was made. */
  const recordsIn = async (
    client: PgClient,
    {
      catalog,
      column,
      ids,
      table,
      where,
    }: {
      catalog: PgCatalog
      column: string
      ids: string[]
      table: string
      where?: string
    },
  ): Promise<Map<string, null | string>> => {
    const dated = catalog.tables.get(table)?.columns.some(({ name }) => name === 'created_at')
    const { rows } = await client.query(
      `SELECT ${quote(column)}::text AS id, ${dated ? 'extract(epoch FROM created_at)::text' : 'NULL'} AS date
       FROM ${quote(schema)}.${quote(table)}
       WHERE ${quote(column)}::text = ANY($1)${where ? ` AND ${where}` : ''}`,
      [ids],
    )
    return new Map((rows as Found[]).map(({ id, date }) => [id, date]))
  }

  /** How many rows link to a record that won't be there, or will be a different one. */
  const countBroken = async ({
    client,
    key,
    matching,
    table,
    to,
    twin,
    where,
  }: {
    client: PgClient
    key: PgTable['foreignKeys'][number]
    matching: Matching
    table: string
    /** What the link will lead to. Undefined if there'll be nothing. */
    to?: { catalog: PgCatalog; client: PgClient; where?: string }
    /** The other database's version, if it may be read. */
    twin?: { catalog: PgCatalog; client: PgClient }
    where?: null | string
  }): Promise<number> => {
    const [column] = key.columns
    const { rows } = await client.query(
      `SELECT ${quote(column)}::text AS id, count(*)::int AS records FROM ${quote(schema)}.${quote(table)}
       WHERE ${quote(column)} IS NOT NULL${where ? ` AND ${where}` : ''} GROUP BY 1`,
    )
    const used = rows as { id: string; records: number }[]
    const total = (broken: typeof used) => broken.reduce((sum, row) => sum + row.records, 0)
    if (!used.length || !to || matching === 'never' || (matching === 'id and date' && !twin)) {
      return total(used)
    }
    const look = { column: key.refColumns[0], ids: used.map(({ id }) => id), table: key.refTable }
    const there = await recordsIn(to.client, { ...look, catalog: to.catalog, where: to.where })
    const twins =
      matching === 'id and date' && twin
        ? await recordsIn(twin.client, { ...look, catalog: twin.catalog })
        : undefined
    return total(
      used.filter(
        ({ id }) =>
          !there.has(id) || (twins && (!twins.get(id) || twins.get(id) !== there.get(id))),
      ),
    )
  }

  /** Links between what stays and what's replaced that will have to be cleared. */
  const findBrokenLinks = async (): Promise<{ cleared: Cleared[] } & Pick<Summary, 'links'>> => {
    const { plan, sourceCatalog, targetCatalog } = ready()
    const loads = new Map(plan.create.map(({ table, where }) => [table, where]))
    const atSource = { catalog: sourceCatalog, client: source }
    const atTarget = { catalog: targetCatalog, client: target }
    const { toReplaced, toStaying } = crossingLinks(
      plan,
      sourceCatalog.tables,
      targetCatalog.tables,
    )
    const links: Summary['links'] = []
    for (const { key, matching, table } of toReplaced) {
      const where = loads.get(key.refTable)
      const isLoaded = loads.has(key.refTable) && where !== null
      const records = await countBroken({
        client: target,
        key,
        matching,
        table: table.name,
        to: isLoaded ? { ...atSource, where } : undefined,
        twin: atTarget,
      })
      if (records && isRequired(table, key)) {
        throw new DbCopyError(explainKept({ from: table.name, records, to: key.refTable }))
      }
      if (records) {
        links.push({ from: table.name, records, to: key.refTable })
      }
    }
    const cleared: Cleared[] = []
    for (const { key, matching, table, where } of toStaying) {
      if (where === null) {
        continue
      }
      const records = await countBroken({
        client: source,
        key,
        matching,
        table: table.name,
        to: atTarget,
        twin: (await canRead(source, schema, key.refTable)) ? atSource : undefined,
        where,
      })
      if (records && isRequired(table, key)) {
        throw new DbCopyError(
          explainRequired([{ table: table.name, to: key.refTable }], 'which is different there'),
        )
      }
      if (records) {
        cleared.push(clearedLink(inventoryOf(sourceCatalog), table.name, key.refTable))
      }
    }
    return { cleared, links }
  }

  return {
    close: closeAll,
    discard: async () => {
      if (hasLoaded) {
        await rollBack()
      }
    },
    dropPrevious: () => dropPrevious(target),
    hasUnmarkedData: async () => {
      if (await isMarked(target)) {
        return false
      }
      for (const name of ready().targetCatalog.tables.keys()) {
        if (name !== MIGRATIONS && (await has(target, name))) {
          return true
        }
      }
      return false
    },
    hosts: [],
    isLocal: async () => hasLocalAddress(run.target) && !(await seemsHosted(target)),
    isSameAsSource: () => (run.source ? isSameDatabase(source, target) : Promise.resolve(false)),
    load: async (say) => {
      const { plan, sourceCatalog, targetCatalog } = ready()
      const created = new Set(plan.create.map(({ table }) => table))
      try {
        hasLoaded = true
        await target.query(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`)
        for (const extension of extensions) {
          await addExtension(target, extension)
        }
        await createTables({
          create: plan.create,
          schema,
          shared: sharedEnums(targetCatalog, plan.stay),
          source: sourceCatalog,
          target,
        })
        const loading = plan.create.filter(({ where }) => where !== null)
        say(`Loading ${loading.length} tables…`)
        let records = 0
        for (const { table, where } of loading) {
          records += await copyRecords({
            from: source,
            schema,
            streams,
            table: sourceCatalog.tables.get(table) as PgTable,
            to: target,
            where: where ?? undefined,
          })
        }
        say(`  ${records} rows`)
        await finishTables(plan.create, sourceCatalog, target)
        const tables = loading.map(({ table }) => table)
        twins.clear()
        const { toStaying } = crossingLinks(plan, sourceCatalog.tables, targetCatalog.tables)
        for (const { key, matching } of toStaying) {
          if (
            matching === 'id and date' &&
            !twins.has(key.refTable) &&
            (await canRead(source, schema, key.refTable))
          ) {
            const columns = toStaying
              .filter((link) => link.key.refTable === key.refTable)
              .flatMap((link) => link.key.refColumns)
            twins.set(
              key.refTable,
              await copyIdentities({
                name: `__ids_${twins.size}`,
                columns: [...new Set(columns)],
                from: source,
                schema,
                streams,
                table: sourceCatalog.tables.get(key.refTable) as PgTable,
                to: target,
              }),
            )
          }
        }
        await clearBrokenLinks({
          client: target,
          links: [
            ...linksBetween(sourceCatalog, tables, created).map(({ key, table }) => ({
              broken: brokenWhere({
                at: 't',
                key,
                matching: 'id',
                records: `${quote(NEW_SCHEMA)}.${quote(key.refTable)}`,
                twins: null,
              }),
              isRequired: isRequired(table, key),
              key,
              table: table.name,
            })),
            ...stayingLinks({ plan, schema, sourceCatalog, targetCatalog, twins }),
          ],
          own: NEW_SCHEMA,
        })
        await batch(
          target,
          linksBetween(sourceCatalog, [...created], created).map(
            ({ key, table }) =>
              `ALTER TABLE ${quote(table.name)} ADD CONSTRAINT ${quote(key.name)} ${key.definition}`,
          ),
        )
        // Waiting for the swap shouldn't hold anything on the source.
        await source.query('COMMIT')
      } catch (error) {
        throw explained(error)
      }
    },
    lock: async () => {
      // Held by the transaction, since a pooled connection can be someone else's after it.
      await target.query('BEGIN')
      isChanging = true
      await useSameFormats(target)
      // Rather than wait forever behind something in the app.
      await target.query(`SET LOCAL lock_timeout = '${patience}'`)
      const { rows } = await target.query('SELECT pg_try_advisory_xact_lock($1) AS got', [LOCK])
      if (!(rows[0] as { got: boolean }).got) {
        await rollBack()
        throw new DbCopyError('Another copy into this database is running.')
      }
      return rollBack
    },
    migrations: async () => {
      const { plan, sourceCatalog, targetCatalog } = ready()
      const kept = plan.stay.filter((name) => plan.summary.kept.includes(name))
      let hasKept = false
      for (const name of kept) {
        hasKept ||= await has(target, name)
      }
      if (!hasKept) {
        return undefined
      }
      const names = async (client: PgClient, catalog: PgCatalog): Promise<string[]> =>
        catalog.tables.has(MIGRATIONS)
          ? (
              await client.query(
                // `dev` is Payload's own note that it pushed the schema, not a migration.
                `SELECT DISTINCT name FROM ${quote(schema)}.${quote(MIGRATIONS)} WHERE name <> 'dev' ORDER BY 1`,
              )
            ).rows.map(({ name }: { name: string }) => name)
          : []
      return {
        source: await names(source, sourceCatalog),
        target: await names(target, targetCatalog),
      }
    },
    pause: closeAll,
    plan: async () => {
      const sourceCatalog = await readCatalog(source, schema)
      if (!sourceCatalog.tables.size) {
        throw new DbCopyError(
          `There are no tables in the "${schema}" schema of ${describe(sourceOf(run))} to copy.`,
        )
      }
      // Once the lock is held there's a transaction open already, and ending it would let go.
      if (!isChanging) {
        await target.query('BEGIN READ ONLY')
      }
      const targetCatalog = await readCatalog(target, schema)
      if (!isChanging) {
        await target.query('COMMIT')
      }

      const plan = await planTables({
        config,
        has: (table, where) => has(source, table, where),
        run,
        source: inventoryOf(sourceCatalog),
        target: inventoryOf(targetCatalog),
      })
      planned = { plan, sourceCatalog, targetCatalog }

      const problems: { table: string; to: string }[] = []
      for (const { key, table, where } of requiredLinks(plan, inventoryOf(sourceCatalog))) {
        const isSet = key.columns.map((column) => `${quote(column)} IS NOT NULL`).join(' AND ')
        if (await has(source, table, where ? `${isSet} AND ${where}` : isSet)) {
          problems.push({ table, to: key.refTable })
        }
      }
      if (problems.length) {
        throw new DbCopyError(explainRequired(problems))
      }
      const changing = [...changingTables(plan)].filter((name) => targetCatalog.tables.has(name))
      const [blocking] = await viewsOver(target, schema, changing)
      if (blocking) {
        throw new DbCopyError(
          `The view "${blocking.view}" in "${run.targetName}" shows "${blocking.table}", and would go on showing the old one. Drop the view first, then make it again afterwards.`,
        )
      }

      const [outside] = await linkedFromElsewhere(target, schema, changing)
      if (outside) {
        throw new DbCopyError(
          `"${outside.from}" links to "${outside.to}" from another schema, which a copy would break. Drop that link first.`,
        )
      }
      const tables = plan.create.map(({ table }) => table)
      extensions = []
      for (const extension of await extensionsUsed(source, schema, tables)) {
        const place = await extensionSchema(target, extension.name)
        if (!place) {
          extensions.push(extension)
        } else if (place !== extension.schema) {
          throw new DbCopyError(
            `"${run.targetName}" has the Postgres extension "${extension.name}" in the schema "${place}", but the source has it in "${extension.schema}", so the copied tables wouldn't find it. Move it with: ALTER EXTENSION ${quote(extension.name)} SET SCHEMA ${quote(extension.schema)}`,
          )
        }
      }
      for (const name of sharedEnums(targetCatalog, plan.stay)) {
        const labels = targetCatalog.enums.get(name) ?? []
        const isUsed = tables.some((table) =>
          sourceCatalog.tables.get(table)?.columns.some((column) => column.enum === name),
        )
        const extra = (sourceCatalog.enums.get(name) ?? []).filter((item) => !labels.includes(item))
        if (isUsed && extra.length) {
          throw new DbCopyError(
            `Something that's staying in "${run.targetName}" shares the options "${name}" with what's being copied, and the source has more of them (${extra.join(', ')}). Wait until both have run the same migrations.`,
          )
        }
      }
      const extras = [
        ...new Set([
          ...(await withExtras(source, schema, tables)),
          ...(await withExtras(target, schema, changing)),
        ]),
      ]
      const { cleared, links } = await findBrokenLinks()
      const whole: string[] = []
      for (const name of plan.wholeVersions) {
        if (await has(source, name)) {
          whole.push(name.replace(/^_(.*)_v$/, '$1'))
        }
      }
      return {
        ...plan.summary,
        cleared: mergeCleared(plan.summary.cleared, cleared),
        links,
        linksAreCleared: true,
        missingAre: 'removed until a migration adds them',
        notes: [
          ...(plan.summary.notes ?? []),
          ...wholeVersionsNote(whole),
          ...(extensions.length
            ? [`Adds Postgres extensions: ${extensions.map(({ name }) => name).join(', ')}`]
            : []),
          ...(extras.length
            ? [
                `Triggers and access policies aren't copied or kept. These have some: ${extras.join(', ')}`,
              ]
            : []),
        ],
      }
    },
    prepare: () => {},
    previous: async () => {
      const record = await readSwap(target)
      return (
        record && {
          added: await addedSince(target, record),
          at: new Date(record.at),
          names: record.moved.tables,
          state: 'done',
        }
      )
    },
    resume: connectAll,
    stop: () => {
      for (const client of clients) {
        ;(
          client as unknown as { connection: { stream: { destroy: () => void } } }
        ).connection.stream.destroy()
      }
    },
    swap: async () => {
      const { plan, sourceCatalog, targetCatalog } = ready()
      try {
        await swapIn({ client: target, plan, schema, sourceCatalog, targetCatalog, twins })
        await commit()
      } catch (error) {
        await rollBack()
        throw explained(error)
      }
    },
    undo: async () => {
      try {
        await undo(target)
        await commit()
      } catch (error) {
        await rollBack()
        throw explained(error)
      }
    },
    writePrivileges: () => (run.source ? writePrivileges(source, schema) : Promise.resolve([])),
  }
}

export const postgres: { open: typeof open } & Engine = {
  name: 'Postgres',
  databaseName,
  describe,
  hasLocalAddress,
  hostsOf,
  isAddress: matches,
  matches,
  matchesPin,
  mistakenHint:
    "If it isn't, the source is probably a read replica of the same server. Use the main server's address for it instead, with a login that can only read.",
  open,
  pointsAtSame,
  secrets: secretsIn,
  variables: VARIABLES,
}
