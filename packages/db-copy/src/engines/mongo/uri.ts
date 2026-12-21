import { DbCopyError } from '../../errors.js'

type Address = {
  /** The database it names, still encoded. */
  database: string
  hosts: string[]
  isSRV: boolean
  options: URLSearchParams
  password: string
  username: string
}

// A login's own `@`, `:` and `/` have to be encoded, so the first ones are separators.
const ADDRESS =
  /^mongodb(\+srv)?:\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^/?@]+)(?:\/([^?]*))?(?:\?(.*))?$/i

const tryParse = (uri: string): Address | undefined => {
  const match = ADDRESS.exec(uri.trim())
  return match
    ? {
        database: match[5] ?? '',
        hosts: match[4].split(','),
        isSRV: Boolean(match[1]),
        options: new URLSearchParams(match[6]),
        password: match[3] ?? '',
        username: match[2] ?? '',
      }
    : undefined
}

const format = (address: Address): string => {
  const login = address.username
    ? `${address.username}${address.password ? `:${address.password}` : ''}@`
    : ''
  const options = address.options.toString()
  return `mongodb${address.isSRV ? '+srv' : ''}://${login}${address.hosts.join(',')}/${address.database}${options ? `?${options}` : ''}`
}

export const parseURI = (uri: string): Address => {
  const address = tryParse(uri)
  if (!address) {
    // Says nothing about what was given, because it could hold a password.
    throw new DbCopyError("A connection string isn't a valid MongoDB address.")
  }
  return address
}

/** MongoDB's own default when an address names no database. */
export const databaseName = (uri: string): string =>
  decodeURIComponent(parseURI(uri).database) || 'test'

const withoutPort = (host: string): string => host.replace(/:\d+$/, '').toLowerCase()

/** A safe name for a database: no username, password or options. */
export const describe = (uri: string): string =>
  `${parseURI(uri).hosts.join(',')}/${databaseName(uri)}`

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0|host\.docker\.internal)$/

/** Whether an address is on this computer. What answers there could still be a tunnel. */
export const hasLocalAddress = (uri: string): boolean => {
  const parsed = parseURI(uri)
  return !parsed.isSRV && parsed.hosts.every((host) => LOCAL_HOST.test(withoutPort(host)))
}

export const hostsOf = (uri: string): string[] => parseURI(uri).hosts.map(withoutPort)

/** Whether a server behind a local address is on this computer, going by what it calls itself. */
export const isOnThisComputer = (uri: string, reported: string[]): boolean =>
  hasLocalAddress(uri) && reported.every(couldBeLocalName)

/**
 * Whether a name a server reports for itself could be on this computer. Containers report
 * a bare name, such as `mongo`. Anything with a domain is somewhere else.
 */
export const couldBeLocalName = (host: string): boolean => {
  const name = withoutPort(host)
  return LOCAL_HOST.test(name) || !name.includes('.') || name.endsWith('.local')
}

/** Whether two addresses name the same database. `hosts` adds what a server calls itself. */
export const pointsAtSame = (uri: string, other: string, hosts: string[] = []): boolean => {
  const parsed = tryParse(uri)
  if (!parsed) {
    return false
  }
  const known = new Set(
    [...parseURI(other).hosts, ...hosts].map((host) =>
      (host.includes(':') || parseURI(other).isSRV ? host : `${host}:27017`).toLowerCase(),
    ),
  )
  const same = parsed.hosts.some((host) =>
    [host, host.includes(':') ? host : `${host}:27017`].some((name) =>
      known.has(name.toLowerCase()),
    ),
  )
  return same && databaseName(uri) === databaseName(other)
}

/**
 * Whether a login points exactly where a pinned address says: found the same way (through
 * DNS or not), every server one the address names, and the same database.
 */
export const matchesPin = (uri: string, address: string): boolean => {
  const [login, pinned] = [tryParse(uri), tryParse(address)]
  if (!login || !pinned || login.isSRV !== pinned.isSRV) {
    return false
  }
  const named = (host: string) =>
    (host.includes(':') || pinned.isSRV ? host : `${host}:27017`).toLowerCase()
  const known = new Set(pinned.hosts.map(named))
  return (
    login.hosts.every((host) => known.has(named(host))) &&
    databaseName(uri) === databaseName(address)
  )
}

/**
 * The address for a tool that takes its database names separately. The login still has to
 * be checked against the database the address used to name.
 */
export const withoutDatabase = (uri: string): string => {
  const parsed = parseURI(uri)
  const { database, options } = parsed
  // Servers found through DNS say which database logins are in.
  if (database && parsed.username && !parsed.isSRV && !options.has('authSource')) {
    options.set('authSource', decodeURIComponent(database))
  }
  return format({ ...parsed, database: '' })
}

/**
 * The same address, saying which database its login is in. The driver works that out from
 * the address or from DNS. The tools work it out differently when they're told a database.
 */
export const withAuthSource = (uri: string, authSource: string | undefined): string => {
  const parsed = parseURI(uri)
  if (!authSource || !parsed.username || parsed.options.has('authSource')) {
    return uri
  }
  parsed.options.set('authSource', authSource)
  return format(parsed)
}

/** The same address as seen from inside a container on this computer. */
export const fromContainer = (uri: string, platform: NodeJS.Platform): string => {
  if (!hasLocalAddress(uri)) {
    return uri
  }
  const parsed = parseURI(uri)
  // A local replica set sends clients to whatever it calls itself, which often can't be
  // reached from a container. Talking to the one server directly avoids that.
  if (parsed.hosts.length === 1) {
    parsed.options.delete('replicaSet')
    parsed.options.set('directConnection', 'true')
  }
  // On Linux the container shares this computer's network, so nothing needs renaming.
  if (platform !== 'linux') {
    parsed.hosts = parsed.hosts.map((host) =>
      host.replace(/^(?:localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)/, 'host.docker.internal'),
    )
  }
  return format(parsed)
}

export const secretsIn = (uri: string): string[] => {
  const { password } = parseURI(uri)
  return [password, decodeURIComponent(password)].filter(Boolean)
}
