import { MongoMemoryServer } from 'mongodb-memory-server'

import { type FakeS3, startFakeS3, type Write } from './fakeS3.js'
import {
  type Environment,
  type Folders,
  KEYS,
  type Layout,
  type Site,
  type SiteOptions,
  startSite,
} from './site.js'

/**
 * Copies every record and index, as `db-copy` would. Keeps the target's users if it has
 * any, so whoever is signed in stays signed in.
 */
export const copyDatabase = async (from: Site, toURL: string): Promise<void> => {
  const source = (from.payload.db as any).connection.db
  const client = (from.payload.db as any).connection.getClient()
  const target = client.db(new URL(toURL).pathname.slice(1))
  for (const { name } of await source.listCollections().toArray()) {
    if (name === 'users' && (await target.collection(name).countDocuments()) > 0) {
      continue
    }
    await target.collection(name).deleteMany({})
    const docs = await source.collection(name).find().toArray()
    if (docs.length) {
      await target.collection(name).insertMany(docs)
    }
    // With all their options. Payload fails to start if an index exists with different ones.
    for (const { name: index, key, v: _version, ...rest } of await source
      .collection(name)
      .indexes()) {
      if (index !== '_id_') {
        await target.collection(name).createIndex(key, { name: index, ...rest })
      }
    }
  }
}

export type Seeded = {
  directMedia: any
  directPrivate: any
  extra: any
  hero: any
  old: any[]
  secret: any
  team: any
}

/** A production site with files stored every way Payload stores them. */
export const startWorld = async ({
  folders,
  ports,
  versions,
}: {
  folders?: Folders
  /** Fixed ports, for the dev site. */
  ports?: { mongo: number; s3: number }
  versions?: boolean
} = {}) => {
  const mongo = await MongoMemoryServer.create(ports ? { instance: { port: ports.mongo } } : {})
  const s3: FakeS3 = await startFakeS3({
    isPublic: (path) => !path.includes('secret'),
    keys: KEYS,
    port: ports?.s3,
  })
  const urlFor = (name: string) => `${mongo.getUri()}${name}`
  const sites: Site[] = []

  const start = async (options: { db?: string } & Omit<SiteOptions, 'databaseURL' | 's3'>) => {
    const site = await startSite({
      folders,
      versions,
      ...options,
      databaseURL: urlFor(options.db ?? options.environment),
      s3,
    })
    sites.push(site)
    return site
  }

  const production = await start({ environment: 'production' })
  const must = async (upload: Promise<{ doc?: any; errors?: unknown }>) => {
    const { doc, errors } = await upload
    if (!doc) {
      throw new Error(`Seeding failed: ${JSON.stringify(errors)}`)
    }
    return doc
  }
  const data = { _status: 'published' }
  const seeded: Seeded = {
    directMedia: await must(production.uploadDirect('media', 'direct.png', { data })),
    directPrivate: await must(production.uploadDirect('private', 'secret-direct.png')),
    extra: await must(production.uploadDirect('media', 'extra.png', { data })),
    hero: await must(production.upload('media', 'hero.png', { data })),
    old: [
      await must(production.upload('media', 'old-1.png', { data: { ...data, alt: 'old' } })),
      await must(production.uploadDirect('media', 'old-2.png', { data: { ...data, alt: 'old' } })),
    ],
    secret: await must(production.upload('private', 'secret.png')),
    team: await must(production.upload('media', 'team.png', { data })),
  }
  const originals = new Map([...s3.files].map(([key, { body }]) => [key, body.toString('base64')]))
  s3.writes.length = 0

  /** Whether a path is one only production should ever write to. */
  const isProductions = (key: string) =>
    key.startsWith('production/') && !key.startsWith('production/staging/')

  return {
    /** A second environment, holding a copy of production's database. */
    copy: async (
      environment: Environment,
      options: { db?: string } & Omit<SiteOptions, 'databaseURL' | 'environment' | 's3'> = {},
    ) => {
      const db = options.db ?? `${environment}${sites.length}`
      await copyDatabase(production, urlFor(db))
      return start({ ...options, db, environment })
    },
    copyDatabase,
    /** Every attempt to change production's files, refused or not. */
    damage: (): { changed: string[]; writes: Write[] } => ({
      changed: [...originals]
        .filter(([key, body]) => s3.files.get(key)?.body.toString('base64') !== body)
        .map(([key]) => key),
      writes: s3.writes.filter(({ key }) => isProductions(key)),
    }),
    originals,
    production,
    s3,
    seeded,
    start,
    stop: async () => {
      for (const site of sites) {
        await site.stop()
      }
      await mongo.stop()
      await s3.stop()
    },
    urlFor,
  }
}

export type World = Awaited<ReturnType<typeof startWorld>>

/** Loads an address and says where the bytes came from. */
export const load = async (site: Site, url: string): Promise<{ size: number; status: number }> => {
  const response = await site.rest(url)
  return { size: (await response.arrayBuffer()).byteLength, status: response.status }
}

export type { Layout }
