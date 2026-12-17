import type { CollectionConfig, ImageSize, PayloadRequest, UploadConfig, Where } from 'payload'

import type { ResolvedStore, StoreMap } from './stores.js'
import type { UploadRecord } from './types.js'

import { SharedUploadsError } from './errors.js'
import { collectionOptions, keyIn, prefixIn, signedDownloadsFor } from './stores.js'

type UploadHandler = NonNullable<UploadConfig['handlers']>[number]

/** Public collections are served straight from the bucket, not through Payload. */
export const isPublic = (map: StoreMap, slug: string): boolean =>
  Boolean(collectionOptions(map, slug).disablePayloadAccessControl)

/** Whether a collection's addresses are built by us, rather than left to Payload. */
export const hasDirectURLs = (map: StoreMap, slug: string): boolean =>
  isPublic(map, slug) || Boolean(collectionOptions(map, slug).generateFileURL)

export const fileURL = async ({
  collection,
  filename,
  folder,
  map,
  size,
  store,
}: {
  collection: CollectionConfig
  filename: string
  /** The record's folder, with the per-upload id on the end. */
  folder: string
  map: StoreMap
  size?: ImageSize
  store: ResolvedStore
}): Promise<string | undefined> => {
  if (!store.remote) {
    return undefined
  }
  const { generateFileURL } = collectionOptions(map, collection.slug)
  const key = keyIn(map, store, collection.slug, folder, filename)
  return generateFileURL
    ? generateFileURL({
        collection,
        filename,
        key,
        prefix: folder,
        size,
        store: store.name,
      })
    : store.remote.getURL({ filename, key })
}

/**
 * Borrows the official plugin's code for reading a file from a store that isn't the
 * current one, so ranges, caching and signed downloads behave as they do at home.
 *
 * It runs the plugin on a throwaway config holding only this collection and takes the one
 * upload handler it adds. Nothing else from that config is used, so it can't write.
 */
export const createReader = (
  map: StoreMap,
  store: ResolvedStore,
  collection: CollectionConfig,
): (() => Promise<UploadHandler>) => {
  let reader: Promise<UploadHandler> | undefined
  const build = async (): Promise<UploadHandler> => {
    if (!store.remote) {
      throw new SharedUploadsError(`"${store.name}" isn't a bucket, so it can't be read from here.`)
    }
    const plugin = store.remote.createPlugin(
      {
        alwaysInsertFields: true,
        collections: {
          [collection.slug]: {
            prefix: prefixIn(map, store, collection.slug),
            signedDownloads: signedDownloadsFor(map, collection.slug),
          },
        },
        enabled: true,
        useCompositePrefixes: map.useCompositePrefixes,
      },
      { credentials: store.credentials },
    )
    const upload = typeof collection.upload === 'object' ? collection.upload : {}
    const built = await plugin({
      collections: [{ ...collection, hooks: {}, upload: { ...upload, handlers: [] } }],
    } as never)
    const result = built.collections?.[0]?.upload
    const handlers = typeof result === 'object' ? (result.handlers ?? []) : []
    if (handlers.length !== 1 || !handlers[0]) {
      throw new SharedUploadsError(
        `The storage plugin for "${store.name}" added ${handlers.length} file handlers instead of one, so this version isn't supported.`,
      )
    }
    return handlers[0]
  }
  return () => (reader ??= build())
}

export type Readers = Map<string, () => Promise<UploadHandler>>

const readerKey = (store: ResolvedStore, slug: string): string => `${store.name}:${slug}`

export const createReaders = (map: StoreMap, collections: CollectionConfig[]): Readers => {
  const readers: Readers = new Map()
  for (const store of map.stores.values()) {
    if (store.remote) {
      for (const collection of collections) {
        readers.set(readerKey(store, collection.slug), createReader(map, store, collection))
      }
    }
  }
  return readers
}

/** The file itself, where a store answers with a signed address to fetch it from. */
export const followed = async (response: Response): Promise<Response> => {
  const location = response.headers.get('location')
  return location ? fetch(location) : response
}

/** Reads one file of a record from the store it's in. */
export const readFile = async ({
  collection,
  filename,
  headers,
  readers,
  record,
  req,
  store,
}: {
  collection: CollectionConfig
  filename: string
  headers?: Headers
  readers: Readers
  record: UploadRecord
  req: PayloadRequest
  store: ResolvedStore
}): Promise<Response> => {
  const reader = await readers.get(readerKey(store, collection.slug))?.()
  if (!reader) {
    return new Response(null, { status: 404, statusText: 'Not Found' })
  }
  return (await reader(req, {
    doc: record as never,
    headers: headers ?? new Headers(),
    params: { collection: collection.slug, filename },
  })) as Response
}

/** The record behind a file request. Payload has already checked the visitor may read it. */
export const findRecord = async ({
  collection,
  filename,
  prefix,
  req,
}: {
  collection: CollectionConfig
  filename: string
  prefix?: string
  req: PayloadRequest
}): Promise<undefined | UploadRecord> => {
  const sizes = typeof collection.upload === 'object' ? (collection.upload.imageSizes ?? []) : []
  const named = [
    { filename: { equals: filename } },
    ...sizes.map(({ name }) => ({ [`sizes.${name}.filename`]: { equals: filename } })),
  ]
  const where: Where =
    prefix === undefined ? { or: named } : { and: [{ or: named }, { prefix: { equals: prefix } }] }
  // The same order Payload looks in when it checks access: the records themselves, trash
  // included, then drafts. A draft can have a different file from the published record.
  const record = await req.payload.db.findOne({ collection: collection.slug, req, where })
  if (record || !collection.versions) {
    return (record ?? undefined) as undefined | UploadRecord
  }
  const { docs } = await req.payload.find({
    collection: collection.slug as never,
    depth: 0,
    draft: true,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    trash: true,
    where,
  })
  return docs[0] as undefined | UploadRecord
}
