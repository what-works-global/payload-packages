import type {
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
  CollectionConfig,
  Config,
  Endpoint,
  PayloadRequest,
  Plugin,
  SanitizedCollectionConfig,
  UploadCollectionSlug,
  UploadConfig,
} from 'payload'

import fs from 'node:fs/promises'
import path from 'node:path'
import { APIError, getLatestCollectionVersion } from 'payload'

import type { SharedUploadsRegistry } from './locateUpload.js'
import type { CopyCheck } from './state.js'
import type { ResolvedStore, StoreMap } from './stores.js'
import type {
  SharedUploadsCollections,
  SharedUploadsOptions,
  StoragePluginOptions,
  Store,
  UploadRecord,
} from './types.js'

import { ADAPTER_NAME, CLEAR_MARK, STORED_IN } from './constants.js'
import { SharedUploadsError } from './errors.js'
import {
  rememberRestoredFolder,
  storedInField,
  withAddresses,
  withPrefixDefault,
  withRestoredFolder,
} from './fields.js'
import {
  createReaders,
  fileURL,
  findRecord,
  followed,
  hasDirectURLs,
  isPublic,
  type Readers,
  readFile,
} from './files.js'
import { assertIdle, guardCollection } from './guard.js'
import { createCopyCheck, hasCopyMark } from './state.js'
import {
  collectionOptions,
  folderOf,
  prefixIn,
  resolveStores,
  signedDownloadsFor,
  storeOf,
} from './stores.js'

const SWITCH_ENV_FIELD = 'createdDuringDevelopment'

const uploadOf = (collection: CollectionConfig): UploadConfig =>
  typeof collection.upload === 'object' ? collection.upload : {}

const hasField = (collection: CollectionConfig, name: string): boolean =>
  collection.fields.some((field) => 'name' in field && field.name === name)

/** The checks that can be made before anything is built. */
const assertReady = (config: Config, slugs: string[]): void => {
  for (const slug of slugs) {
    const collection = config.collections?.find((candidate) => candidate.slug === slug)
    if (!collection?.upload) {
      throw new SharedUploadsError(
        `"${slug}" isn't an upload collection. If another plugin adds it, list that plugin first.`,
      )
    }
    const { adapter } = uploadOf(collection)
    if (adapter) {
      throw new SharedUploadsError(
        `"${slug}" is already handled by the "${adapter}" storage plugin. Remove it: it would delete files without checking who owns them.`,
      )
    }
    if (hasField(collection, SWITCH_ENV_FIELD)) {
      throw new SharedUploadsError(
        `@whatworks/payload-switch-env is still handling "${slug}". Remove it before adding this plugin.`,
      )
    }
  }
}

/**
 * The same checks on the finished config, because another plugin can come later in the
 * list. Ours is the last adapter name unless something has replaced it.
 */
const assertStillReady = (
  collections: { fields: unknown[]; slug: string; upload?: unknown }[],
  slugs: string[],
): void => {
  for (const slug of slugs) {
    const collection = collections.find((candidate) => candidate.slug === slug)
    const adapter = (collection?.upload as undefined | UploadConfig)?.adapter
    if (adapter !== ADAPTER_NAME) {
      throw new SharedUploadsError(
        `Another storage plugin ("${adapter}") was added to "${slug}" after this one. Remove it: it would delete files without checking who owns them.`,
      )
    }
    if (collection && hasField(collection as CollectionConfig, SWITCH_ENV_FIELD)) {
      throw new SharedUploadsError(
        `@whatworks/payload-switch-env was added to "${slug}" after this plugin. Remove it.`,
      )
    }
  }
}

const WRONG_ENVIRONMENT =
  'This database is a copy, but the app is set to the store that owns the original files. Uploads and file deletes are turned off.'

/**
 * Runs before anything that writes. The other plugins are checked here as well as at
 * start-up, which hot reload and `disableOnInit` both skip.
 */
const refuseOtherPlugins = (slugs: string[]): CollectionBeforeOperationHook => {
  const checked = new WeakSet<object>()
  return ({ operation, req }) => {
    if (!['create', 'delete', 'restoreVersion', 'update'].includes(operation)) {
      return
    }
    const { config } = req.payload
    if (!checked.has(config)) {
      assertStillReady(config.collections as never, slugs)
      checked.add(config)
    }
  }
}

/**
 * By now Payload has every file it's going to save. Some don't come with the request: it
 * fetches the original to crop, refocus or duplicate, and anything from a pasted address.
 */
const refuseFiles =
  (isMislabelledCopy: CopyCheck): CollectionBeforeChangeHook =>
  async ({ data, req }) => {
    if (req.file && (await isMislabelledCopy(req))) {
      throw new APIError(WRONG_ENVIRONMENT, 403, null, true)
    }
    return data
  }

/** Direct uploads reach the bucket before Payload sees a document, so they're refused here. */
const refuseSigning =
  (isMislabelledCopy: CopyCheck, endpoint: Endpoint): Endpoint['handler'] =>
  async (req) =>
    (await isMislabelledCopy(req))
      ? Response.json({ errors: [{ message: WRONG_ENVIRONMENT }] }, { status: 403 })
      : endpoint.handler(req)

type OperationArgs = {
  data?: Partial<UploadRecord>
  duplicateFromID?: number | string
  id?: number | string
}

/**
 * Payload crops and duplicates a file by reading the original from local disk. When the
 * original is in a bucket, this fetches that one file first.
 */
const fetchOriginal =
  ({
    collection,
    map,
    readers,
  }: {
    collection: CollectionConfig
    map: StoreMap
    readers: Readers
  }): CollectionBeforeOperationHook =>
  async ({ args: given, operation, req }) => {
    const args = given as OperationArgs
    const isEdit =
      operation === 'update' &&
      args.id !== undefined &&
      !req.file &&
      Boolean(req.query?.uploadEdits ?? (args.data && 'focalX' in args.data))
    const id = operation === 'create' ? args.duplicateFromID : isEdit ? args.id : undefined
    if (id === undefined) {
      return
    }
    const { config } = req.payload.collections[collection.slug as never] as {
      config: SanitizedCollectionConfig
    }
    // A draft can have a newer file than the published record.
    const record = (await getLatestCollectionVersion({
      id,
      config,
      payload: req.payload,
      query: { collection: collection.slug, req, where: { id: { equals: id } } },
      req,
    })) as undefined | UploadRecord
    const store = storeOf(map, record)
    const directory = config.upload?.staticDir
    if (!record?.filename || !directory || !store?.remote) {
      return
    }
    // Always fetched again. A file that's already here can be left over from before the
    // database was last refreshed, when this record had been given a new file.
    const inUse = await req.payload.db.findOne({
      collection: collection.slug,
      req,
      where: {
        and: [
          { filename: { equals: record.filename } },
          { [STORED_IN]: { equals: map.current.name } },
        ],
      },
    })
    if (inUse) {
      throw new APIError(
        `Another upload on this computer is also called "${record.filename}". Rename that one first.`,
        409,
        null,
        true,
      )
    }
    const response = await download({ collection, map, readers, record, req, store })
    if (response?.ok) {
      const target = path.resolve(directory, path.basename(record.filename))
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, Buffer.from(await response.arrayBuffer()))
    }
  }

const download = async ({
  collection,
  map,
  readers,
  record,
  req,
  store,
}: {
  collection: CollectionConfig
  map: StoreMap
  readers: Readers
  record: UploadRecord
  req: PayloadRequest
  store: ResolvedStore
}): Promise<Response | undefined> => {
  const filename = record.filename as string
  if (isPublic(map, collection.slug)) {
    const url = await fileURL({ collection, filename, folder: folderOf(record), map, store })
    return url ? fetch(url) : undefined
  }
  return followed(await readFile({ collection, filename, readers, record, req, store }))
}

/**
 * Serves a file that's in another store. It runs before the official handler, and steps
 * aside for anything in the current one.
 */
const serveFromOtherStores =
  (map: StoreMap, collection: CollectionConfig, readers: Readers) =>
  async (
    req: PayloadRequest,
    {
      doc,
      headers,
      params,
    }: {
      doc?: unknown
      headers?: Headers
      params: { clientUploadContext?: unknown; filename: string; prefix?: string }
    },
  ): Promise<Response | undefined> => {
    if ('clientUploadContext' in params) {
      return undefined
    }
    const { filename, prefix } = params
    const given = doc as undefined | UploadRecord
    const record = given?.filename ? given : await findRecord({ collection, filename, prefix, req })
    const store = storeOf(map, record)
    if (!record || store?.name === map.current.name) {
      return undefined
    }
    return store
      ? readFile({ collection, filename, headers, readers, record, req, store })
      : new Response(null, { status: 404, statusText: 'Not Found' })
  }

/**
 * Shows every environment production's uploads without copying them, and never lets one
 * delete or replace a file it didn't store.
 */
export const sharedUploads = <const Stores extends Record<string, unknown>>(
  options: SharedUploadsOptions<Stores>,
): Plugin => {
  const map = resolveStores({
    ...options,
    stores: options.stores as Record<string, Store>,
  })
  const slugs = Object.keys(map.collections)
  const { current } = map
  const isMislabelledCopy = createCopyCheck(current.name === map.unlabelled.name)

  /** Options for the official plugin. It runs once on the app, for the current store. */
  const officialOptions = (): StoragePluginOptions => ({
    alwaysInsertFields: true,
    clientUploads: options.clientUploads,
    collections: Object.fromEntries(
      slugs.map((slug) => {
        const { disablePayloadAccessControl } = collectionOptions(map, slug)
        return [
          slug,
          {
            ...(disablePayloadAccessControl ? { disablePayloadAccessControl } : {}),
            signedDownloads: signedDownloadsFor(map, slug),
            ...(hasDirectURLs(map, slug)
              ? {
                  generateFileURL: ({ collection, filename, prefix, size }) =>
                    fileURL({
                      collection,
                      filename,
                      folder: prefix ?? '',
                      map,
                      size,
                      store: current,
                    }) as Promise<string>,
                }
              : {}),
            prefix: prefixIn(map, current, slug),
          } satisfies StoragePluginOptions['collections'][UploadCollectionSlug],
        ]
      }),
    ) as StoragePluginOptions['collections'],
    enabled: Boolean(current.remote),
    useCompositePrefixes: map.useCompositePrefixes,
  })

  return async (incoming) => {
    assertReady(incoming, slugs)
    const isOurs = (collection: CollectionConfig) => slugs.includes(collection.slug)
    const originals = (incoming.collections ?? []).filter(isOurs)
    const readers = createReaders(map, originals)

    const prepared = (incoming.collections ?? []).map((collection): CollectionConfig => {
      if (!isOurs(collection)) {
        return collection
      }
      const upload = uploadOf(collection)
      // Payload deletes local files that share a name with a deleted record, whichever store
      // it's in. Giving each bucket its own folder keeps that away from a laptop's uploads.
      const staticDir = current.remote
        ? path.resolve('.shared-uploads', current.name, collection.slug)
        : current.dir
          ? path.resolve(current.dir, collection.slug)
          : upload.staticDir
      return {
        ...collection,
        fields: [...collection.fields, storedInField(map)],
        forceSelect: {
          ...collection.forceSelect,
          filename: true,
          mimeType: true,
          [STORED_IN]: true,
          ...(upload.imageSizes?.length ? { sizes: true } : {}),
        } as CollectionConfig['forceSelect'],
        upload: {
          ...upload,
          ...(staticDir ? { staticDir } : {}),
          // Off in the site's own config when it expects every file to go to a bucket.
          ...(current.remote ? {} : { disableLocalStorage: false }),
        },
      }
    })

    const endpoints = new Set(incoming.endpoints)
    // With local disk as the current store, the official plugin is turned off but still adds
    // its fields, so every environment has the same ones. Any bucket can build it for that.
    const builder = current.remote ?? [...map.stores.values()].find((store) => store.remote)?.remote
    const built = builder
      ? await builder.createPlugin(officialOptions(), { credentials: current.credentials })({
          ...incoming,
          collections: prepared,
        })
      : { ...incoming, collections: prepared }

    if (!current.remote && built.endpoints?.some((endpoint) => !endpoints.has(endpoint))) {
      throw new SharedUploadsError(
        "The storage plugin added an endpoint although it was turned off, so files could be uploaded to the bucket from here. A store's `createPlugin` has to pass `enabled` on to the plugin.",
      )
    }
    const collections = (built.collections ?? []).map((after): CollectionConfig => {
      const before = prepared.find((collection) => collection.slug === after.slug)
      if (!before || !isOurs(after)) {
        return after
      }
      if (!current.remote) {
        assertIdle(before, after)
      }
      const guarded = current.remote
        ? guardCollection({ after, before, isMislabelledCopy, map })
        : after
      const upload = uploadOf(guarded)
      const fields = withPrefixDefault(
        guarded.fields,
        current.folder ? undefined : prefixIn(map, current, after.slug),
      )
      return {
        ...guarded,
        fields: withRestoredFolder(withAddresses(map, before, fields)),
        forceSelect: {
          ...guarded.forceSelect,
          ...(hasField(guarded, 'prefix') ? { prefix: true } : {}),
          ...(hasField(guarded, '_objectKey') ? { _objectKey: true } : {}),
        } as CollectionConfig['forceSelect'],
        hooks: {
          ...guarded.hooks,
          beforeChange: [
            refuseFiles(isMislabelledCopy),
            rememberRestoredFolder,
            ...(guarded.hooks?.beforeChange ?? []),
          ],
          beforeOperation: [
            refuseOtherPlugins(slugs),
            ...(current.remote ? [] : [fetchOriginal({ collection: before, map, readers })]),
            ...(guarded.hooks?.beforeOperation ?? []),
          ],
        },
        upload: {
          ...upload,
          adapter: ADAPTER_NAME,
          handlers: [
            serveFromOtherStores(map, before, readers) as NonNullable<
              UploadConfig['handlers']
            >[number],
            ...(upload.handlers ?? []),
          ],
        },
      }
    })

    const registry: SharedUploadsRegistry = {
      ...(built.custom?.sharedUploads as SharedUploadsRegistry | undefined),
    }
    for (const collection of originals) {
      registry[collection.slug] = { collection, map, readers }
    }

    return {
      ...built,
      collections,
      custom: { ...built.custom, sharedUploads: registry },
      endpoints: built.endpoints?.map((endpoint) =>
        endpoints.has(endpoint)
          ? endpoint
          : { ...endpoint, handler: refuseSigning(isMislabelledCopy, endpoint) },
      ),
      onInit: async (payload) => {
        assertStillReady(payload.config.collections as never, slugs)
        if (current.name === map.unlabelled.name && (await hasCopyMark(payload))) {
          payload.logger.error(
            `[shared-uploads] ${WRONG_ENVIRONMENT} Set \`current\` to the right store. If this database really is the live one now, ${CLEAR_MARK[payload.db.name]} and restart.`,
          )
        }
        await built.onInit?.(payload)
      },
    }
  }
}

export type { SharedUploadsCollections }
