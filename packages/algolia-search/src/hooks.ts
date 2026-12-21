import type { CollectionAfterChangeHook, CollectionAfterDeleteHook, Payload } from 'payload'

import type { AlgoliaSearchContext, SearchRecord } from './types.js'

import { buildSearchRecords } from './buildRecord.js'
import { getIndexContexts } from './indexContexts.js'
import { getObjectID } from './shared.js'
import { getWaitUntil } from './waitUntil.js'
import { removeDocument, replaceDocument } from './writeDocument.js'

/*
 * Draft/unpublish semantics adapted from `payload-plugin-algolia`
 * (c) 2024 Will Kent-Daggett, MIT.
 */

const logSyncError =
  (payload: Payload, documentID: string, indexName: string) =>
  (error: unknown): void => {
    payload.logger.error({
      err: error,
      msg: `[algolia-search] failed to sync ${documentID} to ${indexName}`,
    })
  }

/**
 * Run an Algolia write according to `awaitSync`. A failure is logged and never
 * reaches the save. In background mode the write is handed to a `waitUntil`
 * scheduler when one exists (config-provided, or Vercel's request
 * context) so serverless runtimes keep the invocation alive until it lands.
 * With no scheduler the promise floats, which is only safe on long-lived
 * servers.
 */
const runSync = async (
  context: AlgoliaSearchContext,
  operation: Promise<void>,
  onError: (error: unknown) => void,
): Promise<void> => {
  const settled = operation.catch(onError)
  if (context.awaitSync) {
    await settled
    return
  }
  const waitUntil = context.waitUntil ?? getWaitUntil()
  waitUntil?.(settled)
}

/**
 * Remove a document from every index holding its collection. Each index is
 * written on its own, so one failing can't leave the document in the others.
 */
const removeEverywhere = async (
  context: AlgoliaSearchContext,
  args: { collectionSlug: string; documentID: string; payload: Payload },
): Promise<void> => {
  const { collectionSlug, documentID, payload } = args
  await Promise.all(
    getIndexContexts(context, collectionSlug).map((index) =>
      runSync(
        index,
        removeDocument({ collectionSlug, context: index, documentID }),
        logSyncError(payload, documentID, index.indexName),
      ),
    ),
  )
}

/**
 * Sync a document into the index on change. Draft-aware:
 * - first drafts of never-published docs are ignored
 * - draft saves (autosave) on top of a published doc are ignored — the index
 *   keeps serving the published content
 * - unpublishing (no published version remains) removes its records
 * - trashed docs (`deletedAt`) are removed
 */
export const syncAfterChange =
  (context: AlgoliaSearchContext): CollectionAfterChangeHook =>
  async ({ collection, doc, previousDoc, req }) => {
    if (!context.configured) {
      return doc
    }
    const { payload } = req
    const slug = collection.slug

    try {
      const documentID = getObjectID({ id: doc.id, collectionSlug: slug })
      const remove = (): Promise<void> =>
        removeEverywhere(context, { collectionSlug: slug, documentID, payload })

      if (doc.deletedAt) {
        await remove()
        return doc
      }

      const draftsEnabled = Boolean(collection.versions?.drafts)
      if (draftsEnabled && doc._status === 'draft') {
        const hasPrevious = Boolean(previousDoc && previousDoc.id != null)
        if (!hasPrevious) {
          // first draft of a never-published doc — nothing to index or remove
          return doc
        }

        // pending change vs unpublish: only drop the records when no published
        // version remains
        let published: Record<string, unknown> | undefined
        try {
          published = await payload.findByID({
            id: doc.id,
            collection: slug,
            depth: 0,
            draft: false,
            req,
          })
        } catch {
          // no published version
        }
        if (published?._status === 'published') {
          return doc
        }
        await remove()
        return doc
      }

      // built one index at a time: transforms may query through `req`, whose
      // transaction doesn't allow parallel operations
      const builds: { index: AlgoliaSearchContext; records: SearchRecord[] }[] = []
      for (const index of getIndexContexts(context, slug)) {
        try {
          const records = await buildSearchRecords({ collection, context: index, doc, req })
          builds.push({ index, records })
        } catch (error) {
          logSyncError(payload, documentID, index.indexName)(error)
        }
      }
      await Promise.all(
        builds.map(({ index, records }) =>
          runSync(
            index,
            replaceDocument({ collectionSlug: slug, context: index, documentID, records }),
            logSyncError(payload, documentID, index.indexName),
          ),
        ),
      )
    } catch (error) {
      payload.logger.error({
        err: error,
        msg: `[algolia-search] error syncing ${slug} ${String(doc?.id)}`,
      })
    }

    return doc
  }

export const syncAfterDelete =
  (context: AlgoliaSearchContext): CollectionAfterDeleteHook =>
  async ({ id, collection, doc, req }) => {
    if (!context.configured) {
      return doc
    }
    await removeEverywhere(context, {
      collectionSlug: collection.slug,
      documentID: getObjectID({
        id: id ?? (doc as { id?: unknown } | undefined)?.id,
        collectionSlug: collection.slug,
      }),
      payload: req.payload,
    })
    return doc
  }
