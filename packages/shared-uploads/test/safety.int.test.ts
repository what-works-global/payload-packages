import type { CollectionConfig, Plugin } from 'payload'

import { s3Storage } from '@payloadcms/storage-s3'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { s3Store } from '../src/exports/s3.js'
import { storedInField } from '../src/fields.js'
import { guardCollection } from '../src/guard.js'
import { localDisk } from '../src/index.js'
import { resolveStores } from '../src/stores.js'
import { image, type Site } from './shared/site.js'
import { startWorld, type World } from './shared/world.js'

const CROP =
  'uploadEdits[crop][height]=50&uploadEdits[crop][unit]=%25&uploadEdits[crop][width]=50&uploadEdits[crop][x]=0&uploadEdits[crop][y]=0&uploadEdits[heightInPixels]=30&uploadEdits[widthInPixels]=30'
const FOCUS = 'uploadEdits[focalPoint][x]=10&uploadEdits[focalPoint][y]=10'

const native = (site: Site, name: string) => (site.payload.db as any).connection.db.collection(name)

describe('when something is set up wrong', () => {
  let world: World
  beforeAll(async () => {
    world = await startWorld({ folders: { media: 'public', private: 'private' }, versions: true })
  })
  afterAll(() => world?.stop())
  beforeEach(() => {
    world.s3.writes.length = 0
  })

  const expectNoDamage = () => expect(world.damage()).toEqual({ changed: [], writes: [] })
  const bucket = () => ({
    bucket: 'production',
    config: { forcePathStyle: true },
    credentials: { accessKeyId: 'full', secretAccessKey: 'x' },
    endpoint: world.s3.endpoint,
    region: 'us-east-1',
  })
  const leftover: Plugin = (config) =>
    s3Storage({
      bucket: 'production',
      collections: { media: { prefix: 'public' } },
      config: { ...bucket(), forcePathStyle: true },
    })(config)

  describe('a copied database run as production', () => {
    let site: Site
    beforeAll(async () => {
      const copy = await world.copy('staging', { db: 'wrong', layout: 'folder' })
      await native(copy, '__db_copy').insertOne({ _id: 'mark' } as never)
      site = await world.start({ db: 'wrong', environment: 'production' })
    })

    it.each([
      ['cropping', CROP],
      ['refocusing', FOCUS],
    ])('refuses %s', async (_, query) => {
      for (const { id } of [world.seeded.team, world.seeded.old[0]]) {
        const { status } = await site.json(`/api/media/${id}?${query}`, 'PATCH', { alt: 'x' })
        expect(status).toBe(403)
      }
      expectNoDamage()
    })

    it('refuses duplicating', async () => {
      const before = await native(site, 'media').countDocuments()
      const { id } = world.seeded.hero
      expect((await site.json(`/api/media/${id}/duplicate`, 'POST', {})).status).toBe(403)
      expect(await native(site, 'media').countDocuments()).toBe(before)
      expectNoDamage()
    })

    it('still allows edits to the text', async () => {
      const { id } = world.seeded.team
      expect((await site.json(`/api/media/${id}`, 'PATCH', { alt: 'fine' })).status).toBe(200)
      expectNoDamage()
    })

    it('stays protected through a hot reload', async () => {
      await site.reload()
      await site.payload.delete({ id: world.seeded.team.id, collection: 'media' } as never)
      await expect(
        site.payload.create({
          collection: 'media',
          data: {},
          file: { name: 'x.png', data: await image(), mimetype: 'image/png', size: 100 },
        } as never),
      ).rejects.toThrow(/is a copy/)
      expectNoDamage()
    })
  })

  it('protects a database that’s copied into while the site is running', async () => {
    await world.copy('staging', { db: 'later', layout: 'folder' })
    const site = await world.start({ db: 'later', environment: 'production' })
    await native(site, '__db_copy').insertOne({ _id: 'mark' } as never)
    await site.rest(`/api/media/${world.seeded.hero.id}`, { method: 'DELETE' })
    expectNoDamage()
  })

  it('refuses two stores with one bucket', async () => {
    const start = (staging: object) =>
      world.copy('staging', {
        options: { stores: { production: s3Store(bucket()), staging } },
      } as never)
    await expect(start(s3Store(bucket()))).rejects.toThrow(/both use the bucket "production"/)
    const { config, ...rest } = bucket()
    // The same place, written another way.
    await expect(
      start(
        s3Store({
          ...rest,
          config: { ...config, endpoint: `${rest.endpoint}/` },
          endpoint: undefined,
        }),
      ),
    ).rejects.toThrow(/both use the bucket/)
  })

  it('refuses writes next to another storage plugin, even if start-up was skipped', async () => {
    const site = await world.copy('staging', {
      layout: 'folder',
      pluginsAfter: [leftover],
      skipOnInit: true,
    })
    const { id } = world.seeded.hero
    await expect(site.payload.delete({ id, collection: 'media' } as never)).rejects.toThrow(
      /Another storage plugin/,
    )
    expect((await site.get('media', id)).filename).toBe('hero.png')
    expectNoDamage()
  })

  it('refuses a custom store that ignores being turned off', async () => {
    const real = s3Store(bucket())
    const start = (change: object) =>
      world.copy('development', {
        options: {
          stores: {
            production: {
              ...real,
              createPlugin: (options: any, overrides: any) =>
                real.createPlugin({ ...options, ...change }, overrides),
            },
          },
        },
      } as never)
    await expect(start({ enabled: true })).rejects.toThrow(/turned off/)
    await expect(start({ clientUploads: false, enabled: true })).rejects.toThrow(
      /added hooks to "media" although it was turned off/,
    )
    // One that would only let browsers upload to the bucket.
    const signing = (options: object) => async (config: object) => ({
      ...(await real.createPlugin(options as never, {})(config as never)),
      endpoints: [{ handler: () => new Response(), method: 'post', path: '/sign' }],
    })
    await expect(
      world.copy('development', {
        options: { stores: { production: { ...real, createPlugin: signing } } },
      } as never),
    ).rejects.toThrow(/added an endpoint although it was turned off/)
  })

  it('refuses a storage plugin whose hooks it can’t account for', () => {
    const map = resolveStores({
      collections: { media: true } as never,
      current: 'production',
      stores: { production: s3Store({ bucket: 'b' }) },
    })
    const before: CollectionConfig = { slug: 'media', fields: [], hooks: {}, upload: true }
    const guard = (afterDelete: number) => () =>
      guardCollection({
        after: {
          ...before,
          hooks: {
            afterChange: [() => {}],
            afterDelete: Array.from({ length: afterDelete }, () => () => {}),
            beforeOperation: [() => {}],
          },
        },
        before,
        isMislabelledCopy: () => Promise.resolve(false),
        map,
      })
    expect(guard(1)).not.toThrow()
    expect(guard(2)).toThrow(/exactly one afterDelete hook/)
    expect(guard(0)).toThrow(/exactly one afterDelete hook/)
  })

  it('never takes a label from a request', async () => {
    const map = resolveStores({
      collections: { media: true } as never,
      current: 'staging',
      stores: {
        production: s3Store({ bucket: 'a' }),
        staging: s3Store({ bucket: 'b' }),
      },
    })
    const { access } = storedInField(map)
    expect(access?.create?.({} as never)).toBe(false)
    expect(access?.update?.({} as never)).toBe(false)

    const site = await world.copy('staging', { layout: 'folder' })
    const { id } = world.seeded.hero
    await site.json(`/api/media/${id}`, 'PATCH', { storedIn: 'staging' })
    await site.rest(`/api/media/${id}`, { method: 'DELETE' })
    expectNoDamage()
  })

  it('deletes by what’s stored, whatever other code does to the record on the way', async () => {
    const meddling: Plugin = (config) => ({
      ...config,
      collections: config.collections?.map((collection) => ({
        ...collection,
        hooks: {
          ...collection.hooks,
          afterDelete: [
            ...(collection.hooks?.afterDelete ?? []),
            ({ doc }) => ({ ...doc, _objectKey: undefined, filename: undefined, sizes: undefined }),
          ],
        },
      })),
    })
    const site = await world.copy('staging', { layout: 'folder', pluginsBefore: [meddling] })
    const { doc } = await site.upload('media', 'meddled.png')
    const key = 'production/staging/public/meddled.png'
    expect(world.s3.files.has(key)).toBe(true)
    await site.rest(`/api/media/${doc.id}`, { method: 'DELETE' })
    expect(world.s3.files.has(key)).toBe(false)
    expectNoDamage()
  })

  it('keeps each bucket’s working files away from a laptop’s own uploads', async () => {
    const folders = new Set<string>()
    for (const environment of ['development', 'staging'] as const) {
      const site = await world.copy(environment, {
        layout: 'own-bucket',
        options: {} as never,
      })
      folders.add(
        path.resolve(String(site.payload.collections['media' as never].config.upload.staticDir)),
      )
    }
    const production = await world.start({ db: 'production', environment: 'production' })
    folders.add(
      path.resolve(
        String(production.payload.collections['media' as never].config.upload.staticDir),
      ),
    )
    expect(folders.size).toBe(3)
  })

  it('crops production’s original, not one left over from before a refresh', async () => {
    const site = await world.copy('development')
    const { id } = world.seeded.secret
    const widthOf = async () => (await site.get('private', id)).width
    const crop = () => site.json(`/api/private/${id}?${CROP}`, 'PATCH', { alt: 'x' })
    expect((await crop()).status).toBe(200)
    expect(await widthOf()).toBe(30)
    const local = path.join(site.uploads, 'private', 'secret.png')
    const cropped = readFileSync(local).toString('base64')
    await world.copyDatabase(world.production, site.databaseURL)
    // Easy to tell apart from production's red one.
    writeFileSync(local, await image('#fff'))
    expect((await crop()).status).toBe(200)
    expect(await widthOf()).toBe(30)
    expect(readFileSync(local).toString('base64')).toBe(cropped)
    expect(readdirSync(path.join(site.uploads, 'private'))).toEqual([
      'secret-30x30.png',
      'secret.png',
    ])
    expectNoDamage()
  })

  it('saves files on disk for a collection that turned that off for its bucket', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'shared-uploads-docs-'))
    const site = await world.copy('development', {
      collections: [
        {
          slug: 'docs',
          fields: [],
          upload: { disableLocalStorage: true, mimeTypes: ['image/png'] },
        },
      ],
      options: {
        collections: { docs: { prefix: 'docs' }, media: true },
        stores: { development: localDisk({ dir }), production: s3Store(bucket()) },
      },
    } as never)
    const { doc, status } = await site.upload('docs', 'a.png')
    expect(status).toBe(201)
    expect((await site.rest(doc.url)).status).toBe(200)
    await site.rest(`/api/docs/${doc.id}`, { method: 'DELETE' })
    expectNoDamage()
  })
})
