import { createClient } from '@libsql/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { openFileToRead } from '../../src/engines/sqlite/index.js'
import { lock } from '../../src/engines/sqlite/swap.js'
import { script } from '../mongo/world.js'
import { sqliteDatabases } from './databases.js'
import { runCopy, startWorld, type World } from './world.js'

const databases = sqliteDatabases()

describe('SQLite on its own', () => {
  let world: World
  beforeAll(async () => {
    world = await startWorld(databases)
  })
  afterAll(() => world?.stop())

  it('can’t write through the connection it reads with', async () => {
    const live = await world.site('live')
    const client = createClient({ url: live.uri })
    const reader = await openFileToRead(client)
    await expect(reader.execute('DELETE FROM pages')).rejects.toThrow(/readonly/)
    reader.close()
    client.close()
  })

  it('copies values exactly', async () => {
    const live = await world.site('live')
    const laptop = await world.site()
    await databases.query(
      live.uri,
      `CREATE TABLE odd (id integer PRIMARY KEY, big integer, real_one real, code blob, words text, twice integer GENERATED ALWAYS AS (big * 2) STORED)`,
    )
    await databases.query(
      live.uri,
      `INSERT INTO odd (id, big, real_one, code, words) VALUES (1, 4611686018427387903, 1.0, x'00ff10', 'it''s "odd"'), (2, NULL, 0.1, x'', ''), (3, -1, NULL, NULL, NULL)`,
    )
    await runCopy({
      collections: { default: 'copy' },
      from: live.uri,
      tables: { odd: 'copy' },
      targets: { local: { to: laptop.uri } },
    })
    const look = `SELECT id, CAST(big AS text) AS big, typeof(real_one) AS kind, real_one, hex(code) AS code, code IS NULL AS none, words, CAST(twice AS text) AS twice FROM odd ORDER BY id`
    expect(await databases.query(laptop.uri, look)).toEqual(await databases.query(live.uri, look))
  })

  it('has one winner when two copies start together, and gives way if it lost its turn', async () => {
    const laptop = await world.site('laptop')
    const clients = [createClient({ url: laptop.uri }), createClient({ url: laptop.uri })]
    const results = await Promise.allSettled(clients.map((client) => lock(client)))
    const won = results.filter((result) => result.status === 'fulfilled')
    const lost = results.filter((result) => result.status === 'rejected')
    expect(won).toHaveLength(1)
    expect(String(lost[0].reason)).toMatch(/Another copy into this database is running/)
    await won[0].value.release()

    const live = await world.site('live')
    const before = (await laptop.read()).pages
    const person = script()
    const { say } = person.terminal
    let taken: Promise<unknown> | undefined
    person.terminal.say = (text) => {
      say(text)
      if (/rows$/.test(text)) {
        // As if this computer had been asleep, and someone else had taken over.
        taken = databases.query(
          laptop.uri,
          `UPDATE __db_copy SET data = '{"at":1,"run":"someone else"}' WHERE id = 'lock'`,
        )
      }
    }
    await expect(
      runCopy(
        {
          collections: { default: 'copy' },
          from: live.uri,
          targets: { local: { to: laptop.uri } },
        },
        undefined,
        { confirm: laptop.uri.split('/').at(-1) },
        person,
      ),
    ).rejects.toThrow(/another one has taken over/)
    await taken
    clients.forEach((client) => client.close())
    // What was loaded could be the other run's by now, so it's left for that one to deal with.
    expect(
      await databases.query(laptop.uri, `SELECT 1 FROM sqlite_master WHERE name = '__new_pages'`),
    ).toHaveLength(1)
    expect((await laptop.read(false)).pages).toEqual(before)
    // The note is old, so the next one takes over in turn, and tidies up.
    await runCopy(
      { collections: { default: 'copy' }, from: live.uri, targets: { local: { to: laptop.uri } } },
      undefined,
      { confirm: laptop.uri.split('/').at(-1) },
    )
    expect((await laptop.read()).pages).toEqual(live.contents!.pages)
  })

  it('leaves nothing behind when the swap itself fails', async () => {
    const live = await world.site('live')
    const laptop = await world.site('laptop')
    const before = await databases.dump(laptop.uri)
    const person = script()
    const { say } = person.terminal
    let broken: Promise<unknown> | undefined
    person.terminal.say = (text) => {
      say(text)
      if (text.startsWith('Loading')) {
        // Takes away something the plan counted on.
        broken = databases.query(laptop.uri, 'ALTER TABLE activity_log RENAME TO moved_away')
      }
    }
    await expect(
      runCopy(
        {
          collections: { default: 'copy' },
          from: live.uri,
          targets: { local: { to: laptop.uri } },
        },
        undefined,
        { confirm: laptop.uri.split('/').at(-1) },
        person,
      ),
    ).rejects.toThrow(/activity_log/)
    await broken
    await databases.query(laptop.uri, 'ALTER TABLE moved_away RENAME TO activity_log')
    const without = (dump: any) => dump.parts.map(({ name }: { name: string }) => name)
    expect(without(await databases.dump(laptop.uri))).toEqual(without(before))
  })
})
