import type { Db, MongoClient as MongoClientType } from 'mongodb'

import type { Engine, OpenArgs, Session } from '../../engine.js'
import type { CopyPlan, Inventory } from './plan.js'

import { loadDriver } from '../../driver.js'
import { sourceOf } from '../../engine.js'
import { DbCopyError } from '../../errors.js'
import { redact } from '../index.js'
import { wholeVersionsNote } from '../rules.js'
import {
  findBrokenLinks,
  hasKeptRecords,
  inspect,
  isSameDatabase,
  migrationNames,
  reportedHosts,
  writePrivileges,
} from './inspect.js'
import {
  dropLoaded,
  dropPrevious,
  isMarked,
  type Lock,
  lock,
  readSwap,
  swap,
  undo,
} from './journal.js'
import { isWithoutLatest, loadAll } from './load.js'
import { isOwn } from './names.js'
import { buildPlan, replaced } from './plan.js'
import { findTools, Loader, prepareTools, type Tools } from './tools.js'
import {
  databaseName,
  describe,
  hasLocalAddress,
  hostsOf,
  isOnThisComputer,
  matchesPin,
  pointsAtSame,
  secretsIn,
  withAuthSource,
} from './uri.js'

const isVersions = (name: string): boolean => /^_.*_versions$/.test(name)

const hasRecords = async (db: Db, inventory: Inventory): Promise<boolean> => {
  for (const [name, { type }] of inventory.collections) {
    if (type === 'collection' && !isOwn(name) && (await db.collection(name).findOne({}))) {
      return true
    }
  }
  return false
}

const open = async (
  { config, directory, docker, run }: OpenArgs,
  /** Replaced in tests. */
  given?: Tools,
): Promise<Session> => {
  const { MongoClient } = loadDriver<typeof import('mongodb')>('mongodb', directory, [
    ['@payloadcms/db-mongodb', 'mongoose'],
    ['mongoose'],
  ])
  const clients: MongoClientType[] = []
  const authSources = new Map<string, string | undefined>()
  const closeAll = async () => {
    await Promise.all(clients.map((client) => client.close()))
  }
  const connect = async (uri: string, what: string): Promise<Db> => {
    try {
      const client = await new MongoClient(uri, {
        appName: 'db-copy',
        serverSelectionTimeoutMS: 15_000,
      }).connect()
      clients.push(client)
      authSources.set(uri, client.options.credentials?.source)
      return client.db(databaseName(uri))
    } catch (error) {
      await closeAll()
      throw new DbCopyError(
        `Couldn't connect to ${what} (${describe(uri)}): ${redact((error as Error).message, [uri])}`,
      )
    }
  }
  // Undoing a copy has no source, and never asks for one.
  const source = (run.source ? await connect(run.source, `"${run.sourceName}"`) : undefined) as Db
  const target = await connect(run.target, `"${run.targetName}"`)

  let planned:
    | { plan: CopyPlan; sourceInventory: Inventory; targetInventory: Inventory }
    | undefined
  const ready = () => {
    if (!planned) {
      throw new Error('plan() has to be called first')
    }
    return { source, target, ...planned }
  }
  let tools = given
  const findOnce = () => (tools ??= findTools({ docker, image: config.dockerImage }))
  let loader: Loader | undefined
  let held: Lock | undefined

  return {
    close: closeAll,
    discard: async () => {
      await held?.assertHeld()
      await dropLoaded(target)
    },
    dropPrevious: () => dropPrevious(target),
    hasUnmarkedData: async () =>
      !(await isMarked(target)) && (await hasRecords(target, ready().targetInventory)),
    hosts: run.source ? await reportedHosts(source) : [],
    isLocal: async () => isOnThisComputer(run.target, await reportedHosts(target)),
    isSameAsSource: () => (run.source ? isSameDatabase(source, target) : Promise.resolve(false)),
    load: async (say) => {
      const [source, target] = [sourceOf(run), run.target].map((uri) =>
        withAuthSource(uri, authSources.get(uri)),
      )
      loader = new Loader({ source, target, tools: findOnce() })
      try {
        await loader.open()
        await loadAll({ loader, say, ...ready() })
      } finally {
        await loader.close()
      }
    },
    lock: async () => {
      held = await lock(target)
      return held.release
    },
    migrations: async () => {
      const { plan, sourceInventory, targetInventory } = ready()
      return (await hasKeptRecords(target, plan))
        ? {
            source: await migrationNames(source, sourceInventory),
            target: await migrationNames(target, targetInventory),
          }
        : undefined
    },
    // Nothing is held open on either database between one read and the next.
    pause: () => Promise.resolve(),
    plan: async () => {
      const sourceInventory = await inspect(source)
      const targetInventory = await inspect(target)
      if (![...sourceInventory.collections.keys()].some((name) => !isOwn(name))) {
        throw new DbCopyError(`There's nothing in ${describe(sourceOf(run))} to copy.`)
      }
      const plan = buildPlan({
        collections: run.collections,
        globals: run.globals,
        names: config.names,
        source: sourceInventory,
        target: targetInventory,
        versions: config.versions,
      })
      planned = { plan, sourceInventory, targetInventory }
      const records = (names: string[]) => names.filter((name) => !isVersions(name))
      const whole: string[] = []
      for (const item of plan.copy) {
        if (
          (await isWithoutLatest(source, item)) &&
          (await source.collection(item.name).findOne({}, { projection: { _id: 1 } }))
        ) {
          whole.push(item.name.replace(/^_(.*)_versions$/, '$1'))
        }
      }
      return {
        copied: records(plan.copy.map(({ name }) => name)),
        emptied: records(plan.empty),
        kept: [...records(plan.kept), ...plan.keptGlobals.map((slug) => `${slug} (global)`)],
        leftAlone: [...new Set([...plan.leftAlone.source, ...plan.leftAlone.target])],
        links: await findBrokenLinks(ready()),
        missing: plan.missing,
        missingAre: 'left as they are',
        notes: [...plan.notes, ...wholeVersionsNote(whole)],
        versions: plan.copy.some(({ name }) => isVersions(name)) && (config.versions ?? 'latest'),
      }
    },
    prepare: (say) => prepareTools(findOnce(), say),
    previous: async () => {
      const record = await readSwap(target)
      return record && { at: record.at, names: record.names, state: record.state }
    },
    resume: () => Promise.resolve(),
    stop: () => void loader?.close(),
    swap: (label) => {
      if (!held) {
        throw new Error('lock() has to be called first')
      }
      return swap(target, replaced(ready().plan), label, held)
    },
    get tools() {
      return findOnce().description
    },
    undo: async () => {
      await undo(target)
    },
    writePrivileges: () => (run.source ? writePrivileges(source) : Promise.resolve([])),
  }
}

const matches = (uri: string): boolean => /^mongodb(?:\+srv)?:\/\//i.test(uri.trim())

export const mongo: { open: typeof open } & Engine = {
  name: 'MongoDB',
  databaseName,
  describe,
  hasLocalAddress,
  hostsOf,
  isAddress: matches,
  matches,
  matchesPin,
  mistakenHint: 'If it was restored from a snapshot of that database, empty it first.',
  open,
  pointsAtSame,
  secrets: secretsIn,
  variables: [],
}
