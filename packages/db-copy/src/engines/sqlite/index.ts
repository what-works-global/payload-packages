import type { Client, Transaction } from '@libsql/client'

import fs from 'node:fs'

import type { Engine, OpenArgs, Session, Summary } from '../../engine.js'
import type { LiteCatalog, LiteTable, Reader } from './catalog.js'

import { loadDriver } from '../../driver.js'
import { sourceOf } from '../../engine.js'
import { DbCopyError } from '../../errors.js'
import { redact } from '../index.js'
import { wholeVersionsNote } from '../rules.js'
import { MIGRATIONS, quote } from '../sql/names.js'
import {
  type Cleared,
  clearedLink,
  crossingLinks,
  explainKept,
  explainRequired,
  isRequired,
  type Matching,
  mergeCleared,
  planTables,
  requiredLinks,
  type SqlPlan,
} from '../sql/plan.js'
import { fingerprint, NEW, readCatalog, rowsOf } from './catalog.js'
import { clearBrokenLinks, copyIdentities, copyRows } from './load.js'
import {
  addedSince,
  dropLoaded,
  dropPrevious,
  isMarked,
  type Lock,
  lock,
  readSwap,
  swapIn,
  undo,
} from './swap.js'
import {
  databaseName,
  describe,
  hasLocalAddress,
  hostsOf,
  isAddress,
  isFile,
  isSameFile,
  matches,
  pathOf,
  pointsAtSame,
  secretsIn,
  writePrivileges,
} from './uri.js'

/** Waits for someone else's save to finish, where the default is to give up at once. */
const BE_PATIENT = 'PRAGMA busy_timeout = 10000'

/**
 * A view of a file that can't write to it, as it is at one moment. While it's open the
 * site's own saves have to wait, so it's only open while something is being read.
 */
export const openFileToRead = async (client: Client): Promise<Transaction> => {
  await client.execute(BE_PATIENT)
  await client.execute('PRAGMA query_only = ON')
  return client.transaction('read')
}

const open = async ({ config, directory, run }: OpenArgs): Promise<Session> => {
  const { createClient } = loadDriver<typeof import('@libsql/client')>(
    '@libsql/client',
    directory,
    [['@payloadcms/db-sqlite']],
  )
  let clients: Client[] = []
  let transactions: Transaction[] = []
  const letGo = () => {
    transactions.forEach((transaction) => transaction.close())
    transactions = []
  }
  const closeAll = () => {
    letGo()
    clients.forEach((client) => client.close())
    clients = []
    return Promise.resolve()
  }
  const connect = async (uri: string, what: string, inMemory = false): Promise<Client> => {
    try {
      // Big numbers lose digits as ordinary JavaScript ones.
      const client = createClient({
        intMode: 'bigint',
        url: inMemory ? ':memory:' : isFile(uri) ? `file:${pathOf(uri)}` : uri,
      })
      clients.push(client)
      await client.execute('SELECT 1')
      return client
    } catch (error) {
      await closeAll()
      throw new DbCopyError(
        `Couldn't connect to ${what} (${describe(uri)}): ${redact((error as Error).message, [uri])}`,
      )
    }
  }
  /** A connection that can't write. A file also gets one snapshot for the whole copy. */
  const connectToRead = async (uri: string, what: string): Promise<Reader> => {
    if (isFile(uri) && !fs.existsSync(pathOf(uri))) {
      await closeAll()
      throw new DbCopyError(`There's no database for ${what} at ${pathOf(uri)}.`)
    }
    const client = await connect(uri, what)
    if (!isFile(uri)) {
      return client
    }
    const transaction = await openFileToRead(client)
    transactions.push(transaction)
    return transaction
  }
  const isLocalFile = isFile(run.target)
  // Undoing a copy has no source, and never asks for one.
  let source!: Reader
  let target!: Client
  const connectAll = async ({ create }: { create: boolean }) => {
    if (run.source) {
      source = await connectToRead(run.source, `"${run.sourceName}"`)
    }
    // Opening a file that isn't there would create it, and nobody has agreed to that yet.
    const isMissing = isLocalFile && !fs.existsSync(pathOf(run.target))
    target = await connect(run.target, `"${run.targetName}"`, isMissing && !create)
    if (isLocalFile) {
      await target.execute(BE_PATIENT)
    }
  }
  await connectAll({ create: false })
  let held: Lock | undefined
  /** Where the source's ids and dates were put, for tables that stay. */
  const twins = new Map<string, string>()

  let isStopped = false
  let planned: { plan: SqlPlan; sourceCatalog: LiteCatalog; targetCatalog: LiteCatalog } | undefined
  const ready = () => {
    if (!planned) {
      throw new Error('plan() has to be called first')
    }
    return planned
  }
  const has = async (reader: Reader, table: string, where = '1'): Promise<boolean> =>
    (await rowsOf(reader, `SELECT 1 FROM ${quote(table)} WHERE ${where} LIMIT 1`)).length > 0

  /** The records in a table, and when each was made. */
  const recordsIn = async (
    reader: Reader,
    {
      catalog,
      column,
      table,
      where,
    }: {
      catalog: LiteCatalog
      column: string
      table: string
      where?: null | string
    },
  ): Promise<Map<string, null | string>> => {
    const dated = catalog.get(table)?.columns.some(({ name }) => name === 'created_at')
    const rows = await rowsOf(
      reader,
      `SELECT CAST(${quote(column)} AS TEXT) AS id, ${dated ? 'created_at' : 'NULL'} AS date
       FROM ${quote(table)}${where ? ` WHERE ${where}` : ''}`,
    )
    return new Map(
      rows.map(({ id, date }) => [String(id), date === null ? null : String(date as string)]),
    )
  }

  /** How many rows link to a record that won't be there, or will be a different one. */
  const countBroken = async ({
    key,
    matching,
    reader,
    table,
    to,
    twin,
    where,
  }: {
    key: LiteTable['foreignKeys'][number]
    matching: Matching
    reader: Reader
    table: string
    /** What the link will lead to. Undefined if there'll be nothing. */
    to?: { catalog: LiteCatalog; reader: Reader; where?: null | string }
    twin: { catalog: LiteCatalog; reader: Reader }
    where?: null | string
  }): Promise<number> => {
    const column = quote(key.columns[0])
    const used = await rowsOf(
      reader,
      `SELECT CAST(${column} AS TEXT) AS id, count(*) AS records FROM ${quote(table)}
       WHERE ${column} IS NOT NULL${where ? ` AND ${where}` : ''} GROUP BY 1`,
    )
    const total = (broken: typeof used) =>
      broken.reduce((sum, { records }) => sum + Number(records), 0)
    if (!used.length || !to || matching === 'never') {
      return total(used)
    }
    const look = { column: key.refColumns[0], table: key.refTable }
    const there = await recordsIn(to.reader, { ...look, catalog: to.catalog, where: to.where })
    const others =
      matching === 'id and date'
        ? await recordsIn(twin.reader, { ...look, catalog: twin.catalog })
        : undefined
    return total(
      used.filter(({ id }) => {
        const date = there.get(String(id))
        return date === undefined || (others && (!date || others.get(String(id)) !== date))
      }),
    )
  }

  /** Links between what stays and what's replaced that will have to be cleared. */
  const findBrokenLinks = async (): Promise<{ cleared: Cleared[] } & Pick<Summary, 'links'>> => {
    const { plan, sourceCatalog, targetCatalog } = ready()
    const loads = new Map(plan.create.map(({ table, where }) => [table, where]))
    const atSource = { catalog: sourceCatalog, reader: source }
    const atTarget = { catalog: targetCatalog, reader: target }
    const { toReplaced, toStaying } = crossingLinks(plan, sourceCatalog, targetCatalog)
    const links: Summary['links'] = []
    for (const { key, matching, table } of toReplaced) {
      const where = loads.get(key.refTable)
      const isLoaded = loads.has(key.refTable) && where !== null
      const records = await countBroken({
        key,
        matching,
        reader: target,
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
        key,
        matching,
        reader: source,
        table: table.name,
        to: atTarget,
        twin: atSource,
        where,
      })
      if (records && isRequired(table, key)) {
        throw new DbCopyError(
          explainRequired([{ table: table.name, to: key.refTable }], 'which is different there'),
        )
      }
      if (records) {
        cleared.push(clearedLink(sourceCatalog, table.name, key.refTable))
      }
    }
    return { cleared, links }
  }

  const triggerNotes = async (plan: SqlPlan, ...catalogs: LiteCatalog[]): Promise<string[]> => {
    const changing = new Set([...plan.create.map(({ table }) => table), ...plan.remove])
    const found = new Set<string>()
    for (const [index, reader] of [source, target].entries()) {
      for (const { tbl_name: table } of await rowsOf(
        reader,
        `SELECT tbl_name FROM sqlite_master WHERE type = 'trigger'`,
      )) {
        if (changing.has(String(table)) && catalogs[index].has(String(table))) {
          found.add(String(table))
        }
      }
    }
    return found.size
      ? [`Triggers aren't copied or kept. These tables have some: ${[...found].sort().join(', ')}`]
      : []
  }

  return {
    close: closeAll,
    discard: async () => {
      await held?.assertHeld()
      await dropLoaded(target)
    },
    dropPrevious: () => dropPrevious(target),
    hasUnmarkedData: async () => {
      if (await isMarked(target)) {
        return false
      }
      for (const name of ready().targetCatalog.keys()) {
        if (name !== MIGRATIONS && (await has(target, name))) {
          return true
        }
      }
      return false
    },
    hosts: [],
    isLocal: () => Promise.resolve(hasLocalAddress(run.target)),
    isSameAsSource: async () => {
      if (!run.source) {
        return false
      }
      return isFile(run.source) && isLocalFile
        ? isSameFile(run.target, run.source)
        : (await fingerprint(source)) === (await fingerprint(target))
    },
    load: async (say) => {
      const { plan, sourceCatalog, targetCatalog } = ready()
      const assertRunning = () => {
        if (isStopped) {
          throw new DbCopyError('Stopped. Nothing was changed.')
        }
      }
      const loading = plan.create.filter(({ where }) => where !== null)
      say(`Loading ${loading.length} tables…`)
      let records = 0
      for (const { table, where } of loading) {
        records += await copyRows({
          assertRunning,
          from: source,
          table: sourceCatalog.get(table) as LiteTable,
          to: target,
          where: where ?? undefined,
        })
      }
      say(`  ${records} rows`)
      for (const { table, where } of loading) {
        const isExpected = await has(source, table, where ?? undefined)
        if (isExpected && !(await has(target, `${NEW}${table}`))) {
          throw new DbCopyError(`"${table}" arrived empty, so nothing was changed.`)
        }
      }
      twins.clear()
      const { toStaying } = crossingLinks(plan, sourceCatalog, targetCatalog)
      for (const { key, matching } of toStaying) {
        if (matching === 'id and date' && !twins.has(key.refTable)) {
          const name = `${NEW}_ids_${twins.size}`
          await copyIdentities({
            name,
            assertRunning,
            columns: toStaying
              .filter((link) => link.key.refTable === key.refTable)
              .flatMap((link) => link.key.refColumns),
            from: source,
            table: sourceCatalog.get(key.refTable) as LiteTable,
            to: target,
          })
          twins.set(key.refTable, name)
        }
      }
      // Nothing more is read, so the live site doesn't have to wait any longer.
      letGo()
      await clearBrokenLinks(target, {
        plan,
        source: sourceCatalog,
        target: targetCatalog,
        twins,
      })
      assertRunning()
    },
    lock: async () => {
      held = await lock(target)
      return held.release
    },
    migrations: async () => {
      const { plan, sourceCatalog, targetCatalog } = ready()
      let hasKept = false
      for (const name of plan.summary.kept) {
        hasKept ||= await has(target, name)
      }
      if (!hasKept) {
        return undefined
      }
      const names = async (reader: Reader, catalog: LiteCatalog): Promise<string[]> =>
        catalog.has(MIGRATIONS)
          ? (
              await rowsOf(
                reader,
                // `dev` is Payload's own note that it pushed the schema, not a migration.
                `SELECT DISTINCT name FROM ${quote(MIGRATIONS)} WHERE name <> 'dev' ORDER BY 1`,
              )
            ).map(({ name }) => String(name))
          : []
      return {
        source: await names(source, sourceCatalog),
        target: await names(target, targetCatalog),
      }
    },
    pause: closeAll,
    plan: async () => {
      const sourceCatalog = await readCatalog(source)
      if (!sourceCatalog.size) {
        throw new DbCopyError(`There are no tables in ${describe(sourceOf(run))} to copy.`)
      }
      const targetCatalog = await readCatalog(target)
      const plan = await planTables({
        config,
        has: (table, where) => has(source, table, where),
        run,
        source: sourceCatalog,
        target: targetCatalog,
      })
      planned = { plan, sourceCatalog, targetCatalog }
      const unusual = plan.create.find(({ table }) =>
        /^CREATE VIRTUAL|\bWITHOUT\s+ROWID\b[^)]*$/i.test(sourceCatalog.get(table)?.sql ?? ''),
      )
      if (unusual) {
        throw new DbCopyError(
          `"${unusual.table}" is a kind of table that can't be copied. Leave it out of \`tables\`.`,
        )
      }

      const problems: { table: string; to: string }[] = []
      for (const { key, table, where } of requiredLinks(plan, sourceCatalog)) {
        const isSet = key.columns.map((column) => `${quote(column)} IS NOT NULL`).join(' AND ')
        if (await has(source, table, where ? `${isSet} AND ${where}` : isSet)) {
          problems.push({ table, to: key.refTable })
        }
      }
      if (problems.length) {
        throw new DbCopyError(explainRequired(problems))
      }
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
          ...(await triggerNotes(plan, sourceCatalog, targetCatalog)),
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
          names: record.moved.map(({ name }) => name),
          state: 'done',
        }
      )
    },
    resume: () => connectAll({ create: true }),
    stop: () => {
      isStopped = true
    },
    swap: () => {
      if (!held) {
        throw new Error('lock() has to be called first')
      }
      const { plan, sourceCatalog, targetCatalog } = ready()
      return swapIn({
        client: target,
        guard: held.guard,
        plan,
        source: sourceCatalog,
        target: targetCatalog,
        twins,
      })
    },
    undo: () => undo(target),
    writePrivileges: () => Promise.resolve(run.source ? writePrivileges(run.source) : []),
  }
}

export const sqlite: Engine = {
  name: 'SQLite',
  databaseName,
  describe,
  hasLocalAddress,
  hostsOf,
  isAddress,
  matches,
  matchesPin: pointsAtSame,
  mistakenHint:
    "If it's a clone of that database, it can't be told apart yet. Delete its tables first, or start with an empty database.",
  open,
  pointsAtSame,
  secrets: secretsIn,
  variables: [],
}
