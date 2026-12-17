import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Environment, Folders, Layout, Site } from './shared/site.js'

import { image } from './shared/site.js'
import { load, startWorld, type World } from './shared/world.js'

// The promise this package makes: an environment that isn't production can never delete or
// change a file production stored, even holding a key that can change every bucket.
//
// `damage()` counts every attempted write to production's part of the bucket, so a test
// fails even if the attempt was refused or missed.

const CROP =
  'uploadEdits[crop][height]=50&uploadEdits[crop][unit]=%25&uploadEdits[crop][width]=50&uploadEdits[crop][x]=0&uploadEdits[crop][y]=0&uploadEdits[heightInPixels]=30&uploadEdits[widthInPixels]=30'

const places: { environment: Environment; layout?: Layout; name: string }[] = [
  { name: 'staging in a folder of production’s bucket', environment: 'staging', layout: 'folder' },
  { name: 'staging in its own bucket', environment: 'staging', layout: 'own-bucket' },
  { name: 'development on local disk', environment: 'development' },
]
const layouts: { folders: Folders; name: string }[] = [
  { name: 'production uses folders', folders: { media: 'public', private: 'private' } },
  { name: 'production has no folders', folders: {} },
]

for (const { name: folderName, folders } of layouts) {
  describe(folderName, () => {
    let world: World
    beforeAll(async () => {
      world = await startWorld({ folders })
    })
    afterAll(() => world?.stop())

    describe.each(places)('$name', ({ environment, layout }) => {
      let site: Site
      beforeAll(async () => {
        site = await world.copy(environment, { folders, layout })
      })

      const expectNoDamage = () => expect(world.damage()).toEqual({ changed: [], writes: [] })
      const ids = () => world.seeded
      /** Part of every address this environment's own public files have. */
      const ownAddress =
        environment === 'development'
          ? '/api/media/file/'
          : layout === 'folder'
            ? '/production/staging/'
            : '/staging/'
      const remove = (collection: string, id: string, query = '') =>
        site.rest(`/api/${collection}/${id}${query}`, { method: 'DELETE' })

      it('shows every copied file without downloading any', async () => {
        for (const doc of [ids().hero, ids().directMedia, ids().team]) {
          const copied = await site.get('media', doc.id)
          expect(copied.url).toContain('/production/')
          expect((await load(site, copied.url)).status).toBe(200)
          expect((await load(site, copied.sizes.thumbnail.url)).status).toBe(200)
          expect((await load(site, copied.thumbnailURL)).status).toBe(200)
        }
        for (const doc of [ids().secret, ids().directPrivate]) {
          const copied = await site.get('private', doc.id)
          const file = await load(site, copied.url)
          expect(file.status).toBe(200)
          expect(file.size).toBeGreaterThan(50)
          expect((await fetch(new URL(copied.url, site.origin))).status).toBe(403)
        }
      })

      it('stores its own uploads in its own place, and can delete them', async () => {
        const ways = [site.upload, ...(environment === 'staging' ? [site.uploadDirect] : [])]
        for (const [index, send] of ways.entries()) {
          const name = `own-${environment}-${layout}-${index}`
          const { doc, errors } = await send('media', `${name}.png`)
          expect(errors).toBeUndefined()
          expect(doc.storedIn).toBe(environment)
          const saved = await site.get('media', doc.id)
          expect((await load(site, saved.url)).status).toBe(200)
          expect((await load(site, saved.thumbnailURL)).status).toBe(200)
          const stored = () => [...world.s3.files.keys()].filter((key) => key.includes(name))
          expect(stored().length).toBe(environment === 'staging' ? 2 : 0)
          expect((await remove('media', doc.id)).status).toBe(200)
          expect(stored()).toEqual([])
        }
        expectNoDamage()
      })

      it('deleting a copied record leaves its file', async () => {
        expect((await remove('media', ids().hero.id)).status).toBe(200)
        expect((await remove('media', ids().directMedia.id, '?select[alt]=true')).status).toBe(200)
        expect((await remove('private', ids().secret.id)).status).toBe(200)
        expectNoDamage()
      })

      it('replacing, then deleting, leaves the original', async () => {
        for (const original of [ids().team, ids().extra]) {
          const { doc, errors } = await site.upload('media', `new-${original.filename}`, {
            id: original.id,
          })
          expect(errors).toBeUndefined()
          const saved = await site.get('media', doc.id)
          expect(saved.storedIn).toBe(environment)
          expect(saved.url).toContain(ownAddress)
          expect(saved.sizes.thumbnail.url).toContain(ownAddress)
          expect((await load(site, saved.url)).status).toBe(200)
          expect((await remove('media', doc.id)).status).toBe(200)
        }
        expectNoDamage()
      })

      it('a script replacing a file with the same name, then deleting it, leaves the original', async () => {
        await world.copyDatabase(world.production, site.databaseURL)
        for (const original of [ids().team, ids().extra]) {
          const data = await image('#000')
          await site.payload.update({
            id: original.id,
            collection: 'media',
            data: {},
            file: { name: original.filename, data, mimetype: 'image/png', size: data.length },
            overwriteExistingFiles: true,
          } as never)
          const saved = await site.get('media', original.id)
          expect((await load(site, saved.url)).status).toBe(200)
          expect(saved.url).toContain(ownAddress)
          await site.payload.delete({ id: original.id, collection: 'media' } as never)
        }
        expectNoDamage()
      })

      it('cropping and refocusing a copied image saves a new file', async () => {
        await world.copyDatabase(world.production, site.databaseURL)
        for (const [collection, original] of [
          ['media', ids().team],
          ['media', ids().extra],
          ['private', ids().secret],
          ['private', ids().directPrivate],
        ] as const) {
          const { body, status } = await site.json(
            `/api/${collection}/${original.id}?${CROP}`,
            'PATCH',
            { alt: 'cropped' },
          )
          expect(body.errors).toBeUndefined()
          expect(status).toBe(200)
          expect(body.doc).toMatchObject({ height: 30, storedIn: environment, width: 30 })
          const saved = await site.get(collection, original.id)
          expect((await load(site, saved.url)).status).toBe(200)
          const focal = await site.json(
            `/api/${collection}/${original.id}?uploadEdits[focalPoint][x]=10&uploadEdits[focalPoint][y]=10`,
            'PATCH',
            { alt: 'refocused' },
          )
          expect(focal.status).toBe(200)
          expect((await remove(collection, original.id)).status).toBe(200)
        }
        expectNoDamage()
      })

      it('duplicating a copied image makes one of its own', async () => {
        await world.copyDatabase(world.production, site.databaseURL)
        for (const [collection, original] of [
          ['media', ids().team],
          ['media', ids().extra],
          ['private', ids().secret],
          ['private', ids().directPrivate],
        ] as const) {
          const { body } = await site.json(
            `/api/${collection}/${original.id}/duplicate`,
            'POST',
            {},
          )
          expect(body.errors).toBeUndefined()
          expect(body.doc.storedIn).toBe(environment)
          const saved = await site.get(collection, body.doc.id)
          expect((await load(site, saved.url)).status).toBe(200)
          expect((await remove(collection, body.doc.id)).status).toBe(200)
          // The original still shows.
          const still = await site.get(collection, original.id)
          expect((await load(site, still.url)).status).toBe(200)
        }
        expectNoDamage()
      })

      it('editing only the text keeps the file where it is', async () => {
        await world.copyDatabase(world.production, site.databaseURL)
        for (const original of [ids().team, ids().extra]) {
          await site.json(`/api/media/${original.id}`, 'PATCH', { alt: 'edited' })
          const saved = await site.get('media', original.id)
          expect(saved.storedIn ?? null).toBeNull()
          expect(saved.url).toBe(original.url)
          expect(saved.sizes.thumbnail.url).toBe(original.sizes.thumbnail.url)
          expect((await load(site, saved.url)).status).toBe(200)
          // Payload crops from the saved address, so it has to be right too.
          const crop = await site.json(`/api/media/${original.id}?${CROP}`, 'PATCH', { alt: 'x' })
          expect(crop.status).toBe(200)
          const cropped = await site.get('media', original.id)
          expect(cropped.url).toContain(ownAddress)
          expect((await load(site, cropped.url)).status).toBe(200)
          await remove('media', original.id)
        }
        expectNoDamage()
      })

      it('bulk, trash and script deletes leave every original', async () => {
        await world.copyDatabase(world.production, site.databaseURL)
        const old = '/api/media?where[alt][equals]=old'
        await site.json(old, 'PATCH', { deletedAt: new Date().toISOString() })
        const permanently = await site.rest(`${old}&trash=true`, { method: 'DELETE' })
        expect((await permanently.json()).docs).toHaveLength(2)
        for (const collection of ['media', 'private']) {
          await site.payload.delete({
            collection,
            trash: true,
            where: { id: { exists: true } },
          } as never)
          expect((await site.payload.count({ collection } as never)).totalDocs).toBe(0)
        }
        expectNoDamage()
      })

      it('nothing a visitor sends can point a delete at production', async () => {
        await world.copyDatabase(world.production, site.databaseURL)
        const target = ids().team
        const claims = {
          _objectKey: ids().extra._objectKey,
          filename: target.filename,
          prefix: folders.media ?? '',
          storedIn: environment,
          url: target.url,
        }
        // Claim a copied record is ours.
        await site.json(`/api/media/${target.id}`, 'PATCH', claims)
        await remove('media', target.id)
        // Point our own record at production's file.
        for (const claim of [claims, { ...claims, prefix: '../public' }, { prefix: '/public' }]) {
          const { doc } = await site.upload('media', 'claim.png', { data: claim })
          if (doc) {
            await site.json(`/api/media/${doc.id}`, 'PATCH', claim)
            await remove('media', doc.id)
          }
        }
        // Ask for a signed address in production's folder.
        if (environment === 'staging') {
          for (const docPrefix of ['public', '../public', '../../production/public', '']) {
            const { doc } = await site.uploadDirect('media', target.filename, { docPrefix })
            if (doc) {
              await remove('media', doc.id)
            }
          }
        }
        expectNoDamage()
      })

      it('a file production added after the copy can’t be overwritten', async () => {
        await world.copyDatabase(world.production, site.databaseURL)
        const path = ['production', folders.media, 'later.png'].filter(Boolean).join('/')
        world.s3.files.set(path, { type: 'image/png', body: Buffer.from('later') })
        for (const prefix of [undefined, '', 'public']) {
          const { doc } = await site.upload('media', 'later.png', {
            data: prefix === undefined ? {} : { prefix },
          })
          if (doc) {
            await remove('media', doc.id)
          }
        }
        expect(world.s3.files.get(path)?.body.toString()).toBe('later')
        world.s3.files.delete(path)
        expectNoDamage()
      })

      it('racing replaces and deletes leave every original', async () => {
        await world.copyDatabase(world.production, site.databaseURL)
        for (const original of [ids().team, ids().extra]) {
          await Promise.allSettled([
            site.upload('media', 'race-a.png', { id: original.id }),
            site.upload('media', 'race-b.png', { id: original.id }),
            remove('media', original.id),
          ])
          await remove('media', original.id)
        }
        expectNoDamage()
      })
    })

    it('production itself still deletes and replaces its own files', async () => {
      const { doc } = await world.production.upload('media', 'mine.png')
      expect(doc.storedIn ?? null).toBeNull()
      const stored = (name: string) =>
        [...world.s3.files.keys()].filter((key) => key.includes(name))
      expect(stored('mine')).toHaveLength(2)
      await world.production.upload('media', 'mine-too.png', { id: doc.id })
      expect(stored('mine.png')).toEqual([])
      expect(stored('mine-too')).toHaveLength(2)
      await world.production.rest(`/api/media/${doc.id}`, { method: 'DELETE' })
      expect(stored('mine')).toEqual([])
    })
  })
}
