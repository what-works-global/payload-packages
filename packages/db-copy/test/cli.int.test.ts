import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { contents, startWorld, tools, type World } from './mongo/world.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('the command', () => {
  let world: World
  let site: string
  let databases: ReturnType<World['databases']>
  beforeAll(async () => {
    world = await startWorld()
    databases = world.databases()
    await databases.production.collection('pages').insertOne({ title: 'live' })
    await databases.production.collection('users').insertOne({ email: 'a@client.test' })
    site = mkdtempSync(path.join(tmpdir(), 'db-copy-site-'))
    const image = process.env.DB_COPY_TEST_IMAGE
    writeFileSync(
      path.join(site, 'db-copy.config.ts'),
      `import { defineConfig } from ${JSON.stringify(path.join(root, 'src/index.ts'))}
type Config = { collections: { pages: object; users: object }; globals: object }
export default defineConfig<Config>({
  from: process.env.LIVE_URI,
  targets: { mine: { to: process.env.MY_URI, after: 'node -e "console.log(process.env.LIVE_URI)"' } },
  collections: { pages: 'copy', users: 'empty' },
  ${image ? `dockerImage: ${JSON.stringify(image)},` : ''}
})
`,
    )
    writeFileSync(
      path.join(site, '.env.local'),
      `LIVE_URI=${databases.uri('live')}\nMY_URI=${databases.uri('laptop')}\n`,
    )
  })
  afterAll(() => world?.stop())

  const run = (...args: string[]) => {
    const { status, stderr, stdout } = spawnSync(
      path.join(root, 'node_modules/.bin/jiti'),
      [path.join(root, 'src/cli.ts'), ...args],
      // Next.js skips `.env.local` while testing.
      {
        cwd: site,
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: undefined } as never,
        input: '',
      },
    )
    return { output: `${stdout}${stderr}`, status }
  }

  it('explains itself', () => {
    expect(run('--help')).toMatchObject({
      output: expect.stringContaining('db-copy restore'),
      status: 0,
    })
    expect(run('production')).toEqual({
      output: `There's no target called "production". The config has "mine".\n`,
      status: 1,
    })
    expect(run('--nope').output).toContain("Unknown option '--nope'")
    expect(run('restore').output).toContain('Say which target')
    expect(run().output).toContain('add --allow-writable-source')
  })

  it.skipIf(!tools)('copies, using the config and env files in the folder', async () => {
    const asked = run('--allow-writable-source')
    expect(asked).toMatchObject({ output: expect.stringContaining('Add --yes'), status: 1 })
    const { output, status } = run('--allow-writable-source', '--yes')
    expect(output).toContain(`now has a copy`)
    expect(output.trim().split('\n').at(-1)).toBe(databases.uri('laptop'))
    expect(status).toBe(0)
    const laptop = await contents(world.client.db(databases.name('laptop')))
    expect(laptop).toEqual({ pages: [{ title: 'live' }], users: [] })
  })
})
