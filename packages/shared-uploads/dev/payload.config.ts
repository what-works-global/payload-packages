import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { devUser } from '@whatworks/dev-fixture/credentials'
import { localDisk, sharedUploads } from '@whatworks/payload-shared-uploads'
import { s3Store } from '@whatworks/payload-shared-uploads/s3'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig } from 'payload'
import sharp from 'sharp'

import { MONGO_PORT, S3_PORT } from './ports.js'

// `pnpm dev:world` first: it starts a database and a stand-in for S3, fills production, and
// copies production's database to development and staging. Then, for each environment:
//
//   pnpm dev                          development, on local disk
//   APP_ENV=staging pnpm dev          staging, in a folder of production's bucket
//   APP_ENV=production pnpm dev
const dirname = path.dirname(fileURLToPath(import.meta.url))
const environment = process.env.APP_ENV ?? 'development'
const serverURL = `http://localhost:${process.env.PORT ?? 3000}`

const upload = {
  adminThumbnail: 'thumbnail',
  imageSizes: [{ name: 'thumbnail', height: 300, width: 300 }],
  mimeTypes: ['image/*'],
  // Only because the stand-in for S3 is on this computer.
  skipSafeFetch: [{ hostname: '127.0.0.1' }],
}

// Not `buildDevConfig`: the shared fixture is on an older Payload than this package needs,
// and a config has to be built by the version that runs it.
export default buildConfig({
  admin: {
    autoLogin: { email: devUser.email },
    importMap: { baseDir: dirname },
    user: 'users',
  },
  collections: [
    { slug: 'users', auth: true, fields: [] },
    {
      slug: 'media',
      access: { read: () => true },
      admin: { useAsTitle: 'filename' },
      fields: [{ name: 'alt', type: 'text' }],
      trash: true,
      upload,
    },
    {
      slug: 'private',
      access: { read: ({ req }) => Boolean(req.user) },
      admin: { useAsTitle: 'filename' },
      fields: [{ name: 'alt', type: 'text' }],
      upload,
    },
    {
      slug: 'pages',
      admin: { useAsTitle: 'title' },
      fields: [
        { name: 'title', type: 'text' },
        { name: 'image', type: 'upload', relationTo: 'media' },
      ],
    },
  ],
  db: mongooseAdapter({ url: `mongodb://127.0.0.1:${MONGO_PORT}/${environment}` }),
  onInit: async (payload) => {
    if ((await payload.count({ collection: 'users' })).totalDocs === 0) {
      await payload.create({ collection: 'users', data: devUser })
    }
  },
  plugins: [
    sharedUploads({
      clientUploads: true,
      collections: {
        media: { disablePayloadAccessControl: true, prefix: 'public' },
        private: { prefix: 'private' },
      },
      current: environment,
      stores: {
        development: localDisk({ dir: path.resolve(dirname, 'uploads') }),
        production: s3Store({
          bucket: 'production',
          config: { forcePathStyle: true },
          // Every environment holds a key that can change everything, so only the plugin is
          // protecting production's files here.
          credentials: { accessKeyId: 'full', secretAccessKey: 'secret' },
          endpoint: `http://127.0.0.1:${S3_PORT}`,
          region: 'us-east-1',
        }),
        staging: { folder: 'staging', in: 'production' },
      },
    }),
  ],
  secret: 'dev-secret',
  serverURL,
  sharp,
  telemetry: false,
  typescript: { outputFile: path.resolve(dirname, 'payload-types.ts') },
})
