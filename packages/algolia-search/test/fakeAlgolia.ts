import type { AlgoliaClient, AlgoliaIndexSettings, SearchRecord } from '../src/index.js'

type Filtered = { filters?: string }

/**
 * An in-memory Algolia, for asserting what ends up in an index rather than
 * which calls were made. Filters follow the documented rules: `_tags` and
 * numbers always work, while any other attribute matches nothing unless it is
 * listed in `attributesForFaceting`.
 */
export class FakeAlgolia {
  readonly indexes: Record<string, Map<string, SearchRecord>> = {}
  readonly settings: Record<string, AlgoliaIndexSettings> = {}
  readonly client = {
    deleteBy: ({ deleteByParams, indexName }: { deleteByParams: Filtered; indexName: string }) => {
      const index = this.open(indexName)
      for (const record of this.matching(indexName, deleteByParams.filters)) {
        index.delete(record.objectID)
      }
      return Promise.resolve({})
    },
    deleteObject: ({ indexName, objectID }: { indexName: string; objectID: string }) => {
      if (this.failing.has(indexName)) {
        return Promise.reject(new Error(`${indexName} is down`))
      }
      this.open(indexName).delete(objectID)
      return Promise.resolve({})
    },
    replaceAllObjects: (args: { indexName: string; objects: SearchRecord[] }) => {
      this.indexes[args.indexName] = new Map()
      return this.save(args.indexName, args.objects)
    },
    saveObject: (args: { body: SearchRecord; indexName: string }) =>
      this.save(args.indexName, [args.body]),
    saveObjects: (args: { indexName: string; objects: SearchRecord[] }) =>
      this.save(args.indexName, args.objects),
    searchSingleIndex: (args: { indexName: string; searchParams: Filtered }) =>
      this.indexes[args.indexName]
        ? Promise.resolve({
            nbHits: this.matching(args.indexName, args.searchParams.filters).length,
          })
        : Promise.reject(Object.assign(new Error('Index does not exist'), { status: 404 })),
    setSettings: (args: { indexName: string; indexSettings: AlgoliaIndexSettings }) => {
      this.settings[args.indexName] = { ...this.settings[args.indexName], ...args.indexSettings }
      return Promise.resolve({})
    },
  }

  readonly failing = new Set<string>()

  readonly getClient = () => this.client as unknown as AlgoliaClient

  private matching(indexName: string, filters = ''): SearchRecord[] {
    const facets = this.settings[indexName]?.attributesForFaceting ?? []
    const conditions = filters ? filters.split(' AND ') : []
    return this.records(indexName).filter((record) =>
      conditions.every((condition) => {
        const atLeast = /^(\w+) >= (\d+)$/.exec(condition)
        if (atLeast) {
          const value = record[atLeast[1]]
          return typeof value === 'number' && value >= Number(atLeast[2])
        }
        const equals = /^(\w+):"(.*)"$/.exec(condition)
        if (!equals) {
          throw new Error(`unsupported filter: ${condition}`)
        }
        const [, attribute, value] = equals
        if (attribute !== '_tags' && !facets.includes(`filterOnly(${attribute})`)) {
          return false
        }
        return [record[attribute]].flat().includes(value.replace(/\\(.)/g, '$1'))
      }),
    )
  }

  private open(indexName: string): Map<string, SearchRecord> {
    return (this.indexes[indexName] ??= new Map())
  }

  private save(indexName: string, records: SearchRecord[]): Promise<object> {
    if (this.failing.has(indexName)) {
      return Promise.reject(new Error(`${indexName} is down`))
    }
    for (const record of records) {
      this.open(indexName).set(record.objectID, record)
    }
    return Promise.resolve({})
  }

  records(indexName: string): SearchRecord[] {
    return [...(this.indexes[indexName]?.values() ?? [])]
  }
}
