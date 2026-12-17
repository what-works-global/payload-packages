import type { ClientUploadsConfig, CollectionOptions } from '@payloadcms/plugin-cloud-storage/types'
import type {
  CollectionConfig,
  ImageSize,
  PayloadRequest,
  Plugin,
  UploadCollectionSlug,
} from 'payload'

/** Passed to the official plugins as is. */
export type SignedDownloads =
  | {
      expiresIn?: number
      shouldUseSignedURL?: (args: {
        collection: CollectionConfig
        filename: string
        req: PayloadRequest
      }) => boolean | Promise<boolean>
    }
  | boolean

export type GenerateFileURLArgs = {
  collection: CollectionConfig
  filename: string
  /** The file's full path in its bucket. */
  key: string
  /** The record's own folder, as the official plugins give it. `key` has the whole path. */
  prefix?: string
  size?: ImageSize
  /** The name of the store the file is in. */
  store: string
}

export type SharedUploadsCollectionOptions = {
  /** As in the official plugins, and also told which store the file is in. */
  generateFileURL?: (args: GenerateFileURLArgs) => Promise<string> | string
  signedDownloads?: SignedDownloads
} & Pick<CollectionOptions, 'disablePayloadAccessControl' | 'prefix'>

export type SharedUploadsCollections = Partial<
  Record<UploadCollectionSlug, SharedUploadsCollectionOptions | true>
>

/** What every official storage plugin accepts, whichever provider it's for. */
export type StoragePluginOptions = {
  alwaysInsertFields: true
  clientUploads?: ClientUploadsConfig
  collections: Partial<
    Record<
      UploadCollectionSlug,
      { signedDownloads?: SignedDownloads } & Omit<CollectionOptions, 'adapter'>
    >
  >
  enabled: boolean
  useCompositePrefixes?: boolean
}

/**
 * A bucket. `s3Store` makes one. Another provider's needs only its official storage
 * plugin and a way to write a file's address.
 */
export type RemoteStore = {
  /** For `locateUpload`, where the provider has buckets. */
  bucket?: string
  /**
   * Builds the official storage plugin, writing to this bucket. Pass every option on,
   * `enabled` included: it's how the plugin is kept off in development.
   */
  createPlugin: (options: StoragePluginOptions, overrides: { credentials?: unknown }) => Plugin
  /** A file's public address. */
  getURL: (args: { filename: string; key: string }) => Promise<string> | string
  /**
   * Says where the bucket is, the same way every time. Two stores with the same one are
   * refused, because each would treat the other's files as its own.
   */
  location?: string
  type: 'remote'
}

/** Files on this computer. Nobody else can see them. */
export type DiskStore = {
  /** Defaults to each collection's own `staticDir`. */
  dir?: string
  type: 'disk'
}

/** A folder inside another store's bucket. */
export type FolderStore<Name extends string = string> = {
  /** Credentials that can only change this folder. Without them, the other store's are used. */
  credentials?: unknown
  folder: string
  in: Name
}

export type Store<Name extends string = string> = DiskStore | FolderStore<Name> | RemoteStore

type StoreNames<Stores> = keyof Stores & string

export type SharedUploadsOptions<Stores extends Record<string, unknown>> =
  ('production' extends StoreNames<Stores>
    ? {
        /** Who owns files with no label, which is every file from before this plugin. */
        unlabelled?: StoreNames<Stores>
      }
    : {
        /** Who owns files with no label, which is every file from before this plugin. */
        unlabelled: StoreNames<Stores>
      }) & {
    clientUploads?: ClientUploadsConfig
    /** The upload collections to handle, with the same options the official plugins take. */
    collections: SharedUploadsCollections
    /**
     * The store this environment uses: files are added and deleted only here. Always
     * required. Don't use `NODE_ENV` for it: that's `production` for a production build on a
     * laptop and for a Vercel preview.
     */
    // `string & {}` keeps the suggestions while still taking `process.env.ANYTHING`.
    current: 'development' | ({} & string) | StoreNames<Stores> | undefined
    /** For private files. A collection can set its own. */
    signedDownloads?: SignedDownloads
    /**
     * Every place files can be. `development`, on local disk, is added unless you define it.
     */
    stores: { [Name in keyof Stores]: Store<StoreNames<Stores>> }
    useCompositePrefixes?: boolean
  }

/** The stored fields that say where an upload is. */
export type UploadRecord = {
  _objectKey?: null | string
  filename?: null | string
  id?: number | string
  mimeType?: null | string
  prefix?: null | string
  sizes?: null | Record<
    string,
    { filename?: null | string; mimeType?: null | string } | null | undefined
  >
  storedIn?: null | string
}
