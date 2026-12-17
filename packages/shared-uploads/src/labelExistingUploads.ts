import type { Payload } from 'payload'

import type { SharedUploadsRegistry } from './locateUpload.js'

import { STORED_IN } from './constants.js'
import { SharedUploadsError } from './errors.js'

type NativeCollection = {
  countDocuments: (query: object) => Promise<number>
  updateMany: (query: object, update: object) => Promise<{ modifiedCount: number }>
}

type MongooseModels = Record<string, { collection?: NativeCollection } | undefined>

export type LabelResult = { collection: string; records: number; versions: number }

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * For a site moving from `@whatworks/payload-switch-env` that wants to keep staging's
 * content instead of refreshing it. Labels the uploads switch-env marked as staging's, so
 * staging can delete them again.
 *
 * It only touches records that switch-env marked **and** whose folder belongs to the store.
 * Nothing changes unless `dryRun` is false. MongoDB only.
 */
export const labelExistingUploads = async ({
  dryRun = true,
  payload,
  store: name,
}: {
  dryRun?: boolean
  payload: Payload
  store: string
}): Promise<LabelResult[]> => {
  const registry = (payload.config.custom?.sharedUploads ?? {}) as SharedUploadsRegistry
  const models = payload.db as unknown as {
    collections?: MongooseModels
    versions?: MongooseModels
  }
  if (payload.db.name !== 'mongoose') {
    throw new SharedUploadsError('labelExistingUploads works with MongoDB only.')
  }
  const results: LabelResult[] = []
  for (const [slug, { map }] of Object.entries(registry)) {
    const store = map.stores.get(name)
    if (!store?.folder) {
      throw new SharedUploadsError(
        `"${name}" isn't a folder in a shared bucket. Refresh the database instead: a label would point these files at a bucket they aren't in.`,
      )
    }
    if (map.current.name === map.unlabelled.name) {
      throw new SharedUploadsError(
        `This is "${map.current.name}", which owns the unlabelled files. Run this where "${name}" is the current store.`,
      )
    }
    const run = async (
      collection: NativeCollection | undefined,
      at: (field: string) => string,
    ): Promise<number> => {
      if (!collection) {
        return 0
      }
      const query = {
        [at('createdDuringDevelopment')]: true,
        [at('prefix')]: { $regex: `^${escape(store.folder)}(/|$)` },
        [at(STORED_IN)]: null,
      }
      return dryRun
        ? collection.countDocuments(query)
        : (await collection.updateMany(query, { $set: { [at(STORED_IN)]: name } })).modifiedCount
    }
    results.push({
      collection: slug,
      records: await run(models.collections?.[slug]?.collection, (field) => field),
      versions: await run(models.versions?.[slug]?.collection, (field) => `version.${field}`),
    })
  }
  return results
}
