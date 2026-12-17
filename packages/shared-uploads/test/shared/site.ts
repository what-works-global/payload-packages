import type { Config, Payload, Plugin } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { buildConfig, getPayload, handleEndpoints, reload } from 'payload'
import sharp from 'sharp'

import type { FakeS3 } from './fakeS3.js'

import { s3Store } from '../../src/exports/s3.js'
import { localDisk, sharedUploads, type SharedUploadsOptions } from '../../src/index.js'

export type Environment = 'development' | 'production' | 'staging'
/** Where staging keeps its files: its own bucket, or a folder in production's. */
export type Layout = 'folder' | 'own-bucket'
/** The folders collections use on production. */
export type Folders = { media?: string; private?: string }

export const image = (background = '#c00', pixels = 60): Promise<Buffer> =>
  sharp({ create: { background, channels: 3, height: pixels, width: pixels } })
    .png()
    .toBuffer()

/** The key each environment holds. `full` can change anything in every bucket. */
export const KEYS = {
  full: { write: ['production', 'staging'] },
  'production-read': { read: ['production'] },
  'staging-bucket': { write: ['staging'] },
  'staging-folder': { write: ['production/staging'] },
}

export type SiteOptions = {
  collections?: Config['collections']
  databaseURL: string
  environment: Environment
  folders?: Folders
  /** Whether every environment holds a key that can change production's files. */
  fullAccess?: boolean
  layout?: Layout
  options?: Partial<SharedUploadsOptions<Record<string, unknown>>>
  pluginsAfter?: Plugin[]
  pluginsBefore?: Plugin[]
  s3: FakeS3
  /** Starts the way scripts and migrations can, without running `onInit`. */
  skipOnInit?: boolean
  versions?: boolean
}

const credentials = (accessKeyId: string) => ({ accessKeyId, secretAccessKey: 'secret' })

export const storesFor = ({
  environment,
  fullAccess = true,
  layout = 'own-bucket',
  s3,
  uploads,
}: { uploads: string } & Pick<SiteOptions, 'environment' | 'fullAccess' | 'layout' | 's3'>) => {
  const shared = { config: { forcePathStyle: true }, endpoint: s3.endpoint, region: 'us-east-1' }
  const key = (limited: string) => credentials(fullAccess ? 'full' : limited)
  return {
    development: localDisk({ dir: uploads }),
    production: s3Store({
      ...shared,
      bucket: 'production',
      credentials: environment === 'production' ? credentials('full') : key('production-read'),
    }),
    staging:
      layout === 'folder'
        ? { credentials: key('staging-folder'), folder: 'staging', in: 'production' }
        : s3Store({ ...shared, bucket: 'staging', credentials: key('staging-bucket') }),
  }
}

let count = 0

/** Boots one environment of a site, with a client that goes through the REST API. */
export const startSite = async (site: SiteOptions) => {
  const { databaseURL, environment, folders = { media: 'public', private: 'private' } } = site
  const uploads = mkdtempSync(path.join(tmpdir(), `shared-uploads-${environment}-`))
  const key = `${environment}-${++count}`

  const upload = {
    adminThumbnail: 'thumbnail',
    imageSizes: [{ name: 'thumbnail', height: 30, width: 30 }],
    mimeTypes: ['image/png'],
    // Only so the fake bucket, on this computer, can be downloaded from.
    skipSafeFetch: [{ hostname: '127.0.0.1' }],
  }
  const signedIn = ({ req }: { req: { user?: unknown } }) => Boolean(req.user)
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(chunk as Buffer)
      }
      const response = await handle(
        new Request(`http://127.0.0.1:${port}${req.url}`, {
          body: chunks.length ? Buffer.concat(chunks) : undefined,
          headers: req.headers as Record<string, string>,
          method: req.method,
        }),
      )
      res.writeHead(response.status, Object.fromEntries(response.headers))
      if (response.body) {
        Readable.fromWeb(response.body as never).pipe(res)
      } else {
        res.end()
      }
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const origin = `http://127.0.0.1:${port}`

  const makeConfig = () =>
    buildConfig({
      collections: [
        { slug: 'users', auth: true, fields: [] },
        {
          slug: 'media',
          access: { read: () => true },
          fields: [{ name: 'alt', type: 'text' }],
          trash: true,
          upload: { ...upload },
          ...(site.versions ? { versions: { drafts: true } } : {}),
        },
        {
          slug: 'private',
          access: { read: signedIn },
          fields: [{ name: 'alt', type: 'text' }],
          upload: {
            ...upload,
            // Payload crops a private image by requesting it from itself, then refuses its own
            // request when `serverURL` is set. It does that without this plugin too.
            externalFileHeaderFilter: ({ cookie }) => ({ cookie, 'Sec-Fetch-Site': 'same-origin' }),
          },
        },
        ...(site.collections ?? []),
      ],
      db: mongooseAdapter({ url: databaseURL }),
      logger: { options: { level: 'silent' } },
      plugins: [
        ...(site.pluginsBefore ?? []),
        sharedUploads({
          clientUploads: true,
          collections: {
            media: { disablePayloadAccessControl: true, prefix: folders.media },
            private: { prefix: folders.private },
          },
          current: environment,
          stores: storesFor({ ...site, uploads }),
          ...(site.options as object),
        } as SharedUploadsOptions<{ production: unknown }>),
        ...(site.pluginsAfter ?? []),
      ],
      secret: 'secret',
      serverURL: origin,
      sharp,
      telemetry: false,
      typescript: { autoGenerate: false },
    } as Config)
  const config = makeConfig()

  const handle = (request: Request): Promise<Response> =>
    handleEndpoints({ config, payloadInstanceCacheKey: key, request } as never)

  const payload: Payload = await getPayload({
    config,
    disableOnInit: site.skipOnInit,
    key,
  } as never).catch((error: unknown) => {
    server.close()
    throw error
  })

  const user = { email: 'admin@example.com', password: 'test-password' }
  if ((await payload.count({ collection: 'users' })).totalDocs === 0) {
    await payload.create({ collection: 'users', data: user })
  }
  const { token } = await payload.login({ collection: 'users', data: user })

  const rest = (route: string, init: RequestInit = {}): Promise<Response> =>
    fetch(new URL(route, origin), {
      ...init,
      headers: { ...(init.headers as object), Cookie: `payload-token=${token}`, Origin: origin },
    })
  const json = async (route: string, method: string, body: unknown) => {
    const response = await rest(route, {
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
      method,
    })
    return { body: await response.json(), status: response.status }
  }
  const form = async (filename: string, data: object, color: string) => {
    const body = new FormData()
    body.append('file', new Blob([await image(color)], { type: 'image/png' }), filename)
    body.append('_payload', JSON.stringify(data))
    return body
  }

  return {
    config,
    databaseURL,
    get: async (collection: string, id: string) => (await rest(`/api/${collection}/${id}`)).json(),
    json,
    origin,
    payload,
    /** What Payload does in development when a file changes: a new config, and no `onInit`. */
    reload: async () => reload(await makeConfig(), payload, true),
    rest,
    stop: async () => {
      await payload.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
    uploads,
    /** Uploads through the server. */
    upload: async (
      collection: string,
      filename: string,
      { id, color = '#00c', data = {} }: { color?: string; data?: object; id?: string } = {},
    ) => {
      const response = await rest(`/api/${collection}${id ? `/${id}` : ''}`, {
        body: await form(filename, data, color),
        method: id ? 'PATCH' : 'POST',
      })
      const body = await response.json()
      return { doc: body.doc, errors: body.errors, status: response.status }
    },
    /** Uploads straight to the bucket, the way the admin does. */
    uploadDirect: async (
      collection: string,
      filename: string,
      { data = {}, docPrefix }: { data?: object; docPrefix?: string } = {},
    ) => {
      const body = await image('#0c0')
      const signed = await json('/api/storage-s3-generate-signed-url', 'POST', {
        collectionSlug: collection,
        docPrefix,
        filename,
        filesize: body.length,
        mimeType: 'image/png',
      })
      if (signed.status !== 200) {
        return { errors: signed.body.errors, status: signed.status }
      }
      const put = await fetch(signed.body.url, {
        body: new Uint8Array(body),
        headers: { 'Content-Type': 'image/png', 'If-None-Match': '*' },
        method: 'PUT',
      })
      if (!put.ok) {
        return { errors: [{ message: `bucket refused: ${put.status}` }], status: put.status }
      }
      const f = new FormData()
      f.append(
        'file',
        JSON.stringify({
          clientUploadContext: signed.body.clientUploadContext,
          collectionSlug: collection,
          filename: signed.body.filename,
          mimeType: 'image/png',
          size: body.length,
        }),
      )
      f.append('_payload', JSON.stringify(data))
      const response = await rest(`/api/${collection}`, { body: f, method: 'POST' })
      const result = await response.json()
      return { doc: result.doc, errors: result.errors, status: response.status }
    },
  }
}

export type Site = Awaited<ReturnType<typeof startSite>>
