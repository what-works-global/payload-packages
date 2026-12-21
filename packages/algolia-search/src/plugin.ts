import type { CollectionConfig, Config, Plugin } from 'payload'

import type {
  AlgoliaIndexSettings,
  AlgoliaSearchContext,
  AlgoliaSearchPluginConfig,
  CollectionSearchOptions,
  SearchCollections,
  SearchIndexConfig,
} from './types.js'

import { createAlgoliaClientFactory } from './algolia.js'
import {
  defaultContentLimit,
  defaultExcludeFields,
  defaultIndexSettings,
  defaultReindexAccess,
  defaultReindexBatchSize,
  defaultReindexPath,
} from './defaults.js'
import { syncAfterChange, syncAfterDelete } from './hooks.js'
import { getIndexContexts, isGroupedIndex } from './indexContexts.js'
import { createReindexHandler } from './reindex.js'
import { createRichTextToText, loadLexicalConverter } from './richText.js'
import { pluginKey, reindexActionPath } from './shared.js'

/**
 * With several records per document, show each document once by default: its
 * best-matching record. `distinct` can be raised per search.
 */
const groupedIndexSettings: AlgoliaIndexSettings = {
  attributeForDistinct: 'documentID',
  distinct: true,
}

const mergeIndexSettings = (
  overrides: AlgoliaIndexSettings | undefined,
  grouped: boolean,
): AlgoliaIndexSettings => {
  const merged: AlgoliaIndexSettings = {
    ...defaultIndexSettings,
    ...(grouped ? groupedIndexSettings : {}),
    ...overrides,
  }
  // per-collection reindexes delete by the `collection` facet — keep it
  // filterable no matter what the override says
  const faceting = merged.attributesForFaceting ?? []
  if (!faceting.includes('filterOnly(collection)') && !faceting.includes('collection')) {
    merged.attributesForFaceting = [...faceting, 'filterOnly(collection)']
  }
  // all numbers can be filtered on unless a list is given; a document's
  // leftover records are found by `recordIndex`, so keep it on the list
  const numeric = merged.numericAttributesForFiltering
  if (grouped && numeric && !numeric.includes('recordIndex')) {
    merged.numericAttributesForFiltering = [...numeric, 'recordIndex']
  }
  return merged
}

const resolveCollections = (
  configured: SearchCollections | undefined,
): Record<string, CollectionSearchOptions> => {
  const collections: Record<string, CollectionSearchOptions> = {}
  for (const [slug, value] of Object.entries(configured ?? {})) {
    if (!value) {
      continue
    }
    // per-slug doc typing is erased at this boundary; the runtime shape is identical
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- no-op here (CollectionSlug = string), required when generated types narrow it
    const options = value === true ? {} : (value as CollectionSearchOptions)
    if (options.record && options.records) {
      throw new Error(`[algolia-search] collection "${slug}" sets both record and records`)
    }
    collections[slug] = options
  }
  return collections
}

const checkIndexes = ({ algolia, collections, indexes }: AlgoliaSearchPluginConfig): void => {
  if (!indexes) {
    return
  }
  if (algolia?.index || collections) {
    throw new Error(
      '[algolia-search] `indexes` replaces `algolia.index` and `collections` — set one or the other',
    )
  }
  // two entries writing to one index would mix what they exist to keep apart
  const names = Object.values(indexes)
    .map(({ index }) => index)
    .filter(Boolean)
  const repeated = names.find((name, position) => names.indexOf(name) !== position)
  if (repeated) {
    throw new Error(`[algolia-search] two entries in \`indexes\` use the index "${repeated}"`)
  }
}

export const algoliaSearchPlugin =
  (pluginConfig: AlgoliaSearchPluginConfig): Plugin =>
  (incomingConfig: Config): Config => {
    const config = { ...incomingConfig }

    if (pluginConfig.enabled === false) {
      return config
    }

    checkIndexes(pluginConfig)
    const { algolia, indexes } = pluginConfig
    const indexNames = indexes ? Object.values(indexes).map(({ index }) => index) : [algolia?.index]
    const configured = Boolean(algolia?.appId && algolia?.apiKey && indexNames.every(Boolean))
    if (!configured) {
      // eslint-disable-next-line no-console
      console.warn(
        '[algolia-search] missing algolia.appId / apiKey / index — search sync is paused until credentials are provided',
      )
    }

    const reindexConfig = typeof pluginConfig.reindex === 'object' ? pluginConfig.reindex : {}
    const endpointEnabled = pluginConfig.reindex !== false
    const actionEnabled = endpointEnabled && reindexConfig.button !== false

    const { maxShrink } = reindexConfig
    if (maxShrink !== undefined && !(maxShrink >= 0 && maxShrink <= 1)) {
      throw new Error('[algolia-search] reindex.maxShrink must be between 0 and 1')
    }

    const resolveIndex = (
      index: Partial<SearchIndexConfig>,
    ): Pick<AlgoliaSearchContext, 'collections' | 'indexName' | 'indexSettings'> => {
      const collections = resolveCollections(index.collections)
      const settings = index.indexSettings ?? pluginConfig.indexSettings
      return {
        collections,
        indexName: index.index ?? '',
        indexSettings:
          settings === false ? false : mergeIndexSettings(settings, isGroupedIndex(collections)),
      }
    }

    const context: AlgoliaSearchContext = {
      ...resolveIndex({ collections: pluginConfig.collections, index: algolia?.index }),
      awaitSync: pluginConfig.awaitSync !== false,
      configured,
      contentLimit: pluginConfig.contentLimit ?? defaultContentLimit,
      excludeFields: pluginConfig.excludeFields ?? defaultExcludeFields,
      getClient: createAlgoliaClientFactory(algolia),
      getPath: pluginConfig.getPath,
      reindex: {
        access: reindexConfig.access ?? defaultReindexAccess,
        batchSize: reindexConfig.batchSize ?? defaultReindexBatchSize,
        depth: reindexConfig.depth ?? 0,
        endpointEnabled,
        maxShrink,
        path: reindexConfig.path ?? defaultReindexPath,
      },
      richTextToText:
        pluginConfig.richTextToText ?? createRichTextToText(pluginConfig.richTextConverters),
      waitUntil: pluginConfig.waitUntil,
    }
    if (indexes) {
      context.indexes = Object.fromEntries(
        Object.entries(indexes).map(([key, index]) => [
          key,
          { ...context, ...resolveIndex(index) },
        ]),
      )
    }

    const indexContexts = getIndexContexts(context)
    const searchedSlugs = [
      ...new Set(indexContexts.flatMap(({ collections }) => Object.keys(collections))),
    ]
    const knownSlugs = new Set((config.collections ?? []).map((collection) => collection.slug))
    for (const slug of searchedSlugs) {
      if (!knownSlugs.has(slug)) {
        // eslint-disable-next-line no-console
        console.warn(
          `[algolia-search] collection "${slug}" is configured for search but does not exist`,
        )
      }
    }

    if (!pluginConfig.richTextToText) {
      // warm the optional Lexical plaintext converter; harmless if absent
      void loadLexicalConverter()
    }

    const withSearch = (collection: CollectionConfig): CollectionConfig => {
      if (!searchedSlugs.includes(collection.slug)) {
        return collection
      }

      return {
        ...collection,
        hooks: {
          ...collection.hooks,
          afterChange: [...(collection.hooks?.afterChange ?? []), syncAfterChange(context)],
          afterDelete: [...(collection.hooks?.afterDelete ?? []), syncAfterDelete(context)],
        },
      }
    }

    config.collections = (config.collections ?? []).map(withSearch)

    if (endpointEnabled) {
      config.endpoints = [
        ...(config.endpoints ?? []),
        {
          handler: createReindexHandler(context),
          method: 'post',
          path: context.reindex.path,
        },
      ]
    }

    if (actionEnabled) {
      config.admin = {
        ...config.admin,
        components: {
          ...config.admin?.components,
          actions: [
            ...(config.admin?.components?.actions ?? []),
            {
              clientProps: {
                collections: searchedSlugs,
                // a record is no longer a document, so the modal counts records
                ...(indexes || isGroupedIndex(context.collections) ? { countRecords: true } : {}),
                reindexPath: context.reindex.path,
              },
              path: reindexActionPath,
            },
          ],
        },
      }
    }

    config.custom = {
      ...config.custom,
      [pluginKey]: context,
    }

    return config
  }
