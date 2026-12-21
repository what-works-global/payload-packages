import type { Db } from 'mongodb'

import { MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { LooseConfig } from '../../src/types.js'

import { resolveRun } from '../../src/config.js'
import { mongo } from '../../src/engines/mongo/index.js'
import { writePrivileges } from '../../src/engines/mongo/inspect.js'
import { lock, swap, undo } from '../../src/engines/mongo/journal.js'
import { copy } from '../../src/run.js'
import { contents, runCopy, script, startWorld, tools, type World } from './world.js'

const local = { from: 'live', to: 'local' }

describe('when something goes wrong', () => {
  let world: World
  beforeAll(async () => {
    world = await startWorld()
  })
  afterAll(() => world?.stop())

  const setUp = async () => {
    const { name, production, uri } = world.databases()
    const laptop = world.client.db(name('laptop'))
    await production.collection('pages').insertMany([{ title: 'a' }, { title: 'b' }])
    await production.collection('media').insertOne({ filename: 'live.png' })
    await production.collection('posts').insertOne({ title: 'new' })
    await laptop.collection('pages').insertOne({ title: 'mine' })
    await laptop.collection('media').insertOne({ filename: 'mine.png' })
    const config: LooseConfig = {
      collections: { media: 'copy', pages: 'copy', posts: 'copy' },
      databases: { live: { read: uri('live') }, local: { write: uri('laptop') } },
    }
    return { before: await contents(laptop), config, confirm: 'local', laptop, production }
  }

  /** A database that stops working after a number of renames, like a closed laptop. */
  const failingAfter = (db: Db, renames: number): Db => {
    let count = 0
    return new Proxy(db, {
      get: (target, property) => {
        if (property === 'renameCollection') {
          return (...args: Parameters<Db['renameCollection']>) => {
            if (count++ >= renames) {
              throw new Error('connection lost')
            }
            return target.renameCollection(...args)
          }
        }
        const value = Reflect.get(target, property) as unknown
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value
      },
    })
  }

  /** Stands in for a lock nobody else wants. */
  const free = { assertHeld: () => Promise.resolve() }

  const loadByHand = async (laptop: Db, production: Db) => {
    for (const name of ['media', 'pages', 'posts']) {
      const docs = await production.collection(name).find().toArray()
      await laptop.collection(`__new_${name}`).insertMany(docs)
    }
  }

  it('puts everything back after stopping at any point of the swap', async () => {
    for (let renames = 0; renames < 5; renames++) {
      const { before, laptop, production } = await setUp()
      await loadByHand(laptop, production)
      const names = ['media', 'pages', 'posts']
      await expect(swap(failingAfter(laptop, renames), names, 'live', free)).rejects.toThrow(/lost/)
      // The app is still running, and writes to whatever is there.
      await laptop.collection('media').insertOne({ filename: 'meanwhile.png' })
      const wasReplaced = renames >= 1
      await undo(laptop)
      const after = await contents(laptop, { all: true })
      expect(after.pages).toEqual(before.pages)
      expect(after.posts).toBeUndefined()
      expect(after.media).toEqual(
        wasReplaced ? before.media : [{ filename: 'mine.png' }, { filename: 'meanwhile.png' }],
      )
      expect(Object.keys(after).filter((name) => /__(?:new|old)_/.test(name))).toEqual([])
    }
  })

  it('can be undone even if undoing is interrupted', async () => {
    const { before, laptop, production } = await setUp()
    await loadByHand(laptop, production)
    await swap(laptop, ['media', 'pages', 'posts'], 'live', free)
    await expect(undo(failingAfter(laptop, 1))).rejects.toThrow(/lost/)
    await undo(laptop)
    expect(await contents(laptop)).toEqual(before)
  })

  it('lets one copy run at a time, and takes over an abandoned one', async () => {
    const { laptop } = await setUp()
    const first = await lock(laptop)
    await expect(lock(laptop)).rejects.toThrow(/Another copy/)
    await first.release()
    const abandoned = await lock(laptop)
    await laptop
      .collection('__db_copy')
      .updateOne({ _id: 'lock' as never }, { $set: { at: new Date(Date.now() - 300_000) } })
    const taken = await lock(laptop)
    // Letting go of the old one doesn't let go of the new one.
    await expect(abandoned.assertHeld()).rejects.toThrow(/taken over/)
    await laptop.collection('__old_pages').insertOne({ title: 'for the other run to undo' })
    await expect(swap(laptop, ['pages'], 'live', abandoned)).rejects.toThrow(/taken over/)
    expect((await contents(laptop, { all: true })).__old_pages).toHaveLength(1)
    await abandoned.release()
    await expect(lock(laptop)).rejects.toThrow(/Another copy/)
    await taken.assertHeld()
    await taken.release()
  })

  describe.skipIf(!tools)('while loading', () => {
    it('changes nothing when the tools fail, and can be run again', async () => {
      const { before, config, confirm, laptop } = await setUp()
      const options = {
        allowWritableSource: true,
        confirm,
        directory: process.cwd(),
        isNamed: true,
      }
      // Not installed here, or pointed at an image that has no such tools.
      const broken = tools?.image
        ? { description: 'missing tools' }
        : { description: 'a missing image', image: 'db-copy/none:0' }
      await expect(
        copy(
          config,
          await resolveRun(config, local),
          { ...options, open: (args) => mongo.open(args, broken) },
          script().terminal,
        ),
      ).rejects.toThrow()
      const after = await contents(laptop, { all: true })
      expect(after).toMatchObject(before)
      expect(Object.keys(after).filter((name) => name.startsWith('__new_'))).toEqual([])
      await runCopy(config, local, { confirm })
      expect((await contents(laptop)).pages).toHaveLength(2)
    })

    it('finishes putting back an interrupted copy before starting another', async () => {
      const { config, confirm, laptop, production } = await setUp()
      await loadByHand(laptop, production)
      await expect(
        swap(failingAfter(laptop, 3), ['media', 'pages', 'posts'], 'live', free),
      ).rejects.toThrow()
      await expect(runCopy(config, local, { yes: false }, script(['n']))).rejects.toThrow(
        /db-copy restore local/,
      )
      const { said } = await runCopy(config, local, { confirm })
      expect(said).toContain('Put back what the last copy had replaced.')
      expect((await contents(laptop)).pages).toHaveLength(2)
    })

    it('refuses a collection it can’t copy', async () => {
      const { config, confirm, production } = await setUp()
      await production.createCollection('summary', { pipeline: [], viewOn: 'pages' })
      const withView = { ...config, collections: { ...config.collections, summary: 'copy' } }
      await expect(runCopy(withView as LooseConfig, local, { confirm })).rejects.toThrow(
        /"summary" is a view/,
      )
    })
  })
})

describe('logins', () => {
  let server: MongoMemoryServer
  const login = (name: string, database: string, options = '') =>
    server
      .getUri()
      .replace('mongodb://', `mongodb://${name}:${name}-p%40ss@`)
      .replace(/\/(?:\?.*)?$/, `/${database}?authSource=admin${options}`)
  const clients: MongoClient[] = []
  const open = async (uri: string) => {
    const client = await new MongoClient(uri).connect()
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    const user = (name: string, roles: { db: string; role: string }[]) => ({
      createUser: name,
      database: 'admin',
      pwd: `${name}-p@ss`,
      roles,
    })
    server = await MongoMemoryServer.create({
      auth: {
        customRootName: 'root',
        customRootPwd: 'root-p@ss',
        enable: true,
        extraUsers: [
          user('reader', [{ db: 'live', role: 'read' }]),
          user('anyreader', [
            { db: 'admin', role: 'readAnyDatabase' },
            { db: 'admin', role: 'clusterMonitor' },
          ]),
          user('mixed', [
            { db: 'live', role: 'read' },
            { db: 'staging', role: 'readWrite' },
          ]),
          user('writer', [{ db: 'live', role: 'readWrite' }]),
          user('anywriter', [{ db: 'admin', role: 'readWriteAnyDatabase' }]),
          user('laptop', [{ db: 'laptop', role: 'readWrite' }]),
        ] as never,
      },
    })
    const root = await open(login('root', 'live'))
    await root.db('live').collection('pages').insertOne({ title: 'live' })
  })
  afterAll(async () => {
    await Promise.all(clients.map((client) => client.close()))
    await server?.stop()
  })

  it('tells one that can only read from one that can write', async () => {
    for (const [name, canWrite] of [
      ['reader', false],
      ['anyreader', false],
      // It can write, but not to this database.
      ['mixed', false],
      ['writer', true],
      ['anywriter', true],
      ['root', true],
    ] as const) {
      const client = await open(login(name, 'live'))
      const privileges = await writePrivileges(client.db('live'))
      expect([name, privileges.length > 0]).toEqual([name, canWrite])
    }
  })

  it.skipIf(!tools)('reads with the limited login, and refuses one that can write', async () => {
    const configWith = (name: string): LooseConfig => ({
      collections: { pages: 'copy' },
      databases: {
        live: { read: login(name, 'live') },
        local: { write: login('laptop', 'laptop') },
      },
    })
    const options = { allowWritableSource: false }
    await expect(runCopy(configWith('writer'), local, options)).rejects.toThrow(
      /The login for "live" can change it \(.*insert.*\)/,
    )
    await runCopy(configWith('reader'), local, options)
    const client = await open(login('laptop', 'laptop'))
    expect((await contents(client.db('laptop'))).pages).toEqual([{ title: 'live' }])
  })

  it('never shows a password when it can’t connect', async () => {
    const config: LooseConfig = {
      collections: { pages: 'copy' },
      databases: {
        live: { read: login('reader', 'live').replace('reader-p%40ss', 'wrong-secret') },
        local: { write: login('laptop', 'laptop') },
      },
    }
    const error = (await runCopy(config, local).catch((caught: unknown) => caught)) as Error
    expect(error.message).toMatch(/Couldn't connect to "live" \(127\.0\.0\.1:\d+\/live\)/)
    expect(error.message).not.toContain('secret')
  })
})
