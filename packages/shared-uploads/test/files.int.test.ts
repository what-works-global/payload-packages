import type { CollectionConfig, Payload } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { locateUpload } from '../src/index.js'
import { hasCopyMark } from '../src/state.js'
import { image, type Site } from './shared/site.js'
import { startWorld, type World } from './shared/world.js'

const CROP =
  'uploadEdits[crop][height]=50&uploadEdits[crop][unit]=%25&uploadEdits[crop][width]=50&uploadEdits[crop][x]=0&uploadEdits[crop][y]=0&uploadEdits[heightInPixels]=30&uploadEdits[widthInPixels]=30'

const native = (site: Site, name: string) => (site.payload.db as any).connection.db.collection(name)

/** Private, with both of the things that hide a record from an ordinary query. */
const papers: CollectionConfig = {
  slug: 'papers',
  access: { read: ({ req }) => Boolean(req.user) },
  fields: [{ name: 'alt', type: 'text' }],
  trash: true,
  upload: {
    externalFileHeaderFilter: ({ cookie }) => ({ cookie, 'Sec-Fetch-Site': 'same-origin' }),
    imageSizes: [{ name: 'thumbnail', height: 30, width: 30 }],
    mimeTypes: ['image/png'],
    skipSafeFetch: [{ hostname: '127.0.0.1' }],
  },
  versions: { drafts: true },
}

describe('showing files', () => {
  let world: World
  beforeAll(async () => {
    world = await startWorld({ folders: { media: 'public', private: 'private' }, versions: true })
  })
  afterAll(() => world?.stop())

  const status = async (site: Site, url: string) => (await site.rest(url)).status

  it.each([['papers'], [undefined]])(
    'shows private files from trash, published records and drafts (folder: %s)',
    async (prefix) => {
      const options = {
        collections: [papers],
        options: {
          collections: {
            media: { disablePayloadAccessControl: true, prefix: 'public' },
            papers: prefix ? { prefix } : true,
          },
        },
      } as never as { collections: [] }
      const production = await world.start({
        db: 'production',
        environment: 'production',
        ...options,
      })
      const published = { data: { _status: 'published' } }
      const name = (file: string) => `${file}-${prefix}.png`
      const { doc: gone } = await production.upload('papers', name('gone'), published)
      await production.json(`/api/papers/${gone.id}`, 'PATCH', {
        deletedAt: new Date().toISOString(),
      })
      const { doc: page } = await production.upload('papers', name('page'), published)
      const body = new FormData()
      body.append('file', new Blob([await image('#111')], { type: 'image/png' }), name('draft'))
      body.append('_payload', JSON.stringify({ _status: 'draft' }))
      await production.rest(`/api/papers/${page.id}?draft=true`, { body, method: 'PATCH' })

      for (const environment of ['staging', 'development'] as const) {
        const site = await world.copy(environment, { layout: 'folder', ...options })
        const get = async (id: string, query: string) =>
          (await site.rest(`/api/papers/${id}?${query}`)).json()
        const draft = await get(page.id, 'draft=true')
        expect(draft.filename).toBe(name('draft'))
        expect(await status(site, (await get(gone.id, 'trash=true')).url)).toBe(200)
        expect(await status(site, (await get(page.id, '')).url)).toBe(200)
        expect(await status(site, draft.url)).toBe(200)
        // Cropping starts from the draft's file, not the published one.
        const cropped = await site.json(`/api/papers/${page.id}?draft=true&${CROP}`, 'PATCH', {
          _status: 'draft',
        })
        expect(cropped.status).toBe(200)
      }
      world.s3.writes.length = 0
    },
  )

  it('reads any file for app code, wherever it is', async () => {
    const site = await world.copy('development', { options: { signedDownloads: true } })
    const { doc } = await site.upload('media', 'mine.png')
    const read = async (collection: string, id: string, size?: string) => {
      const record = await site.get(collection, id)
      const found = await locateUpload({
        collection,
        doc: record,
        payload: site.payload,
        size,
      })
      const response = await found!.read()
      return {
        type: response.headers.get('content-type'),
        bytes: (await response.arrayBuffer()).byteLength,
        status: response.status,
      }
    }
    for (const size of [undefined, 'thumbnail']) {
      const file = await read('media', doc.id, size)
      expect(file).toMatchObject({ type: 'image/png', status: 200 })
      expect(file.bytes).toBeGreaterThan(50)
    }
    // Signed downloads answer with an address, which is followed.
    const signed = await read('private', world.seeded.secret.id)
    expect(signed.status).toBe(200)
    expect(signed.bytes).toBeGreaterThan(50)
  })

  it.each(['production', 'staging', 'development'] as const)(
    'forgets a size’s address once the image is too small for it (%s)',
    async (environment) => {
      const site = await world.start({ db: `shrunk-${environment}`, environment })
      const fileOf = async (pixels: number) => {
        const data = await image(undefined, pixels)
        return { name: 'shrinks.png', data, mimetype: 'image/png', size: data.length }
      }
      const collection = 'media'
      const read = (id: string) => site.payload.findByID({ id, collection } as never) as any
      const made = (await site.payload.create({
        collection,
        data: {},
        file: await fileOf(60),
      } as never)) as any
      expect(made.thumbnailURL).toContain('30x30')

      await site.payload.update({
        id: made.id,
        collection,
        data: {},
        file: await fileOf(10),
      } as never)
      const saved = await native(site, 'media').findOne({})
      expect(saved.sizes.thumbnail).toMatchObject({ filename: null, url: null })

      // As the official plugin leaves it.
      await native(site, 'media').updateOne(
        {},
        { $set: { 'sizes.thumbnail.url': made.thumbnailURL, thumbnailURL: made.thumbnailURL } },
      )
      expect(await read(made.id)).toMatchObject({
        sizes: { thumbnail: { url: null } },
        thumbnailURL: null,
        url: expect.stringContaining('shrinks'),
      })
    },
  )

  it('gives an address builder what the official plugin gives it', async () => {
    const seen: { key: string; prefix?: string }[] = []
    const site = await world.start({
      db: 'composite',
      environment: 'production',
      options: {
        collections: {
          media: {
            disablePayloadAccessControl: true,
            generateFileURL: ({ key, prefix }: { key: string; prefix?: string }) => {
              seen.push({ key, prefix })
              return `https://cdn.example.com/${key}`
            },
            prefix: 'public',
          },
        },
        useCompositePrefixes: true,
      } as never,
    })
    await site.upload('media', 'a.png', { data: { prefix: 'team' } })
    expect(seen.at(-1)).toMatchObject({ key: 'public/team/a-30x30.png', prefix: 'team' })
  })

  it('shows records from before folders were saved in production’s folder', async () => {
    const key = 'production/public/legacy.png'
    world.s3.files.set(key, { type: 'image/png', body: await image() })
    const { insertedId } = await native(world.production, 'media').insertOne({
      _status: 'published',
      createdAt: new Date(),
      filename: 'legacy.png',
      mimeType: 'image/png',
      updatedAt: new Date(),
    })
    for (const environment of ['production', 'staging', 'development'] as const) {
      const site =
        environment === 'production'
          ? world.production
          : await world.copy(environment, { layout: 'folder' })
      const { url } = await site.get('media', String(insertedId))
      expect(url).toBe(`${world.s3.endpoint}/${key}`)
      // Anything fixed here would be a column default on Postgres and SQLite, and differ.
      const { fields } = site.payload.collections['media' as never].config as CollectionConfig
      const prefix = fields.find((field) => 'name' in field && field.name === 'prefix')
      expect(typeof (prefix as { defaultValue?: unknown }).defaultValue).not.toBe('string')
    }
    await native(world.production, 'media').deleteOne({ _id: insertedId })
  })

  it('finds the right store when a query asks for only some fields', async () => {
    const site = await world.copy('staging', { layout: 'own-bucket' })
    const { doc } = await site.upload('media', 'own.png')
    const { url } = await (await site.rest(`/api/media/${doc.id}?select[url]=true`)).json()
    expect(url).toContain('/staging/public/own.png')
    const { url: theirs } = await (
      await site.rest(`/api/media/${world.seeded.hero.id}?select[url]=true`)
    ).json()
    expect(theirs).toContain('/production/public/hero.png')
  })

  it('says a file isn’t found when its store is one this site doesn’t have', async () => {
    const site = await world.copy('development')
    const { id } = world.seeded.secret
    const { url } = await site.get('private', id)
    await native(site, 'privates').updateOne(
      { filename: 'secret.png' },
      { $set: { storedIn: 'gone' } },
    )
    expect(await status(site, url)).toBe(404)
  })

  it('doesn’t fail on a database it can’t look for a mark in', async () => {
    const look = (db: object) => hasCopyMark({ db } as never as Payload)
    // Cloudflare's D1 gives its SQLite adapter a client with no `execute`.
    expect(await look({ name: 'sqlite', client: { prepare: () => {} } })).toBe(false)
    expect(await look({ name: 'something-else' })).toBe(false)
  })
})
