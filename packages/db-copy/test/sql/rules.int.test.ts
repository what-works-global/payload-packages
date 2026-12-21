import type { Payload } from 'payload'

import { existsSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { LooseConfig } from '../../src/types.js'

import { script } from '../mongo/world.js'
import { startPayload } from '../shared/payload.js'
import { everyKind } from './databases.js'
import { elsewhere, runCopy, runRestore, startWorld, type World } from './world.js'

const everything: LooseConfig['collections'] = { default: 'copy' }
const people = { twoFactors: 'keep', users: 'keep' } as const

describe.each(everyKind())('keeping the right things on $name', (databases) => {
  let world: World
  beforeAll(async () => {
    world = await startWorld(databases)
  })
  afterAll(() => world?.stop())

  const { dump, query } = databases
  const toStaging = { from: 'live', to: 'staging' }
  const sure = { ...elsewhere, confirm: 'staging' }
  const toward = (
    from: string,
    to: string,
    collections: LooseConfig['collections'] = everything,
    more: object = {},
  ): LooseConfig => ({
    collections,
    databases: { live: { read: from }, staging: { write: to, ...more } },
  })
  const toLaptop = (from: string, to: string, more: object = {}): LooseConfig => ({
    collections: everything,
    databases: { live: { read: from }, local: { write: to, ...more } },
  })
  const withPayload = async <T>(uri: string, work: (payload: Payload) => Promise<T>) => {
    const payload = await startPayload(databases.adapter(uri, false))
    try {
      return await work(payload)
    } finally {
      await payload.destroy()
    }
  }
  const create = (uri: string, collection: string, data: object): Promise<any> =>
    withPayload(uri, (payload) => payload.create({ collection, data } as never))

  it('shows what undoing would do, and does nothing, on a dry run', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const config = toward(live.uri, other.uri)
    await runCopy(config, toStaging, sure)
    const before = await dump(other.uri)
    const { said } = await runRestore(config, toStaging, { ...sure, dryRun: true })
    expect(said.join('\n')).toMatch(/puts back \d+ tables[\s\S]*dry run, so nothing was changed/)
    expect(await dump(other.uri)).toEqual(before)
  })

  it('holds nothing on the source while it waits for an answer', async () => {
    const live = await world.site('live')
    const laptop = await world.site('laptop')
    const person = script(['local'])
    const { ask } = person.terminal
    let saved: unknown
    person.terminal.ask = async (question) => {
      await withPayload(live.uri, (payload) =>
        payload.create({ collection: 'activity-log', data: { ip: 'saved while asking' } } as never),
      )
      // What a migration does. On Postgres it waits for any reader, and then so does everyone.
      await query(live.uri, 'ALTER TABLE activity_log ADD COLUMN added_while_asking text')
      saved = await query(live.uri, `SELECT ip FROM activity_log WHERE ip LIKE 'saved%'`)
      return ask!(question)
    }
    const config = toLaptop(live.uri, laptop.uri)
    await runCopy(config, undefined, { yes: false }, person)
    expect(saved).toEqual([{ ip: 'saved while asking' }])
    // And what was saved in the meantime is copied.
    expect(
      await query(laptop.uri, `SELECT ip FROM activity_log WHERE ip LIKE 'saved%'`),
    ).toHaveLength(1)
  })

  it('stops if the plan is no longer what was agreed to', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const person = script(['staging'])
    const { ask } = person.terminal
    person.terminal.ask = async (question) => {
      await query(other.uri, 'CREATE TABLE made_meanwhile (id integer PRIMARY KEY)')
      return ask!(question)
    }
    await expect(
      runCopy(
        toward(live.uri, other.uri),
        toStaging,
        { isLocal: elsewhere.isLocal, yes: false },
        person,
      ),
    ).rejects.toThrow(/changed while this was waiting/)
    expect((await other.read(false)).pages).toEqual(other.contents!.pages)
  })

  describe('with numbered ids', () => {
    it('never points a kept record at a different one with the same number', async () => {
      const live = await world.site('live')
      const other = await world.site('staging')
      const { said } = await runCopy(
        toward(live.uri, other.uri, everything, { collections: people }),
        toStaging,
        sure,
      )
      const now = await other.read(false)
      // Staging's user had staging's first role. Live's first role is another one.
      expect(now.users.map(({ email }) => email)).toEqual(['staging@example.test'])
      expect(now.users[0].roles ?? []).toEqual([])
      expect(said.join('\n')).toMatch(/1 in users_rels, pointing at roles/)
      // Live's pages were written by live's first user, who isn't staging's.
      expect(now.pages.every(({ createdBy }) => createdBy === null)).toBe(true)
      expect(said.join('\n')).toContain('  pages to users')

      await runRestore(toward(live.uri, other.uri), toStaging, sure)
      expect(await other.read(false)).toEqual(other.contents)
    })

    it('keeps a link when it’s the same record in both', async () => {
      const live = await world.site('live')
      const other = await world.site('staging')
      const options = sure
      // Staging starts as a copy of everything, then gets a user of its own.
      await runCopy(toward(live.uri, other.uri), toStaging, options)
      const own = await create(other.uri, 'users', {
        email: 'qa@example.test',
        password: 'test-password',
        roles: [1],
      })
      await runCopy(
        toward(live.uri, other.uri, everything, { collections: people }),
        toStaging,
        options,
      )
      const now = await other.read(false)
      expect(now.users.map(({ roles }) => roles)).toEqual([[1], [1]])
      expect(now.users.at(-1)!.id).toBe(own.id)
      expect(now.pages[0].createdBy).toBe(live.contents!.pages[0].createdBy)
    })

    it('refuses when a required link would lead to a different record', async () => {
      const live = await world.site('live')
      const other = await world.site('staging')
      const before = await dump(other.uri)
      await expect(
        runCopy(
          toward(live.uri, other.uri, everything, { collections: { users: 'keep' } }),
          toStaging,
          sure,
        ),
      ).rejects.toThrow(/"two_factors" needs its "users", which is different there/)
      expect(await dump(other.uri)).toEqual(before)
    })
  })

  it('doesn’t undo a link that has been set again since', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const options = sure
    const author = async () =>
      Number(
        (await query(other.uri, 'SELECT created_by_id FROM pages WHERE id = 2'))[0].created_by_id,
      )
    // Staging starts as a copy, so its first user is live's. Then a tester joins.
    await runCopy(toward(live.uri, other.uri), toStaging, options)
    const tester = await create(other.uri, 'users', {
      email: 'qa@example.test',
      password: 'test-password',
    })
    await query(other.uri, `UPDATE pages SET created_by_id = ${tester.id} WHERE id = 2`)
    const config = toward(live.uri, other.uri, everything, { collections: { pages: 'keep' } })
    await runCopy(config, toStaging, options)
    expect(await author()).toBe(0)
    await query(other.uri, 'UPDATE pages SET created_by_id = 1 WHERE id = 2')
    await runRestore(config, toStaging, options)
    expect(await author()).toBe(1)
  })

  it('puts back each link a kept record lost', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const addColumn =
      'ALTER TABLE pages ADD COLUMN cover_id integer REFERENCES media(id) ON DELETE SET NULL'
    await query(live.uri, addColumn)
    await query(other.uri, addColumn)
    await query(other.uri, 'UPDATE pages SET cover_id = 1, created_by_id = 1')
    const links = async () =>
      (await query(other.uri, 'SELECT id, created_by_id, cover_id FROM pages ORDER BY id')).map(
        (row) =>
          [row.id, row.created_by_id, row.cover_id].map((id) => (id === null ? id : Number(id))),
      )
    const before = await links()
    const config = toward(live.uri, other.uri, everything, { collections: { pages: 'keep' } })
    await runCopy(config, toStaging, sure)
    expect(await links()).toEqual([
      [1, null, null],
      [2, null, null],
    ])
    await runRestore(config, toStaging, sure)
    expect(await links()).toEqual(before)
  })

  it('doesn’t bring back a kept record that was deleted since', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const config = toward(live.uri, other.uri, everything, { collections: people })
    await runCopy(config, toStaging, sure)
    await query(other.uri, 'DELETE FROM two_factors')
    await query(other.uri, 'DELETE FROM users_rels')
    await query(other.uri, 'DELETE FROM users_sessions')
    await query(other.uri, 'DELETE FROM users')
    await runRestore(config, toStaging, sure)
    const now = await other.read(false)
    expect(now.users).toEqual([])
    expect(now.roles).toEqual(other.contents!.roles)
  })

  it('stops when something to keep can’t be found, and says when a rule matches nothing', async () => {
    const renamed = (config: any) => ({
      ...config,
      collections: config.collections.map((collection: any) =>
        collection.slug === 'activity-log' ? { ...collection, dbName: 'audit' } : collection,
      ),
    })
    const live = await world.site('live', renamed)
    const other = await world.site('staging', renamed)
    const rules = {
      'activity-log': 'keep',
      default: 'empty',
      media: 'copy',
      pages: 'copy',
      roles: 'copy',
      twoFactors: 'copy',
      users: 'copy',
    } as const
    const config = toward(live.uri, other.uri, rules)
    await expect(runCopy(config, toStaging, sure)).rejects.toThrow(
      /"activity-log" has the rule 'keep'.*audit[\s\S]*names: \{ 'activity-log': 'audit' \}/,
    )
    await runCopy({ ...config, names: { 'activity-log': 'audit' } }, toStaging, sure)
    expect(await query(other.uri, 'SELECT ip FROM audit')).toEqual([{ ip: '203.0.113.1' }])

    // A new collection that nobody has yet is fine, but worth saying.
    const { said } = await runCopy(
      toward(live.uri, other.uri, { ...everything, 'brand-new': 'empty' }),
      toStaging,
      sure,
    )
    expect(said.join('\n')).toMatch(/neither database has them: brand-new/)
  })

  it('only keeps records while both have run the same migrations', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    await query(
      live.uri,
      `INSERT INTO payload_migrations (name, batch, updated_at, created_at) VALUES ('20260101_new', 1, '2026-01-01', '2026-01-01')`,
    )
    const config = toward(live.uri, other.uri, everything, { collections: people })
    const before = await dump(other.uri)
    await expect(runCopy(config, toStaging, sure)).rejects.toThrow(
      /different migrations[\s\S]*20260101_new/,
    )
    expect(await dump(other.uri)).toEqual(before)
    await runCopy(config, toStaging, { ...sure, acceptMigrations: ['20260101_new'] })
    expect((await other.read(false)).users).toHaveLength(1)
  })

  it('leaves nothing of the old data on this computer', async () => {
    const live = await world.site('live')
    const laptop = await world.site('laptop')
    const config = toLaptop(live.uri, laptop.uri)
    await runCopy(config, undefined, { confirm: 'local' })
    expect(JSON.stringify(await dump(laptop.uri))).not.toContain('laptop@example.test')
    expect(JSON.stringify(await dump(laptop.uri))).not.toContain('laptop home')
    await expect(runRestore(config)).rejects.toThrow(/no copy to undo/)
  })

  it('asks even with --yes when kept records will lose links', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    await runCopy(toLaptop(live.uri, laptop.uri))
    await create(laptop.uri, 'users', { email: 'me@example.test', password: 'test-password' })
    const role = await create(laptop.uri, 'roles', { name: 'mine' })
    await withPayload(laptop.uri, (payload) =>
      payload.update({ id: 1, collection: 'users', data: { roles: [role.id] } } as never),
    )
    const config = toLaptop(live.uri, laptop.uri, { collections: people })
    await expect(runCopy(config)).rejects.toThrow(/Add --confirm/)
    await runCopy(config, undefined, { confirm: 'local' })
  })

  it('refuses to copy a database onto itself', async () => {
    const other = await world.site('staging')
    const config: LooseConfig = {
      collections: everything,
      databases: { again: { read: other.uri }, staging: { write: other.uri } },
    }
    await expect(runCopy(config, { from: 'again', to: 'staging' }, sure)).rejects.toThrow(
      /"staging" and "again" are the same database/,
    )
  })

  it('creates nothing on a dry run', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    const config = toLaptop(live.uri, laptop.uri)
    await runCopy(config, undefined, { dryRun: true })
    if (laptop.uri.startsWith('file:')) {
      expect(existsSync(laptop.uri.slice('file:'.length))).toBe(false)
    }
    await runCopy(config)
    expect((await laptop.read()).pages).toEqual(live.contents!.pages)
  })
})
