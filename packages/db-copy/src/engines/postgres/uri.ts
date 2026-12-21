import { DbCopyError } from '../../errors.js'

type Parts = {
  database: string
  host: string
  /** Startup options, where a Supabase pooler can also be told the project. */
  options: string
  password: string
  port: string
  user: string
}

/** Reads an address the way the driver does, where an option can override the rest. */
const parse = (uri: string): Parts => {
  try {
    const { hostname, password, pathname, port, searchParams, username } = new URL(uri.trim())
    const given = (name: string, otherwise: string) => searchParams.get(name) || otherwise
    const user = given('user', decodeURIComponent(username))
    const host = given('host', decodeURIComponent(hostname)).toLowerCase()
    const database = decodeURIComponent(pathname.slice(1))
    if (host && !database) {
      throw new DbCopyError(
        "A Postgres connection string doesn't say which database it's for. Add its name to the end: postgres://…/name",
      )
    }
    if (host) {
      return {
        database,
        host,
        options: given('options', ''),
        password: given('password', decodeURIComponent(password)),
        port: given('port', port || '5432'),
        user,
      }
    }
  } catch (error) {
    if (error instanceof DbCopyError) {
      throw error
    }
    // The original message can contain the connection string.
  }
  throw new DbCopyError("A connection string isn't a valid Postgres address.")
}

/**
 * The address with nothing left out, so the driver doesn't fill it in from the environment
 * and connect to something other than what was shown.
 */
export const complete = (uri: string): string => {
  const { port } = parse(uri)
  const url = new URL(uri.trim())
  if (!url.port && !url.searchParams.get('port')) {
    url.port = port
  }
  return url.toString()
}

/** What the driver and Postgres's own tools read when an address leaves something out. */
export const VARIABLES = [
  ...['PGDATABASE', 'PGHOST', 'PGHOSTADDR', 'PGPASSFILE', 'PGPASSWORD', 'PGPORT'],
  ...['PGSERVICE', 'PGSERVICEFILE', 'PGUSER'],
]

export const hostsOf = (uri: string): string[] => [parse(uri).host]

export const matches = (uri: string): boolean => /^postgres(?:ql)?:\/\//i.test(uri.trim())

export const databaseName = (uri: string): string => parse(uri).database

export const describe = (uri: string): string => {
  const { database, host, port } = parse(uri)
  // A pooler is shared by every project in its region, so its name alone doesn't say which.
  const project = /\.pooler\.supabase\.(?:co|com|net)$/.test(host) ? projectOf(uri) : undefined
  return `${host}${port === '5432' ? '' : `:${port}`}/${database}${project ? ` (project ${project})` : ''}`
}

/** A path is a socket, which only this computer has. */
export const hasLocalAddress = (uri: string): boolean =>
  /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0|host\.docker\.internal|\/.*)$/.test(
    parse(uri).host,
  )

export const secretsIn = (uri: string): string[] => {
  const { password } = parse(uri)
  return [...new Set([encodeURIComponent(password), password])].filter(Boolean)
}

/**
 * A name for the server that's the same however it's reached. Hosted databases have a
 * second address for pooled connections.
 */
const serverOf = (uri: string): string => {
  const { host, port, user } = parse(uri)
  // Supabase: db.<project>.supabase.co, or a shared pooler with the project in the login.
  const project =
    /^db\.([a-z0-9]+)\.supabase\.(?:co|com|net)$/.exec(host)?.[1] ??
    (/\.pooler\.supabase\.(?:co|com|net)$/.test(host)
      ? /\.([a-z0-9]+)$/.exec(user)?.[1]
      : undefined)
  if (project) {
    return `supabase:${project}`
  }
  // Neon: ep-name-123-pooler.region…
  if (host.endsWith('.neon.tech')) {
    return host.replace(/^([^.]+?)-pooler\./, '$1.')
  }
  return `${/^(?:localhost|\[?::1\]?)$/.test(host) ? '127.0.0.1' : host}:${port}`
}

/**
 * The one Supabase project a login reaches, or nothing if it can't be told. A pooler is
 * shared, so its address needs the project, in the login's name or its options, and both
 * have to agree.
 */
const projectOf = (uri: string): string | undefined => {
  const { host, options, user } = parse(uri)
  const named = [
    /^db\.([a-z0-9]+)\.supabase\.(?:co|com|net)$/.exec(host)?.[1],
    /\.pooler\.supabase\.(?:co|com|net)$/.test(host) ? /\.([a-z0-9]+)$/.exec(user)?.[1] : undefined,
    /(?:^|\s)(?:-c\s*)?reference=([a-z0-9]+)/i.exec(options)?.[1]?.toLowerCase(),
  ].filter((project): project is string => Boolean(project))
  return new Set(named).size === 1 ? named[0] : undefined
}

const isSupabase = (uri: string): boolean => /\.supabase\.(?:co|com|net)$/.test(parse(uri).host)

/** Whether a login points exactly where a pinned address says. Anything unsure doesn't. */
export const matchesPin = (uri: string, address: string): boolean => {
  try {
    if (isSupabase(uri) || isSupabase(address)) {
      const project = projectOf(uri)
      return (
        project !== undefined &&
        project === projectOf(address) &&
        databaseName(uri) === databaseName(address)
      )
    }
    return pointsAtSame(uri, address)
  } catch {
    return false
  }
}

export const pointsAtSame = (uri: string, other: string): boolean => {
  try {
    return serverOf(uri) === serverOf(other) && databaseName(uri) === databaseName(other)
  } catch {
    return false
  }
}
