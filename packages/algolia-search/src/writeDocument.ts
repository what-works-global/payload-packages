import type { AlgoliaSearchContext, SearchRecord } from './types.js'

import { makesSeveralRecords } from './indexContexts.js'

interface DocumentInIndex {
  collectionSlug: string
  /** One index's context, from `getIndexContexts`. */
  context: AlgoliaSearchContext
  /** The document's `<collection>:<id>`. */
  documentID: string
}

const recordsOf = (documentID: string): string => `_tags:"${documentID.replace(/["\\]/g, '\\$&')}"`

/** Remove everything a document has in one index. */
export const removeDocument = async ({
  collectionSlug,
  context,
  documentID,
}: DocumentInIndex): Promise<void> => {
  const client = context.getClient()
  const { indexName } = context
  const several = makesSeveralRecords(context.collections[collectionSlug])
  await Promise.all([
    // also by id when there are several: a record saved before the collection
    // started making several carries no tag to find it by
    client.deleteObject({ indexName, objectID: documentID }),
    several && client.deleteBy({ deleteByParams: { filters: recordsOf(documentID) }, indexName }),
  ])
}

/**
 * Make one index hold exactly these records for a document. New ones are
 * written before leftovers go — Algolia applies an index's operations in
 * order — so the document never drops out of search in between. Leftovers are
 * found by position, not "anything but what I just wrote", so two saves close
 * together can't delete each other's records.
 */
export const replaceDocument = async ({
  records,
  ...document
}: { records: SearchRecord[] } & DocumentInIndex): Promise<void> => {
  const [first] = records
  if (!first) {
    // a transform opted this doc out of the index
    await removeDocument(document)
    return
  }

  const { collectionSlug, context, documentID } = document
  const client = context.getClient()
  const { indexName } = context
  if (!makesSeveralRecords(context.collections[collectionSlug])) {
    await client.saveObject({ body: first, indexName })
    return
  }
  await client.saveObjects({ indexName, objects: records })
  await client.deleteBy({
    deleteByParams: {
      filters: `${recordsOf(documentID)} AND recordIndex >= ${records.length}`,
    },
    indexName,
  })
}
