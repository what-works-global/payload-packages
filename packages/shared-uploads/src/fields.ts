import type {
  CollectionBeforeChangeHook,
  CollectionConfig,
  Field,
  FieldHook,
  ImageSize,
  PayloadRequest,
  TextField,
} from 'payload'

import { formatAdminURL } from 'payload/shared'

import type { ResolvedStore, StoreMap } from './stores.js'
import type { UploadRecord } from './types.js'

import { STORED_IN } from './constants.js'
import { fileURL, hasDirectURLs } from './files.js'
import { folderOf, storeOf } from './stores.js'

type HookKind = 'afterRead' | 'beforeChange'

const named = <T extends Field>(fields: Field[], name: string): T | undefined =>
  fields.find((field): field is T => 'name' in field && field.name === name)

/** Adds hooks after a field's own, adding the field if it isn't there. */
const withHooks = (
  fields: Field[],
  name: string,
  hooks: Partial<Record<HookKind, FieldHook>>,
): Field[] => {
  const existing = named<TextField>(fields, name)
  const updated: TextField = {
    ...(existing ?? { name, type: 'text' }),
    hooks: { ...existing?.hooks },
  }
  for (const [kind, hook] of Object.entries(hooks) as [HookKind, FieldHook][]) {
    updated.hooks = { ...updated.hooks, [kind]: [...(updated.hooks?.[kind] ?? []), hook] }
  }
  return existing
    ? fields.map((field) => (field === existing ? updated : field))
    : [...fields, updated]
}

const isMoved = (data: Partial<UploadRecord>, original: undefined | UploadRecord): boolean =>
  (['filename', 'prefix', '_objectKey'] as const).some(
    (name) => (data[name] ?? null) !== (original?.[name] ?? null),
  )

const isRestoringFile = (
  req: PayloadRequest,
  data: Partial<UploadRecord>,
  previous: undefined | UploadRecord,
): boolean => !req.file && Boolean(req.context?.isRestoringVersion) && isMoved(data, previous)

/** The label a record will have once it's saved. */
const labelFor = ({
  data,
  map,
  previous,
  req,
  sent,
}: {
  data: Partial<UploadRecord>
  map: StoreMap
  previous: undefined | UploadRecord
  req: PayloadRequest
  sent: unknown
}): null | string => {
  if (req.file) {
    // The store that owns unlabelled files never writes a label, so its records don't
    // change when this plugin is added or removed.
    return map.current.name === map.unlabelled.name ? null : map.current.name
  }
  // Restoring an old version from code brings back that version's file, so its label comes
  // too. Anything else keeps the label it has, whatever was sent.
  return (
    ((isRestoringFile(req, data, previous) ? sent : previous?.storedIn) as
      | null
      | string
      | undefined) ?? null
  )
}

const RESTORED_FOLDER = 'sharedUploadsRestoredFolder'

const restoredFolder = (req: PayloadRequest): { prefix: null | string } | undefined =>
  req.context?.[RESTORED_FOLDER] as { prefix: null | string } | undefined

/**
 * When code restores an old version, the official plugin moves its folder inside the current
 * store's, as it does for a new upload. But the file isn't being uploaded, so it would then
 * be looked for in the wrong place. This runs first and remembers where it really is.
 */
export const rememberRestoredFolder: CollectionBeforeChangeHook = ({ data, originalDoc, req }) => {
  if (isRestoringFile(req, data as UploadRecord, originalDoc as UploadRecord)) {
    req.context[RESTORED_FOLDER] = { prefix: (data as UploadRecord).prefix ?? null }
  } else if (restoredFolder(req)) {
    delete req.context[RESTORED_FOLDER]
  }
}

/** Puts back what `rememberRestoredFolder` saw, after the official plugin has changed it. */
export const withRestoredFolder = (fields: Field[]): Field[] =>
  named(fields, 'prefix')
    ? withHooks(fields, 'prefix', {
        beforeChange: ({ req, value }) => {
          const restored = restoredFolder(req)
          return restored ? restored.prefix : value
        },
      })
    : fields

export const storedInField = (map: StoreMap): TextField => ({
  name: STORED_IN,
  type: 'text',
  access: { create: () => false, update: () => false },
  admin: {
    disableBulkEdit: true,
    disableGroupBy: true,
    disableListColumn: true,
    disableListFilter: true,
    hidden: true,
    readOnly: true,
  },
  hooks: {
    beforeChange: [
      ({ data, originalDoc, req, value }) =>
        labelFor({
          data: data as UploadRecord,
          map,
          previous: originalDoc as undefined | UploadRecord,
          req,
          sent: value,
        }),
    ],
  },
})

/**
 * Points a record's addresses at the store its file is in, both when it's read and when
 * it's saved. Payload crops and duplicates from the saved one.
 *
 * These are field hooks, not a collection `afterRead`, because duplicating a document runs
 * only the field ones and then downloads the original from the address they give.
 */
export const withAddresses = (
  map: StoreMap,
  collection: CollectionConfig,
  fields: Field[],
): Field[] => {
  const { slug } = collection
  const upload = typeof collection.upload === 'object' ? collection.upload : {}
  const isDirect = hasDirectURLs(map, slug)

  const addressIn = (
    store: ResolvedStore | undefined,
    {
      filename,
      record,
      relative,
      req,
      size,
      value,
    }: {
      filename: null | string | undefined
      record: UploadRecord
      relative: boolean
      req: PayloadRequest
      size?: ImageSize
      value: unknown
    },
  ): unknown => {
    // An image replaced by one too small for a size keeps that size's old address, though the
    // file is gone. Without it, the admin shows the whole image.
    if (filename === null) {
      return null
    }
    if (!filename || !store) {
      return value
    }
    if (store.remote) {
      return isDirect
        ? fileURL({ collection, filename, folder: folderOf(record), map, size, store })
        : value
    }
    // A file on this computer. A record that was copied, then given a new file here, still
    // has the old file's address saved.
    return store.name === map.current.name
      ? formatAdminURL({
          apiRoute: req.payload.config.routes.api,
          path: `/${slug}/file/${encodeURIComponent(filename)}`,
          relative,
          serverURL: req.payload.config.serverURL,
        })
      : value
  }

  const hooksFor = (
    filenameOf: (record: UploadRecord) => null | string | undefined,
    size?: ImageSize,
  ): Record<HookKind, FieldHook> => ({
    afterRead: ({ data, req, value }) => {
      const record = (data ?? {}) as UploadRecord
      return addressIn(storeOf(map, record), {
        filename: filenameOf(record),
        record,
        relative: false,
        req,
        size,
        value,
      })
    },
    beforeChange: ({ data, originalDoc, req, value }) => {
      const previous = originalDoc as undefined | UploadRecord
      const record = { ...previous, ...data, ...restoredFolder(req) } as UploadRecord
      const storedIn = labelFor({
        data: (data ?? {}) as UploadRecord,
        map,
        previous,
        req,
        sent: (data as undefined | UploadRecord)?.storedIn,
      })
      return addressIn(storeOf(map, { storedIn }), {
        filename: filenameOf(record),
        record,
        relative: true,
        req,
        size,
        value,
      })
    },
  })

  let result = withHooks(
    fields,
    'url',
    hooksFor((record) => record.filename),
  )

  for (const size of upload.imageSizes ?? []) {
    const sizes = named<{ fields: Field[]; name: string } & Field>(result, 'sizes')
    const sizeFields: Field[] = sizes?.fields ?? []
    const group = named<{ fields: Field[]; name: string } & Field>(sizeFields, size.name)
    const hooks = hooksFor((record) => record.sizes?.[size.name]?.filename, size)
    const updatedGroup = {
      ...(group ?? { name: size.name, type: 'group' }),
      fields: withHooks(group?.fields ?? [], 'url', hooks),
    } as Field
    const updatedSizes = {
      ...(sizes ?? { name: 'sizes', type: 'group' }),
      fields: group
        ? sizeFields.map((field) => (field === (group as Field) ? updatedGroup : field))
        : [...sizeFields, updatedGroup],
    } as Field
    result = sizes
      ? result.map((field) => (field === (sizes as Field) ? updatedSizes : field))
      : [...result, updatedSizes]
  }

  const { adminThumbnail } = upload
  if (typeof adminThumbnail === 'string') {
    const size = upload.imageSizes?.find(({ name }) => name === adminThumbnail)
    const { afterRead } = hooksFor((record) => record.sizes?.[adminThumbnail]?.filename, size)
    result = withHooks(result, 'thumbnailURL', { afterRead })
  }
  return result
}

/**
 * Payload fills in a missing folder with the current store's. Where the current store is a
 * folder in a shared bucket, that would give a file copied from production an address in
 * staging's folder, so there it has none. New uploads don't need it: the official plugin
 * sets their folder itself.
 *
 * It's a function so that it stays out of the database. As a plain value it would be the
 * column's default on Postgres and SQLite, and the environments' tables wouldn't match.
 */
export const withPrefixDefault = (fields: Field[], prefix: string | undefined): Field[] =>
  fields.map((field) =>
    'name' in field && field.name === 'prefix'
      ? { ...field, defaultValue: prefix ? () => prefix : undefined }
      : field,
  ) as Field[]
