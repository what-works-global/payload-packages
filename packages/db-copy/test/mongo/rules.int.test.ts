import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { readdirSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { LooseConfig } from '../../src/types.js'

import { verify } from '../../src/engines/mongo/load.js'
import { Loader } from '../../src/engines/mongo/tools.js'
import { startPayload } from '../shared/payload.js'
import {
  contents,
  elsewhere,
  id,
  runCopy,
  runRestore,
  script,
  startWorld,
  tools,
  type World,
} from './world.js'

const toStaging = { from: 'live', to: 'staging' }

describe.skipIf(!tools)('following the rules on MongoDB', () => {
  let world: World
  beforeAll(async () => {
    world = await startWorld()
  })
  afterAll(() => world?.stop())

  const pages: LooseConfig['collections'] = { media: 'copy', pages: 'copy' }
  const setUp = async (collections: LooseConfig['collections'] = pages) => {
    const { production, staging, uri } = world.databases()
    await production.collection('pages').insertOne({ _id: id(), title: 'live' })
    await production.collection('media').insertOne({ _id: id(), alt: 'live' })
    await staging.collection('pages').insertOne({ _id: id(), title: 'own' })
    await staging.collection('media').insertOne({ _id: id(), alt: 'own' })
    const config = {
      collections,
      databases: { live: { read: uri('live') }, staging: { write: uri('staging') } },
    }
    const options = { ...elsewhere, confirm: 'staging' }
    return { config, options, production, staging, uri }
  }
  /** This run's own folders, since other test files are running too, and the one left behind. */
  const leftovers = () =>
    readdirSync(tmpdir()).filter((name) =>
      [process.pid, 999_999_999].some((pid) => name.startsWith(`db-copy-${pid}-`)),
    )

  it('does nothing on a dry run of restore, and takes the mark away when it’s real', async () => {
    const { config, options, staging } = await setUp()
    const before = await contents(staging)
    await runCopy(config, toStaging, options)
    const copied = await contents(staging, { all: true })
    await runRestore(config, toStaging, { ...options, dryRun: true })
    expect(await contents(staging, { all: true })).toEqual(copied)
    await runRestore(config, toStaging, options)
    expect(await contents(staging)).toEqual(before)
    expect(await staging.collection('__db_copy').countDocuments({ _id: 'mark' as never })).toBe(0)
  })

  it('leaves a copy that’s in the middle of its swap alone', async () => {
    const { config, options, staging } = await setUp()
    await staging.collection('__db_copy').insertMany([
      { _id: 'lock', at: new Date(), by: 'someone', run: 'theirs' },
      { _id: 'swap', added: [], at: new Date(), names: ['pages', 'media'], state: 'swapping' },
    ] as never)
    await staging.renameCollection('pages', '__old_pages')
    const before = await contents(staging, { all: true })
    await expect(runCopy(config, toStaging, options)).rejects.toThrow(/Another copy.*someone/)
    await expect(runRestore(config, toStaging, options)).rejects.toThrow(/Another copy.*someone/)
    expect(await contents(staging, { all: true })).toEqual(before)
  })

  it('finds the versions of a collection with a name of its own', async () => {
    const { uri } = world.databases()
    const renamed = (config: any) => ({
      ...config,
      collections: config.collections.map((collection: any) =>
        collection.slug === 'pages' ? { ...collection, dbName: 'articles' } : collection,
      ),
    })
    const open = (name: string) => startPayload(mongooseAdapter({ url: uri(name) }), renamed)
    const live = await open('live')
    await live.create({
      collection: 'pages',
      data: { slug: 'a', _status: 'draft', title: 'A' },
      draft: true,
    } as never)
    await live.destroy()
    await runCopy(
      {
        collections: { pages: 'copy', users: 'empty' },
        databases: { live: { read: uri('live') }, staging: { write: uri('staging') } },
        names: { pages: 'articles' },
      },
      toStaging,
      { ...elsewhere, confirm: 'staging' },
    )
    const staging = await open('staging')
    const { docs } = await staging.find({ collection: 'pages', draft: true } as never)
    expect(docs).toHaveLength(1)
    await staging.destroy()
  })

  it('leaves both the records and the versions of something new on a branch', async () => {
    const { config, options, staging } = await setUp({ ...pages, default: 'empty', things: 'copy' })
    await staging.collection('things').insertOne({ name: 'mine' })
    await staging.collection('_things_versions').insertOne({ latest: true })
    const { said } = await runCopy(config, toStaging, options)
    expect(said.join('\n')).toMatch(/left as they are: things/)
    const after = await contents(staging)
    expect(after.things).toHaveLength(1)
    expect(after._things_versions).toHaveLength(1)
  })

  it('stops when something to keep can’t be found', async () => {
    const { config, options, staging } = await setUp({ ...pages, default: 'empty', logs: 'keep' })
    await staging.collection('audit').insertOne({ ip: '1' })
    await expect(runCopy(config, toStaging, options)).rejects.toThrow(
      /"logs" has the rule 'keep'.*audit/,
    )
    await runCopy({ ...config, names: { logs: 'audit' } }, toStaging, options)
    expect((await contents(staging)).audit).toEqual([{ ip: '1' }])
  })

  it('says so when a history has no latest version to pick', async () => {
    const { config, options, production, staging } = await setUp()
    await production.collection('_pages_versions').insertMany([{ version: 1 }, { version: 2 }])
    const { said } = await runCopy(config, toStaging, options)
    expect(said.join('\n')).toMatch(/Every version is copied for these.*pages/)
    expect((await contents(staging))._pages_versions).toHaveLength(2)
  })

  it('never brings a collection that has appeared since the plan was made', async () => {
    const { config, options, production, staging } = await setUp({ ...pages, sessions: 'empty' })
    const person = script()
    const { say } = person.terminal
    let late: Promise<unknown> | undefined
    person.terminal.say = (text) => {
      say(text)
      if (text.startsWith('Loading')) {
        late = production.collection('sessions').insertOne({ secret: 'never to be seen' })
      }
    }
    await runCopy(config, toStaging, options, person)
    await late
    expect(JSON.stringify(await contents(staging, { all: true }))).not.toContain('never to be seen')
  })

  it('can be stopped, right up to the swap', async () => {
    for (const moment of [/^Loading/, /records$/]) {
      const { config, options, staging } = await setUp()
      const before = await contents(staging, { all: true })
      const person = script()
      const { say } = person.terminal
      person.terminal.say = (text) => {
        say(text)
        if (moment.test(text)) {
          process.listeners('SIGINT').at(-1)?.('SIGINT')
        }
      }
      await expect(runCopy(config, toStaging, options, person)).rejects.toThrow(
        'Stopped. Nothing was changed.',
      )
      const { __db_copy: journal, ...after } = await contents(staging, { all: true })
      expect(journal ?? []).toEqual([])
      expect(after).toEqual(before)
    }
  })

  it('says what to do when a swap stops half way', async () => {
    const { config, options, staging } = await setUp()
    const before = await contents(staging)
    const person = script()
    const { say } = person.terminal
    person.terminal.say = (text) => {
      say(text)
      if (/records$/.test(text)) {
        const { renameCollection } = Object.getPrototypeOf(staging)
        let renames = 0
        Object.getPrototypeOf(staging).renameCollection = function (...args: unknown[]) {
          if (this.databaseName === staging.databaseName && ++renames === 3) {
            Object.getPrototypeOf(staging).renameCollection = renameCollection
            return Promise.reject(new Error('connection lost'))
          }
          return renameCollection.apply(this, args)
        }
      }
    }
    await expect(runCopy(config, toStaging, options, person)).rejects.toThrow(
      /half replaced: connection lost[\s\S]*db-copy restore staging/,
    )
    await runRestore(config, toStaging, options)
    expect(await contents(staging)).toEqual(before)
  })

  it('copes when the app makes a collection again in the middle of a swap', async () => {
    const { config, options, staging } = await setUp()
    const prototype = Object.getPrototypeOf(staging)
    const { renameCollection } = prototype
    prototype.renameCollection = async function (from: string, to: string, more: unknown) {
      const result = await renameCollection.call(this, from, to, more)
      if (this.databaseName === staging.databaseName && from === 'pages') {
        await staging.collection('pages').insertOne({ title: 'written meanwhile' })
      }
      return result
    }
    try {
      await runCopy(config, toStaging, options)
    } finally {
      prototype.renameCollection = renameCollection
    }
    expect((await contents(staging)).pages).toEqual([{ title: 'live' }])
  })

  it('checks what arrived before it touches anything', async () => {
    const { production, staging } = await setUp()
    const check = () =>
      verify({
        plan: { copy: [{ name: 'pages' }] } as never,
        source: production,
        target: staging,
      })
    await staging.createCollection('__new_pages')
    await expect(check()).rejects.toThrow(/"pages" arrived empty/)
    await staging.collection('__new_pages').insertOne({ title: 'live' })
    await production.collection('pages').createIndex({ title: 1 })
    await expect(check()).rejects.toThrow(/arrived without its title_1 index/)
    await staging.collection('__new_pages').createIndex({ title: 1 })
    await check()
  })

  it('keeps connection strings where only this user can read them, and only while it runs', async () => {
    const left = path.join(tmpdir(), 'db-copy-999999999-test')
    await mkdir(left, { recursive: true })
    await writeFile(path.join(left, 'mongodump.yaml'), 'uri: left behind\n')
    const before = leftovers().filter((name) => name !== path.basename(left))

    const loader = new Loader({
      source: 'mongodb://a:secret@localhost/x',
      target: 'mongodb://b:secret@localhost/y',
      tools: { description: '' },
    })
    await loader.open()
    const [made, ...others] = leftovers().filter((name) => !before.includes(name))
    // The one a killed run left is gone.
    expect(others).toEqual([])
    const folder = path.join(tmpdir(), made)
    expect(statSync(folder).mode & 0o777).toBe(0o700)
    for (const file of readdirSync(folder)) {
      expect(statSync(path.join(folder, file)).mode & 0o777).toBe(0o600)
    }
    await loader.close()
    expect(leftovers()).toEqual(before)

    const { config, options } = await setUp()
    await runCopy(config, toStaging, options)
    expect(leftovers()).toEqual(before)
  })

  describe('with limited logins', () => {
    let server: MongoMemoryServer
    let root: MongoClient
    beforeAll(async () => {
      server = await MongoMemoryServer.create({
        auth: { customRootName: 'root', customRootPwd: 'pw', enable: true },
      })
      root = await new MongoClient(server.getUri().replace('//', '//root:pw@')).connect()
    })
    afterAll(async () => {
      await root?.close()
      await server?.stop()
    })
    const address = (login: string, rest: string) =>
      `${server.getUri().replace('//', `//${login}@`).split('?')[0]}${rest}`

    it('needs only the names and indexes of what it doesn’t copy', async () => {
      const { options, uri } = await setUp()
      const db = root.db('limited')
      await db.collection('pages').insertOne({ title: 'live' })
      await db.collection('users').insertOne({ email: 'private@example.test' })
      await db.collection('users').createIndex({ email: 1 }, { unique: true })
      const can = (collection: string, actions: string[]) => ({
        actions,
        resource: { collection, db: 'limited' },
      })
      const config: LooseConfig = {
        collections: { pages: 'copy', users: 'empty' },
        databases: {
          live: { read: address('reader:pw', 'limited') },
          staging: { write: uri('staging') },
        },
      }
      const names = can('', ['listCollections'])
      await db.command({
        createRole: 'some',
        privileges: [names, can('pages', ['find', 'listIndexes'])],
        roles: [],
      })
      await db.command({ createUser: 'reader', pwd: 'pw', roles: ['some'] })
      const run = () => runCopy(config, toStaging, { ...options, allowWritableSource: false })
      await expect(run()).rejects.toThrow(/list the indexes of "users"/)
      await db.command({
        grantPrivilegesToRole: 'some',
        privileges: [can('users', ['listIndexes'])],
      })
      await run()
    })

    it('copies from an address that doesn’t name a database', async () => {
      const { options, staging, uri } = await setUp()
      await root.db('test').collection('pages').insertOne({ title: 'from the default one' })
      await root.db('test').collection('secrets').insertOne({ title: 'not this' })
      await runCopy(
        {
          collections: { pages: 'copy' },
          databases: {
            live: { read: address('root:pw', '') },
            staging: { write: uri('staging') },
          },
        },
        toStaging,
        options,
      )
      expect(await contents(staging)).toMatchObject({ pages: [{ title: 'from the default one' }] })
    })
  })
})
