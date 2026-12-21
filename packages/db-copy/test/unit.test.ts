import { describe, expect, it, vi } from 'vitest'

import type { Inventory } from '../src/engines/mongo/plan.js'
import type { LooseConfig } from '../src/types.js'

import { environmentFor } from '../src/after.js'
import { checkConfig, describeDatabases, resolveRun } from '../src/config.js'
import { describe as describeAny, redact } from '../src/engines/index.js'
import { buildPlan } from '../src/engines/mongo/plan.js'
import { pluralize } from '../src/engines/mongo/pluralize.js'
import {
  couldBeLocalName,
  databaseName,
  describe as describeURI,
  fromContainer,
  hasLocalAddress,
  isOnThisComputer,
  pointsAtSame,
  withoutDatabase,
} from '../src/engines/mongo/uri.js'
import { isSameDatabase, seemsHosted } from '../src/engines/postgres/catalog.js'
import { postgres } from '../src/engines/postgres/index.js'
import { complete } from '../src/engines/postgres/uri.js'
import { sqlite } from '../src/engines/sqlite/index.js'
import { writePrivileges as tokenPrivileges } from '../src/engines/sqlite/uri.js'
import { defineConfig } from '../src/index.js'

describe('addresses', () => {
  const atlas = 'mongodb+srv://user:p%40ss@live.abc12.mongodb.net/site?retryWrites=true&w=majority'

  it('names a database without its login', () => {
    expect(describeURI(atlas)).toBe('live.abc12.mongodb.net/site')
    expect(databaseName('mongodb://localhost:27017')).toBe('test')
    expect(redact(`failed: ${atlas} p@ss p%40ss`, [atlas])).toBe(
      'failed: live.abc12.mongodb.net/site *** ***',
    )
    expect(redact('mongodb://a:b@host/x', [])).toBe('mongodb://***@host/x')
  })

  it('knows what’s on this computer', () => {
    for (const host of ['localhost', '127.0.0.1:27017', '[::1]:27017', 'localhost:1,localhost:2']) {
      expect(hasLocalAddress(`mongodb://${host}/a`)).toBe(true)
    }
    for (const uri of [
      atlas,
      'mongodb+srv://localhost/a',
      'mongodb://localhost.evil.test/a',
      'mongodb://10.0.0.4/a',
      'mongodb://localhost,db.client.test/a',
    ]) {
      expect(hasLocalAddress(uri)).toBe(false)
    }
    expect(['mongo:27017', 'a1b2c3', 'MacBook.local:27017'].every(couldBeLocalName)).toBe(true)
    expect(couldBeLocalName('live-shard-00-00.abc12.mongodb.net:27017')).toBe(false)
  })

  it('recognises one database under different logins and names', () => {
    const shard = 'live-shard-00-00.abc12.mongodb.net:27017'
    expect(pointsAtSame('mongodb+srv://other@live.abc12.mongodb.net/site', atlas)).toBe(true)
    expect(pointsAtSame(`mongodb://x:y@${shard}/site`, atlas, [shard])).toBe(true)
    expect(pointsAtSame('mongodb+srv://other@live.abc12.mongodb.net/other', atlas)).toBe(false)
    expect(pointsAtSame('mongodb+srv://u@staging.abc12.mongodb.net/site', atlas)).toBe(false)
    expect(pointsAtSame('https://client.test', atlas)).toBe(false)
    expect(pointsAtSame('mongodb://localhost/a', 'mongodb://localhost:27017/a')).toBe(true)
  })

  it('keeps a login working once the database name is taken off', () => {
    expect(withoutDatabase('mongodb://u:p@host/site')).toBe('mongodb://u:p@host/?authSource=site')
    expect(withoutDatabase('mongodb://u:p@host/site?authSource=admin')).toBe(
      'mongodb://u:p@host/?authSource=admin',
    )
    expect(withoutDatabase('mongodb://host/site')).toBe('mongodb://host/')
    expect(withoutDatabase(atlas)).toBe(
      'mongodb+srv://user:p%40ss@live.abc12.mongodb.net/?retryWrites=true&w=majority',
    )
  })

  it('reaches this computer from a container', () => {
    const uri = 'mongodb://127.0.0.1:27017/site?replicaSet=rs0'
    expect(fromContainer(uri, 'darwin')).toBe(
      'mongodb://host.docker.internal:27017/site?directConnection=true',
    )
    expect(fromContainer(uri, 'linux')).toBe('mongodb://127.0.0.1:27017/site?directConnection=true')
    expect(fromContainer(atlas, 'darwin')).toBe(atlas)
  })

  it('says so when a database isn’t supported or an address is wrong', () => {
    expect(() => describeAny('mysql://u:secret@host/db')).toThrow(/^A connection string isn't/)
    expect(() => describeAny('mongodb://u:se@cret@host')).toThrow(/^A connection string isn't/)
  })
})

describe('Postgres and SQLite addresses', () => {
  const direct = 'postgresql://postgres:p%40ss@db.abcdefgh.supabase.co:5432/postgres'
  const pooled =
    'postgres://reader.abcdefgh:other@aws-0-ap-southeast-2.pooler.supabase.com:6543/postgres'

  it('shows and hides the right parts', () => {
    expect(describeAny(direct)).toBe('db.abcdefgh.supabase.co/postgres')
    expect(describeAny('postgres://me@localhost:5433/x')).toBe('localhost:5433/x')
    expect(redact(`failed: ${direct} p@ss p%40ss`, [direct])).toBe(
      'failed: db.abcdefgh.supabase.co/postgres *** ***',
    )
    const turso = 'libsql://site-org.turso.io?authToken=abc.def.ghi'
    expect(describeAny(turso)).toBe('site-org.turso.io')
    expect(redact(`bad token abc.def.ghi for ${turso}`, [turso])).toBe(
      'bad token *** for site-org.turso.io',
    )
    expect(postgres.databaseName(direct)).toBe('postgres')
    expect(sqlite.databaseName(turso)).toBe('site-org')
    expect(sqlite.databaseName('file:./data/site.db')).toBe('site.db')
  })

  it('recognises one server by any of its addresses', () => {
    expect(postgres.pointsAtSame(direct, pooled)).toBe(true)
    expect(postgres.pointsAtSame(direct, pooled.replaceAll('abcdefgh', 'zzzzzzzz'))).toBe(false)
    const neon = 'postgres://a@ep-cool-name-123.ap-southeast-2.aws.neon.tech/site'
    expect(postgres.pointsAtSame(neon, neon.replace('-123.', '-123-pooler.'))).toBe(true)
    expect(postgres.pointsAtSame('postgres://a@localhost/x', 'postgres://b@127.0.0.1:5432/x')).toBe(
      true,
    )
    expect(postgres.pointsAtSame('postgres://a@localhost/x', 'postgres://a@localhost/y')).toBe(
      false,
    )
    expect(sqlite.pointsAtSame('libsql://a.turso.io', 'https://a.turso.io?authToken=x')).toBe(true)
  })

  it('believes the options in an address, as the driver does', () => {
    const sneaky = 'postgres://me@localhost/site?host=db.abcdefgh.supabase.co&password=hidden'
    expect(postgres.hasLocalAddress(sneaky)).toBe(false)
    expect(describeAny(sneaky)).toBe('db.abcdefgh.supabase.co/site')
    expect(redact('hidden', [sneaky])).toBe('***')
    expect(postgres.hasLocalAddress('postgres://me@%2Ftmp/site')).toBe(true)
  })

  it('reads what a Turso token allows', () => {
    const uri = (claims: object) =>
      `libsql://a.turso.io?authToken=x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`
    expect(tokenPrivileges(uri({ a: 'ro' }))).toEqual([])
    expect(tokenPrivileges(uri({ a: 'rw' }))).toHaveLength(1)
    expect(tokenPrivileges(uri({}))).toHaveLength(1)
    expect(tokenPrivileges('libsql://a.turso.io')).toHaveLength(1)
  })

  it('insists on a database name, and leaves nothing for the environment to fill in', () => {
    for (const uri of ['postgres://me:secret@localhost', 'postgres://me:secret@localhost/']) {
      expect(() => describeAny(uri)).toThrow(/^[^@]*doesn't say which database[^@]*$/)
    }
    expect(complete('postgres://me:p%40ss@localhost/x?sslmode=require')).toBe(
      'postgres://me:p%40ss@localhost:5432/x?sslmode=require',
    )
    expect(complete('postgres://me@localhost:5433/x')).toBe('postgres://me@localhost:5433/x')
    expect(complete('postgres://me@localhost/x?port=5433')).toBe(
      'postgres://me@localhost/x?port=5433',
    )
  })

  it('gives `after` no way back to the source', () => {
    const target = 'postgres://me@localhost/dev'
    const environment = environmentFor(
      {
        ANOTHER_KIND: 'mongodb://x@elsewhere/y',
        BY_A_NAME_WE_DONT_KNOW: 'postgres://me@private.internal:6543/postgres',
        DATABASE_URL: pooled,
        DIRECT_URL: direct,
        PGDATABASE: 'postgres',
        PGHOST: 'private.internal',
        POSTGRES_HOST: 'db.abcdefgh.supabase.co',
        SITE_URL: 'https://client.test',
      },
      { source: direct, target },
    )
    expect(environment).toEqual({
      ANOTHER_KIND: 'mongodb://x@elsewhere/y',
      BY_A_NAME_WE_DONT_KNOW: target,
      DATABASE_URL: target,
      DIRECT_URL: target,
      // Blank, because tools that load `.env` files fill in anything that's missing.
      PGDATABASE: '',
      PGHOST: '',
      POSTGRES_HOST: '',
      SITE_URL: 'https://client.test',
    })
  })

  it('doesn’t take every web address for a hosted SQLite database', () => {
    const target = 'file:./dev.db'
    const from = 'libsql://site-org.turso.io?authToken=x'
    expect(
      environmentFor(
        {
          DATABASE_URL: 'libsql://another-org.turso.io',
          HTTP_DATABASE_URL: 'https://site-org.turso.io',
          SITE_URL: 'https://client.test',
        },
        { source: from, target },
      ),
    ).toEqual({
      DATABASE_URL: target,
      HTTP_DATABASE_URL: target,
      SITE_URL: 'https://client.test',
    })
  })
})

describe('telling databases apart', () => {
  /** A Postgres connection that answers with these. */
  const server = (identity: object, system: null | string = '1') =>
    ({
      query: (text: string) =>
        Promise.resolve({
          rows: text.includes('pg_is_in_recovery')
            ? [
                {
                  canAsk: system !== null,
                  isReplica: false,
                  number: '5',
                  started: '2026-01-01',
                  ...identity,
                },
              ]
            : [{ id: system }],
        }),
    }) as never

  it('recognises a Postgres read replica, and not a restored snapshot', async () => {
    const main = server({ started: 'monday' })
    const replica = server({ isReplica: true, started: 'tuesday' })
    expect(await isSameDatabase(main, main)).toBe(true)
    expect(await isSameDatabase(replica, main)).toBe(true)
    expect(await isSameDatabase(main, replica)).toBe(true)
    // If it won't say which server it belongs to, it could be this one.
    expect(await isSameDatabase(server({ isReplica: true }, null), server({ started: 'x' }))).toBe(
      true,
    )
    expect(await isSameDatabase(server({ isReplica: true, started: 'x' }, '2'), main)).toBe(false)
    expect(await isSameDatabase(main, server({ started: 'restored' }))).toBe(false)
    expect(await isSameDatabase(main, server({ number: '6', started: 'monday' }))).toBe(false)
  })

  it('doesn’t call a database local when it’s through a tunnel', async () => {
    const at = (address: null | string, isHosted = false) =>
      seemsHosted({ query: () => Promise.resolve({ rows: [{ address, isHosted }] }) } as never)
    for (const address of [null, '127.0.0.1', '::1', '172.17.0.2', '192.168.65.3']) {
      expect(await at(address)).toBe(false)
    }
    expect(await at('3.105.1.2')).toBe(true)
    expect(await at('172.32.0.1')).toBe(true)
    expect(await at('10.0.0.5', true)).toBe(true)

    const local = 'mongodb://localhost:27017/site'
    expect(isOnThisComputer(local, [])).toBe(true)
    expect(isOnThisComputer(local, ['mongo:27017'])).toBe(true)
    expect(isOnThisComputer(local, ['shard-00.abc12.mongodb.net:27017'])).toBe(false)
    expect(isOnThisComputer('mongodb://elsewhere.test/site', [])).toBe(false)
  })
})

describe('config', () => {
  const live = 'mongodb+srv://reader:secret@live.test/site'
  const config: LooseConfig = {
    collections: { pages: 'copy', users: 'empty' },
    databases: {
      banana: {
        address: 'mongodb+srv://banana.test/site',
        globals: { analytics: 'keep' },
        read: 'mongodb+srv://reader:secret@banana.test/site',
        write: 'mongodb+srv://writer:secret@banana.test/site',
      },
      empty: { address: 'mongodb+srv://empty.test/site', write: '' },
      laptop: { collections: { users: 'keep' }, write: 'mongodb://localhost/site' },
      live: { address: 'mongodb+srv://live.test/site', read: { hint: 'the vault', uri: live } },
    },
  }

  it('takes any name, and adds a target’s own rules to the usual ones', async () => {
    expect(await resolveRun(config, { from: 'live', to: 'banana' })).toMatchObject({
      collections: { pages: 'copy', users: 'empty' },
      globals: { analytics: 'keep', default: 'copy' },
      source: live,
      sourceHint: 'the vault',
      sourceName: 'live',
      target: 'mongodb+srv://writer:secret@banana.test/site',
      targetName: 'banana',
    })
    expect(await resolveRun(config, { from: 'live' })).toMatchObject({
      collections: { pages: 'copy', users: 'keep' },
      globals: undefined,
      targetName: 'laptop',
    })
    expect(await resolveRun(config, { from: 'banana', to: 'laptop' })).toMatchObject({
      pinned: [
        'mongodb+srv://banana.test/site',
        'mongodb+srv://empty.test/site',
        'mongodb+srv://live.test/site',
      ],
      source: 'mongodb+srv://reader:secret@banana.test/site',
    })
    expect(await resolveRun(config, { isRestore: true, to: 'banana' })).toMatchObject({
      source: undefined,
      targetName: 'banana',
    })
  })

  it('merges table rules for a target, and leaves unlisted tables alone', async () => {
    const withTables = {
      ...config,
      databases: {
        ...config.databases,
        laptop: { ...config.databases.laptop, tables: { b: 'empty' } },
      },
      tables: { a: 'copy', b: 'copy' },
    } as LooseConfig
    expect((await resolveRun(withTables, { from: 'live' })).tables).toEqual({
      a: 'copy',
      b: 'empty',
    })
    expect((await resolveRun(config, { from: 'live' })).tables).toBeUndefined()
  })

  it('only fetches the logins a run uses', async () => {
    const fetched = { production: vi.fn(() => live), staging: vi.fn(() => Promise.resolve(live)) }
    const lazy: LooseConfig = {
      collections: { default: 'empty' },
      databases: {
        local: { write: 'mongodb://127.0.0.1/site' },
        production: { address: 'mongodb+srv://live.test/site', read: fetched.production },
        staging: { address: 'mongodb+srv://live.test/site', read: { uri: fetched.staging } },
      },
    }
    describeDatabases(lazy)
    await expect(resolveRun(lazy, {})).rejects.toThrow(/--from/)
    await resolveRun(lazy, { from: 'staging' })
    expect(fetched.staging).toHaveBeenCalledOnce()
    expect(fetched.production).not.toHaveBeenCalled()
  })

  it('explains what it can’t do', async () => {
    const resolve = (typed: object, more: object = {}) =>
      resolveRun({ ...config, ...more } as LooseConfig, typed)
    await expect(resolve({ from: 'live', to: 'production' })).rejects.toThrow(
      `There's no database called "production". The config has "banana", "empty", "laptop", "live".`,
    )
    await expect(resolve({ from: 'live', to: 'toString' })).rejects.toThrow(/no database/)
    await expect(resolve({ from: 'live', to: 'live' })).rejects.toThrow(/itself/)
    await expect(resolve({ from: 'banana', to: 'live' })).rejects.toThrow(/no `write` login/)
    await expect(resolve({ from: 'laptop', to: 'banana' })).rejects.toThrow(/no `read` login/)
    await expect(resolve({ from: 'live', to: 'empty' })).rejects.toThrow(
      /"empty" has no login to write it here/,
    )
    await expect(resolve({})).rejects.toThrow(/Say where to copy from/)
    await expect(resolve({ from: 'live', isRestore: true, to: 'banana' })).rejects.toThrow(
      /Leave out --from/,
    )
    await expect(
      resolve({ from: 'live' }, { databases: { live: config.databases.live } }),
    ).rejects.toThrow(/Say where to copy to/)
    const failing = { read: () => Promise.reject(new Error('mongodb://u:hunter2@x/y is locked')) }
    await expect(
      resolve({ from: 'vault' }, { databases: { ...config.databases, vault: failing } }),
    ).rejects.toThrow(/Couldn't get the login to read "vault": mongodb:\/\/\*\*\*@x\/y is locked$/)
  })

  it('refuses a login that points away from its address, before connecting', async () => {
    const pinned = (write: string, address = 'mongodb+srv://cluster.test/staging') =>
      resolveRun(
        {
          collections: { default: 'empty' },
          databases: { live: { read: live }, staging: { address, write } },
        },
        { from: 'live', to: 'staging' },
      )
    await expect(
      pinned('mongodb+srv://w:p@CLUSTER.test/staging?retryWrites=true'),
    ).resolves.toBeDefined()
    // The same cluster, but production's database.
    await expect(pinned('mongodb+srv://w:p@cluster.test/production')).rejects.toThrow(
      'The login for "staging" points at cluster.test/production, but its `address` is cluster.test/staging. Nothing was changed.',
    )
    // The same database by its servers, which can't be told from the address alone.
    await expect(
      pinned('mongodb://w:p@shard-00.cluster.test:27017,shard-01.cluster.test:27017/staging'),
    ).rejects.toThrow(/points at/)
    await expect(pinned('postgres://w:p@cluster.test/staging')).rejects.toThrow(/points at/)
    // Supabase: one project, by its pooler or directly, and not another project.
    const supabase = 'postgres://postgres.abcdefgh@aws-0-eu-west-1.pooler.supabase.com/postgres'
    await expect(
      pinned(
        'postgres://readonly.abcdefgh:p@aws-0-eu-west-1.pooler.supabase.com:5432/postgres',
        supabase,
      ),
    ).resolves.toBeDefined()
    await expect(
      pinned('postgres://postgres:p@db.abcdefgh.supabase.co/postgres', supabase),
    ).resolves.toBeDefined()
    await expect(
      pinned(
        'postgres://postgres.zyxwvuts:p@aws-0-eu-west-1.pooler.supabase.com/postgres',
        supabase,
      ),
    ).rejects.toThrow(/points at/)
    // Somewhere else without an address.
    await expect(
      resolveRun(
        {
          collections: { default: 'empty' },
          databases: {
            live: { read: live },
            staging: { write: 'mongodb+srv://w:p@cluster.test/staging' },
          },
        },
        { from: 'live', to: 'staging' },
      ),
    ).rejects.toThrow(/isn't on this computer \(cluster.test\/staging\), so it needs an `address`/)
    // A source is held to its address too.
    await expect(
      resolveRun(
        {
          collections: { default: 'empty' },
          databases: {
            live: {
              address: 'mongodb+srv://live.test/site',
              read: 'mongodb+srv://r:p@other.test/site',
            },
            local: { write: 'mongodb://localhost/site' },
          },
        },
        { from: 'live' },
      ),
    ).rejects.toThrow(/The login for "live" points at other.test\/site/)
  })

  it('holds every form of address to its pin, and fails closed', async () => {
    const run = (write: string, address: string) =>
      resolveRun(
        {
          collections: { default: 'empty' },
          databases: { live: { read: live }, staging: { address, write } },
        },
        { from: 'live', to: 'staging' },
      )
    const seedList = 'mongodb://a.example.test:27017,b.example.test:27017/staging'
    // Every server the login names has to be one the address names.
    await expect(
      run('mongodb://w:p@b.example.test,a.example.test/staging', seedList),
    ).resolves.toBeDefined()
    await expect(
      run('mongodb://w:p@evil.example.test:27017,a.example.test:27017/staging', seedList),
    ).rejects.toThrow(/points at/)
    // Found through DNS, or not: the two aren't the same promise.
    await expect(
      run('mongodb+srv://w:p@a.example.test/staging', 'mongodb://a.example.test/staging'),
    ).rejects.toThrow(/points at/)
    await expect(
      run('MONGODB+SRV://w:p@C0.example.test/staging', 'mongodb+srv://c0.example.test/staging'),
    ).resolves.toBeDefined()
    // Supabase: the project has to be known, and told only one way.
    const pooler = 'aws-0-eu-west-1.pooler.supabase.com'
    const pin = `postgres://postgres.abcdefgh@${pooler}/postgres`
    await expect(
      run(`postgres://postgres:p@${pooler}:5432/postgres?options=reference%3Dabcdefgh`, pin),
    ).resolves.toBeDefined()
    await expect(
      run(`postgres://postgres.abcdefgh:p@${pooler}/postgres?options=reference%3Dzyxwvuts`, pin),
    ).rejects.toThrow(/points at/)
    await expect(run(`postgres://postgres:p@${pooler}/postgres`, pin)).rejects.toThrow(/points at/)
  })

  it('names the Supabase project behind a pooler, which is shared', async () => {
    const pooler = 'aws-0-eu-west-1.pooler.supabase.com'
    expect(postgres.describe(`postgres://postgres.abcdefgh:p@${pooler}:6543/postgres`)).toBe(
      `${pooler}:6543/postgres (project abcdefgh)`,
    )
    await expect(
      resolveRun(
        {
          collections: { default: 'empty' },
          databases: {
            live: { read: live },
            staging: {
              address: `postgres://postgres.abcdefgh@${pooler}/postgres`,
              write: `postgres://postgres.zyxwvuts:p@${pooler}/postgres`,
            },
          },
        },
        { from: 'live', to: 'staging' },
      ),
    ).rejects.toThrow(
      `points at ${pooler}/postgres (project zyxwvuts), but its \`address\` is ${pooler}/postgres (project abcdefgh)`,
    )
  })

  it('refuses an address that can’t say which database it is', () => {
    const check = (address: string) => () =>
      checkConfig({ collections: { default: 'empty' }, databases: { x: { address, read: '' } } })
    expect(check('postgres://aws-0-eu-west-1.pooler.supabase.com/postgres')).toThrow(
      /doesn't say exactly which database/,
    )
    expect(check('postgres://localhost')).toThrow(/The `address` of "x": .*which database/)
    expect(
      check('postgres://postgres.abcdefgh@aws-0-eu-west-1.pooler.supabase.com/postgres'),
    ).not.toThrow()
  })

  it('names the database whose login is wrong, and lists the rest anyway', async () => {
    const broken: LooseConfig = {
      ...config,
      databases: { ...config.databases, other: { write: 'postgres://localhost' } },
    }
    expect(describeDatabases(broken)).toContain('(the default target)')
    await expect(resolveRun(broken, { from: 'live' })).resolves.toMatchObject({
      targetName: 'laptop',
    })
    await expect(resolveRun(broken, { from: 'live', to: 'other' })).rejects.toThrow(
      /^The login to write "other": .*which database/,
    )
  })

  it('takes logins from functions, and never makes one the default', async () => {
    const local = vi.fn(() => 'mongodb://127.0.0.1/site')
    const withFunction: LooseConfig = {
      collections: { default: 'empty' },
      databases: { live: { read: live }, local: { write: local } },
    }
    await expect(resolveRun(withFunction, { from: 'live' })).rejects.toThrow(/has none/)
    expect(local).not.toHaveBeenCalled()
    await expect(resolveRun(withFunction, { from: 'live', to: 'local' })).resolves.toMatchObject({
      target: 'mongodb://127.0.0.1/site',
    })
    const giving = (value: unknown) =>
      resolveRun(
        {
          ...withFunction,
          databases: {
            live: { read: () => value as string },
            local: { write: 'mongodb://127.0.0.1/site' },
          },
        },
        { from: 'live' },
      )
    await expect(giving(undefined)).rejects.toThrow(/"live" has no login to read it here/)
    await expect(giving(42)).rejects.toThrow(/gave something that isn't text/)
    await expect(
      resolveRun(
        {
          ...withFunction,
          databases: {
            live: {
              read: () => {
                // eslint-disable-next-line @typescript-eslint/only-throw-error -- what a careless one does
                throw null
              },
            },
            local: { write: 'mongodb://127.0.0.1/site' },
          },
        },
        { from: 'live' },
      ),
    ).rejects.toThrow(`Couldn't get the login to read "live": null`)
  })

  it('needs an address to undo a copy somewhere else, as it does to copy there', async () => {
    await expect(
      resolveRun(
        {
          collections: { default: 'empty' },
          databases: { staging: { write: 'mongodb+srv://w:p@cluster.test/staging' } },
        },
        { isRestore: true, to: 'staging' },
      ),
    ).rejects.toThrow(/needs an `address`/)
  })

  it('keeps `after` off other databases, and leaves the target’s own server alone', async () => {
    const run = await resolveRun(config, { from: 'live', to: 'banana' })
    expect(run.pinned).toEqual(['mongodb+srv://empty.test/site', 'mongodb+srv://live.test/site'])
    expect(
      environmentFor(
        { BANANA_HOST: 'banana.test', LIVE_HOST: 'live.test' },
        { hosts: [], pinned: run.pinned, source: run.source, target: run.target },
      ),
    ).toEqual({ BANANA_HOST: 'banana.test', LIVE_HOST: '' })
  })

  it('lists the databases without fetching a login', () => {
    expect(describeDatabases(config)).toBe(
      [
        'The databases in the config:',
        '',
        '  banana  read, write  banana.test/site',
        '  empty   write        empty.test/site',
        '  laptop  write        localhost/site  (the default target)',
        '  live    read         live.test/site',
        '                       read: the vault',
        '',
        'Copy with: db-copy --from <name> [--to <name>]',
      ].join('\n'),
    )
  })

  it('checks what TypeScript didn’t', () => {
    const check = (more: object) => () => checkConfig({ ...config, ...more })
    expect(check({ collections: { default: 'copy' } })).toThrow(/can't default to 'copy'/)
    expect(check({ collections: { pages: 'cpoy' } })).toThrow(/collections.pages is "cpoy"/)
    expect(check({ collections: { 'payload-migrations': 'keep' } })).toThrow(/handled for you/)
    expect(check({ globals: 'sometimes' })).toThrow(/globals/)
    expect(check({ databases: { x: { collections: { default: 'copy' }, write: '' } } })).toThrow(
      /databases.x.collections/,
    )
    expect(check({ databases: { x: { tables: { a: 'maybe' }, write: '' } } })).toThrow(
      /databases.x.tables.a/,
    )
    expect(check({ databases: { x: { address: 'mongodb://x' } } })).toThrow(/needs a `read` login/)
    expect(check({ databases: { x: { read: 42 } } })).toThrow(/databases.x.read must be/)
    expect(check({ databases: { x: { read: { hint: 'h' } } } })).toThrow(/without `uri`/)
    expect(check({ databases: { x: { address: 'ftp://x.test/a', read: '' } } })).toThrow(
      /`address` of "x" isn't/,
    )
    expect(
      check({ databases: { x: { address: 'mongodb+srv://u:hunter2@x.test/a', read: '' } } }),
    ).toThrow(/has a password or token in it/)
    expect(check({ databases: {} })).toThrow(/`databases` is empty/)
    expect(() => checkConfig({ collections: {}, from: 'x', targets: {} })).toThrow(/0.1's `from`/)
    expect(() => checkConfig({})).toThrow(/needs/)
  })

  it('type-checks collections, globals and rules', () => {
    type Config = {
      collections: {
        pages: object
        'payload-kv': object
        'payload-migrations': object
        users: object
      }
      globals: { analytics: object; header: object }
    }
    const base = { databases: {} }
    defineConfig<Config>({ ...base, collections: { pages: 'copy', users: 'empty' } })
    defineConfig<Config>({ ...base, collections: { default: 'keep', pages: 'copy' } })
    defineConfig<Config>({
      ...base,
      collections: { pages: 'copy', 'payload-kv': 'keep', users: 'empty' },
      databases: {
        local: { write: process.env.DATABASE_URI },
        production: { read: () => Promise.resolve('mongodb://x/y') },
        staging: {
          address: 'mongodb+srv://x.test/staging',
          collections: { users: 'keep' },
          globals: { header: 'keep' },
          read: { hint: 'a vault', uri: () => undefined },
          write: { uri: 'mongodb+srv://w:p@x.test/staging' },
        },
      },
      globals: { analytics: 'keep', default: 'copy' },
    })
    // @ts-expect-error -- users has no rule
    defineConfig<Config>({ ...base, collections: { pages: 'copy' } })
    // @ts-expect-error -- collections can't default to copy
    defineConfig<Config>({ ...base, collections: { default: 'copy' } })
    // @ts-expect-error -- misspelled
    defineConfig<Config>({ ...base, collections: { default: 'keep', pagse: 'copy' } })
    const collections = { default: 'keep' } as const
    // @ts-expect-error -- header has no rule
    defineConfig<Config>({ ...base, collections, globals: { analytics: 'keep' } })
    defineConfig<Config>({
      collections,
      // @ts-expect-error -- misspelled
      databases: { x: { collections: { usres: 'keep' }, write: '' } },
    })
  })
})

describe('planning', () => {
  const inventory = (names: string[], globals: string[] = []): Inventory => ({
    collections: new Map(names.map((name) => [name, { type: 'collection' }])),
    globals,
  })

  it('names collections the way Mongoose does', () => {
    for (const [slug, name] of Object.entries({
      _pages_versions: '_pages_versions',
      'activity-log': 'activity-logs',
      categories: 'categories',
      category: 'categories',
      media: 'media',
      news: 'news',
      'payload-kv': 'payload-kvs',
      person: 'people',
      status: 'status',
      twoFactors: 'twofactors',
    })) {
      expect(pluralize(slug)).toBe(name)
    }
  })

  it('asks for help when a name could be two collections', () => {
    const source = inventory(['category', 'categories'])
    const plan = (names?: Record<string, string>) =>
      buildPlan({ collections: { category: 'copy' }, names, source, target: inventory([]) })
    expect(() => plan()).toThrow(/"categories" or "category".*`names`/)
    expect(plan({ category: 'categories' }).copy).toEqual([{ name: 'categories' }])
  })

  it('applies a default to everything else, and otherwise leaves it alone', () => {
    const source = inventory(['pages', 'extra', '_extra_versions', 'payload-kvs', 'system.views'])
    const target = inventory(['pages', 'mine', '__db_copy', '__old_pages'])
    const plan = (collections: object) =>
      buildPlan({ collections: { pages: 'copy', ...collections }, source, target })
    expect(plan({}).leftAlone).toEqual({ source: ['extra', '_extra_versions'], target: ['mine'] })
    expect(plan({}).empty).toEqual(['payload-kvs'])
    expect(plan({ default: 'empty' }).empty.sort()).toEqual(
      ['_extra_versions', 'extra', 'mine', 'payload-kvs'].sort(),
    )
    expect(plan({ default: 'keep' })).toMatchObject({ empty: [], kept: ['mine'] })
  })

  it('empties versions the source no longer has', () => {
    const plan = buildPlan({
      collections: { pages: 'copy' },
      source: inventory(['pages']),
      target: inventory(['pages', '_pages_versions']),
    })
    expect(plan.empty).toEqual(['_pages_versions'])
  })

  it('combines globals with different rules', () => {
    const source = inventory(['globals', '_header_versions'], ['header', 'analytics'])
    const target = inventory(['globals', '_analytics_versions'], ['header', 'analytics', 'old'])
    const plan = (globals?: LooseConfig['globals']) =>
      buildPlan({ collections: {}, globals, source, target })
    expect(plan()).toMatchObject({ copy: [{ name: '_header_versions' }, { name: 'globals' }] })
    expect(plan({ analytics: 'keep', default: 'copy' })).toMatchObject({
      copy: [
        { name: '_header_versions' },
        { name: 'globals', query: { globalType: { $in: ['header', 'old'] } } },
      ],
      kept: ['_analytics_versions'],
      keptGlobals: ['analytics'],
    })
    expect(plan('keep')).toMatchObject({ copy: [], kept: ['_analytics_versions', 'globals'] })
    expect(plan('empty').empty).toContain('globals')
    // Not listed, and no default.
    expect(plan({ header: 'copy' }).keptGlobals.sort()).toEqual(['analytics', 'old'])
  })
})
