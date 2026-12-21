import type { Db } from 'mongodb'

import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { LooseConfig } from '../../src/types.js'

import {
  contents,
  elsewhere,
  id,
  indexes,
  runCopy,
  runRestore,
  script,
  startWorld,
  tools,
  type World,
} from './world.js'

// Every database here is real, and so are the dump tools. Without the tools installed, or
// Docker running, there's nothing to test.
const local = { from: 'live', to: 'local' }
const toStaging = { from: 'live', to: 'staging' }

describe.skipIf(!tools)('copying', () => {
  let world: World
  beforeAll(async () => {
    world = await startWorld()
  })
  afterAll(() => world?.stop())

  const seedProduction = async (db: Db) => {
    const admin = id()
    const page = id()
    await db.collection('pages').insertMany([
      { _id: page, slug: 'home', title: 'Live home' },
      { slug: 'about', title: 'Live about' },
    ])
    await db.collection('pages').createIndex({ slug: 1 }, { name: 'slug_1', unique: true })
    await db.collection('_pages_versions').insertMany([
      { latest: false, parent: page, version: { title: 'Old home' } },
      { latest: true, parent: page, version: { title: 'Live home' } },
    ])
    await db.collection('media').insertOne({ filename: 'hero.png', prefix: 'public' })
    await db.collection('roles').insertOne({ _id: admin, name: 'Admin (live)' })
    await db.collection('users').insertOne({ email: 'owner@client.test', roles: [admin] })
    await db.collection('users').createIndex({ email: 1 }, { name: 'email_1', unique: true })
    // Mongoose's names for twoFactors and activity-log.
    await db.collection('twofactors').insertOne({ secret: 'live secret' })
    await db.collection('activity-logs').insertOne({ ip: '203.0.113.1' })
    await db.collection('payload-preferences').insertOne({ key: 'live' })
    await db.collection('payload-migrations').insertOne({ name: 'one' })
    await db.collection('old-plugin').insertOne({ left: 'over' })
    await db.collection('globals').insertMany([
      { globalType: 'header', logo: 'live' },
      { globalType: 'analytics', tag: 'LIVE' },
    ])
    await db.collection('_header_versions').insertMany([
      { latest: false, version: { logo: 'older' } },
      { latest: true, version: { logo: 'live' } },
    ])
    await db.collection('_analytics_versions').insertOne({ latest: true, version: { tag: 'LIVE' } })
  }

  const seedStaging = async (db: Db) => {
    const role = id()
    await db.collection('pages').insertOne({ slug: 'draft', title: 'Staging page' })
    await db.collection('roles').insertOne({ _id: role, name: 'Admin (staging)' })
    await db.collection('users').insertOne({ email: 'tester@agency.test', roles: [role] })
    await db.collection('twofactors').insertOne({ secret: 'staging secret' })
    await db.collection('activity-logs').insertOne({ ip: '198.51.100.1' })
    await db.collection('payload-migrations').insertOne({ name: 'one' })
    await db.collection('staging-only').insertOne({ mine: true })
    await db.collection('globals').insertMany([
      { globalType: 'header', logo: 'staging' },
      { globalType: 'analytics', tag: 'STAGING' },
    ])
    await db
      .collection('_analytics_versions')
      .insertOne({ latest: true, version: { tag: 'STAGING' } })
  }

  const configFor = (uri: (name: string) => string, more: Partial<LooseConfig> = {}) =>
    ({
      collections: {
        'activity-log': 'empty',
        media: 'copy',
        pages: 'copy',
        roles: 'copy',
        twoFactors: 'empty',
        users: 'empty',
      },
      ...more,
      databases: {
        live: { read: uri('live') },
        local: { write: uri('laptop') },
        staging: {
          collections: { roles: 'keep', twoFactors: 'keep', users: 'keep' },
          globals: { analytics: 'keep' },
          read: uri('staging'),
          write: uri('staging'),
        },
        ...more.databases,
      },
    }) satisfies LooseConfig

  const setUp = async (more?: Partial<LooseConfig>) => {
    const databases = world.databases()
    await seedProduction(databases.production)
    await seedStaging(databases.staging)
    return {
      ...databases,
      before: {
        production: await contents(databases.production),
        staging: await contents(databases.staging),
      },
      config: configFor(databases.uri, more),
      laptop: world.client.db(databases.name('laptop')),
    }
  }

  it('fills an empty local database, following the rules', async () => {
    const { before, config, laptop, production } = await setUp()
    const { said } = await runCopy(config, local)
    expect(await contents(laptop)).toEqual({
      _analytics_versions: [{ latest: true, version: { tag: 'LIVE' } }],
      _header_versions: [{ latest: true, version: { logo: 'live' } }],
      _pages_versions: [
        { latest: true, parent: expect.anything(), version: { title: 'Live home' } },
      ],
      'activity-logs': [],
      globals: [
        { globalType: 'header', logo: 'live' },
        { globalType: 'analytics', tag: 'LIVE' },
      ],
      media: [{ filename: 'hero.png', prefix: 'public' }],
      pages: [
        { slug: 'home', title: 'Live home' },
        { slug: 'about', title: 'Live about' },
      ],
      'payload-migrations': [{ name: 'one' }],
      'payload-preferences': [],
      roles: [{ name: 'Admin (live)' }],
      twofactors: [],
      users: [],
    })
    expect(await indexes(laptop, 'pages')).toEqual(['_id_', 'slug_1 unique'])
    expect(await indexes(laptop, 'users')).toEqual(['_id_', 'email_1 unique'])
    expect(said.join('\n')).toContain('No rule, so left alone: old-plugin')
    expect(await contents(production)).toEqual(before.production)
    // Nothing of the old data is kept on a laptop.
    const names = (await laptop.listCollections().toArray()).map(({ name }) => name)
    expect(names.filter((name) => name.startsWith('__'))).toEqual(['__db_copy'])
    expect(await laptop.collection('__db_copy').findOne({ _id: 'mark' as never })).toBeTruthy()
  })

  it('refreshes a local database it has filled before, without asking for its name', async () => {
    const { config, laptop, production } = await setUp()
    await runCopy(config, local)
    await laptop.collection('pages').insertOne({ slug: 'mine' })
    await production.collection('pages').deleteOne({ slug: 'about' })
    const person = await runCopy(config, local, { yes: false }, script(['y']))
    expect(person.asked).toHaveLength(1)
    expect((await contents(laptop)).pages).toEqual([{ slug: 'home', title: 'Live home' }])
  })

  it('refreshes staging, keeping its own records, and can undo it', async () => {
    const { before, config, production, staging } = await setUp()
    const confirm = 'staging'
    await runCopy(config, toStaging, { ...elsewhere, confirm })
    const after = await contents(staging)
    expect(after).toMatchObject({
      _analytics_versions: [{ version: { tag: 'STAGING' } }],
      'activity-logs': [],
      globals: expect.arrayContaining([
        { globalType: 'header', logo: 'live' },
        { globalType: 'analytics', tag: 'STAGING' },
      ]),
      pages: [{ title: 'Live home' }, { title: 'Live about' }],
      roles: [{ name: 'Admin (staging)' }],
      'staging-only': [{ mine: true }],
      twofactors: [{ secret: 'staging secret' }],
      users: [{ email: 'tester@agency.test' }],
    })
    expect(after.globals).toHaveLength(2)
    expect(await contents(production)).toEqual(before.production)

    await runRestore(config, { to: 'staging' }, { ...elsewhere, confirm })
    expect(await contents(staging)).toEqual(before.staging)
    await expect(runRestore(config, { to: 'staging' }, { ...elsewhere, confirm })).rejects.toThrow(
      /no copy to undo/,
    )
  })

  it('copies all versions, or from another database, when asked', async () => {
    const { before, config, laptop, staging } = await setUp({ versions: 'all' })
    await runCopy(config, local)
    expect((await contents(laptop))._pages_versions).toHaveLength(2)
    await runCopy(config, { from: 'staging', to: 'local' }, { confirm: 'local' })
    expect((await contents(laptop)).pages).toEqual([{ slug: 'draft', title: 'Staging page' }])
    expect(await contents(staging)).toEqual(before.staging)
  })

  it('copies every version when none is marked as the latest', async () => {
    const { config, laptop, production } = await setUp()
    await production.collection('_pages_versions').updateMany({}, { $unset: { latest: '' } })
    await runCopy(config, local)
    expect((await contents(laptop))._pages_versions).toHaveLength(2)
  })

  it('leaves the target’s own when the source doesn’t have a collection yet', async () => {
    const { config, laptop, production } = await setUp()
    await production.collection('media').drop()
    await laptop.collection('media').insertOne({ filename: 'mine.png' })
    const { said } = await runCopy(config, local, { confirm: 'local' })
    expect((await contents(laptop)).media).toEqual([{ filename: 'mine.png' }])
    expect(said.join('\n')).toContain('Not in the source yet, so left as they are: media')
  })

  describe('never copies into its source', () => {
    const attempts: [string, (uri: (name: string) => string) => Partial<LooseConfig>][] = [
      ['by its own address', (uri) => ({ databases: { oops: { write: uri('live') } } })],
      [
        'by another address for it',
        (uri) => ({
          databases: { oops: { write: uri('live').replace('127.0.0.1', 'localhost') } },
        }),
      ],
    ]
    it.each(attempts)('%s', async (_, more) => {
      const { before, production, uri } = await setUp()
      const config = configFor(uri, more(uri))
      for (const place of [{}, elsewhere]) {
        await expect(
          runCopy(config, { from: 'live', to: 'oops' }, { confirm: 'oops', yes: true, ...place }),
        ).rejects.toThrow(/"oops" and "live" are the same database/)
      }
      expect(await contents(production, { all: true })).toEqual(before.production)
    })

    it('even while it’s still empty', async () => {
      const { uri } = world.databases()
      const config = configFor(uri, { databases: { oops: { write: uri('live') } } })
      await expect(runCopy(config, { from: 'live', to: 'oops' })).rejects.toThrow(/same database/)
    })
  })

  describe('never writes where the config doesn’t say', () => {
    it('into a database without a `write` login', async () => {
      const { before, config, production } = await setUp()
      await expect(runCopy(config, { from: 'staging', to: 'live' })).rejects.toThrow(
        /no `write` login/,
      )
      expect(await contents(production, { all: true })).toEqual(before.production)
    })

    it('with a login that points away from its `address`, copying or undoing', async () => {
      const { before, production, uri } = await setUp()
      const config = configFor(uri, {
        databases: {
          staging: { address: uri('staging'), read: uri('staging'), write: uri('live') },
        },
      })
      const options = { ...elsewhere, confirm: 'staging' }
      await expect(runCopy(config, toStaging, options)).rejects.toThrow(
        /The login for "staging" points at .*live.*, but its `address` is .*staging/,
      )
      await expect(runRestore(config, { to: 'staging' }, options)).rejects.toThrow(/points at/)
      expect(await contents(production, { all: true })).toEqual(before.production)
    })
  })

  describe('asks before it changes anything', () => {
    it('by name, for a database that isn’t on this computer', async () => {
      const { name, before, config, staging } = await setUp()
      const typed = toStaging
      await expect(runCopy(config, typed, elsewhere)).rejects.toThrow(/Add --confirm staging/)
      // The database's own name isn't the answer: its name in the config is.
      for (const answer of ['', 'y', name('staging')]) {
        await expect(
          runCopy(config, typed, { ...elsewhere, yes: false }, script([answer])),
        ).rejects.toThrow(/Nothing was changed/)
      }
      await expect(
        runCopy(config, typed, { ...elsewhere, confirm: name('staging') }),
      ).rejects.toThrow(`--confirm says "${name('staging')}", but the target is "staging"`)
      expect(await contents(staging, { all: true })).toEqual(before.staging)
      const person = script(['staging'])
      await runCopy(config, typed, { ...elsewhere, yes: false }, person)
      expect(person.asked[0]).toContain('Type staging')
    })

    it('by name, for a local database holding data it didn’t put there', async () => {
      const { config, laptop } = await setUp()
      await laptop.collection('pages').insertOne({ slug: 'mine' })
      await expect(runCopy(config, local)).rejects.toThrow('Add --confirm local')
      expect((await contents(laptop)).pages).toEqual([{ slug: 'mine' }])
    })

    it('and changes nothing in a dry run', async () => {
      const { before, config, staging } = await setUp()
      const { said } = await runCopy(config, toStaging, { ...elsewhere, dryRun: true })
      expect(said.join('\n')).toMatch(/Copy {4}globals, media, pages.*dry run/s)
      expect(await contents(staging, { all: true })).toEqual(before.staging)
    })

    it('won’t pick a database on its own that says it’s somewhere else', async () => {
      const { laptop, uri } = await setUp()
      const config = {
        ...configFor(uri),
        databases: { live: { read: uri('live') }, local: { write: uri('laptop') } },
      }
      await runCopy(config, { from: 'live' })
      expect((await contents(laptop)).pages).toHaveLength(2)
      await expect(runCopy(config, { from: 'live' }, elsewhere)).rejects.toThrow(
        /says it's somewhere else/,
      )
    })
  })

  describe('with kept records', () => {
    it('stops when the two databases have run different migrations', async () => {
      const { before, config, production, staging } = await setUp()
      await production.collection('payload-migrations').insertOne({ name: 'two' })
      await staging.collection('payload-migrations').insertOne({ name: 'three' })
      const typed = toStaging
      const options = { ...elsewhere, confirm: 'staging' }
      await expect(runCopy(config, typed, options)).rejects.toThrow(
        /two\n {2}three[\s\S]*--accept-migrations two,three/,
      )
      await expect(
        runCopy(config, typed, { ...options, acceptMigrations: ['two'] }),
      ).rejects.toThrow(/three/)
      expect((await contents(staging)).pages).toEqual(before.staging.pages)
      await runCopy(config, typed, { ...options, acceptMigrations: ['two', 'three'] })
      expect((await contents(staging))['payload-migrations']).toEqual([
        { name: 'one' },
        { name: 'two' },
      ])
      // With nothing kept, there's nothing for them to disagree about.
      await runCopy(config, local)
    })

    it('says when one points at something that’s about to go', async () => {
      const { config, uri } = await setUp()
      const wrong = configFor(uri, {
        databases: {
          staging: { collections: { users: 'keep' }, read: uri('staging'), write: uri('staging') },
        },
      })
      const person = script()
      await runCopy(wrong, toStaging, { ...elsewhere, confirm: 'staging', dryRun: true }, person)
      expect(person.said.join('\n')).toContain('1 in users, pointing at roles')
      const right = await runCopy(config, toStaging, { ...elsewhere, dryRun: true })
      expect(right.said.join('\n')).not.toContain('pointing at')
    })
  })

  it('runs the `after` command with nothing pointing at the source', async () => {
    const { name, uri } = await setUp()
    const file = path.join(tmpdir(), `db-copy-after-${name('x')}.json`)
    const command = `node -e 'require("fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify(process.env))'`
    const config = configFor(uri, {
      databases: { local: { after: command, write: uri('laptop') } },
    })
    await runCopy(config, local, {
      environment: {
        ...process.env,
        ANOTHER_LOGIN: uri('live').replace('mongodb://', 'mongodb://someone:secret@'),
        NO_NAME: new URL('/', uri('live')).href,
        OTHER_DATABASE: uri('staging'),
        PRODUCTION_DATABASE_URI: uri('live'),
        SITE_URL: 'https://client.test',
        UNKNOWN_ADDRESS: 'mongodb+srv://me@live.abc12.mongodb.net/site',
      },
    })
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      ANOTHER_LOGIN: uri('laptop'),
      NO_NAME: uri('laptop'),
      OTHER_DATABASE: uri('laptop'),
      PRODUCTION_DATABASE_URI: uri('laptop'),
      SITE_URL: 'https://client.test',
      UNKNOWN_ADDRESS: uri('laptop'),
    })
  })
})
