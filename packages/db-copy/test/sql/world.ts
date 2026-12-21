import type { Payload } from 'payload'

import type { LooseConfig } from '../../src/types.js'
import type { Databases } from './databases.js'

import { resolveRun } from '../../src/config.js'
import { engineFor } from '../../src/engines/index.js'
import { copy, restore, type RunOptions } from '../../src/run.js'
import { script } from '../mongo/world.js'
import { startPayload } from '../shared/payload.js'

// So Payload builds its tables again for each new database, instead of once per process.
process.env.PAYLOAD_FORCE_DRIZZLE_PUSH = 'true'

const text = (value: string) => ({ en: value, fr: `${value} (fr)` })

/** Fills a site through Payload, so the records look the way Payload leaves them. */
export const seed = async (payload: Payload, label: string) => {
  const create = async (collection: string, data: object, more: object = {}): Promise<any> =>
    payload.create({ collection, data, ...more } as never)
  const role = await create('roles', { name: `${label} admin`, permissions: ['read', 'write'] })
  const user = await create('users', {
    email: `${label}@example.test`,
    password: 'test-password',
    roles: [role.id],
  })
  await create('twoFactors', { secret: `${label} secret`, user: user.id })
  const image = await create('media', { alt: label, createdBy: user.id, filename: `${label}.png` })
  const home = await create('pages', {
    slug: `${label}-home`,
    _status: 'published',
    audience: ['public', 'staff'],
    createdBy: user.id,
    extra: { nested: ["it's", '"quoted"', null, 1.5] },
    kind: 'landing',
    layout: [{ blockType: 'hero', heading: `${label} hero`, image: image.id }],
    links: [{ children: [{ url: '/a' }, { url: '/b' }], label: 'One' }, { label: 'Two' }],
    published: '2026-01-02T03:04:05.678Z',
    scores: [1, 2.5],
    tags: ['x', 'tab\tand\nline\\n'],
    title: `${label} home`,
  })
  await payload.update({
    id: home.id,
    collection: 'pages',
    data: { title: `${label} accueil` },
    locale: 'fr',
  } as never)
  const about = await create('pages', {
    slug: `${label}-about`,
    _status: 'published',
    parent: home.id,
    related: [
      { relationTo: 'pages', value: home.id },
      { relationTo: 'users', value: user.id },
    ],
    title: `${label} about`,
  })
  await create('activity-log', { ip: '203.0.113.1' })
  const save = async (slug: string, data: object) => payload.updateGlobal({ slug, data } as never)
  await save('header', { _status: 'published', items: [{ label }], logo: image.id })
  await save('header', { _status: 'published', items: [{ label }, { label: 'more' }] })
  await save('analytics', { tag: label })
  return { about, home, image, role, user }
}

/** What a site holds, as Payload reads it. Ids that are made up as it goes are left out. */
export const read = async (payload: Payload) => {
  const list = async (collection: string): Promise<any[]> =>
    (
      await payload.find({
        collection,
        depth: 0,
        limit: 0,
        locale: 'all',
        showHiddenFields: true,
        sort: 'id',
      } as never)
    ).docs as any[]
  const versions = async (collection: string): Promise<any[]> =>
    (
      await payload.findVersions({
        collection,
        depth: 0,
        limit: 0,
        locale: 'all',
        sort: 'id',
      } as never)
    ).docs as any[]
  const global = async (slug: string): Promise<any> => {
    const value: any = await payload.findGlobal({ slug, depth: 0, locale: 'all' } as never)
    return value
  }
  return {
    activityLog: await list('activity-log'),
    analytics: await global('analytics'),
    header: await global('header'),
    headerVersions: (
      await payload.findGlobalVersions({ slug: 'header', depth: 0, limit: 0 } as never)
    ).docs as any[],
    media: await list('media'),
    pages: await list('pages'),
    pageVersions: await versions('pages'),
    roles: await list('roles'),
    twoFactors: await list('twoFactors'),
    users: await list('users'),
  }
}

export const startWorld = async (databases: Databases) => {
  await databases.start()
  let count = 0
  return {
    databases,
    /** A site's database. With a label, it's filled. */
    site: async (label?: string, use?: Parameters<typeof startPayload>[1]) => {
      const uri = await databases.create(`${label ?? 'empty'}${++count}`)
      if (!label) {
        return { read: (push?: boolean) => openAndRead(databases, uri, use, push), uri }
      }
      const payload = await startPayload(databases.adapter(uri), use)
      const records = await seed(payload, label)
      const contents = await read(payload)
      await payload.destroy()
      return {
        contents,
        read: (push?: boolean) => openAndRead(databases, uri, use, push),
        records,
        uri,
      }
    },
    stop: databases.stop,
  }
}

/** Starts Payload on a database, which also makes it check its tables, and reads it all. */
const openAndRead = async (
  databases: Databases,
  uri: string,
  use?: Parameters<typeof startPayload>[1],
  push?: boolean,
) => {
  const payload = await startPayload(databases.adapter(uri, push), use)
  try {
    return await read(payload)
  } finally {
    await payload.destroy()
  }
}

export type World = Awaited<ReturnType<typeof startWorld>>

/** What was typed: `--from`, and `--to` or the name after `restore`. */
type Typed = { from?: string; to?: string }

const optionsFor = (options: Partial<RunOptions>): RunOptions => ({
  allowWritableSource: true,
  directory: process.cwd(),
  isNamed: true,
  yes: true,
  ...options,
})

export const runCopy = async (
  config: LooseConfig,
  typed: Typed = { from: 'live', to: 'local' },
  options: Partial<RunOptions> = {},
  person = script(),
) => {
  await copy(config, await resolveRun(config, typed), optionsFor(options), person.terminal)
  return person
}

export const runRestore = async (
  config: LooseConfig,
  typed: Typed = { to: 'local' },
  options: Partial<RunOptions> = {},
  person = script(),
) => {
  // Like `db-copy restore <name>`: only the target. Tests pass their copy's arguments too.
  const run = await resolveRun(config, { isRestore: true, to: typed.to })
  await restore(config, run, optionsFor(options), person.terminal)
  return person
}

export const elsewhere = { isLocal: () => Promise.resolve(false) }

export const databaseName = (uri: string): string => engineFor(uri).databaseName(uri)

/** How a database's tables are defined, without what this tool keeps beside them. */
export const shapeOf = async (databases: Databases, uri: string) => {
  const { contents, version, ...parts } = (await databases.dump(uri)) as Record<string, any[]>
  return Object.entries(parts).map(([name, rows]) => [
    name,
    rows
      .map(({ oid, ...row }) => JSON.stringify(row))
      .filter((row) => !/__db_copy|__old_/.test(row)),
  ])
}
