import type {
  BasePayload,
  CollectionSlug,
  PayloadHandler,
  PayloadRequest,
  SanitizedCollectionConfig,
  Where,
} from 'payload'

import type { AlgoliaSearchContext, BlocksMap, SearchRecord } from './types.js'

import { buildSearchRecords } from './buildRecord.js'
import { getIndexContexts } from './indexContexts.js'
import { pluginKey } from './shared.js'

export interface ReindexResult {
  /** Records pushed per collection slug, added up when there are several indexes. */
  indexed: Record<string, number>
  mode: 'all' | 'collection'
  total: number
}

export interface ReindexArgs {
  /** Rebuild only this collection. Default: everything. */
  collection?: string
  /** Go ahead even when `reindex.maxShrink` would refuse. */
  force?: boolean
  req?: PayloadRequest
}

/** A rebuild refused by `reindex.maxShrink`. Nothing was written. */
export class ReindexShrinkError extends Error {
  override name = 'ReindexShrinkError'
}

/** The resolved plugin context, for programmatic use (scripts, cron, jobs). */
export const getAlgoliaSearchContext = (payload: BasePayload): AlgoliaSearchContext => {
  const context = (payload.config.custom as Record<string, unknown> | undefined)?.[pluginKey]
  if (!context) {
    throw new Error('[algolia-search] the plugin is not installed on this Payload config')
  }
  return context as AlgoliaSearchContext
}

/** One index being rebuilt: everything is built before anything is written. */
interface IndexRebuild {
  context: AlgoliaSearchContext
  objects: SearchRecord[]
}

/** Build one collection's records for every index that holds it. */
const collectRecords = async (
  payload: BasePayload,
  rebuilds: IndexRebuild[],
  slug: string,
  req?: PayloadRequest,
): Promise<number> => {
  // `slug` is validated against the configured collections at runtime, not the generated union
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- no-op here (CollectionSlug = string), required when generated types narrow it
  const collection = payload.collections[slug as CollectionSlug]?.config as
    | SanitizedCollectionConfig
    | undefined
  if (!collection) {
    throw new Error(`[algolia-search] unknown collection "${slug}"`)
  }

  const { batchSize, depth } = getAlgoliaSearchContext(payload).reindex
  const draftsEnabled = Boolean(collection.versions?.drafts)
  const where: undefined | Where = draftsEnabled ? { _status: { equals: 'published' } } : undefined
  const blocks = (payload as unknown as { blocks?: BlocksMap }).blocks

  let count = 0
  let page = 1
  while (true) {
    const result = await payload.find({
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- see above
      collection: slug as CollectionSlug,
      depth,
      draft: false,
      limit: batchSize,
      overrideAccess: true,
      page,
      where,
    })
    for (const doc of result.docs as Record<string, unknown>[]) {
      for (const { context, objects } of rebuilds) {
        if (context.collections[slug]) {
          const records = await buildSearchRecords({ blocks, collection, context, doc, req })
          objects.push(...records)
          count += records.length
        }
      }
    }
    if (!result.hasNextPage) {
      break
    }
    page += 1
  }
  return count
}

const collectionFilter = (slug: string): string => `collection:"${slug}"`

/** How many records an index holds now, in total or for one collection. */
const countRecords = async (
  { getClient, indexName }: AlgoliaSearchContext,
  collection?: string,
): Promise<number> => {
  try {
    const { nbHits } = await getClient().searchSingleIndex({
      indexName,
      searchParams: {
        analytics: false,
        attributesToHighlight: [],
        attributesToRetrieve: ['objectID'],
        attributesToSnippet: [],
        distinct: false, // count records, not groups
        enableRules: false,
        hitsPerPage: 1,
        query: '',
        ...(collection ? { filters: collectionFilter(collection) } : {}),
      },
    })
    return nbHits ?? 0
  } catch (error) {
    if ((error as { status?: unknown }).status === 404) {
      return 0 // the index doesn't exist yet
    }
    throw error
  }
}

const refuseToShrink = async (
  { context, objects }: IndexRebuild,
  maxShrink: number,
  collection?: string,
): Promise<void> => {
  const before = await countRecords(context, collection)
  if (before > 0 && (before - objects.length) / before > maxShrink) {
    const scope = collection
      ? `"${collection}" in "${context.indexName}"`
      : `"${context.indexName}"`
    throw new ReindexShrinkError(
      `Nothing was changed: this rebuild would cut ${scope} from ${before} records to ${objects.length}. Check the content is all there before rebuilding anyway.`,
    )
  }
}

/**
 * Rebuild from the current published content. Also usable directly from
 * scripts/jobs: `await runAlgoliaReindex(payload)`.
 *
 * - full reindex — `replaceAllObjects`: atomic (temp index + move), so search
 *   never serves an empty index mid-rebuild, and stale records are pruned
 * - single collection — `deleteBy` the collection facet, then `saveObjects`;
 *   Algolia applies index operations in order, so no gap is observable
 *
 * Every record for every index is built, and checked against
 * `reindex.maxShrink`, before the first write. Index settings are then pushed
 * ahead of the records so relevance config always matches the code.
 */
export async function runAlgoliaReindex(
  payload: BasePayload,
  args: ReindexArgs = {},
): Promise<ReindexResult> {
  const context = getAlgoliaSearchContext(payload)
  if (!context.configured) {
    throw new Error(
      '[algolia-search] missing Algolia credentials — set algolia.appId, apiKey and index',
    )
  }
  const { collection } = args
  const rebuilds: IndexRebuild[] = getIndexContexts(context, collection).map((index) => ({
    context: index,
    objects: [],
  }))
  if (collection && rebuilds.length === 0) {
    throw new Error(`[algolia-search] collection "${collection}" is not configured for search`)
  }

  const slugs = collection
    ? [collection]
    : new Set(rebuilds.flatMap((rebuild) => Object.keys(rebuild.context.collections)))
  const indexed: Record<string, number> = {}
  for (const slug of slugs) {
    indexed[slug] = await collectRecords(payload, rebuilds, slug, args.req)
  }

  const { maxShrink } = context.reindex
  if (maxShrink !== undefined && !args.force) {
    for (const rebuild of rebuilds) {
      await refuseToShrink(rebuild, maxShrink, collection)
    }
  }

  const client = context.getClient()
  for (const { context: index, objects } of rebuilds) {
    const { indexName, indexSettings } = index
    if (indexSettings !== false) {
      await client.setSettings({ indexName, indexSettings })
    }
    if (collection) {
      await client.deleteBy({
        deleteByParams: { filters: collectionFilter(collection) },
        indexName,
      })
      if (objects.length) {
        await client.saveObjects({ indexName, objects })
      }
    } else {
      await client.replaceAllObjects({ batchSize: 1000, indexName, objects })
    }
  }

  return {
    indexed,
    mode: collection ? 'collection' : 'all',
    total: rebuilds.reduce((total, { objects }) => total + objects.length, 0),
  }
}

/**
 * `POST <path>?collection=<slug>` — omit the param to rebuild everything. Add
 * `force=true` to go ahead after a 409 from `reindex.maxShrink`.
 */
export const createReindexHandler =
  (context: AlgoliaSearchContext): PayloadHandler =>
  async (req) => {
    const allowed = await context.reindex.access({ req })
    if (!allowed) {
      return Response.json({ error: 'Forbidden' }, { status: 403 })
    }
    if (!context.configured) {
      return Response.json(
        { error: '[algolia-search] missing Algolia credentials — sync is paused' },
        { status: 503 },
      )
    }

    const collectionParam = req.query?.collection
    const collection =
      typeof collectionParam === 'string' && collectionParam !== '' ? collectionParam : undefined
    if (collection && getIndexContexts(context, collection).length === 0) {
      return Response.json(
        { error: `Collection "${collection}" is not configured for search` },
        { status: 400 },
      )
    }

    try {
      const result = await runAlgoliaReindex(req.payload, {
        collection,
        force: req.query?.force === 'true',
        req,
      })
      return Response.json({ success: true, ...result })
    } catch (error) {
      if (error instanceof ReindexShrinkError) {
        req.payload.logger.warn(`[algolia-search] ${error.message}`)
        return Response.json({ canForce: true, error: error.message }, { status: 409 })
      }
      req.payload.logger.error({ err: error, msg: '[algolia-search] reindex failed' })
      return Response.json(
        { error: error instanceof Error ? error.message : 'Reindex failed' },
        { status: 500 },
      )
    }
  }
