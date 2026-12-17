import { buildStoragePathData } from '@payloadcms/plugin-cloud-storage/utilities'
import path, { posix } from 'node:path'

import type {
  FolderStore,
  RemoteStore,
  SharedUploadsCollectionOptions,
  SharedUploadsCollections,
  SignedDownloads,
  Store,
  UploadRecord,
} from './types.js'

import { SharedUploadsError } from './errors.js'

export type ResolvedStore = {
  credentials?: unknown
  /** Disk stores only. */
  dir?: string
  /** The folder this store keeps to, or '' for the whole bucket. */
  folder: string
  name: string
  remote?: RemoteStore
  /** The store that owns the bucket. Two stores with the same one share a bucket. */
  root: string
}

export type StoreMap = {
  collections: SharedUploadsCollections
  current: ResolvedStore
  signedDownloads?: SignedDownloads
  stores: Map<string, ResolvedStore>
  unlabelled: ResolvedStore
  useCompositePrefixes: boolean
}

const isFolder = (store: Store): store is FolderStore => 'in' in store

const cleanFolder = (folder: string): string =>
  folder
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/')

const list = (names: Iterable<string>): string => [...names].map((name) => `"${name}"`).join(', ')

/** Every store has to have somewhere of its own, or it could delete another's files. */
const assertSeparate = (map: StoreMap): void => {
  const buckets = new Map<string, string>()
  for (const { name, folder, remote } of map.stores.values()) {
    const location = remote?.location ?? remote?.bucket
    if (folder || !location) {
      continue
    }
    const other = buckets.get(location)
    if (other) {
      throw new SharedUploadsError(
        `"${other}" and "${name}" both use the bucket "${remote?.bucket}", so each would delete and replace the other's files. If they're meant to share it, give one a folder: \`{ in: '${map.unlabelled.name}', folder: '…' }\`.`,
      )
    }
    buckets.set(location, name)
  }
  for (const store of map.stores.values()) {
    for (const slug of store.remote ? Object.keys(map.collections) : []) {
      const key = keyIn(map, store, slug, '', 'file')
      if (!isInside(map, store, key)) {
        throw new SharedUploadsError(
          `"${store.name}" would keep "${slug}" in "${posix.dirname(key)}", which isn't a folder of its own${store.folder ? '. Use a folder name with only letters, numbers and dashes' : `: another store uses it. Give that store a different folder`}.`,
        )
      }
    }
  }
}

export const resolveStores = ({
  collections,
  current,
  signedDownloads,
  stores: given,
  unlabelled = 'production',
  useCompositePrefixes = false,
}: {
  collections: SharedUploadsCollections
  current: string | undefined
  signedDownloads?: SignedDownloads
  stores: Record<string, Store>
  unlabelled?: string
  useCompositePrefixes?: boolean
}): StoreMap => {
  const defined: Record<string, Store> = { development: { type: 'disk' }, ...given }
  const stores = new Map<string, ResolvedStore>()

  for (const [name, store] of Object.entries(defined)) {
    if (!isFolder(store)) {
      stores.set(name, {
        name,
        dir: store.type === 'disk' ? store.dir : undefined,
        folder: '',
        remote: store.type === 'remote' ? store : undefined,
        root: name,
      })
      continue
    }
    const parent = defined[store.in]
    if (!parent || isFolder(parent) || parent.type !== 'remote') {
      throw new SharedUploadsError(
        `The store "${name}" is in "${store.in}", which isn't a store with its own bucket.`,
      )
    }
    const folder = cleanFolder(store.folder)
    if (!folder) {
      throw new SharedUploadsError(
        `The store "${name}" needs a folder, so its files stay apart from "${store.in}".`,
      )
    }
    stores.set(name, {
      name,
      credentials: store.credentials,
      folder,
      remote: parent,
      root: store.in,
    })
  }

  const owner = stores.get(unlabelled)
  if (!owner) {
    throw new SharedUploadsError(
      `\`unlabelled\` is "${unlabelled}", which isn't in \`stores\`. Set it to the store that owns your existing files: ${list(Object.keys(given))}.`,
    )
  }
  const now = current ? stores.get(current) : undefined
  if (!now) {
    throw new SharedUploadsError(
      `${current ? `\`current\` is "${current}", which isn't in \`stores\`` : '`current` is empty'}. It must be one of ${list(stores.keys())}. It's never guessed, because guessing wrong could delete production's files.`,
    )
  }
  const map: StoreMap = {
    collections,
    current: now,
    signedDownloads,
    stores,
    unlabelled: owner,
    useCompositePrefixes,
  }
  assertSeparate(map)
  return map
}

export const collectionOptions = (map: StoreMap, slug: string): SharedUploadsCollectionOptions => {
  const options = map.collections[slug]
  return typeof options === 'object' ? options : {}
}

/**
 * Whether a collection's private files are sent through signed addresses. The official
 * plugins ignore the shared setting for any collection with options of its own, so it's
 * worked out here and always passed for each one.
 */
export const signedDownloadsFor = (map: StoreMap, slug: string): SignedDownloads =>
  collectionOptions(map, slug).signedDownloads ?? map.signedDownloads ?? false

/** The folder a store keeps a collection's files in. */
export const prefixIn = (map: StoreMap, store: ResolvedStore, slug: string): string | undefined => {
  const { prefix } = collectionOptions(map, slug)
  return store.folder ? path.posix.join(store.folder, prefix ?? '') : prefix
}

/** The store a record's file is in, or undefined if its label names one we don't have. */
export const storeOf = (
  map: StoreMap,
  record: null | undefined | UploadRecord,
): ResolvedStore | undefined =>
  record?.storedIn ? map.stores.get(record.storedIn) : map.unlabelled

/** The record's folder as the official plugins work it out, with the per-upload id on the end. */
export const folderOf = (record: UploadRecord): string =>
  [record.prefix, record._objectKey].filter(Boolean).join('/')

/** The full path of a file, from the function the official plugins use to read and delete. */
export const keyIn = (
  map: StoreMap,
  store: ResolvedStore,
  slug: string,
  folder: string,
  filename: string,
): string =>
  buildStoragePathData({
    collectionPrefix: prefixIn(map, store, slug),
    docPrefix: folder,
    filename,
    useCompositePrefixes: map.useCompositePrefixes,
  }).storageFilePath

/**
 * Whether a path belongs to a store. Where stores share a bucket, the one with the most
 * specific folder owns the path.
 */
export const isInside = (map: StoreMap, store: ResolvedStore, key: string): boolean => {
  let owner: ResolvedStore | undefined
  for (const candidate of map.stores.values()) {
    if (
      candidate.root === store.root &&
      (!candidate.folder || key.startsWith(`${candidate.folder}/`)) &&
      (!owner || candidate.folder.length > owner.folder.length)
    ) {
      owner = candidate
    }
  }
  return owner?.name === store.name
}

/** Every file a record has: the original and its sizes. */
export const filenamesOf = (record: UploadRecord): string[] =>
  [record.filename, ...Object.values(record.sizes ?? {}).map((size) => size?.filename)].filter(
    (filename): filename is string => Boolean(filename),
  )
