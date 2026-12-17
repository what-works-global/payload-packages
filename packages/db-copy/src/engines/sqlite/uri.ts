import fs from 'node:fs'
import path from 'node:path'

import { DbCopyError } from '../../errors.js'

export const matches = (uri: string): boolean =>
  /^(?:file:|(?:libsql|https?|wss?):\/\/)/i.test(uri.trim())

/**
 * Text that can only be one of these databases' addresses. A web address can be too, but
 * most aren't.
 */
export const isAddress = (text: string): boolean => /^(?:file:|libsql:\/\/)/i.test(text.trim())

export const hostsOf = (uri: string): string[] => (isFile(uri) ? [] : [parse(uri).hostname])

export const isFile = (uri: string): boolean => /^file:/i.test(uri.trim())

/** The path of a database that's a file. Relative ones start from the current folder. */
export const pathOf = (uri: string): string =>
  path.resolve(
    decodeURIComponent(
      uri
        .trim()
        .replace(/^file:(?:\/\/(?:localhost)?(?=\/))?/i, '')
        .replace(/[?#].*$/, ''),
    ),
  )

const parse = (uri: string): URL => {
  try {
    return new URL(uri.trim())
  } catch {
    // The original message can contain the token.
    throw new DbCopyError("A connection string isn't a valid SQLite address.")
  }
}

/** A file's name, or the first part of a hosted database's address. */
export const databaseName = (uri: string): string =>
  isFile(uri) ? path.basename(pathOf(uri)) : parse(uri).hostname.split('.')[0]

export const describe = (uri: string): string => (isFile(uri) ? pathOf(uri) : parse(uri).host)

export const hasLocalAddress = (uri: string): boolean =>
  isFile(uri) || /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/.test(parse(uri).hostname)

export const tokenIn = (uri: string): string | undefined =>
  isFile(uri) ? undefined : (parse(uri).searchParams.get('authToken') ?? undefined)

export const secretsIn = (uri: string): string[] => {
  const token = tokenIn(uri)
  return token ? [token] : []
}

const realPath = (uri: string): string => {
  const location = pathOf(uri)
  try {
    return fs.realpathSync(location)
  } catch {
    return location
  }
}

export const pointsAtSame = (uri: string, other: string): boolean => {
  if (isFile(uri) || isFile(other)) {
    return isFile(uri) && isFile(other) && realPath(uri) === realPath(other)
  }
  try {
    const place = (address: string) => {
      const { hostname, port } = parse(address)
      return `${hostname === 'localhost' ? '127.0.0.1' : hostname}:${port}`.toLowerCase()
    }
    return place(uri) === place(other)
  } catch {
    return false
  }
}

/** Whether two files are one, even through a link with another name. */
export const isSameFile = (uri: string, other: string): boolean => {
  try {
    const [one, two] = [uri, other].map((address) => fs.statSync(pathOf(address)))
    return one.dev === two.dev && one.ino === two.ino
  } catch {
    return false
  }
}

/**
 * What a hosted database's token allows, read from the token itself. Empty means it can
 * only read. The server decides, so this is only as good as the token is honest.
 */
export const writePrivileges = (uri: string): string[] => {
  if (isFile(uri)) {
    return []
  }
  const token = tokenIn(uri)
  if (!token) {
    return ['anything, because it has no token']
  }
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as {
      a?: string
      p?: Record<string, unknown>
    }
    const isLimited =
      (claims.a === 'ro' || (claims.a === undefined && claims.p)) &&
      Object.keys(claims.p ?? {}).every((name) => name === 'ro' || name === 'roa')
    return isLimited ? [] : ['anything, because its token isn’t read-only']
  } catch {
    return ['unknown, because its token can’t be read']
  }
}
