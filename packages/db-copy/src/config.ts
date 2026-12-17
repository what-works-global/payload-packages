import { createJiti } from 'jiti'
import { access } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

import type { LooseConfig, LooseRules, Rule } from './types.js'

import { engineFor } from './engines/index.js'
import { DbCopyError } from './errors.js'

const FILES = ['ts', 'mts', 'js', 'mjs'].map((extension) => `db-copy.config.${extension}`)

/** Loads `.env` files the way Next.js does, so they match what the app sees. */
export const loadEnv = (directory: string): void => {
  // CommonJS, with no named exports that every runtime can see.
  const { loadEnvConfig } = createRequire(import.meta.url)(
    '@next/env',
  ) as typeof import('@next/env')
  loadEnvConfig(directory, process.env.NODE_ENV !== 'production', {
    // eslint-disable-next-line no-console
    error: console.error,
    info: () => {},
  })
}

const RULES = new Set(['copy', 'empty', 'keep'])

const assertRules = (where: string, rules: unknown): void => {
  if (typeof rules === 'string' ? !RULES.has(rules) : typeof rules !== 'object' || !rules) {
    throw new DbCopyError(`${where} in the config isn't a rule or a list of them.`)
  }
  for (const [name, rule] of Object.entries(typeof rules === 'object' ? (rules ?? {}) : {})) {
    if (rule !== undefined && !RULES.has(rule as string)) {
      throw new DbCopyError(
        `${where}.${name} is ${JSON.stringify(rule)}. It must be 'copy', 'empty' or 'keep'.`,
      )
    }
  }
}

const assertCollections = (where: string, rules: LooseRules | undefined): void => {
  if (!rules) {
    return
  }
  assertRules(where, rules)
  if (rules.default === 'copy') {
    throw new DbCopyError(
      `${where} can't default to 'copy', because that would also copy anything sensitive that's added later. List the collections to copy.`,
    )
  }
  if ('payload-migrations' in rules) {
    throw new DbCopyError("'payload-migrations' is handled for you and can't have a rule.")
  }
}

export const checkConfig = (config: unknown): LooseConfig => {
  const given = config as LooseConfig
  if (!given || typeof given !== 'object' || !given.collections || !given.targets) {
    throw new DbCopyError('The config needs `from`, `targets` and `collections`.')
  }
  assertCollections('collections', given.collections)
  if (given.globals !== undefined) {
    assertRules('globals', given.globals)
  }
  if (given.tables !== undefined) {
    assertRules('tables', given.tables)
  }
  for (const [name, target] of Object.entries(given.targets)) {
    assertCollections(`targets.${name}.collections`, target.collections)
    if (target.globals !== undefined) {
      assertRules(`targets.${name}.globals`, target.globals)
    }
  }
  return given
}

export const loadConfig = async (directory: string, file?: string): Promise<LooseConfig> => {
  const candidates = file ? [file] : FILES
  for (const candidate of candidates) {
    const location = path.resolve(directory, candidate)
    const exists = await access(location).then(
      () => true,
      () => false,
    )
    if (exists) {
      const jiti = createJiti(import.meta.url, { moduleCache: false })
      return checkConfig(await jiti.import(location, { default: true }))
    }
  }
  throw new DbCopyError(
    file ? `There's no config at ${file}.` : `There's no db-copy.config.ts in ${directory}.`,
  )
}

export type Run = {
  after?: string
  collections: LooseRules
  /** The live site. Nothing may ever write to it, wherever the data comes from. */
  from: string
  globals: LooseRules | Rule | undefined
  /** Where this run reads from: `from`, unless `--from` named another target. */
  source: string
  sourceName?: string
  target: string
  targetName: string
}

const quoted = (names: string[]): string => names.map((name) => `"${name}"`).join(', ')

const mergeRules = (
  usual: LooseRules | Rule | undefined,
  own: LooseRules | Rule | undefined,
): LooseRules | Rule | undefined => {
  if (own === undefined || typeof own === 'string') {
    return own ?? usual
  }
  return {
    ...(typeof usual === 'string' ? { default: usual } : (usual ?? { default: 'copy' })),
    ...own,
  }
}

/** Works out where a run reads from and writes to, from what was typed. */
export const resolveRun = (
  config: LooseConfig,
  { fromTarget, targetName }: { fromTarget?: string; targetName?: string },
): Run => {
  const names = Object.keys(config.targets)
  const find = (name: string) => {
    const target = Object.hasOwn(config.targets, name) ? config.targets[name] : undefined
    if (!target) {
      throw new DbCopyError(
        `There's no target called "${name}". ${names.length ? `The config has ${quoted(names)}.` : 'The config has none.'}`,
      )
    }
    if (!target.to) {
      throw new DbCopyError(
        `"${name}" has no connection string here. Check the variable its \`to\` reads.`,
      )
    }
    return { ...target, to: target.to }
  }

  let name = targetName
  if (!name) {
    const local = names.filter((candidate) => {
      const { to } = config.targets[candidate]
      return to && engineFor(to).hasLocalAddress(to)
    })
    if (local.length !== 1) {
      throw new DbCopyError(
        `Say where to copy to: ${quoted(names)}. Without a name it only uses a database on this computer, and the config has ${local.length || 'none'}.`,
      )
    }
    name = local[0]
  }

  const target = find(name)
  if (!config.from) {
    throw new DbCopyError(
      "`from` is empty. Check the variable it reads. It's needed even with --from, so the live database can be protected.",
    )
  }
  if (fromTarget === name) {
    throw new DbCopyError(`"${name}" can't be copied to itself.`)
  }
  return {
    after: target.after,
    collections: mergeRules(config.collections, target.collections) as LooseRules,
    from: config.from,
    globals: mergeRules(config.globals, target.globals),
    source: fromTarget ? find(fromTarget).to : config.from,
    sourceName: fromTarget,
    target: target.to,
    targetName: name,
  }
}
