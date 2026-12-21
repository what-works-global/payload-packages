import type { AlgoliaSearchContext, CollectionSearchOptions } from './types.js'

/** Whether a document of this collection can make more than one record. */
export const makesSeveralRecords = (options: CollectionSearchOptions | undefined): boolean =>
  Boolean(options?.records || options?.splitContent)

/** Whether any collection in this index can, which is when records are grouped. */
export const isGroupedIndex = (collections: AlgoliaSearchContext['collections']): boolean =>
  Object.values(collections).some(makesSeveralRecords)

/**
 * The context of each index, optionally only those holding a collection. A
 * single-index setup is its own only entry.
 */
export const getIndexContexts = (
  context: AlgoliaSearchContext,
  collectionSlug?: string,
): AlgoliaSearchContext[] => {
  const all = context.indexes ? Object.values(context.indexes) : [context]
  return collectionSlug ? all.filter((index) => index.collections[collectionSlug]) : all
}
