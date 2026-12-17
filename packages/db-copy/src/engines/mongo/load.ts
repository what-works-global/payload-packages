import type { Db, IndexDescriptionInfo } from 'mongodb'

import type { CopyPlan, Inventory } from './plan.js'
import type { Loader } from './tools.js'

import { DbCopyError } from '../../errors.js'
import { GLOBALS, NEW } from './names.js'

const indexesOf = async (db: Db, name: string): Promise<IndexDescriptionInfo[]> => {
  try {
    return (await db.collection(name).listIndexes().toArray()) as IndexDescriptionInfo[]
  } catch (error) {
    if ((error as { code?: number }).code === 13) {
      throw new DbCopyError(
        `A login isn't allowed to list the indexes of "${name}". Even a collection that's being emptied needs them. Give it \`listIndexes\` there. It doesn't need \`find\`.`,
      )
    }
    throw error
  }
}

/** Creates an empty collection that still has its rules, such as unique emails. */
const createEmpty = async (from: Db, name: string, target: Db): Promise<void> => {
  const { options } = ((await from.listCollections({ name }).toArray())[0] ?? {}) as {
    options?: object
  }
  await target.createCollection(`${NEW}${name}`, options)
  for (const { name: index, key, v: _version, ...rest } of await indexesOf(from, name)) {
    if (index !== '_id_') {
      await target.collection(`${NEW}${name}`).createIndex(key, { ...rest, name: index })
    }
  }
}

/**
 * Whether a collection should be limited to the latest versions, but Payload hasn't marked
 * any: it only does that where drafts are on, and only since it started to.
 */
export const isWithoutLatest = async (
  source: Db,
  { name, query }: CopyPlan['copy'][number],
): Promise<boolean> =>
  Boolean(query && 'latest' in query) &&
  !(await source.collection(name).findOne(query ?? {}, { projection: { _id: 1 } }))

/** The longest a collection's full name can be, with its database. */
const LONGEST_NAME = 255

export const loadAll = async ({
  loader,
  plan,
  say,
  source,
  sourceInventory,
  target,
  targetInventory,
}: {
  loader: Loader
  plan: CopyPlan
  say: (text: string) => void
  source: Db
  sourceInventory: Inventory
  target: Db
  targetInventory: Inventory
}): Promise<void> => {
  for (const { name } of plan.copy) {
    if (Buffer.byteLength(`${target.databaseName}.${NEW}${name}`) > LONGEST_NAME) {
      throw new DbCopyError(`"${name}" is too long to load next to the one it replaces.`)
    }
  }

  const whole = plan.copy.filter(({ query }) => !query).map(({ name }) => name)
  if (whole.length) {
    say(`Loading ${whole.length} collection${whole.length === 1 ? '' : 's'}…`)
    const records = await loader.load({
      excluded: [...sourceInventory.collections.keys()].filter((name) => !whole.includes(name)),
      included: whole,
    })
    say(`  ${records} records`)
  }
  for (const { name, query } of plan.copy.filter((item) => item.query)) {
    // Copying none would hide every draft from the admin, so they all come.
    const isUntracked = await isWithoutLatest(source, { name, query })
    const records = await loader.load({
      collection: name,
      query: isUntracked ? undefined : query,
    })
    say(`  ${records} from ${name}`)
  }
  for (const name of plan.empty) {
    await createEmpty(sourceInventory.collections.has(name) ? source : target, name, target)
  }

  // A dump of a collection with no records in it creates nothing when it was filtered.
  const loaded = new Set(
    (await target.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name),
  )
  for (const { name } of plan.copy) {
    if (!loaded.has(`${NEW}${name}`)) {
      await createEmpty(source, name, target)
    }
  }
  if (plan.keptGlobals.length && targetInventory.collections.has(GLOBALS)) {
    await target
      .collection(GLOBALS)
      .aggregate([
        { $match: { globalType: { $in: plan.keptGlobals } } },
        { $merge: { into: `${NEW}${GLOBALS}`, whenMatched: 'fail' } },
      ])
      .toArray()
  }
  await verify({ plan, source, target })
}

/** Checks what arrived before anything real is touched. */
export const verify = async ({
  plan,
  source,
  target,
}: {
  plan: CopyPlan
  source: Db
  target: Db
}): Promise<void> => {
  for (const { name, query } of plan.copy) {
    const loaded = target.collection(`${NEW}${name}`)
    const expected = await source.collection(name).findOne(query ?? {}, { projection: { _id: 1 } })
    if (expected && !(await loaded.findOne({}, { projection: { _id: 1 } }))) {
      throw new DbCopyError(`"${name}" arrived empty, so nothing was changed.`)
    }
    const names = async (db: Db, collection: string) =>
      (await indexesOf(db, collection)).map((index) => index.name)
    const arrived = await names(target, `${NEW}${name}`)
    const lost = (await names(source, name)).filter((index) => !arrived.includes(index))
    if (lost.length) {
      throw new DbCopyError(
        `"${name}" arrived without its ${lost.join(', ')} index, so nothing was changed.`,
      )
    }
  }
}
