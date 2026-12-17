import type { Engine } from '../engine.js'

import { DbCopyError } from '../errors.js'
import { mongo } from './mongo/index.js'
import { postgres } from './postgres/index.js'
import { sqlite } from './sqlite/index.js'

// A function, because each of these also imports from here.
const engines = (): Engine[] => [mongo, postgres, sqlite]

export const findEngine = (uri: string): Engine | undefined =>
  engines().find((engine) => engine.matches(uri))

export const engineFor = (uri: string): Engine => {
  const engine = findEngine(uri)
  if (!engine) {
    // Says nothing about what was given, because it could hold a password.
    throw new DbCopyError(
      "A connection string isn't a MongoDB, Postgres or SQLite address. It should start with mongodb://, postgres://, file: or libsql://.",
    )
  }
  return engine
}

/** A safe name for a database: no username, password or options. */
export const describe = (uri: string): string => engineFor(uri).describe(uri)

/** Removes connection strings and passwords from text that's about to be shown. */
export const redact = (text: string, uris: (string | undefined)[]): string => {
  let result = text
  for (const uri of uris) {
    const engine = uri ? findEngine(uri) : undefined
    if (!uri || !engine) {
      continue
    }
    result = result.replaceAll(uri, engine.describe(uri))
    for (const secret of engine.secrets(uri)) {
      result = result.replaceAll(secret, '***')
    }
  }
  return result
    .replace(/\b([a-z+]+:\/\/)[^\s@/]+@/g, '$1***@')
    .replace(/(authToken=)[^&\s]+/gi, '$1***')
}
