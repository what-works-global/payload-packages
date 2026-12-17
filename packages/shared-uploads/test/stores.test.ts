import { describe, expect, it } from 'vitest'

import { s3Store } from '../src/exports/s3.js'
import { localDisk, sharedUploads } from '../src/index.js'
import { isInside, keyIn, resolveStores, storeOf } from '../src/stores.js'

const collections = { media: { prefix: 'public' } } as never
const production = s3Store({ bucket: 'live', region: 'ap-southeast-2' })

describe('stores', () => {
  it('adds local disk for development unless the app defines it', () => {
    const map = resolveStores({ collections, current: 'development', stores: { production } })
    expect(map.current.remote).toBeUndefined()
    const own = resolveStores({
      collections,
      current: 'development',
      stores: { development: s3Store({ bucket: 'dev' }), production },
    })
    expect(own.current.remote?.bucket).toBe('dev')
  })

  it('takes any names', () => {
    const stores = { banana: localDisk(), live: production, uat: s3Store({ bucket: 'uat' }) }
    const map = resolveStores({ collections, current: 'uat', stores, unlabelled: 'live' })
    expect(storeOf(map, {})?.name).toBe('live')
    expect(storeOf(map, { storedIn: 'uat' })?.name).toBe('uat')
    expect(storeOf(map, { storedIn: 'gone' })).toBeUndefined()
  })

  it('says what’s wrong with a setup', () => {
    const resolve = (options: object) => () =>
      resolveStores({ collections, current: 'development', stores: { production }, ...options })
    expect(resolve({ stores: { live: production } })).toThrow(
      /`unlabelled` is "production".*"live"/,
    )
    expect(resolve({ current: '' })).toThrow(/never guessed/)
    expect(resolve({ stores: { production, staging: { folder: 'staging', in: 'prod' } } })).toThrow(
      /"prod", which isn't a store/,
    )
    expect(
      resolve({ stores: { production, staging: { folder: '/../', in: 'production' } } }),
    ).toThrow(/needs a folder/)
  })

  it('refuses folders that wouldn’t keep files apart', () => {
    const start = (folder: string) => () =>
      resolveStores({
        collections,
        current: 'staging',
        stores: { production, staging: { folder, in: 'production' } },
      })
    expect(start('staging')).not.toThrow()
    expect(start('my staging')).not.toThrow()
    // These are decoded on the way to the bucket, and would end up somewhere else.
    expect(start('100%')).toThrow(/isn't a folder of its own/)
    expect(start('st%20g')).toThrow(/isn't a folder of its own/)
    // Production keeps this collection here, so it couldn't delete its own files.
    expect(start('public')).toThrow(/"production" would keep "media" in "public".*another store/)
  })

  it('refuses one bucket for two stores, but not one name at two providers', () => {
    const start = (staging: object) => () =>
      resolveStores({
        collections,
        current: 'staging',
        stores: { production, staging: s3Store({ bucket: 'live', ...staging }) },
      })
    expect(start({})).toThrow(/both use the bucket "live"/)
    // A bucket's name belongs to one account everywhere on AWS, so the region doesn't matter.
    expect(start({ region: 'us-east-1' })).toThrow(/both use the bucket/)
    expect(start({ endpoint: 'https://x.r2.example' })).not.toThrow()
  })

  it('finds an S3-compatible provider’s address wherever it’s given', () => {
    const at = (options: object) =>
      s3Store({ bucket: 'b', ...options }).getURL({ filename: 'a b.png', key: 'x/a b.png' })
    for (const options of [
      { endpoint: 'https://r2.example' },
      { endpoint: 'https://r2.example/' },
      { config: { endpoint: 'https://r2.example', region: 'auto' } },
    ]) {
      expect(at(options)).toBe('https://r2.example/b/x/a%20b.png')
    }
    expect(at({ url: 'https://cdn.example/' })).toBe('https://cdn.example/x/a%20b.png')
  })

  it('gives each path in a shared bucket one owner', () => {
    const map = resolveStores({
      collections,
      current: 'staging',
      stores: {
        branch: { folder: 'staging/branch', in: 'production' },
        other: s3Store({ bucket: 'other' }),
        production,
        staging: { folder: 'staging', in: 'production' },
      },
    })
    const ownersOf = (key: string) =>
      [...map.stores.values()]
        .filter((store) => store.root === 'production' && isInside(map, store, key))
        .map(({ name }) => name)
    expect(ownersOf('public/a.png')).toEqual(['production'])
    expect(ownersOf('staging/public/a.png')).toEqual(['staging'])
    expect(ownersOf('staging/branch/a.png')).toEqual(['branch'])
    expect(ownersOf('staging-old/a.png')).toEqual(['production'])
    expect(keyIn(map, map.current, 'media', '', 'a.png')).toBe('staging/public/a.png')
  })

  it('writes addresses for S3, a CDN and other providers', async () => {
    const args = { filename: 'a b.png', key: 'public/a b.png' }
    expect(await production.getURL(args)).toBe(
      'https://live.s3.ap-southeast-2.amazonaws.com/public/a%20b.png',
    )
    expect(await s3Store({ bucket: 'b', url: 'https://cdn.test/' }).getURL(args)).toBe(
      'https://cdn.test/public/a%20b.png',
    )
    expect(await s3Store({ bucket: 'b', endpoint: 'https://r2.test' }).getURL(args)).toBe(
      'https://r2.test/b/public/a%20b.png',
    )
    expect(await s3Store({ bucket: 'b', url: ({ key }) => `x:${key}` }).getURL(args)).toBe(
      'x:public/a b.png',
    )
  })

  it('type-checks store names', () => {
    const options = { collections: { media: true }, current: 'development' } as const
    sharedUploads({ ...options, stores: { production } })
    sharedUploads({ ...options, stores: { live: production }, unlabelled: 'live' })
    const env = { SITE_ENV: 'live' } as Record<string, string | undefined>
    sharedUploads({
      ...options,
      current: env.SITE_ENV,
      stores: { live: production, uat: { folder: 'uat', in: 'live' } },
      unlabelled: 'live',
    })
    // @ts-expect-error -- nothing is called production, so `unlabelled` is required
    expect(() => sharedUploads({ ...options, stores: { live: production } })).toThrow()
    expect(() =>
      sharedUploads({
        ...options,
        // @ts-expect-error -- "prod" isn't a store
        stores: { production, staging: { folder: 'staging', in: 'prod' } },
      }),
    ).toThrow()
    // @ts-expect-error -- `current` is required
    expect(() => sharedUploads({ collections: { media: true }, stores: { production } })).toThrow()
  })
})
