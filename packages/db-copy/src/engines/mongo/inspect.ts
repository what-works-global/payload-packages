import type { Db, Document } from 'mongodb'

import type { CopyPlan, Inventory } from './plan.js'

import { DbCopyError } from '../../errors.js'
import { GLOBALS, isOwn, MIGRATIONS } from './names.js'

export const inspect = async (db: Db): Promise<Inventory> => {
  const collections: Inventory['collections'] = new Map()
  for (const info of await db.listCollections().toArray()) {
    const { name, type, options } = info as { name: string; type?: string } & Document
    collections.set(name, { type: type ?? 'collection', capped: Boolean(options?.capped) })
  }
  const globals = collections.has(GLOBALS)
    ? ((await db.collection(GLOBALS).distinct('globalType')) as string[])
    : []
  return { collections, globals }
}

const collectionIds = async (db: Db): Promise<string[]> => {
  const infos = (await db.listCollections({ type: 'collection' }).toArray()) as Document[]
  return infos
    .filter(({ name }) => !isOwn(name as string))
    .map(({ name, info }) => {
      const id = (info as Document | undefined)?.uuid as { toString: () => string } | undefined
      if (!id) {
        throw new DbCopyError(
          `Can't tell which database this is, because "${name}" has no ID. The login may not be allowed to list collections.`,
        )
      }
      return id.toString()
    })
}

/**
 * Whether two connections reach the same database, however each was addressed. MongoDB
 * gives a collection an ID when it's created, and a copy gets new ones.
 */
export const isSameDatabase = async (one: Db, other: Db): Promise<boolean> => {
  const ids = new Set(await collectionIds(one))
  return (await collectionIds(other)).some((id) => ids.has(id))
}

/**
 * Everything MongoDB's `read`, `readAnyDatabase` and `clusterMonitor` roles allow. Anything
 * else counts as writing, including whatever a later version adds.
 */
const READ_ACTIONS = new Set([
  'allCollectionStats',
  'changeStream',
  'checkMetadataConsistency',
  'collStats',
  'connPoolStats',
  'dbHash',
  'dbStats',
  'find',
  'getCmdLineOpts',
  'getDatabaseVersion',
  'getDefaultRWConcern',
  'getLog',
  'getParameter',
  'getShardMap',
  'getShardVersion',
  'hostInfo',
  'indexStats',
  'inprog',
  'killCursors',
  'listClusterCatalog',
  'listCollections',
  'listDatabases',
  'listIndexes',
  'listSampledQueries',
  'listSearchIndexes',
  'listSessions',
  'listShards',
  'netstat',
  'operationMetrics',
  'planCacheRead',
  'queryStatsRead',
  'queryStatsReadTransformed',
  'replSetGetConfig',
  'replSetGetStatus',
  'serverStatus',
  'shardedDataDistribution',
  'shardingState',
  'top',
  'useUUID',
  'validate',
])

/** The ones people know, so they're the ones shown. */
const FAMILIAR = ['insert', 'update', 'remove', 'dropCollection']

/** What a login could change in a database, or why that can't be told. Empty means nothing. */
export const writePrivileges = async (db: Db): Promise<string[]> => {
  const status = await db.command({ connectionStatus: 1, showPrivileges: true })
  const info = status.authInfo as {
    authenticatedUserPrivileges?: {
      actions: string[]
      resource: { anyResource?: boolean; cluster?: boolean; collection?: string; db?: string }
    }[]
    authenticatedUsers?: unknown[]
  }
  if (!info?.authenticatedUsers?.length) {
    return ['anything, because it needs no login']
  }
  if (!info.authenticatedUserPrivileges) {
    return ['unknown']
  }
  const actions = info.authenticatedUserPrivileges
    // A login can be allowed to change its own databases on the same server.
    .filter(({ resource }) => !resource.db || resource.db === db.databaseName)
    .flatMap((privilege) => privilege.actions)
    .filter((action) => !READ_ACTIONS.has(action))
  return [
    ...FAMILIAR.filter((action) => actions.includes(action)),
    ...[...new Set(actions)].filter((action) => !FAMILIAR.includes(action)).sort(),
  ]
}

/** What a server calls itself and the rest of its replica set. Empty for a single server. */
export const reportedHosts = async (db: Db): Promise<string[]> => {
  const hello = await db.admin().command({ hello: 1 })
  return [...((hello.hosts as string[] | undefined) ?? []), ...(hello.me ? [String(hello.me)] : [])]
}

export const migrationNames = async (db: Db, inventory: Inventory): Promise<string[]> => {
  if (!inventory.collections.has(MIGRATIONS)) {
    return []
  }
  const names = (await db.collection(MIGRATIONS).distinct('name')) as string[]
  // Payload's own record of pushing a schema in development, not a migration.
  return names.filter((name) => name !== 'dev').sort()
}

/** Whether the target has anything a `keep` rule is protecting. */
export const hasKeptRecords = async (target: Db, plan: CopyPlan): Promise<boolean> => {
  if (plan.keptGlobals.length) {
    return true
  }
  for (const name of plan.kept) {
    if (await target.collection(name).findOne({}, { projection: { _id: 1 } })) {
      return true
    }
  }
  return false
}

const idsIn = async (db: Db, name: string, query: Document = {}): Promise<string[]> =>
  (await db.collection(name).find(query).project({ _id: 1 }).toArray()).map(({ _id }) =>
    String(_id),
  )

const ID = /^(?:[a-f\d]{24}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i

const stringsIn = (value: unknown, found: Set<string>): Set<string> => {
  if (typeof value === 'string') {
    if (ID.test(value)) {
      found.add(value)
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      stringsIn(item, found)
    }
  } else if (value && typeof value === 'object') {
    if ((value as { _bsontype?: string })._bsontype === 'ObjectId') {
      found.add(String(value))
    } else if (!('_bsontype' in value)) {
      for (const item of Object.values(value)) {
        stringsIn(item, found)
      }
    }
  }
  return found
}

export type BrokenLinks = { from: string; records: number; to: string }

/**
 * Kept records that point at something the copy will remove, such as users whose roles are
 * about to be replaced. Found by ID, so it needs to know nothing about the app's fields.
 */
export const findBrokenLinks = async ({
  plan,
  source,
  sourceInventory,
  target,
  targetInventory,
}: {
  plan: CopyPlan
  source: Db
  sourceInventory: Inventory
  target: Db
  targetInventory: Inventory
}): Promise<BrokenLinks[]> => {
  if (!plan.kept.length && !plan.keptGlobals.length) {
    return []
  }
  const goneFrom = new Map<string, string>()
  const copied = new Map(plan.copy.map(({ name, query }) => [name, query]))
  const isRecords = (name: string) => !/^_.*_versions$/.test(name) && name !== MIGRATIONS
  for (const name of [...copied.keys(), ...plan.empty]) {
    if (!targetInventory.collections.has(name) || !isRecords(name) || name === GLOBALS) {
      continue
    }
    const staying = new Set(
      copied.has(name) && sourceInventory.collections.has(name)
        ? await idsIn(source, name, copied.get(name))
        : [],
    )
    for (const id of await idsIn(target, name)) {
      if (!staying.has(id)) {
        goneFrom.set(id, name)
      }
    }
  }
  if (!goneFrom.size) {
    return []
  }
  const counts = new Map<string, number>()
  const scan = async (from: string, name: string, query: Document = {}) => {
    for await (const { _id, ...record } of target.collection(name).find(query)) {
      const broken = new Set(
        [...stringsIn(record, new Set())].map((id) => goneFrom.get(id)).filter(Boolean),
      )
      for (const to of broken) {
        const key = `${from}\n${to}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
  }
  for (const name of plan.kept.filter(isRecords)) {
    await scan(name, name)
  }
  if (plan.keptGlobals.length) {
    await scan('globals', GLOBALS, { globalType: { $in: plan.keptGlobals } })
  }
  return [...counts].map(([key, records]) => {
    const [from, to] = key.split('\n')
    return { from, records, to }
  })
}
