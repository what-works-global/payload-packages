import type { Payload } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { LooseConfig } from '../../src/types.js'

import { startPayload } from '../shared/payload.js'
import { everyKind } from './databases.js'
import { shapeOf } from './world.js'
import { elsewhere, runCopy, runRestore, startWorld, type World } from './world.js'

// By a path TypeScript can't follow, since it's another package's source.
const sharedUploads = '../../../shared-uploads/src/state.js'
const { hasCopyMark } = (await import(sharedUploads)) as {
  hasCopyMark: (payload: Payload) => Promise<boolean>
}

const collections: LooseConfig['collections'] = {
  'activity-log': 'empty',
  media: 'copy',
  pages: 'copy',
  roles: 'copy',
  twoFactors: 'empty',
  users: 'empty',
}

describe.each(everyKind())('copying $name', (databases) => {
  let world: World
  beforeAll(async () => {
    world = await startWorld(databases)
  })
  afterAll(() => world?.stop())

  it('fills an empty database, following the rules', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    const { said } = await runCopy({
      collections,
      databases: { live: { read: live.uri }, local: { write: laptop.uri } },
    })
    const now = await laptop.read()
    const was = live.contents!

    // Everything that isn't a link to a user is exactly the same.
    const withoutUsers = (pages: any[]) =>
      pages.map(({ createdBy, related, ...page }) => ({
        ...page,
        related: (related ?? []).filter((link: any) => link.relationTo !== 'users'),
      }))
    expect(withoutUsers(now.pages)).toEqual(withoutUsers(was.pages))
    expect(now.pages.every(({ createdBy }) => createdBy === null)).toBe(true)
    expect(now.media).toEqual(was.media.map((item) => ({ ...item, createdBy: null })))
    expect(now.roles).toEqual(was.roles)
    expect(now.header).toEqual(was.header)
    expect(now.analytics).toEqual(was.analytics)
    expect([now.users, now.twoFactors, now.activityLog]).toEqual([[], [], []])

    const latest = was.pageVersions.filter(({ latest }) => latest)
    expect(latest.length).toBeLessThan(was.pageVersions.length)
    expect(now.pageVersions.map(({ id }) => id)).toEqual(latest.map(({ id }) => id))
    expect(now.pageVersions[0].version.links).toEqual(latest[0].version.links)
    expect(now.headerVersions).toHaveLength(1)

    expect(said.join('\n')).toContain('pages to users')
    expect(await live.read()).toEqual(was)
  })

  it('refreshes staging, keeping its own records, and can undo it', async () => {
    const live = await world.site('live')
    const staging = await world.site('staging')
    const config: LooseConfig = {
      collections,
      databases: {
        live: { read: live.uri },
        staging: {
          collections: { roles: 'keep', twoFactors: 'keep', users: 'keep' },
          globals: { analytics: 'keep' },
          write: staging.uri,
        },
      },
    }
    const typed = { from: 'live', to: 'staging' }
    const confirm = 'staging'
    const before = await shapeOf(databases, staging.uri)
    const { said } = await runCopy(config, typed, { ...elsewhere, confirm })
    // Every link, index, rule and list of options is back where it was.
    expect(await shapeOf(databases, staging.uri)).toEqual(before)
    // Its tables are looked after by migrations, the way a deployed site's are.
    const now = await staging.read(false)
    const own = staging.contents!
    expect(now.users).toEqual(own.users)
    expect(now.roles).toEqual(own.roles)
    expect(now.twoFactors).toEqual(own.twoFactors)
    expect(now.analytics).toEqual(own.analytics)
    expect(now.activityLog).toEqual([])
    expect(now.pages.map(({ slug }) => slug)).toEqual(['live-home', 'live-about'])
    expect(now.header).toEqual(live.contents!.header)
    expect(said.join('\n')).toContain('To undo it: db-copy restore staging')

    await runRestore(config, typed, { ...elsewhere, confirm })
    expect(await staging.read(false)).toEqual(own)
    await expect(runRestore(config, typed, { ...elsewhere, confirm })).rejects.toThrow(
      /no copy to undo/,
    )
  })

  it('leaves the mark that shared-uploads looks for, for any login', async () => {
    const live = await world.site('live')
    const staging = await world.site('staging')
    const config: LooseConfig = {
      collections: { default: 'copy' },
      databases: { live: { read: live.uri }, staging: { write: staging.uri } },
    }
    const typed = { from: 'live', to: 'staging' }
    const options = { ...elsewhere, confirm: 'staging' }
    let uri = staging.uri
    if (databases.name === 'Postgres') {
      await databases.query(staging.uri, `CREATE ROLE app_only LOGIN PASSWORD 'x'`)
      uri = staging.uri.replace(/\/\/[^@]+@/, '//app_only:x@')
    }
    const isMarked = async () => {
      const payload = await startPayload(databases.adapter(uri, false))
      try {
        return await hasCopyMark(payload)
      } finally {
        await payload.destroy()
      }
    }
    expect(await isMarked()).toBe(false)
    await runCopy(config, typed, options)
    expect(await isMarked()).toBe(true)
    await runRestore(config, typed, options)
    expect(await isMarked()).toBe(false)
  })
})
