import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { LooseConfig } from '../../src/types.js'

import { postgres, readOnly } from '../../src/engines/postgres/index.js'
import { script } from '../mongo/world.js'
import { startPayload } from '../shared/payload.js'
import { postgresDatabases, proxy } from './databases.js'
import {
  databaseName,
  elsewhere,
  read,
  runCopy,
  runRestore,
  seed,
  startWorld,
  type World,
} from './world.js'

const databases = postgresDatabases()
const { query } = databases
const collections: LooseConfig['collections'] = { default: 'copy' }

const as = (uri: string, login: string) => uri.replace(/\/\/[^@]+@/, `//${login}:x@`)

describe('Postgres on its own', () => {
  let world: World
  beforeAll(async () => {
    world = await startWorld(databases)
    const uri = await databases.create('roles')
    await query(
      uri,
      `CREATE ROLE reader LOGIN PASSWORD 'x'; CREATE ROLE writer LOGIN PASSWORD 'x'; CREATE ROLE someone;
       CREATE ROLE becomes_writer LOGIN PASSWORD 'x' NOINHERIT; GRANT writer TO becomes_writer;
       CREATE ROLE one_column LOGIN PASSWORD 'x'; CREATE ROLE app LOGIN PASSWORD 'x'`,
    )
  })
  afterAll(() => world?.stop())

  // DB_COPY_TEST_LATENCY=180 holds each answer back that long, like a server in Sydney
  // reached from the US, to see what a slow link does to a whole copy.
  const delay = Number(process.env.DB_COPY_TEST_LATENCY ?? 0)
  it(
    'takes about the same number of round trips however many tables there are',
    async () => {
      const withExtra =
        (count: number): Parameters<World['site']>[1] =>
        (config) => ({
          ...config,
          collections: [
            ...(config.collections ?? []),
            ...Array.from({ length: count }, (_, index) => ({
              slug: `extra-${index}`,
              fields: [
                { name: 'title', type: 'text' as const },
                {
                  name: 'tags',
                  type: 'array' as const,
                  fields: [{ name: 'tag', type: 'text' as const }],
                },
              ],
            })),
          ],
        })
      const tripsWith = async (extra: number) => {
        const live = await world.site('live', withExtra(extra))
        const laptop = await world.site('laptop', withExtra(extra))
        const link = await proxy(laptop.uri, { delay })
        try {
          await runCopy(
            { collections, databases: { live: { read: live.uri }, local: { write: link.uri } } },
            undefined,
            { confirm: 'local' },
          )
          return link.roundTrips()
        } finally {
          link.stop()
        }
      }
      const few = await tripsWith(0)
      const many = await tripsWith(10)
      // Ten more collections are twenty more tables. Loading each one is a round trip; making,
      // finishing, moving and sharing them used to be about twenty more each.
      expect((many - few) / 20).toBeLessThanOrEqual(2)
    },
    delay ? 600_000 : undefined,
  )

  it('insists on a login that can only read', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    await query(
      live.uri,
      `GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader, writer, one_column;
       GRANT DELETE ON pages TO writer; GRANT UPDATE (title) ON pages_locales TO one_column`,
    )
    const run = (login: string) =>
      runCopy(
        {
          collections,
          databases: { live: { read: as(live.uri, login) }, local: { write: laptop.uri } },
        },
        undefined,
        { allowWritableSource: false },
      )
    await expect(run('writer')).rejects.toThrow(/The login for "live" can change it \(delete\)/)
    await expect(run('becomes_writer')).rejects.toThrow(
      /The login for "live" can change it \(delete\)/,
    )
    await expect(run('one_column')).rejects.toThrow(/The login for "live" can change it \(update\)/)
    await expect(
      runCopy(
        { collections, databases: { live: { read: live.uri }, local: { write: laptop.uri } } },
        undefined,
        {
          allowWritableSource: false,
        },
      ),
    ).rejects.toThrow(/superuser/)
    await run('reader')
    expect(await laptop.read()).toEqual({
      ...live.contents,
      headerVersions: expect.anything(),
      pageVersions: expect.anything(),
    })
  })

  it('stops when row security hides records, instead of copying none', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    await query(
      live.uri,
      `GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader; ALTER TABLE media ENABLE ROW LEVEL SECURITY`,
    )
    const config = {
      collections,
      databases: { live: { read: as(live.uri, 'reader') }, local: { write: laptop.uri } },
    }
    await expect(runCopy(config)).rejects.toThrow(/isn't allowed to see every row.*BYPASSRLS/)
    await query(live.uri, 'ALTER ROLE reader BYPASSRLS')
    await runCopy(config)
    await query(live.uri, 'ALTER ROLE reader NOBYPASSRLS')
    const [{ relrowsecurity }] = await query(
      laptop.uri,
      `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.media'::regclass`,
    )
    expect(relrowsecurity).toBe(true)
    expect((await laptop.read()).media).toEqual(live.contents!.media)
  })

  it('keeps who owns and can use each table', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    await query(
      other.uri,
      `GRANT USAGE, CREATE ON SCHEMA public TO app; ALTER TABLE pages OWNER TO app; GRANT SELECT ON pages TO someone;
       GRANT INSERT ON media TO someone WITH GRANT OPTION; ALTER TABLE roles ENABLE ROW LEVEL SECURITY`,
    )
    const access = () =>
      query(
        other.uri,
        `SELECT relname, pg_get_userbyid(relowner) AS owner, relacl::text, relrowsecurity FROM pg_class
         WHERE relnamespace = 'public'::regnamespace AND relname IN ('pages', 'media', 'roles') ORDER BY 1`,
      )
    const before = await access()
    await runCopy(
      { collections, databases: { live: { read: live.uri }, staging: { write: other.uri } } },
      { from: 'live', to: 'staging' },
      { ...elsewhere, confirm: 'staging' },
    )
    const byOwner = (rows: any[]) =>
      rows.map(({ relacl, ...row }) => ({
        ...row,
        who: String(relacl).match(/someone=[^,}]+/)?.[0],
      }))
    expect(byOwner(await access())).toEqual(byOwner(before))
    expect((await other.read(false)).pages).toEqual(live.contents!.pages)
  })

  it('works in a schema other than public, with UUIDs, beside tables of its own', async () => {
    const from = await databases.create('custom_live')
    const to = await databases.create('custom_target')
    const adapter = (uri: string, push = false) =>
      databases.adapter(uri, push, { idType: 'uuid', schemaName: 'cms' })
    const live = await startPayload(adapter(from, true))
    await seed(live, 'live')
    const was = await read(live)
    await live.destroy()
    for (const [uri, value] of [
      [from, 'live'],
      [to, 'own'],
    ]) {
      await query(
        uri,
        `CREATE SCHEMA IF NOT EXISTS cms;
         CREATE TABLE cms.better_auth (id text PRIMARY KEY); INSERT INTO cms.better_auth VALUES ('${value}');
         CREATE TABLE cms.places (id text PRIMARY KEY, size int, double_size int GENERATED ALWAYS AS (size * 2) STORED, seen timestamptz, code bytea, number bigint GENERATED ALWAYS AS IDENTITY);
         INSERT INTO cms.places VALUES ('${value}', 2, DEFAULT, '2026-01-02 03:04:05.123456+10', '\\x00ff'), ('${value} 2', NULL, DEFAULT, NULL, NULL);
         CREATE TABLE public.untouched (id int)`,
      )
    }
    const { said } = await runCopy(
      {
        collections,
        databases: { live: { read: from }, local: { write: to } },
        schema: 'cms',
        tables: { places: 'copy' },
      },
      undefined,
      { confirm: 'local' },
    )
    expect(said.join('\n')).toContain('No rule, so left alone: better_auth')
    expect(await query(to, 'SELECT * FROM cms.better_auth')).toEqual([{ id: 'own' }])
    expect(await query(to, 'SELECT * FROM cms.places ORDER BY id')).toEqual(
      await query(from, 'SELECT * FROM cms.places ORDER BY id'),
    )
    expect(
      await query(to, `INSERT INTO cms.places (id) VALUES ('next') RETURNING number::int`),
    ).toEqual([{ number: 3 }])
    const copied = await startPayload(adapter(to))
    expect((await read(copied)).pages).toEqual(was.pages)
    await copied.destroy()
  })

  it('warns about triggers, stops for views, and adds missing extensions', async () => {
    const live = await world.site('live')
    const other = await world.site()
    await query(
      live.uri,
      `CREATE FUNCTION nothing() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
       CREATE TRIGGER audit BEFORE INSERT ON pages FOR EACH ROW EXECUTE FUNCTION nothing()`,
    )
    const config = {
      collections,
      databases: { live: { read: live.uri }, local: { write: other.uri } },
    }
    const { said } = await runCopy(config)
    expect(said.join('\n')).toMatch(/Triggers and access policies.*pages/)

    await query(other.uri, 'CREATE VIEW page_list AS SELECT slug FROM pages')
    await expect(runCopy(config)).rejects.toThrow(/view "page_list".*shows "pages"/)
    await query(other.uri, 'DROP VIEW page_list')

    const available = await query(
      live.uri,
      `SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm'`,
    )
    if (available.length) {
      await query(
        live.uri,
        `CREATE EXTENSION pg_trgm; CREATE INDEX slug_search ON pages USING gin (slug gin_trgm_ops)`,
      )
      const again = await runCopy(config)
      expect(again.said.join('\n')).toContain('Adds Postgres extensions: pg_trgm')
      expect(
        await query(other.uri, `SELECT 1 FROM pg_indexes WHERE indexname = 'slug_search'`),
      ).toHaveLength(1)
    }
  })

  it('stops when a table in another schema links to one being replaced', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    await query(
      other.uri,
      `CREATE SCHEMA reports; CREATE TABLE reports.daily (page_id int REFERENCES public.pages(id));
       INSERT INTO reports.daily VALUES (1)`,
    )
    const before = await databases.dump(other.uri)
    const config = {
      collections,
      databases: { live: { read: live.uri }, staging: { write: other.uri } },
    }
    const options = { ...elsewhere, confirm: 'staging' }
    const typed = { from: 'live', to: 'staging' }
    const result = await runCopy(config, typed, options).then(
      () => 'copied',
      (error: Error) => error.message,
    )
    expect(result).toMatch(/"reports\.daily" links to "pages" from another schema/)
    expect(await databases.dump(other.uri)).toEqual(before)
    await expect(runRestore(config, typed, options)).rejects.toThrow(/no copy to undo/)
  })

  it('puts everything back if the swap itself fails', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const before = await databases.dump(other.uri)
    const config = {
      collections,
      databases: { live: { read: live.uri }, staging: { write: other.uri } },
    }
    const options = { ...elsewhere, confirm: 'staging' }
    const typed = { from: 'live', to: 'staging' }
    const person = script()
    const { say } = person.terminal
    let isBroken: Promise<unknown> | undefined
    person.terminal.say = (text) => {
      say(text)
      // Between loading and swapping, someone takes away a table the plan counted on.
      if (text.startsWith('Loading')) {
        isBroken = query(other.uri, 'DROP TABLE pages_links_children')
      }
    }
    await expect(runCopy(config, typed, options, person)).rejects.toThrow(/does not exist/)
    await isBroken
    const after: any = await databases.dump(other.uri)
    const gone = (rows: any[]) =>
      rows.filter((row) => !JSON.stringify(row).includes('pages_links_children'))
    expect(after.tables).toEqual(gone((before as any).tables))
    expect(after.definitions).toEqual(gone((before as any).definitions))
    await expect(runRestore(config, typed, options)).rejects.toThrow(/no copy to undo/)
  })

  const toStaging = { from: 'live', to: 'staging' }
  const sure = { ...elsewhere, confirm: 'staging' }

  it('runs `after` on the target, even when live goes by another name', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    const other = await proxy(live.uri)
    const code = `const c = new (require('pg').Client)(process.env.DATABASE_URL);
      c.connect().then(() => c.query('CREATE TABLE made_by_after (id int)')).then(() => c.end())`
    await runCopy(
      {
        collections,
        databases: {
          live: { read: live.uri },
          local: { after: `node -e "${code.replace(/\s+/g, ' ')}"`, write: laptop.uri },
        },
      },
      undefined,
      { environment: { ...process.env, DATABASE_URL: other.uri } },
    )
    other.stop()
    const has = async (uri: string) =>
      (await query(uri, `SELECT to_regclass('public.made_by_after') IS NOT NULL AS yes`))[0].yes
    expect(await has(live.uri)).toBe(false)
    expect(await has(laptop.uri)).toBe(true)
  })

  it('connects to what it says, whatever the environment says', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const before = await databases.dump(other.uri)
    process.env.PGDATABASE = databaseName(other.uri)
    try {
      await expect(
        runCopy(
          {
            collections,
            databases: {
              live: { read: live.uri },
              staging: { write: other.uri.replace(/\/[^/]+$/, '') },
            },
          },
          toStaging,
          { ...elsewhere, confirm: 'staging' },
        ),
      ).rejects.toThrow(/doesn't say which database/)
    } finally {
      delete process.env.PGDATABASE
    }
    expect(await databases.dump(other.uri)).toEqual(before)
  })

  it('can’t write through the connection it reads with', async () => {
    const live = await world.site('live')
    const client = new pg.Client(live.uri)
    await client.connect()
    await readOnly(client)
    await expect(client.query('DELETE FROM pages')).rejects.toThrow(/read-only transaction/)
    await client.end()
  })

  it('lets an app that doesn’t own its tables go on adding records', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    await query(
      live.uri,
      `CREATE TABLE only_live (id serial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
    )
    await query(
      other.uri,
      `CREATE ROLE site LOGIN PASSWORD 'x'; GRANT USAGE ON SCHEMA public TO site;
       GRANT ALL ON ALL TABLES IN SCHEMA public TO site; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO site;
       REVOKE ALL ON analytics FROM site; GRANT SELECT (tag) ON analytics TO site;
       ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO site;
       ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO site`,
    )
    await runCopy(
      { collections, databases: { live: { read: live.uri }, staging: { write: other.uri } } },
      toStaging,
      sure,
    )
    const site = as(other.uri, 'site')
    await query(site, `INSERT INTO roles (name) VALUES ('added by the app')`)
    // New to staging, so it's shared the way a migration's tables would be.
    await query(site, 'INSERT INTO only_live DEFAULT VALUES')
    // And nothing it wasn't allowed before.
    expect(await query(site, 'SELECT tag FROM analytics')).toEqual([{ tag: 'live' }])
    await expect(query(site, 'SELECT * FROM analytics')).rejects.toThrow(/permission denied/)
  })

  it('works with a login that can only read what’s copied', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    await query(
      live.uri,
      `CREATE ROLE some_tables LOGIN PASSWORD 'x'; GRANT USAGE ON SCHEMA public TO some_tables;
       GRANT SELECT ON media, roles, roles_permissions, header, header_items, _header_v, _header_v_version_items, analytics, payload_migrations TO some_tables`,
    )
    const rules = {
      'activity-log': 'empty',
      media: 'copy',
      pages: 'empty',
      roles: 'copy',
      twoFactors: 'keep',
      users: 'keep',
    } as const
    await runCopy(
      {
        collections: rules,
        databases: { live: { read: as(live.uri, 'some_tables') }, staging: { write: other.uri } },
      },
      toStaging,
      { ...sure, allowWritableSource: false },
    )
    const now = await other.read(false)
    expect(now.media).toHaveLength(1)
    // It can't look at live's users, so it can't tell whether this is the same one.
    expect(now.media[0].createdBy).toBeNull()
    expect(now.users).toEqual([{ ...other.contents!.users[0], roles: [] }])
  })

  it('says when something else is in the way of the swap', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    const before = await databases.dump(other.uri)
    const busy = new pg.Client(other.uri)
    await busy.connect()
    const person = script()
    const { say } = person.terminal
    person.terminal.say = (text) => {
      say(text)
      if (text.startsWith('Loading')) {
        void busy.query('BEGIN; SELECT * FROM pages')
      }
    }
    await expect(
      runCopy(
        { collections, databases: { live: { read: live.uri }, staging: { write: other.uri } } },
        toStaging,
        { ...sure, open: (args) => postgres.open({ ...args, patience: '1s' } as never) },
        person,
      ),
    ).rejects.toThrow(/Something else was using these tables/)
    await busy.end()
    expect(await databases.dump(other.uri)).toEqual(before)
  })

  it('leaves an extension’s own tables to the extension', async () => {
    const live = await world.site('live')
    const other = await world.site('staging')
    // Stands in for PostGIS, which brings a table of its own.
    const claim = `CREATE TABLE brought_along (id int PRIMARY KEY); INSERT INTO brought_along VALUES (1);
      ALTER EXTENSION plpgsql ADD TABLE brought_along`
    await query(live.uri, claim)
    const config = {
      collections,
      databases: { live: { read: live.uri }, staging: { write: other.uri } },
    }
    const { said } = await runCopy(config, toStaging, sure)
    expect(said.join('\n')).not.toContain('brought_along')
    await query(other.uri, claim)
    await runRestore(config, toStaging, sure)
    expect(await query(other.uri, 'SELECT id FROM brought_along')).toEqual([{ id: 1 }])
    expect((await other.read(false)).pages).toEqual(other.contents!.pages)
  })

  it('explains an extension that’s in the wrong place', async () => {
    const live = await world.site('live')
    const other = await world.site()
    if (
      !(await query(live.uri, `SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm'`))
        .length
    ) {
      return
    }
    await query(
      live.uri,
      `CREATE EXTENSION pg_trgm; CREATE INDEX search ON pages USING gin (slug gin_trgm_ops)`,
    )
    await query(other.uri, 'CREATE SCHEMA extensions; CREATE EXTENSION pg_trgm SCHEMA extensions')
    const config = {
      collections,
      databases: { live: { read: live.uri }, local: { write: other.uri } },
    }
    await expect(runCopy(config)).rejects.toThrow(/ALTER EXTENSION "pg_trgm" SET SCHEMA "public"/)
    await query(other.uri, 'ALTER EXTENSION pg_trgm SET SCHEMA public')
    await runCopy(config)
  })
})
