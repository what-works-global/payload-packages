import type { Collection, Db } from 'mongodb'

import { randomUUID } from 'node:crypto'
import os from 'node:os'

import { DbCopyError } from '../../errors.js'
import { JOURNAL, NEW, OLD } from './names.js'

type LockRecord = { _id: 'lock'; at: Date; by: string; run: string }

/** The last swap, written down before it starts so it can always be undone. */
export type SwapRecord = {
  /** Collections the target didn't have before. Undoing removes them. */
  _id: 'swap'
  added: string[]
  at: Date
  names: string[]
  state: 'done' | 'swapping'
  /** Whether it was already a copy. */
  wasMarked?: boolean
}

/** Says this database is a copy. `@whatworks/payload-shared-uploads` looks for it. */
type MarkRecord = { _id: 'mark'; at: Date; from: string }

const STALE_AFTER = 120_000
const BEAT_EVERY = 15_000

const journal = <T extends { _id: string }>(db: Db): Collection<T> => db.collection<T>(JOURNAL)

export const readSwap = (db: Db): Promise<null | SwapRecord> =>
  journal<SwapRecord>(db).findOne({ _id: 'swap' }) as Promise<null | SwapRecord>

export const isMarked = async (db: Db): Promise<boolean> =>
  Boolean(await journal<MarkRecord>(db).findOne({ _id: 'mark' }))

const mark = (db: Db, from: string) =>
  journal<MarkRecord>(db).updateOne(
    { _id: 'mark' },
    { $set: { at: new Date(), from } },
    { upsert: true },
  )

export type Lock = {
  /** Throws if another run has taken over, as it can once this one hasn't been heard from. */
  assertHeld: () => Promise<void>
  release: () => Promise<void>
}

/** Stops two copies into one database at once. A lock nobody is refreshing is taken over. */
export const lock = async (db: Db): Promise<Lock> => {
  const run = randomUUID()
  const by = `${os.userInfo().username} on ${os.hostname()}`
  const locks = journal<LockRecord>(db)
  await locks.deleteOne({ _id: 'lock', at: { $lt: new Date(Date.now() - STALE_AFTER) } })
  try {
    await locks.insertOne({ _id: 'lock', at: new Date(), by, run })
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) {
      throw error
    }
    const holder = await locks.findOne({ _id: 'lock' })
    throw new DbCopyError(
      `Another copy into this database is running (${holder?.by ?? 'unknown'}). If it isn't, try again in two minutes.`,
    )
  }
  const beat = setInterval(() => {
    locks.updateOne({ _id: 'lock', run }, { $set: { at: new Date() } }).catch(() => {})
  }, BEAT_EVERY)
  beat.unref()
  return {
    assertHeld: async () => {
      const { matchedCount } = await locks.updateOne(
        { _id: 'lock', run },
        { $set: { at: new Date() } },
      )
      if (!matchedCount) {
        throw new DbCopyError(
          'This copy stopped for too long, perhaps because the computer was asleep, and another one has taken over.',
        )
      }
    },
    release: async () => {
      clearInterval(beat)
      await locks.deleteOne({ _id: 'lock', run })
    },
  }
}

const namesIn = async (db: Db): Promise<Set<string>> =>
  new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name))

const dropAll = async (db: Db, prefix: string): Promise<void> => {
  for (const name of await namesIn(db)) {
    if (name.startsWith(prefix)) {
      await db.collection(name).drop()
    }
  }
}

/** Removes a load that never got as far as being swapped in. */
export const dropLoaded = (db: Db): Promise<void> => dropAll(db, NEW)

/** Removes the collections kept for undoing. */
export const dropPrevious = async (db: Db): Promise<void> => {
  await dropAll(db, OLD)
  await journal<SwapRecord>(db).deleteOne({ _id: 'swap' })
}

/**
 * Puts the loaded collections in place, keeping the old ones under another name.
 *
 * For a moment each collection doesn't exist, and an app that's running can recreate it, so
 * the second rename replaces whatever is there.
 */
export const swap = async (
  db: Db,
  names: string[],
  from: string,
  { assertHeld }: Pick<Lock, 'assertHeld'>,
): Promise<void> => {
  await assertHeld()
  await dropPrevious(db)
  const existing = await namesIn(db)
  await journal<SwapRecord>(db).insertOne({
    _id: 'swap',
    added: names.filter((name) => !existing.has(name)),
    at: new Date(),
    names,
    state: 'swapping',
    wasMarked: await isMarked(db),
  })
  await mark(db, from)
  for (const name of names) {
    await assertHeld()
    if (existing.has(name)) {
      await db.renameCollection(name, `${OLD}${name}`)
    }
    await db.renameCollection(`${NEW}${name}`, name, { dropTarget: true })
  }
  await journal<SwapRecord>(db).updateOne({ _id: 'swap' }, { $set: { state: 'done' } })
}

/** Undoes the last swap, whether it finished or stopped part way. */
export const undo = async (db: Db): Promise<string[]> => {
  const record = await readSwap(db)
  if (!record) {
    throw new DbCopyError("There's nothing to put back.")
  }
  await journal<SwapRecord>(db).updateOne({ _id: 'swap' }, { $set: { state: 'swapping' } })
  for (const name of record.names) {
    const existing = await namesIn(db)
    if (existing.has(`${OLD}${name}`)) {
      await db.renameCollection(`${OLD}${name}`, name, { dropTarget: true })
    } else if (record.added.includes(name) && existing.has(name)) {
      await db.collection(name).drop()
    }
    if (existing.has(`${NEW}${name}`)) {
      await db.collection(`${NEW}${name}`).drop()
    }
  }
  if (record.wasMarked === false) {
    await journal<MarkRecord>(db).deleteOne({ _id: 'mark' })
  }
  await journal<SwapRecord>(db).deleteOne({ _id: 'swap' })
  return record.names
}
