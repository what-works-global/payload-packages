import type { CollectionConfig, Payload, PayloadRequest } from 'payload'

import fs from 'node:fs/promises'
import path from 'node:path'
import { createLocalReq } from 'payload'

import type { Readers } from './files.js'
import type { StoreMap } from './stores.js'
import type { UploadRecord } from './types.js'

import { SharedUploadsError } from './errors.js'
import { fileURL, followed, hasDirectURLs, readFile } from './files.js'
import { folderOf, keyIn, storeOf } from './stores.js'

export type SharedUploadsRegistry = Record<
  string,
  { collection: CollectionConfig; map: StoreMap; readers: Readers }
>

export type UploadLocation = {
  /** The bucket the file is in, where its provider has buckets. */
  bucket?: string
  /** The file's full path in its bucket. Not set for a file on local disk. */
  key?: string
  /** The file's path on this computer, if that's where it is. */
  path?: string
  /**
   * Reads the file, with this environment's credentials for the store it's in. It doesn't
   * check who's asking, so check access first.
   */
  read: (req?: PayloadRequest) => Promise<Response>
  /** The name of the store the file is in. */
  store: string
  /** The file's public address, unless it's private or on local disk. */
  url?: string
}

/**
 * Where an upload really is. Use it in place of building a path from `prefix` and a bucket
 * name, which is wrong for any file in another store.
 */
export const locateUpload = async ({
  collection: slug,
  doc,
  payload,
  size,
}: {
  collection: string
  /** Needs `filename`, `prefix`, `_objectKey` and `storedIn`, and `sizes` for a size. */
  doc: object
  payload: Payload
  /** An image size's name. Leave out for the original. */
  size?: string
}): Promise<undefined | UploadLocation> => {
  const entry = (payload.config.custom?.sharedUploads as SharedUploadsRegistry | undefined)?.[slug]
  if (!entry) {
    throw new SharedUploadsError(`"${slug}" isn't handled by this plugin.`)
  }
  const { collection, map, readers } = entry
  const record = doc as UploadRecord
  const filename = size ? record.sizes?.[size]?.filename : record.filename
  const store = storeOf(map, record)
  if (!filename || !store) {
    return undefined
  }
  if (!store.remote) {
    const directory = payload.collections[slug as never]?.config.upload?.staticDir
    const isHere = store.name === map.current.name && directory
    const location = isHere ? path.resolve(directory, path.basename(filename)) : undefined
    const mimeType = size ? record.sizes?.[size]?.mimeType : record.mimeType
    return {
      path: location,
      read: async () => {
        const body = location ? await fs.readFile(location).catch(() => undefined) : undefined
        return body
          ? new Response(new Uint8Array(body), {
              headers: mimeType ? { 'Content-Type': mimeType } : {},
            })
          : new Response(null, { status: 404 })
      },
      store: store.name,
    }
  }
  const folder = folderOf(record)
  return {
    bucket: store.remote.bucket,
    key: keyIn(map, store, slug, folder, filename),
    read: async (req) =>
      followed(
        await readFile({
          collection,
          filename,
          readers,
          record,
          req: req ?? (await createLocalReq({}, payload)),
          store,
        }),
      ),
    store: store.name,
    url: hasDirectURLs(map, slug)
      ? await fileURL({ collection, filename, folder, map, store })
      : undefined,
  }
}
