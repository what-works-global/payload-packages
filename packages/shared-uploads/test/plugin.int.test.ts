import type { Plugin } from 'payload'

import { s3Storage } from '@payloadcms/storage-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { labelExistingUploads, locateUpload } from '../src/index.js'
import { image, type Site } from './shared/site.js'
import { load, startWorld, type World } from './shared/world.js'

const native = (site: Site, name: string) => (site.payload.db as any).connection.db.collection(name)

const leftover =
  (world: World): Plugin =>
  (config) =>
    s3Storage({
      bucket: 'production',
      collections: { media: { prefix: 'public' } },
      config: {
        credentials: { accessKeyId: 'full', secretAccessKey: 'x' },
        endpoint: world.s3.endpoint,
        forcePathStyle: true,
        region: 'us-east-1',
      },
    })(config)

const switchEnv: Plugin = (config) => ({
  ...config,
  collections: config.collections?.map((collection) =>
    collection.slug === 'media'
      ? {
          ...collection,
          fields: [...collection.fields, { name: 'createdDuringDevelopment', type: 'checkbox' }],
        }
      : collection,
  ),
})

describe('shared uploads', () => {
  let world: World
  beforeAll(async () => {
    world = await startWorld({ folders: { media: 'public', private: 'private' }, versions: true })
  })
  afterAll(() => world?.stop())

  const expectNoDamage = () => expect(world.damage()).toEqual({ changed: [], writes: [] })

  describe('the delete guard', () => {
    it('refuses a path outside the current store, even when the label says it’s ours', async () => {
      const site = await world.copy('staging', { layout: 'folder' })
      await native(site, 'media').updateMany({}, { $set: { storedIn: 'staging' } })
      await site.payload.delete({
        collection: 'media',
        where: { id: { exists: true } },
      } as never)
      expectNoDamage()
    })

    it('refuses a file that isn’t ours, even when the path is one we could change', async () => {
      const site = await world.copy('staging', { layout: 'own-bucket' })
      // Staging has its own file at the same path as the one production stored.
      world.s3.files.set('staging/public/hero.png', { type: 'image/png', body: await image() })
      await site.rest(`/api/media/${world.seeded.hero.id}`, { method: 'DELETE' })
      expect(world.s3.files.has('staging/public/hero.png')).toBe(true)
      world.s3.files.delete('staging/public/hero.png')
      expectNoDamage()
    })

    it('keeps production away from staging’s folder in the same bucket', async () => {
      const key = 'production/staging/public/preview.png'
      world.s3.files.set(key, { type: 'image/png', body: await image() })
      const { insertedId } = await native(world.production, 'media').insertOne({
        createdAt: new Date(),
        filename: 'preview.png',
        mimeType: 'image/png',
        prefix: 'staging/public',
        updatedAt: new Date(),
      })
      const folder = await world.start({
        db: 'production',
        environment: 'production',
        layout: 'folder',
      })
      await folder.payload.delete({ id: String(insertedId), collection: 'media' } as never)
      expect(world.s3.files.has(key)).toBe(true)
      world.s3.files.delete(key)
    })

    it('works with the limited keys each environment should have', async () => {
      for (const layout of ['folder', 'own-bucket'] as const) {
        const site = await world.copy('staging', { fullAccess: false, layout })
        const secret = await site.get('private', world.seeded.secret.id)
        expect((await load(site, secret.url)).status).toBe(200)
        const { doc, errors } = await site.upload('media', `limited-${layout}.png`)
        expect(errors).toBeUndefined()
        await site.rest(`/api/media/${doc.id}`, { method: 'DELETE' })
        await site.rest(`/api/media/${world.seeded.hero.id}`, { method: 'DELETE' })
        await site.upload('media', 'limited-new.png', { id: world.seeded.team.id })
      }
      const laptop = await world.copy('development', { fullAccess: false })
      const secret = await laptop.get('private', world.seeded.directPrivate.id)
      expect((await load(laptop, secret.url)).status).toBe(200)
      expectNoDamage()
      expect(world.s3.writes.filter(({ allowed }) => !allowed)).toEqual([])
    })
  })

  describe('refusing to start', () => {
    const boot = (options: object) =>
      world.copy('staging', { layout: 'folder', ...options } as never)

    it('when the old storage plugin is still there, before or after', async () => {
      await expect(boot({ pluginsBefore: [leftover(world)] })).rejects.toThrow(/already handled/)
      await expect(boot({ pluginsAfter: [leftover(world)] })).rejects.toThrow(/after this one/)
    })

    it('when switch-env is still there, before or after', async () => {
      await expect(boot({ pluginsBefore: [switchEnv] })).rejects.toThrow(/switch-env/)
      await expect(boot({ pluginsAfter: [switchEnv] })).rejects.toThrow(/switch-env/)
    })

    it('when the environment is missing or unknown', async () => {
      await expect(boot({ options: { current: undefined } })).rejects.toThrow(
        /`current` is empty.*"development", "production", "staging"/,
      )
      await expect(boot({ options: { current: 'stagin' } })).rejects.toThrow(/"stagin"/)
    })

    it('when a collection isn’t there or takes no uploads', async () => {
      for (const slug of ['medai', 'users']) {
        await expect(boot({ options: { collections: { [slug]: true } } })).rejects.toThrow(
          new RegExp(`"${slug}" isn't an upload collection`),
        )
      }
    })
  })

  it('turns uploads and deletes off when a copy is run as production', async () => {
    const copy = await world.copy('staging', { db: 'mislabelled', layout: 'folder' })
    await native(copy, '__db_copy').insertOne({ _id: 'mark' } as never)
    const site = await world.start({ db: 'mislabelled', environment: 'production' })
    const media = await site.get('media', world.seeded.hero.id)
    expect((await load(site, media.url)).status).toBe(200)

    expect((await site.upload('media', 'x.png')).status).toBe(403)
    expect((await site.upload('media', 'x.png', { id: world.seeded.team.id })).status).toBe(403)
    expect((await site.uploadDirect('media', 'x.png')).status).toBe(403)
    expect(
      (await site.json(`/api/media/${world.seeded.team.id}`, 'PATCH', { alt: 'fine' })).status,
    ).toBe(200)
    expect(
      (await site.rest(`/api/media/${world.seeded.hero.id}`, { method: 'DELETE' })).status,
    ).toBe(200)
    expectNoDamage()
  })

  it('restoring an old version brings its file back with the right owner', async () => {
    for (const environment of ['staging', 'development'] as const) {
      const site = await world.copy(environment, { layout: 'folder' })
      const { id, url } = world.seeded.team
      await site.json(`/api/media/${id}`, 'PATCH', { _status: 'published', alt: 'first' })
      const { docs } = await site.payload.findVersions({
        collection: 'media',
        where: { parent: { equals: id } },
      } as never)
      await site.upload('media', 'second.png', { id, data: { _status: 'published' } })
      expect((await site.get('media', id)).storedIn).toBe(environment)

      await site.payload.restoreVersion({ id: docs[0].id, collection: 'media' } as never)
      const restored = await site.get('media', id)
      expect(restored.filename).toBe('team.png')
      expect(restored.storedIn ?? null).toBeNull()
      expect(restored.url).toBe(url)
      expect((await load(site, restored.url)).status).toBe(200)
      await site.rest(`/api/media/${id}`, { method: 'DELETE' })
    }
    expectNoDamage()
  })

  it('a laptop with staging’s database shows files from staging and production', async () => {
    const staging = await world.copy('staging', { db: 'source', layout: 'own-bucket' })
    const { doc } = await staging.upload('media', 'from-staging.png')
    const { doc: hidden } = await staging.upload('private', 'secret-staging.png')
    await world.copyDatabase(staging, world.urlFor('laptop'))
    const laptop = await world.start({ db: 'laptop', environment: 'development' })
    for (const [collection, id] of [
      ['media', doc.id],
      ['media', world.seeded.hero.id],
      ['private', hidden.id],
      ['private', world.seeded.secret.id],
    ]) {
      const record = await laptop.get(collection, id)
      const file = await load(laptop, record.url)
      expect(file.status).toBe(200)
      expect(file.size).toBeGreaterThan(50)
      await laptop.rest(`/api/${collection}/${id}`, { method: 'DELETE' })
    }
    expect(world.s3.files.has('staging/public/from-staging.png')).toBe(true)
    expect(world.s3.files.has('staging/private/secret-staging.png')).toBe(true)
    expectNoDamage()
  })

  it('serves part of a private file from another store, and only to people who may see it', async () => {
    const site = await world.copy('development')
    const { url } = await site.get('private', world.seeded.secret.id)
    const part = await site.rest(url, { headers: { Range: 'bytes=0-9' } })
    expect(part.status).toBe(206)
    expect((await part.arrayBuffer()).byteLength).toBe(10)
    expect((await fetch(new URL(url, site.origin))).status).toBe(403)
  })

  it('redirects to a signed address when signed downloads are on', async () => {
    const site = await world.copy('staging', {
      layout: 'own-bucket',
      options: { signedDownloads: { expiresIn: 60 } },
    })
    const { url } = await site.get('private', world.seeded.directPrivate.id)
    const response = await site.rest(url, { redirect: 'manual' })
    expect(response.status).toBe(302)
    const location = response.headers.get('location') ?? ''
    expect(location).toContain('/production/private/')
    expect((await fetch(location)).status).toBe(200)
  })

  it('gives a site’s own address builder the store, and app code the real location', async () => {
    const site = await world.copy('staging', {
      layout: 'folder',
      options: {
        collections: {
          media: {
            disablePayloadAccessControl: true,
            generateFileURL: ({ key, store }: { key: string; store: string }) =>
              `https://cdn.example.com/${store}/${key}`,
            prefix: 'public',
          },
          private: { prefix: 'private' },
        },
      } as never,
    })
    const hero = await site.get('media', world.seeded.hero.id)
    expect(hero.url).toBe('https://cdn.example.com/production/public/hero.png')
    const { doc } = await site.upload('media', 'mine.png')
    expect((await site.get('media', doc.id)).url).toBe(
      'https://cdn.example.com/staging/staging/public/mine.png',
    )

    const direct = await site.get('private', world.seeded.directPrivate.id)
    const location = await locateUpload({
      collection: 'private',
      doc: direct,
      payload: site.payload,
    })
    expect(location).toMatchObject({
      bucket: 'production',
      key: `private/${direct._objectKey}/secret-direct.png`,
      store: 'production',
      url: undefined,
    })
    expect((await location?.read())?.status).toBe(200)
    const thumbnail = await locateUpload({
      collection: 'media',
      doc,
      payload: site.payload,
      size: 'thumbnail',
    })
    expect(thumbnail?.key).toBe('staging/public/mine-30x30.png')
  })

  it('labels the uploads switch-env marked as staging’s, and nothing else', async () => {
    const site = await world.copy('staging', { layout: 'folder' })
    const marked = { createdDuringDevelopment: true, developmentStorageMode: 'cloud-storage' }
    const add = (filename: string, record: object) =>
      native(site, 'media').insertOne({
        createdAt: new Date(),
        filename,
        mimeType: 'image/png',
        updatedAt: new Date(),
        ...record,
      })
    await add('mine.png', { ...marked, prefix: 'staging/public' })
    await add('nested.png', { ...marked, prefix: 'public/staging' })
    await add('laptop.png', { ...marked, developmentStorageMode: 'file-system', prefix: 'public' })
    await add('similar.png', { ...marked, prefix: 'staging-old/public' })
    const version = (prefix: string) => ({
      parent: 'x',
      version: { ...marked, filename: 'mine.png', prefix },
    })
    await native(site, '_media_versions').insertMany([
      version('staging/public'),
      version('public'),
    ] as never)
    const labelledVersions = () =>
      native(site, '_media_versions').countDocuments({ 'version.storedIn': 'staging' })
    const labelled = async () =>
      (await native(site, 'media').find({ storedIn: 'staging' }).toArray()).map(
        ({ filename }: { filename: string }) => filename,
      )

    const args = { payload: site.payload, store: 'staging' }
    expect(await labelExistingUploads(args)).toContainEqual({
      collection: 'media',
      records: 1,
      versions: 1,
    })
    expect(await labelled()).toEqual([])
    await labelExistingUploads({ ...args, dryRun: false })
    expect(await labelled()).toEqual(['mine.png'])
    expect(await labelledVersions()).toBe(1)

    await expect(labelExistingUploads({ ...args, store: 'production' })).rejects.toThrow(/folder/)
    const production = await world.start({
      db: 'production',
      environment: 'production',
      layout: 'folder',
    })
    await expect(
      labelExistingUploads({ payload: production.payload, store: 'staging' }),
    ).rejects.toThrow(/owns the unlabelled files/)
  })
})
