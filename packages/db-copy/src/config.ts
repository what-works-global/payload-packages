import { createJiti } from 'jiti'
import { access } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

import type { Login, LooseConfig, LooseDatabase, LooseRules, Rule, Uri } from './types.js'

import { engineFor, findEngine, redact } from './engines/index.js'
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

const assertLogin = (where: string, login: unknown): void => {
  const uri = login && typeof login === 'object' ? (login as { uri?: unknown }).uri : login
  if (login && typeof login === 'object' && !('uri' in login)) {
    throw new DbCopyError(`${where} is an object without \`uri\`. Use { uri, hint }.`)
  }
  const hint = login && typeof login === 'object' ? (login as { hint?: unknown }).hint : undefined
  if (hint !== undefined && typeof hint !== 'string') {
    throw new DbCopyError(`${where}.hint must be text.`)
  }
  if (uri !== undefined && typeof uri !== 'string' && typeof uri !== 'function') {
    throw new DbCopyError(
      `${where} must be a connection string, a function that returns one, or { uri, hint }.`,
    )
  }
}

const assertAddress = (name: string, address: unknown): void => {
  const engine = typeof address === 'string' ? findEngine(address) : undefined
  if (!engine) {
    throw new DbCopyError(
      `The \`address\` of "${name}" isn't a MongoDB, Postgres or SQLite address, such as mongodb+srv://cluster0.example.mongodb.net/staging.`,
    )
  }
  let isUsable = false
  try {
    if (engine.secrets(address as string).length) {
      throw new DbCopyError(
        `The \`address\` of "${name}" has a password or token in it. Leave that out: the address only says where the database is.`,
      )
    }
    isUsable = engine.matchesPin(address as string, address as string)
  } catch (error) {
    throw error instanceof DbCopyError && error.message.includes(`"${name}"`)
      ? error
      : new DbCopyError(`The \`address\` of "${name}": ${(error as Error).message}`)
  }
  if (!isUsable) {
    throw new DbCopyError(
      `The \`address\` of "${name}" doesn't say exactly which database it is. A shared server, such as Supabase's pooler, needs the project in it: postgres://postgres.<project>@….pooler.supabase.com/postgres`,
    )
  }
}

export const checkConfig = (config: unknown): LooseConfig => {
  const given = config as { from?: unknown; targets?: unknown } & LooseConfig
  if (given && typeof given === 'object' && ('from' in given || 'targets' in given)) {
    throw new DbCopyError(
      'The config has 0.1\'s `from` and `targets`. They\'re now one `databases` list, each with a `read` or `write` login. See "Upgrading from 0.1" in the README.',
    )
  }
  if (
    !given ||
    typeof given !== 'object' ||
    !given.collections ||
    !given.databases ||
    typeof given.databases !== 'object'
  ) {
    throw new DbCopyError('The config needs `databases` and `collections`.')
  }
  if (!Object.keys(given.databases).length) {
    throw new DbCopyError('`databases` is empty.')
  }
  assertCollections('collections', given.collections)
  if (given.globals !== undefined) {
    assertRules('globals', given.globals)
  }
  if (given.tables !== undefined) {
    assertRules('tables', given.tables)
  }
  for (const [name, database] of Object.entries(given.databases)) {
    const where = `databases.${name}`
    if (!database || typeof database !== 'object') {
      throw new DbCopyError(`${where} isn't a database.`)
    }
    const canRead = Object.hasOwn(database, 'read')
    const canWrite = Object.hasOwn(database, 'write')
    if (!canRead && !canWrite) {
      throw new DbCopyError(`${where} needs a \`read\` login, a \`write\` login, or both.`)
    }
    if (canRead) {
      assertLogin(`${where}.read`, database.read)
    }
    if (canWrite) {
      assertLogin(`${where}.write`, database.write)
    }
    if (database.address !== undefined) {
      assertAddress(name, database.address)
    }
    assertCollections(`${where}.collections`, database.collections)
    if (database.globals !== undefined) {
      assertRules(`${where}.globals`, database.globals)
    }
    if (database.tables !== undefined) {
      assertRules(`${where}.tables`, database.tables)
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
  globals: LooseRules | Rule | undefined
  /** Every address the config gives, so the `after` command can't reach one by accident. */
  pinned: string[]
  /** Where the data comes from. A restore has none. */
  source?: string
  /** Where the source's login came from, as the config says. */
  sourceHint?: string
  sourceName?: string
  tables: Record<string, Rule> | undefined
  target: string
  /** Where the target's login came from, as the config says. */
  targetHint?: string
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

const loginOf = (login: Login | undefined): { hint?: string; uri: Uri } =>
  login && typeof login === 'object' ? login : { uri: login }

/** A login that's already a connection string, without calling anything. */
const plainUri = (login: Login | undefined): string | undefined => {
  const { uri } = loginOf(login)
  return typeof uri === 'string' && uri.trim() ? uri.trim() : undefined
}

/** Databases that can be written to and are on this computer, going by their address alone. */
export const localTargets = (config: LooseConfig): string[] =>
  Object.entries(config.databases)
    .filter(([, database]) => {
      const uri = Object.hasOwn(database, 'write') ? plainUri(database.write) : undefined
      try {
        return uri !== undefined && Boolean(findEngine(uri)?.hasLocalAddress(uri))
      } catch {
        // A login it can't read isn't the default. Picking it says what's wrong.
        return false
      }
    })
    .map(([name]) => name)

const safely = (uri: string): string => {
  try {
    return engineFor(uri).describe(uri)
  } catch {
    return "an address that isn't MongoDB, Postgres or SQLite"
  }
}

/** What the config holds, without fetching any login. */
export const describeDatabases = (config: LooseConfig): string => {
  const local = localTargets(config)
  const entries = Object.entries(config.databases)
  const width = Math.max(...entries.map(([name]) => name.length))
  const lines = ['The databases in the config:', '']
  for (const [name, database] of entries) {
    const roles = (['read', 'write'] as const).filter((role) => Object.hasOwn(database, role))
    const at = database.address ?? plainUri(database.write) ?? plainUri(database.read) ?? undefined
    const where = at ? safely(at) : 'wherever its login says'
    const isDefault = local.length === 1 && local[0] === name
    lines.push(
      `  ${name.padEnd(width)}  ${roles.join(', ').padEnd(11)}  ${where}${isDefault ? '  (the default target)' : ''}`,
    )
    for (const role of roles) {
      const { hint } = loginOf(database[role])
      if (hint) {
        lines.push(`  ${''.padEnd(width)}  ${''.padEnd(11)}  ${role}: ${hint}`)
      }
    }
  }
  lines.push('', 'Copy with: db-copy --from <name> [--to <name>]')
  return lines.join('\n')
}

/** Calls a login's function, if it is one. Only ever for a database a run has picked. */
const fetchLogin = async (
  name: string,
  login: Login | undefined,
  role: 'read' | 'write',
): Promise<{ hint?: string; uri: string }> => {
  const { hint, uri } = loginOf(login)
  const from = hint ? ` It comes from ${hint}.` : ' Check the variable it reads.'
  let value: string | undefined
  try {
    value = typeof uri === 'function' ? await uri() : uri
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new DbCopyError(
      `Couldn't get the login to ${role} "${name}": ${redact(message, [])}${hint ? ` (${hint})` : ''}`,
    )
  }
  if (value !== undefined && typeof value !== 'string') {
    throw new DbCopyError(`The \`${role}\` login of "${name}" gave something that isn't text.`)
  }
  const trimmed = value?.trim()
  if (!trimmed) {
    throw new DbCopyError(`"${name}" has no login to ${role} it here.${from}`)
  }
  try {
    engineFor(trimmed).describe(trimmed)
  } catch (error) {
    throw new DbCopyError(`The login to ${role} "${name}": ${(error as Error).message}`)
  }
  return { hint, uri: trimmed }
}

/**
 * Checks a login against where the config says its database is. Anything that doesn't match
 * is refused, whatever form the address takes, so a mistake fails before connecting.
 */
const assertPinned = (
  name: string,
  database: LooseDatabase,
  uri: string,
  { isTarget }: { isTarget: boolean },
): void => {
  const engine = engineFor(uri)
  if (database.address === undefined) {
    if (isTarget && !engine.hasLocalAddress(uri)) {
      throw new DbCopyError(
        `"${name}" isn't on this computer (${engine.describe(uri)}), so it needs an \`address\` in the config: where its logins must point, without a password. Nothing was changed.`,
      )
    }
    return
  }
  const pinned = findEngine(database.address)
  if (pinned !== engine || !engine.matchesPin(uri, database.address)) {
    throw new DbCopyError(
      `The login for "${name}" points at ${engine.describe(uri)}, but its \`address\` is ${pinned ? pinned.describe(database.address) : 'something else'}. Nothing was changed.`,
    )
  }
}

/** Works out where a run reads from and writes to, from what was typed. */
export const resolveRun = async (
  config: LooseConfig,
  { from, isRestore = false, to }: { from?: string; isRestore?: boolean; to?: string },
): Promise<Run> => {
  const names = Object.keys(config.databases)
  const find = (name: string, role: 'read' | 'write'): LooseDatabase => {
    const database = Object.hasOwn(config.databases, name) ? config.databases[name] : undefined
    if (!database) {
      throw new DbCopyError(
        `There's no database called "${name}". The config has ${quoted(names)}.`,
      )
    }
    if (!Object.hasOwn(database, role)) {
      throw new DbCopyError(
        role === 'read'
          ? `"${name}" can't be copied from: it has no \`read\` login.`
          : `Nothing can be copied into "${name}": it has no \`write\` login.`,
      )
    }
    return database
  }
  if (isRestore && from !== undefined) {
    throw new DbCopyError('Undoing a copy needs no source. Leave out --from.')
  }
  if (!isRestore && !from) {
    const readable = names.filter((name) => Object.hasOwn(config.databases[name], 'read'))
    throw new DbCopyError(
      `Say where to copy from: --from <name>. ${readable.length ? `The config can copy from ${quoted(readable)}.` : 'Nothing in the config has a `read` login.'}`,
    )
  }

  let targetName = to
  if (!targetName) {
    const local = localTargets(config)
    if (local.length !== 1) {
      throw new DbCopyError(
        `Say where to copy to: --to <name>. Without it only a database on this computer will do, and the config has ${local.length ? quoted(local) : 'none'}.`,
      )
    }
    targetName = local[0]
  }
  if (from === targetName) {
    throw new DbCopyError(`"${targetName}" can't be copied into itself.`)
  }

  // The target first: if it's wrong, no other login is fetched.
  const targetDatabase = find(targetName, 'write')
  const sourceDatabase = from ? find(from, 'read') : undefined
  const target = await fetchLogin(targetName, targetDatabase.write, 'write')
  assertPinned(targetName, targetDatabase, target.uri, { isTarget: true })
  let source: { hint?: string; uri: string } | undefined
  if (from && sourceDatabase) {
    source = await fetchLogin(from, sourceDatabase.read, 'read')
    assertPinned(from, sourceDatabase, source.uri, { isTarget: false })
  }

  const tables =
    config.tables || targetDatabase.tables
      ? { ...config.tables, ...targetDatabase.tables }
      : undefined
  return {
    after: targetDatabase.after,
    collections: mergeRules(config.collections, targetDatabase.collections) as LooseRules,
    globals: mergeRules(config.globals, targetDatabase.globals),
    // Other databases: the target's own server is where `after` is meant to go.
    pinned: Object.entries(config.databases)
      .filter(([name]) => name !== targetName)
      .map(([, { address }]) => address)
      .filter((address): address is string => typeof address === 'string'),
    source: source?.uri,
    sourceHint: source?.hint,
    sourceName: from,
    tables,
    target: target.uri,
    targetHint: target.hint,
    targetName,
  }
}
