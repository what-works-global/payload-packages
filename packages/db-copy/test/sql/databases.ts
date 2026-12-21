import type { Config } from 'payload'

import { createClient } from '@libsql/client'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import EmbeddedPostgres from 'embedded-postgres'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'

type Rows = Record<string, any>[]

/** A kind of SQL database, for tests that should pass on all of them. */
export type Databases = {
  /** `push` is what Payload does in development: makes the tables match the config. */
  adapter: (uri: string, push?: boolean, more?: object) => Config['db']
  /** Makes an empty database and returns its address. */
  create: (name: string) => Promise<string>
  /** Everything in a database, definitions included, to check that nothing has changed. */
  dump: (uri: string) => Promise<unknown>
  /** Takes the lock another copy would have. Returns how to let go. */
  hold: (uri: string) => Promise<() => Promise<void>>
  name: string
  query: (uri: string, text: string) => Promise<Rows>
  start: () => Promise<void>
  stop: () => Promise<void>
}

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

export const postgresDatabases = (): Databases => {
  let server: EmbeddedPostgres
  let port: number
  // Payload leaves some connections open, which fail loudly when the server stops.
  const pools: pg.Pool[] = []
  class TestPool extends pg.Pool {
    constructor(config?: pg.PoolConfig) {
      super(config)
      pools.push(this)
      this.on('error', () => {})
      this.on('connect', (client) => client.on('error', () => {}))
    }
  }
  return {
    name: 'Postgres',
    adapter: (uri, push, more) =>
      postgresAdapter({
        ...more,
        pg: { ...pg, Pool: TestPool } as never,
        pool: { connectionString: uri },
        push,
      }),
    create: async (name) => {
      await server.createDatabase(name)
      return `postgres://postgres:p%40ssword@127.0.0.1:${port}/${name}`
    },
    dump: async (uri) => {
      const client = new pg.Client(uri)
      await client.connect()
      try {
        const rows = async (text: string) => (await client.query(text)).rows as Rows
        const tables = await rows(
          `SELECT n.nspname AS schema, c.relname AS name, c.oid::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2`,
        )
        const contents: unknown[] = []
        for (const { name, schema } of tables) {
          contents.push(
            await rows(`SELECT to_jsonb(t) AS row FROM "${schema}"."${name}" t ORDER BY 1`),
          )
        }
        return {
          contents,
          definitions: await rows(
            `SELECT conrelid::regclass::text AS "table", conname, pg_get_constraintdef(oid) FROM pg_constraint
             WHERE connamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace) ORDER BY 1, 2`,
          ),
          enums: await rows(
            `SELECT enumtypid::regtype::text, enumlabel FROM pg_enum ORDER BY 1, enumsortorder`,
          ),
          indexes: await rows(
            `SELECT indexdef FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog') ORDER BY 1`,
          ),
          tables,
        }
      } finally {
        await client.end()
      }
    },
    hold: async (uri) => {
      const client = new pg.Client(uri)
      await client.connect()
      await client.query('BEGIN; SELECT pg_advisory_xact_lock(727230671)')
      return () => client.end()
    },
    query: async (uri, text) => {
      const client = new pg.Client(uri)
      await client.connect()
      try {
        return (await client.query(text)).rows as Rows
      } finally {
        await client.end()
      }
    },
    start: async () => {
      port = await freePort()
      server = new EmbeddedPostgres({
        databaseDir: mkdtempSync(path.join(tmpdir(), 'db-copy-pg-')),
        onError: () => {},
        onLog: () => {},
        password: 'p@ssword',
        persistent: false,
        port,
        user: 'postgres',
      })
      await server.initialise()
      await server.start()
    },
    stop: async () => {
      await Promise.allSettled(pools.filter((pool) => !pool.ended).map((pool) => pool.end()))
      await server.stop()
    },
  }
}

export const sqliteDatabases = (): Databases => {
  let directory: string
  return {
    name: 'SQLite',
    adapter: (uri, push) => sqliteAdapter({ client: { url: uri }, push }),
    create: (name) => Promise.resolve(`file:${path.join(directory, `${name}.db`)}`),
    dump: async (uri) => {
      const client = createClient({ url: uri })
      try {
        const parts = (
          await client.execute('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
        ).rows as unknown as Rows
        const contents: unknown[] = []
        for (const { name } of parts.filter(({ type }) => type === 'table')) {
          contents.push((await client.execute(`SELECT * FROM "${name}" ORDER BY 1, 2`)).rows)
        }
        const version = (await client.execute('PRAGMA user_version')).rows
        return JSON.parse(JSON.stringify({ contents, parts, version })) as unknown
      } finally {
        client.close()
      }
    },
    hold: async (uri) => {
      const run = async (text: string) => {
        const client = createClient({ url: uri })
        await client.executeMultiple(text)
        client.close()
      }
      await run(`CREATE TABLE __db_copy (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        INSERT INTO __db_copy VALUES ('lock', '{"at":${Date.now()},"run":"another"}')`)
      return () => run('DROP TABLE __db_copy')
    },
    query: async (uri, text) => {
      const client = createClient({ url: uri })
      try {
        return (await client.execute(text)).rows as unknown as Rows
      } finally {
        client.close()
      }
    },
    start: () => {
      directory = mkdtempSync(path.join(tmpdir(), 'db-copy-sqlite-'))
      return Promise.resolve()
    },
    stop: () => Promise.resolve(),
  }
}

/**
 * The server hosted SQLite runs on, in Docker. Each database is one server, since the
 * free-standing version only has one. Off unless DB_COPY_TEST_LIBSQL is set.
 */
export const hostedSqliteDatabases = (): Databases => {
  const local = sqliteDatabases()
  const containers: string[] = []
  return {
    ...local,
    name: 'hosted SQLite',
    create: async () => {
      const port = await freePort()
      const name = `db-copy-test-${port}`
      execFileSync('docker', [
        ...['run', '-d', '--rm', '--name', name, '-p', `127.0.0.1:${port}:8080`],
        'ghcr.io/tursodatabase/libsql-server:latest',
      ])
      containers.push(name)
      for (let tries = 0; tries < 100; tries++) {
        if (
          await fetch(`http://127.0.0.1:${port}/health`).then(
            ({ ok }) => ok,
            () => false,
          )
        ) {
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      return `http://127.0.0.1:${port}`
    },
    stop: () => {
      if (containers.length) {
        execFileSync('docker', ['rm', '-f', ...containers], { stdio: 'ignore' })
      }
      return Promise.resolve()
    },
  }
}

export const everyKind = (): Databases[] => [
  postgresDatabases(),
  sqliteDatabases(),
  ...(process.env.DB_COPY_TEST_LIBSQL ? [hostedSqliteDatabases()] : []),
]

/**
 * Another address for the same server, the way a tunnel or a pooler gives it one. It counts
 * round trips, the end of each request the server answers, and can hold each answer back to
 * play a server on the other side of the world.
 */
export const proxy = async (
  uri: string,
  { delay = 0 }: { delay?: number } = {},
): Promise<{ roundTrips: () => number; stop: () => void; uri: string }> => {
  const { hostname, port } = new URL(uri)
  let roundTrips = 0
  const server = createServer((socket) => {
    const other = connect(Number(port), hostname)
    socket.pipe(other)
    // Postgres's answers are messages: a type, then their length. "Ready for query" ends each.
    let unread = Buffer.alloc(0)
    other.on('data', (chunk: Buffer) => {
      unread = Buffer.concat([unread, chunk])
      while (unread.length >= 5 && unread.length >= 1 + unread.readInt32BE(1)) {
        roundTrips += unread[0] === 0x5a ? 1 : 0
        unread = unread.subarray(1 + unread.readInt32BE(1))
      }
      if (delay) {
        setTimeout(() => socket.write(chunk), delay)
      } else {
        socket.write(chunk)
      }
    })
    other.on('end', () => setTimeout(() => socket.end(), delay))
    for (const end of [socket, other]) {
      end.on('error', () => {})
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    roundTrips: () => roundTrips,
    stop: () => server.close(),
    uri: uri.replace(`:${port}`, `:${(server.address() as { port: number }).port}`),
  }
}
