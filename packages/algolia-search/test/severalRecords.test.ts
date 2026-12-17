import type {
  BasePayload,
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  SanitizedCollectionConfig,
} from 'payload'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AlgoliaSearchContext, CollectionSearchOptions } from '../src/index.js'

import {
  buildSearchRecords,
  pluginKey,
  runAlgoliaReindex,
  syncAfterChange,
  syncAfterDelete,
} from '../src/index.js'
import { FakeAlgolia } from './fakeAlgolia.js'
import { makeContext, pagesCollection } from './helpers.js'

type Doc = Record<string, unknown>
type Section = { members?: boolean; text: string; title: string }

const sectionsOf =
  (audience: 'members' | 'public'): CollectionSearchOptions['records'] =>
  ({ defaultRecord, doc }) =>
    (doc.sections as Section[])
      .filter((section) => audience === 'members' || !section.members)
      .map((section) => ({
        content: section.text,
        section: section.title,
        title: defaultRecord.title,
      }))

const page = (id: number, sections: Section[], rest: Doc = {}): Doc => ({
  id,
  _status: 'published',
  sections,
  title: `Page ${id}`,
  ...rest,
})

const overview = { text: 'Founded in 1920', title: 'Overview' }
const partners = { text: 'Partner list', title: 'Partners' }
const staff = { members: true, text: 'Secret staff notes', title: 'Staff' }

let algolia: FakeAlgolia
let logError: ReturnType<typeof vi.fn>

beforeEach(() => {
  algolia = new FakeAlgolia()
  logError = vi.fn()
})

const contextWith = (
  pages: CollectionSearchOptions,
  overrides: Partial<AlgoliaSearchContext> = {},
) => makeContext({ collections: { pages }, getClient: algolia.getClient, ...overrides })

const makeReq = (published?: Doc) => ({
  payload: {
    findByID: vi.fn(() => Promise.resolve(published ?? { _status: 'draft' })),
    logger: { error: logError },
  },
})

const save = (context: AlgoliaSearchContext, doc: Doc, previousDoc: Doc = { id: doc.id }) =>
  syncAfterChange(context)({
    collection: pagesCollection,
    doc,
    previousDoc,
    req: makeReq(),
  } as unknown as Parameters<CollectionAfterChangeHook>[0])

const remove = (context: AlgoliaSearchContext, id: number) =>
  syncAfterDelete(context)({
    id,
    collection: pagesCollection,
    doc: { id },
    req: makeReq(),
  } as unknown as Parameters<CollectionAfterDeleteHook>[0])

const ids = (indexName = 'test-index') =>
  algolia
    .records(indexName)
    .map((record) => record.objectID)
    .sort()

describe('records: several per document', () => {
  it('saves one per item, with keys a callback cannot override', async () => {
    const context = contextWith({
      records: () => [
        { _tags: ['mine'], objectID: 'nope', section: 'a' },
        { collection: 'nope', documentID: 'nope', recordIndex: 9, section: 'b' },
      ],
    })
    await save(context, page(1, []))
    expect(algolia.records('test-index')).toEqual([
      {
        _tags: ['pages:1', 'mine'],
        collection: 'pages',
        documentID: 'pages:1',
        objectID: 'pages:1',
        recordIndex: 0,
        section: 'a',
      },
      {
        _tags: ['pages:1'],
        collection: 'pages',
        documentID: 'pages:1',
        objectID: 'pages:1#1',
        recordIndex: 1,
        section: 'b',
      },
    ])
  })

  it('drops the leftovers when a document gets shorter, and only its own', async () => {
    const context = contextWith({ records: sectionsOf('members') })
    await save(context, page(1, [overview, partners, staff]))
    await save(context, page(11, [overview, partners, staff]))
    await save(context, page(1, [partners]))
    expect(ids()).toEqual(['pages:1', 'pages:11', 'pages:11#1', 'pages:11#2'])
    expect(algolia.records('test-index')[0].section).toBe('Partners')
  })

  it('never leaves the document missing while it is being replaced', async () => {
    const context = contextWith({ records: sectionsOf('members') })
    await save(context, page(1, [overview, partners]))
    const seen: number[] = []
    const { deleteBy, saveObjects } = algolia.client
    algolia.client.saveObjects = async (args) => {
      await saveObjects(args)
      seen.push(algolia.records('test-index').length)
      return {}
    }
    algolia.client.deleteBy = (args) => {
      seen.push(algolia.records('test-index').length)
      return deleteBy(args)
    }
    await save(context, page(1, [staff]))
    expect(seen).toEqual([2, 2])
    expect(ids()).toEqual(['pages:1'])
  })

  it.each([
    ['unpublished', (c: AlgoliaSearchContext) => save(c, page(1, [], { _status: 'draft' }))],
    ['trashed', (c: AlgoliaSearchContext) => save(c, page(1, [], { deletedAt: '2026-01-01' }))],
    ['deleted', (c: AlgoliaSearchContext) => remove(c, 1)],
    ['left with nothing to index', (c: AlgoliaSearchContext) => save(c, page(1, []))],
  ])('removes every record once %s, without any index settings', async (_, action) => {
    const context = contextWith({ records: sectionsOf('members') }, { indexSettings: false })
    await save(context, page(1, [overview, partners, staff]))
    await save(context, page(2, [overview]))
    await action(context)
    expect(ids()).toEqual(['pages:2'])
  })

  it('removes the single record saved before the collection used `records`', async () => {
    await save(contextWith({}), page(1, [overview]))
    expect(algolia.records('test-index')[0]._tags).toBeUndefined()
    await remove(contextWith({ records: sectionsOf('members') }), 1)
    expect(ids()).toEqual([])
  })

  it('keeps the default record when the callback returns undefined', async () => {
    await save(contextWith({ records: () => undefined }), page(1, [], { body: 'Body' }))
    expect(algolia.records('test-index')).toMatchObject([{ content: 'Body', title: 'Page 1' }])
  })

  it('groups the other collections of that index too, so none is left ungrouped', async () => {
    const context = makeContext({
      collections: { pages: {}, tags: { splitContent: true } },
      getClient: algolia.getClient,
    })
    await save(context, page(1, []))
    expect(algolia.records('test-index')).toEqual([
      { collection: 'pages', documentID: 'pages:1', objectID: 'pages:1', title: 'Page 1' },
    ])
  })
})

describe('splitContent', () => {
  const body = ['First paragraph.', 'Second paragraph.', 'Third paragraph.'].join('\n\n')

  it('keeps all the text, divided at paragraph ends, with the title on each part', async () => {
    const options = { contentLimit: 36, splitContent: true }
    await save(contextWith(options), page(1, [], { body }))
    expect(algolia.records('test-index')).toMatchObject([
      { content: 'First paragraph. Second paragraph.', recordIndex: 0, title: 'Page 1' },
      { content: 'Third paragraph.', recordIndex: 1, title: 'Page 1' },
    ])
    // without it, the same text is cut
    await save(contextWith({ contentLimit: 36 }), page(2, [], { body }))
    expect(algolia.indexes['test-index'].get('pages:2')?.content).toHaveLength(36)
  })

  it('divides what `record` and `records` return, keeping their attributes', async () => {
    const options = { contentLimit: 36, splitContent: true }
    const build = (pages: CollectionSearchOptions) =>
      buildSearchRecords({
        collection: pagesCollection,
        context: contextWith(pages),
        doc: page(1, [{ text: body, title: 'Long' }, overview], { body }),
      })
    expect(
      await build({ ...options, record: ({ defaultRecord }) => ({ ...defaultRecord, kind: 'x' }) }),
    ).toMatchObject([{ kind: 'x' }, { kind: 'x' }])
    expect(await build({ ...options, records: sectionsOf('members') })).toMatchObject([
      { objectID: 'pages:1', section: 'Long' },
      { objectID: 'pages:1#1', section: 'Long' },
      { objectID: 'pages:1#2', section: 'Overview' },
    ])
    expect(await build({ ...options, record: () => null })).toEqual([])
  })

  it('sees the paragraphs of Lexical rich text', async () => {
    const paragraph = (text: string) => ({ type: 'paragraph', children: [{ type: 'text', text }] })
    const records = await buildSearchRecords({
      collection: {
        slug: 'news',
        fields: [{ name: 'content', type: 'richText' }],
      } as unknown as SanitizedCollectionConfig,
      context: makeContext({ collections: { news: { contentLimit: 24, splitContent: true } } }),
      doc: {
        id: 1,
        content: { root: { type: 'root', children: body.split('\n\n').map(paragraph) } },
      },
    })
    expect(records.map((record) => record.content)).toEqual([
      'First paragraph.',
      'Second paragraph.',
      'Third paragraph.',
    ])
  })
})

describe('indexes: public and members apart', () => {
  const twoIndexes = (): AlgoliaSearchContext => {
    const context = makeContext({ collections: {}, getClient: algolia.getClient, indexName: '' })
    context.indexes = {
      members: {
        ...contextWith({ records: sectionsOf('members') }),
        indexName: 'members-index',
      },
      public: {
        ...contextWith({ records: sectionsOf('public') }),
        indexName: 'public-index',
      },
    }
    return context
  }

  it('writes each index from its own callback', async () => {
    await save(twoIndexes(), page(1, [overview, staff]))
    expect(algolia.records('members-index')).toHaveLength(2)
    expect(algolia.records('public-index')).toHaveLength(1)
    expect(JSON.stringify(algolia.records('public-index'))).not.toContain('Secret')
  })

  it('takes a section out of public search once it becomes members-only', async () => {
    await save(twoIndexes(), page(1, [overview, partners]))
    await save(twoIndexes(), page(1, [overview, { ...partners, members: true }]))
    expect(algolia.records('public-index').map((record) => record.section)).toEqual(['Overview'])
    expect(algolia.records('members-index')).toHaveLength(2)
  })

  it('still removes from one index when the other is failing', async () => {
    await save(twoIndexes(), page(1, [overview]))
    algolia.failing.add('members-index')
    await remove(twoIndexes(), 1)
    expect(ids('public-index')).toEqual([])
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError.mock.calls[0][0].msg).toContain('members-index')
  })

  it('still writes one index when the other callback throws', async () => {
    const context = twoIndexes()
    context.indexes!.members.collections.pages.records = () => {
      throw new Error('boom')
    }
    await save(context, page(1, [overview]))
    expect(ids('public-index')).toEqual(['pages:1'])
    expect(logError).toHaveBeenCalledTimes(1)
  })

  it('rebuilds both, reading each document once', async () => {
    const context = twoIndexes()
    const find = vi.fn(() =>
      Promise.resolve({ docs: [page(1, [overview, staff])], hasNextPage: false }),
    )
    const result = await runAlgoliaReindex({
      collections: { pages: { config: pagesCollection } },
      config: { custom: { [pluginKey]: context } },
      find,
    } as unknown as BasePayload)
    expect(find).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ indexed: { pages: 3 }, mode: 'all', total: 3 })
    expect(algolia.records('members-index')).toHaveLength(2)
    expect(algolia.records('public-index')).toHaveLength(1)
  })
})
