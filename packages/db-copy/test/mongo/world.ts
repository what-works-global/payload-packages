import { type Db, MongoClient, ObjectId } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { spawnSync } from 'node:child_process'
import { inject } from 'vitest'

import type { Terminal } from '../../src/terminal.js'
import type { LooseConfig } from '../../src/types.js'

import { resolveRun } from '../../src/config.js'
import { mongo } from '../../src/engines/mongo/index.js'
import { copy, restore, type RunOptions } from '../../src/run.js'

/** The dump tools, from this computer or Docker. The tests that need them are skipped without. */
export const tools = inject('tools') ?? undefined

export const hasDocker = spawnSync('docker', ['version']).status === 0

export type Script = { answers?: string[]; asked: string[]; said: string[] }

/** Stands in for a person. With no answers, nobody is there. */
export const script = (answers?: string[]): { terminal: Terminal } & Script => {
  const asked: string[] = []
  const said: string[] = []
  const remaining = [...(answers ?? [])]
  return {
    asked,
    said,
    terminal: {
      ask: answers
        ? (question) => {
            asked.push(question)
            return Promise.resolve(remaining.shift() ?? '')
          }
        : undefined,
      say: (text) => said.push(text),
    },
  }
}

export const id = () => new ObjectId()

export const startWorld = async () => {
  const server = await MongoMemoryServer.create()
  const client = await new MongoClient(server.getUri()).connect()
  let count = 0

  return {
    client,
    /** A fresh production and a fresh target. */
    databases: () => {
      const number = ++count
      const uri = (name: string) => `${server.getUri()}${name}${number}`
      const db = (name: string) => client.db(`${name}${number}`)
      return {
        name: (name: string) => `${name}${number}`,
        production: db('live'),
        staging: db('staging'),
        uri,
      }
    },
    server,
    stop: async () => {
      await client.close()
      await server.stop()
    },
  }
}

export type World = Awaited<ReturnType<typeof startWorld>>

/** Every record by collection, with ids left out. Skips what this tool keeps for itself. */
export const contents = async (db: Db, { all = false } = {}): Promise<Record<string, unknown>> => {
  const result: Record<string, unknown> = {}
  for (const { name } of await db.listCollections().toArray()) {
    if (all || !name.startsWith('__')) {
      const docs = await db.collection(name).find().sort({ _id: 1 }).toArray()
      result[name] = docs.map(({ _id, ...rest }) => rest)
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)))
}

export const indexes = async (db: Db, name: string): Promise<string[]> =>
  (await db.collection(name).listIndexes().toArray())
    .map((index) => `${index.name}${index.unique ? ' unique' : ''}`)
    .sort()

/** What was typed: `--from`, and `--to` or the name after `restore`. */
export type Typed = { from?: string; to?: string }

const optionsFor = (typed: Typed, options: Partial<RunOptions>): RunOptions => ({
  allowWritableSource: true,
  directory: process.cwd(),
  isNamed: Boolean(typed.to),
  open: (args) => mongo.open(args, tools),
  yes: true,
  ...options,
})

export const runCopy = async (
  config: LooseConfig,
  typed: Typed = {},
  options: Partial<RunOptions> = {},
  person = script(),
) => {
  await copy(config, await resolveRun(config, typed), optionsFor(typed, options), person.terminal)
  return person
}

export const runRestore = async (
  config: LooseConfig,
  typed: Typed,
  options: Partial<RunOptions> = {},
  person = script(),
) => {
  // Like `db-copy restore <name>`: only the target. Tests pass their copy's arguments too.
  const run = await resolveRun(config, { isRestore: true, to: typed.to })
  await restore(config, run, optionsFor(typed, options), person.terminal)
  return person
}

export const elsewhere = { isLocal: () => Promise.resolve(false) }
