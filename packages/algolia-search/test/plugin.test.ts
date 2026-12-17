import type { CollectionConfig, Config, Endpoint } from 'payload'

import { describe, expect, it, vi } from 'vitest'

import type { AlgoliaSearchContext, AlgoliaSearchPluginConfig } from '../src/index.js'

import {
  algoliaSearchPlugin,
  defaultReindexPath,
  pluginKey,
  reindexActionPath,
} from '../src/index.js'

const baseConfig = (): Config =>
  ({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      {
        slug: 'pages',
        fields: [{ name: 'title', type: 'text' }],
        hooks: { afterChange: [vi.fn()] },
        versions: { drafts: true },
      },
      { slug: 'tags', fields: [] },
    ],
  }) as unknown as Config

const pluginConfig = (
  overrides: Partial<AlgoliaSearchPluginConfig> = {},
): AlgoliaSearchPluginConfig => ({
  algolia: { apiKey: 'key', appId: 'app', index: 'idx' },
  collections: { pages: true },
  ...overrides,
})

const getCollection = (config: Config, slug: string): CollectionConfig => {
  const collection = config.collections?.find((entry) => entry.slug === slug)
  if (!collection) {
    throw new Error(`missing collection ${slug}`)
  }
  return collection
}

describe('algoliaSearchPlugin', () => {
  it('appends hooks to configured collections only, preserving existing hooks', () => {
    const result = algoliaSearchPlugin(pluginConfig())(baseConfig()) as Config
    const pages = getCollection(result, 'pages')
    expect(pages.hooks?.afterChange).toHaveLength(2)
    expect(pages.hooks?.afterDelete).toHaveLength(1)
    expect(getCollection(result, 'tags').hooks).toBeUndefined()
  })

  it('registers the endpoint and the header action with clientProps', () => {
    const result = algoliaSearchPlugin(pluginConfig())(baseConfig()) as Config

    const endpoint = (result.endpoints as Endpoint[]).find(
      (entry) => entry.path === defaultReindexPath,
    )
    expect(endpoint?.method).toBe('post')

    const action = result.admin?.components?.actions?.[0] as {
      clientProps: Record<string, unknown>
      path: string
    }
    expect(action.path).toBe(reindexActionPath)
    expect(action.clientProps).toEqual({
      collections: ['pages'],
      reindexPath: defaultReindexPath,
    })

    // collections themselves carry no admin components
    expect(getCollection(result, 'pages').admin?.components).toBeUndefined()
  })

  it('stores the resolved context on config.custom and merges index settings safely', () => {
    const result = algoliaSearchPlugin(
      pluginConfig({
        indexSettings: { attributesForFaceting: ['filterOnly(section)'] },
      }),
    )(baseConfig()) as Config
    const context = (result.custom as Record<string, AlgoliaSearchContext>)[pluginKey]
    expect(context.configured).toBe(true)
    expect(context.indexName).toBe('idx')
    // the collection facet survives an override — per-collection reindex depends on it
    expect(
      (context.indexSettings as { attributesForFaceting: string[] }).attributesForFaceting,
    ).toEqual(['filterOnly(section)', 'filterOnly(collection)'])
  })

  it('reindex: false removes the endpoint and the header action', () => {
    const result = algoliaSearchPlugin(pluginConfig({ reindex: false }))(baseConfig()) as Config
    expect(result.endpoints ?? []).toHaveLength(0)
    expect(result.admin?.components?.actions).toBeUndefined()
  })

  it('reindex.button: false keeps the endpoint but hides the header action', () => {
    const result = algoliaSearchPlugin(pluginConfig({ reindex: { button: false } }))(
      baseConfig(),
    ) as Config
    expect(result.endpoints).toHaveLength(1)
    expect(result.admin?.components?.actions).toBeUndefined()
  })

  it('enabled: false returns the config untouched', () => {
    const incoming = baseConfig()
    const result = algoliaSearchPlugin(pluginConfig({ enabled: false }))(incoming) as Config
    expect(result.collections).toBe(incoming.collections)
    expect(result.endpoints).toBeUndefined()
    expect(result.custom).toBeUndefined()
  })

  it('missing credentials warn but keep everything registered (importMap stability)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = algoliaSearchPlugin(
        pluginConfig({ algolia: { apiKey: '', appId: '', index: '' } }),
      )(baseConfig()) as Config
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing algolia.appId'))
      const context = (result.custom as Record<string, AlgoliaSearchContext>)[pluginKey]
      expect(context.configured).toBe(false)
      expect(getCollection(result, 'pages').hooks?.afterChange).toHaveLength(2)
      expect(result.admin?.components?.actions).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('warns about configured collections that do not exist', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      algoliaSearchPlugin(pluginConfig({ collections: { ghosts: true } }))(baseConfig()) as Config
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"ghosts"'))
    } finally {
      warn.mockRestore()
    }
  })

  describe('indexes', () => {
    const twoIndexes = (overrides: Partial<AlgoliaSearchPluginConfig> = {}) =>
      algoliaSearchPlugin({
        algolia: { apiKey: 'key', appId: 'app' },
        indexes: {
          members: { collections: { pages: { splitContent: true }, tags: true }, index: 'm' },
          public: { collections: { pages: true }, index: 'p', indexSettings: { hitsPerPage: 5 } },
        },
        indexSettings: { hitsPerPage: 9 },
        ...overrides,
      })(baseConfig()) as Config
    const contextOf = (config: Config) =>
      (config.custom as Record<string, AlgoliaSearchContext>)[pluginKey]

    it('gives each index its own collections and settings, hooking each collection once', () => {
      const result = twoIndexes()
      const { members, public: publicIndex } = contextOf(result).indexes!
      expect([members.indexName, publicIndex.indexName]).toEqual(['m', 'p'])
      expect(Object.keys(members.collections)).toEqual(['pages', 'tags'])
      expect(Object.keys(publicIndex.collections)).toEqual(['pages'])
      expect(members.indexSettings).toMatchObject({ distinct: true, hitsPerPage: 9 })
      expect(publicIndex.indexSettings).toMatchObject({ hitsPerPage: 5 })
      expect(publicIndex.indexSettings).not.toHaveProperty('distinct')
      expect(getCollection(result, 'pages').hooks?.afterChange).toHaveLength(2)
      expect(getCollection(result, 'tags').hooks?.afterChange).toHaveLength(1)
      expect(result.admin?.components?.actions?.[0]).toMatchObject({
        clientProps: { collections: ['pages', 'tags'], countRecords: true },
      })
    })

    it('refuses two entries sharing an index, and mixing with the single-index options', () => {
      const same = { collections: { pages: true }, index: 'same' }
      expect(() => twoIndexes({ indexes: { members: same, public: same } })).toThrow('"same"')
      expect(() => twoIndexes({ collections: { pages: true } })).toThrow('one or the other')
    })

    it('pauses everything while any index has no name', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const unnamed = { collections: { pages: true }, index: undefined }
        const named = { collections: { pages: true }, index: 'm' }
        const context = contextOf(twoIndexes({ indexes: { members: named, public: unnamed } }))
        expect(context.configured).toBe(false)
        expect(context.indexes!.members.configured).toBe(false)
      } finally {
        warn.mockRestore()
      }
    })
  })

  it('keeps recordIndex filterable when an override limits the numeric attributes', () => {
    const result = algoliaSearchPlugin(
      pluginConfig({
        collections: { pages: { splitContent: true } },
        indexSettings: { numericAttributesForFiltering: ['year'] },
      }),
    )(baseConfig()) as Config
    const context = (result.custom as Record<string, AlgoliaSearchContext>)[pluginKey]
    expect(context.indexSettings).toMatchObject({
      attributeForDistinct: 'documentID',
      numericAttributesForFiltering: ['year', 'recordIndex'],
    })
  })

  it('rejects settings that could not do what they say', () => {
    const build = (overrides: Partial<AlgoliaSearchPluginConfig>) => () =>
      algoliaSearchPlugin(pluginConfig(overrides))(baseConfig())
    expect(build({ collections: { pages: { record: () => null, records: () => null } } })).toThrow(
      'both record and records',
    )
    expect(build({ reindex: { maxShrink: 50 } })).toThrow('between 0 and 1')
  })
})
