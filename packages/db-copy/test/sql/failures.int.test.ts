import type { Payload } from 'payload'

import { linkSync, symlinkSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { LooseConfig } from '../../src/types.js'

import { script } from '../mongo/world.js'
import { startPayload } from '../shared/payload.js'
import { everyKind, proxy } from './databases.js'
import { elsewhere, runCopy, runRestore, shapeOf, startWorld, type World } from './world.js'

const everything: LooseConfig['collections'] = { default: 'copy' }
const withoutPeople: LooseConfig['collections'] = {
  default: 'copy',
  twoFactors: 'empty',
  users: 'empty',
}

describe.each(everyKind())('protecting $name', (databases) => {
  let world: World
  beforeAll(async () => {
    world = await startWorld(databases)
  })
  afterAll(() => world?.stop())

  const { dump, query } = databases
  const staging = (to: string, more: object = {}): LooseConfig['databases'] => ({
    staging: { write: to, ...more },
  })
  const toStaging = { from: 'live', to: 'staging' }
  /** Where a database is, without its login or token. */
  const address = (uri: string) =>
    uri
      .replace(/\/\/[^@/]*@/, '//')
      .replace(/([?&])authToken=[^&]*/, '$1')
      .replace(/[?&]$/, '')
  const withPayload = async <T>(
    uri: string,
    work: (payload: Payload) => Promise<T>,
    push = false,
  ) => {
    const payload = await startPayload(databases.adapter(uri, push))
    try {
      return await work(payload)
    } finally {
      await payload.destroy()
    }
  }

  it('never copies into its source, however it is addressed', async () => {
    const live = await world.site('live')
    const before = await dump(live.uri)
    const others = live.uri.startsWith('file:')
      ? (() => {
          const path = live.uri.slice('file:'.length)
          symlinkSync(path, `${path}.symlink`)
          linkSync(path, `${path}.hardlink`)
          return [`file:${path}.symlink`, `file:${path}.hardlink`, `file://${path}`]
        })()
      : [live.uri.replace('127.0.0.1', 'localhost')]
    for (const to of [live.uri, ...others]) {
      const config = {
        collections: everything,
        databases: { live: { read: live.uri }, ...staging(to) },
      }
      const options = { ...elsewhere, confirm: 'staging' }
      await expect(runCopy(config, toStaging, options)).rejects.toThrow(/are the same database/)
    }
    expect(await dump(live.uri)).toEqual(before)
  })

  it('never writes where a login points away from its `address`', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const before = await dump(live.uri)
    const config = {
      collections: everything,
      databases: {
        live: { read: other.uri },
        ...staging(live.uri, { address: address(other.uri) }),
      },
    }
    const options = { ...elsewhere, confirm: 'staging' }
    await expect(runCopy(config, toStaging, options)).rejects.toThrow(/points at/)
    await expect(runRestore(config, { to: 'staging' }, options)).rejects.toThrow(/points at/)
    expect(await dump(live.uri)).toEqual(before)
  })

  it('notices its source by its contents when the address gives nothing away', async () => {
    if (databases.name === 'SQLite') {
      return
    }
    const live = await world.site('live')
    const before = await dump(live.uri)
    const { stop, uri: to } = await proxy(live.uri)
    const config = {
      collections: everything,
      databases: { live: { read: live.uri }, ...staging(to) },
    }
    const options = { ...elsewhere, confirm: 'staging' }
    await expect(runCopy(config, toStaging, options)).rejects.toThrow(/are the same database/)
    expect(await dump(live.uri)).toEqual(before)

    // People are using the site, so no two looks at it are quite the same.
    let isBusy = true
    const traffic = (async () => {
      while (isBusy) {
        await query(live.uri, `INSERT INTO activity_log (ip) VALUES ('busy')`)
      }
    })()
    for (let tries = 0; tries < 3; tries++) {
      await expect(runCopy(config, toStaging, options)).rejects.toThrow(/are the same database/)
    }
    isBusy = false
    await traffic
    stop()
    expect((await live.read(false)).pages).toEqual(live.contents!.pages)
  })

  it('changes nothing on a dry run, or when someone stops it part way', async () => {
    const live = await world.site('live')
    const laptop = await world.site('laptop')
    const before = await dump(laptop.uri)
    const config = {
      collections: everything,
      databases: { live: { read: live.uri }, local: { write: laptop.uri } },
    }
    const typed = { confirm: 'local' }
    await runCopy(config, undefined, { dryRun: true })
    expect(await dump(laptop.uri)).toEqual(before)

    const person = script()
    const { say } = person.terminal
    person.terminal.say = (text) => {
      say(text)
      if (text.startsWith('Loading')) {
        // Ctrl-C, for the copy alone: the test's Postgres server listens for it too.
        process.listeners('SIGINT').at(-1)?.('SIGINT')
      }
    }
    await expect(runCopy(config, undefined, typed, person)).rejects.toThrow(
      'Stopped. Nothing was changed.',
    )
    expect(await dump(laptop.uri)).toEqual(before)

    await runCopy(config, undefined, typed)
    expect((await laptop.read()).pages).toEqual(live.contents!.pages)
  })

  it('asks for the name before replacing data it did not put there', async () => {
    const live = await world.site('live')
    const laptop = await world.site('laptop')
    const config = {
      collections: everything,
      databases: { live: { read: live.uri }, local: { write: laptop.uri } },
    }
    await expect(runCopy(config)).rejects.toThrow(/Add --confirm/)
    await runCopy(config, undefined, { confirm: 'local' })
    // Now it's a copy, so --yes is enough.
    await runCopy(config)
    expect((await laptop.read()).users).toEqual(live.contents!.users)
  })

  it('refuses a second copy at the same time', async () => {
    const live = await world.site('live')
    const laptop = await world.site('laptop')
    const config = {
      collections: everything,
      databases: { live: { read: live.uri }, local: { write: laptop.uri } },
    }
    const options = { confirm: 'local' }
    const letGo = await databases.hold(laptop.uri)
    const before = await dump(laptop.uri)
    await expect(runCopy(config, undefined, options)).rejects.toThrow(/Another copy/)
    expect(await dump(laptop.uri)).toEqual(before)
    await letGo()
    await runCopy(config, undefined, options)
    expect((await laptop.read()).pages).toEqual(live.contents!.pages)
  })

  it('lets Payload carry on adding records', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    await runCopy({
      collections: withoutPeople,
      databases: { live: { read: live.uri }, local: { write: laptop.uri } },
      versions: 'all',
    })
    const was = live.contents!
    const now = await laptop.read()
    expect(now.pageVersions.map(({ id }) => id)).toEqual(was.pageVersions.map(({ id }) => id))
    await withPayload(
      laptop.uri,
      async (payload) => {
        const user = await payload.create({
          collection: 'users',
          data: { email: 'new@example.test', password: 'test-password' },
        } as never)
        const page = await payload.create({
          collection: 'pages',
          data: {
            slug: 'new',
            _status: 'published',
            createdBy: user.id,
            links: [{ children: [{ url: '/new' }], label: 'New' }],
            related: [{ relationTo: 'pages', value: was.pages[0].id }],
            tags: ['new'],
            title: 'New',
          },
        } as never)
        expect(Number(page.id)).toBeGreaterThan(Math.max(...was.pages.map(({ id }) => Number(id))))
        // Payload's own clean-up still works, which needs every link to be in place.
        await payload.delete({ id: was.pages[0].id, collection: 'pages' } as never)
        const about = await payload.findByID({
          id: was.pages[1].id,
          collection: 'pages',
          depth: 0,
        } as never)
        expect((about as any).parent ?? null).toBeNull()
      },
      true,
    )
  })

  it('refuses when a copied record needs one that is left behind', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    await expect(
      runCopy({
        collections: { default: 'copy', users: 'empty' },
        databases: { live: { read: live.uri }, local: { write: laptop.uri } },
      }),
    ).rejects.toThrow(/"two_factors" needs its "users", which is being emptied/)
  })

  it('refuses when a kept record needs one that is being replaced', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const before = await dump(other.uri)
    await expect(
      runCopy(
        {
          collections: withoutPeople,
          databases: {
            live: { read: live.uri },
            ...staging(other.uri, { collections: { twoFactors: 'keep' } }),
          },
        },
        toStaging,
        { ...elsewhere, confirm: 'staging' },
      ),
    ).rejects.toThrow(/1 kept record in "two_factors" need/)
    expect(await dump(other.uri)).toEqual(before)
  })

  it('clears links from kept records, says so, and puts them back', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const { author, page } = await withPayload(other.uri, async (payload) => {
      const create = async (collection: string, data: object): Promise<any> =>
        payload.create({ collection, data } as never)
      const author = await create('users', { email: 'qa@example.test', password: 'test-password' })
      const page = await create('pages', {
        slug: 'qa',
        _status: 'published',
        createdBy: author.id,
        related: [
          { relationTo: 'users', value: author.id },
          { relationTo: 'pages', value: 1 },
        ],
        title: 'QA',
      })
      return { author, page }
    })
    const before = await other.read(false)
    const shape = await shapeOf(databases, other.uri)
    const config = {
      collections: { default: 'copy' as const },
      databases: {
        live: { read: live.uri },
        ...staging(other.uri, { collections: { pages: 'keep' } }),
      },
    }
    const options = { ...elsewhere, confirm: 'staging' }
    const { said } = await runCopy(config, toStaging, options)
    expect(said.join('\n')).toMatch(/those links will be cleared/)
    expect(await shapeOf(databases, other.uri)).toEqual(shape)
    const kept = (await other.read(false)).pages.find(({ id }) => id === page.id)!
    expect(kept.createdBy).toBeNull()
    expect(kept.related).toEqual([{ relationTo: 'pages', value: 1 }])
    expect(kept.title).toEqual({ en: 'QA' })

    // A change to a kept record since the copy isn't lost by undoing it.
    await withPayload(other.uri, (payload) =>
      payload.update({ id: page.id, collection: 'pages', data: { title: 'QA 2' } } as never),
    )
    await runRestore(config, toStaging, options)
    const after = await other.read(false)
    expect(await shapeOf(databases, other.uri)).toEqual(shape)
    const restored = after.pages.find(({ id }) => id === page.id)!
    expect(restored.createdBy).toBe(author.id)
    expect(restored.title).toEqual({ en: 'QA 2' })
    expect(after.users).toEqual(before.users)
    expect(after.media).toEqual(before.media)
  })

  it('makes room for tables that only exist on a branch, and undoes a later migration', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const branch = (name: string) => (config: any) => ({
      ...config,
      collections: [
        ...config.collections,
        {
          slug: name,
          fields: [
            { name: 'page', type: 'relationship', relationTo: 'pages' },
            { name: 'size', type: 'select', options: ['s', 'm'] },
          ],
        },
      ],
    })
    const addTable = async (name: string) => {
      const payload = await startPayload(databases.adapter(other.uri), branch(name))
      await payload.create({ collection: name, data: { page: 1, size: 's' } } as never)
      await payload.destroy()
    }
    await addTable('new-things')
    const before = await dump(other.uri)
    const config = {
      collections: everything,
      databases: { live: { read: live.uri }, ...staging(other.uri) },
    }
    const options = { ...elsewhere, confirm: 'staging' }
    const { said } = await runCopy(config, toStaging, options)
    expect(said.join('\n')).toMatch(/removed until a migration adds them: new_things/)
    await expect(query(other.uri, 'SELECT * FROM new_things')).rejects.toThrow()
    expect((await other.read(false)).pages).toEqual(live.contents!.pages)

    // What a migration would do after the copy.
    const id = databases.name === 'Postgres' ? 'serial' : 'integer'
    if (databases.name === 'Postgres') {
      await query(other.uri, `CREATE TYPE enum_new_things_size AS ENUM ('s', 'm', 'l')`)
      await query(
        other.uri,
        `CREATE TABLE later (id serial PRIMARY KEY, size enum_new_things_size)`,
      )
    }
    await query(
      other.uri,
      `CREATE TABLE new_things (id ${id} PRIMARY KEY, page_id integer REFERENCES pages(id) ON DELETE SET NULL)`,
    )
    const undone = await runRestore(config, toStaging, options)
    if (databases.name === 'Postgres') {
      expect(undone.said.join('\n')).toContain('removes tables added since: later')
    }
    const without = (value: any) =>
      JSON.parse(
        JSON.stringify(value, (key, item) =>
          key === 'oid' || key === 'version' ? undefined : (item as unknown),
        ),
      )
    const after = (await dump(other.uri)) as any
    const isOurs = (item: any) => JSON.stringify(item).includes('__db_copy')
    expect(without(after).enums).toEqual(without(before).enums)
    for (const part of ['definitions', 'indexes', 'parts', 'tables']) {
      expect(without(after)[part]?.filter((item: any) => !isOurs(item))).toEqual(
        without(before)[part],
      )
    }
  })

  it('refuses two kinds of database at once', async () => {
    const live = await world.site('live')
    await expect(
      runCopy({
        collections: everything,
        databases: { live: { read: 'mongodb://127.0.0.1:1/live' }, local: { write: live.uri } },
      }),
    ).rejects.toThrow(/Both have to be the same kind/)
  })

  it('finds a collection or global with its own table name', async () => {
    const renamed = (config: any) => ({
      ...config,
      collections: config.collections.map((collection: any) =>
        collection.slug === 'activity-log' ? { ...collection, dbName: 'audit' } : collection,
      ),
      globals: config.globals.map((global: any) =>
        global.slug === 'analytics' ? { ...global, dbName: 'stats' } : global,
      ),
    })
    const live = await world.site('live', renamed)
    const laptop = await world.site(undefined, renamed)
    const config = {
      collections: { ...withoutPeople, 'activity-log': 'empty' as const },
      databases: { live: { read: live.uri }, local: { write: laptop.uri } },
      globals: { analytics: 'empty' as const, default: 'copy' as const },
    }
    await runCopy({ ...config, names: { 'activity-log': 'audit', analytics: 'stats' } })
    const now = await laptop.read()
    expect(now.activityLog).toEqual([])
    expect(now.analytics.tag ?? null).toBeNull()
    expect(now.pages).toHaveLength(2)
  })
})
