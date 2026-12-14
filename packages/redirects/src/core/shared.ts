/**
 * Runtime-agnostic primitives shared by the Payload plugin (cache writer) and
 * the Next.js middleware (cache reader). Nothing in this module may import
 * `payload` or Node built-ins — it must stay importable from edge bundles.
 */

/** Base path of the plugin's REST endpoints under the Payload API route. */
export const DEFAULT_ENDPOINTS_PATH = '/payload-redirects'

/** Sub-path of the redirect-list endpoint, within `endpointsPath`. */
export const DEFAULT_LIST_SUBPATH = '/list'

/**
 * Freshness for the cached redirect list: one minute.
 *
 * Deliberately short, because purging a cache tag is platform-specific and the
 * package cannot assume anything purges. A long TTL is only correct when
 * something invalidates it — with no purge wired up, a year-long TTL would mean
 * an edit never propagates past the CDN, which is a silent correctness bug.
 * Expiry is therefore the floor that works anywhere, and
 * {@link DEFAULT_LIST_STALE_WHILE_REVALIDATE} keeps the cost of it near zero.
 *
 * Wire up `list.invalidate` (on Vercel: `vercelInvalidate`) and raise this
 * (`list: { maxAge: 60 * 60 * 24 * 365 }`) — the purge then carries freshness
 * instead of expiry.
 */
export const DEFAULT_LIST_MAX_AGE = 60

/**
 * How long a shared cache may serve a stale list while revalidating behind the
 * request. Makes a short `maxAge` cheap: the CDN answers instantly from its
 * expired copy and refreshes out of band, so no visitor ever waits on the
 * origin and the origin sees one request per PoP per window at most.
 */
export const DEFAULT_LIST_STALE_WHILE_REVALIDATE = 60 * 60 * 24

/** CDN cache tag set on the list response and purged when redirects change. */
export const DEFAULT_REDIRECTS_CACHE_TAG = 'payload-redirects'

/**
 * Response headers for the redirect list. `Vercel-CDN-Cache-Control` targets
 * Vercel's CDN (and is stripped before the browser sees it); `CDN-Cache-Control`
 * covers any other CDN in front. The plain `Cache-Control` keeps browsers and
 * the resolver's own fetch from holding a copy past a purge — the shared caches
 * are the ones meant to be doing the work here.
 */
export const listResponseHeaders = ({
  maxAge,
  staleWhileRevalidate = DEFAULT_LIST_STALE_WHILE_REVALIDATE,
  tags,
}: {
  maxAge: number
  staleWhileRevalidate?: number
  tags: string[]
}): Record<string, string> => {
  const shared = `public, max-age=${maxAge}, stale-while-revalidate=${staleWhileRevalidate}`
  return {
    'Cache-Control': 'public, max-age=0, must-revalidate',
    'CDN-Cache-Control': shared,
    'Vercel-Cache-Tag': tags.join(','),
    'Vercel-CDN-Cache-Control': shared,
  }
}

export const DEFAULT_COLLECTION_SLUG = 'redirects'

/** HTTP redirect status of a cached redirect: 301 permanent or 302 temporary. */
export type RedirectStatus = 301 | 302

/** How a request path is compared against a redirect's `from`. */
export type RedirectMatchType = 'contains' | 'endsWith' | 'exact' | 'regex' | 'startsWith'

const NON_EXACT_MATCH_TYPES = ['contains', 'endsWith', 'regex', 'startsWith'] as const

/** The denormalized shape a redirect is cached as — everything the middleware needs. */
export type CachedRedirect = {
  /** Emitted only when `true`; matching lowercases both sides. */
  caseInsensitive?: true
  /** Emitted only when `true`; merges the request query into the destination. */
  forwardQuery?: true
  /** Canonicalized path (+ optional search), a substring, or a regex source per `match`. */
  from: string
  id: string
  /** Informational — set when the plugin runs with `localized: true`. */
  locale?: string
  /** Absent means an exact-path match; otherwise how `from` is compared. */
  match?: 'contains' | 'endsWith' | 'regex' | 'startsWith'
  /** HTTP redirect status to issue: 301 permanent or 302 temporary. */
  status: RedirectStatus
  /** Resolved destination: path or absolute URL, with any `scrollTo` fragment applied. */
  to: string
}

/** The result of resolving a request against the cached redirect list. */
export type ResolvedRedirect = {
  /** Final destination, with regex capture groups substituted. */
  destination: string
  redirect: CachedRedirect
}

/**
 * Cache contract between the plugin and the middleware. Both sides must be
 * given the same adapter (backed by the same store) — the plugin writes the
 * full redirect list on every change, the middleware reads it per request.
 * `get` returns `null` on a miss; hooks re-sync on every redirect change, so
 * entries never need to expire.
 */
export interface RedirectsCache {
  get: () => Promise<CachedRedirect[] | null>
  set: (redirects: CachedRedirect[]) => Promise<void>
}

export const isCachedRedirect = (value: unknown): value is CachedRedirect => {
  if (!value || typeof value !== 'object') {
    return false
  }

  const candidate = value as Partial<CachedRedirect>

  return (
    typeof candidate.id === 'string' &&
    typeof candidate.from === 'string' &&
    typeof candidate.to === 'string' &&
    (candidate.status === 301 || candidate.status === 302) &&
    (candidate.match === undefined ||
      (NON_EXACT_MATCH_TYPES as readonly string[]).includes(candidate.match)) &&
    (candidate.caseInsensitive === undefined || candidate.caseInsensitive === true) &&
    (candidate.forwardQuery === undefined || candidate.forwardQuery === true) &&
    (candidate.locale === undefined || typeof candidate.locale === 'string')
  )
}

/** Collapses trailing slashes and guarantees a leading slash (`''` → `'/'`). */
export const normalizeRedirectPathname = (pathname: string): string => {
  const withoutTrailingSlash = pathname.replace(/\/+$/, '')

  if (!withoutTrailingSlash) {
    return '/'
  }

  return withoutTrailingSlash.startsWith('/') ? withoutTrailingSlash : `/${withoutTrailingSlash}`
}

/** Uppercases the hex digits of every `%xx` escape so casing never affects matching. */
const uppercasePercentEncoding = (value: string): string =>
  value.replace(/%[0-9a-f]{2}/gi, (match) => match.toUpperCase())

/**
 * Canonicalizes a pathname: percent-encodes raw unicode (via `URL`), uppercases
 * `%xx` escapes, then collapses trailing slashes. Case of literal characters is
 * preserved — case-insensitivity is a per-entry match-time concern.
 */
export const canonicalizePathname = (pathname: string): string => {
  let encoded: string
  try {
    encoded = new URL(pathname, 'https://payload.local').pathname
  } catch {
    encoded = pathname
  }
  return normalizeRedirectPathname(uppercasePercentEncoding(encoded))
}

/**
 * Canonicalizes a query string so equivalent queries compare equal: keys are
 * sorted (stable — repeated keys keep their relative order) and re-serialized.
 * Returns `''` for an empty/`?`-only search, otherwise a `?`-prefixed string.
 */
export const canonicalizeSearch = (search: string): string => {
  if (!search || search === '?') {
    return ''
  }
  const params = new URLSearchParams(search)
  params.sort()
  const serialized = params.toString()
  return serialized ? `?${serialized}` : ''
}

/**
 * Normalizes a user-entered "from" value to canonical `pathname(+search)` —
 * absolute URLs are reduced to their path so `https://example.com/old/` and
 * `/old` match the same requests. Throws on unparseable input.
 */
export const normalizeRedirectFrom = (value: string): string => {
  const trimmed = value.trim()
  const url =
    trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? new URL(trimmed)
      : new URL(trimmed, 'https://payload.local')

  const path = normalizeRedirectPathname(uppercasePercentEncoding(url.pathname))
  return `${path}${canonicalizeSearch(url.search)}`
}

/**
 * The candidate strings a request is matched against: `path?search` first
 * (most specific), then the bare path so query-less redirects still match
 * requests that carry tracking params and the like. Both are canonicalized
 * identically to stored `from` values.
 */
export const getNormalizedRequestTargets = ({
  pathname,
  search,
}: {
  pathname: string
  search: string
}): string[] => {
  const normalizedPath = canonicalizePathname(pathname)
  const canonicalSearch = canonicalizeSearch(search)

  if (!canonicalSearch) {
    return [normalizedPath]
  }

  const normalizedPathWithSearch = `${normalizedPath}${canonicalSearch}`

  return normalizedPathWithSearch === normalizedPath
    ? [normalizedPath]
    : [normalizedPathWithSearch, normalizedPath]
}

/**
 * Normalizes a user-entered element id into a bare fragment id, tolerating an
 * optional leading `#`. Returns `''` for empty/non-string input.
 */
export const normalizeScrollTo = (value: unknown): string => {
  if (typeof value !== 'string') {
    return ''
  }
  return value.trim().replace(/^#+/, '')
}

/**
 * Appends `#<id>` to a destination, replacing any fragment the destination
 * already carries — an explicit `scrollTo` wins over a hash typed into a
 * custom URL. No-op when `scrollTo` is empty.
 */
export const applyScrollTo = (to: string, scrollTo: unknown): string => {
  const fragment = normalizeScrollTo(scrollTo)
  if (!fragment) {
    return to
  }

  const hashIndex = to.indexOf('#')
  const base = hashIndex === -1 ? to : to.slice(0, hashIndex)
  return `${base}#${fragment}`
}

/** Strips a `#fragment` from a URL/path, leaving `path?search`. */
export const stripFragment = (value: string): string => {
  const index = value.indexOf('#')
  return index === -1 ? value : value.slice(0, index)
}

/** A single editor-entered query parameter row from the `queryParams` array field. */
type QueryParamRow = { key?: unknown; value?: unknown }

/**
 * Serializes the editor's `queryParams` array (rows of `{ key, value }`) into a
 * canonical `key=value(&…)` string, in row order. Rows with a blank key are
 * skipped; keys and values are trimmed and percent-encoded via `URLSearchParams`
 * (so spaces and reserved characters are safe). Returns `''` when nothing usable
 * remains, or the input isn't an array.
 */
export const normalizeQueryParams = (value: unknown): string => {
  if (!Array.isArray(value)) {
    return ''
  }
  const params = new URLSearchParams()
  for (const row of value) {
    if (!row || typeof row !== 'object') {
      continue
    }
    const key = (row as QueryParamRow).key
    if (typeof key !== 'string' || key.trim() === '') {
      continue
    }
    const rawValue = (row as QueryParamRow).value
    params.append(key.trim(), typeof rawValue === 'string' ? rawValue.trim() : '')
  }
  return params.toString()
}

/**
 * Merges editor-entered query params into a destination, preserving any fragment
 * it carries. The entered params win over params already on the destination for
 * the same key — an explicit choice beats one baked into a custom URL — while
 * unrelated destination params are kept. No-op when there are no params to add.
 */
export const applyQueryParams = (to: string, queryParams: unknown): string => {
  const extra = normalizeQueryParams(queryParams)
  if (!extra) {
    return to
  }

  const hashIndex = to.indexOf('#')
  const fragment = hashIndex === -1 ? '' : to.slice(hashIndex)
  const base = hashIndex === -1 ? to : to.slice(0, hashIndex)

  const queryIndex = base.indexOf('?')
  const path = queryIndex === -1 ? base : base.slice(0, queryIndex)
  const destinationSearch = queryIndex === -1 ? '' : base.slice(queryIndex)

  const params = new URLSearchParams(destinationSearch)
  const incoming = new URLSearchParams(extra)
  for (const key of new Set(incoming.keys())) {
    params.delete(key)
  }
  for (const [key, value] of incoming.entries()) {
    params.append(key, value)
  }

  const merged = params.toString()
  return `${path}${merged ? `?${merged}` : ''}${fragment}`
}

/**
 * Tests a redirect against the request targets and returns the resolved
 * destination, or `null` when it doesn't match. Regex redirects substitute
 * capture groups referenced as `$1`, `$2`, … in the destination (unmatched
 * groups become `''`); invalid regex sources never match. Other match types
 * have a fixed destination. `caseInsensitive` lowercases both sides (regex
 * uses the `i` flag).
 */
export const matchRedirect = (redirect: CachedRedirect, targets: string[]): null | string => {
  const caseInsensitive = redirect.caseInsensitive === true

  if (redirect.match === 'regex') {
    let pattern: RegExp
    try {
      pattern = new RegExp(redirect.from, caseInsensitive ? 'i' : '')
    } catch {
      return null
    }

    for (const target of targets) {
      const match = pattern.exec(target)
      if (match) {
        return redirect.to.replace(/\$(\d+)/g, (_token, group) => match[Number(group)] ?? '')
      }
    }

    return null
  }

  const from = caseInsensitive ? redirect.from.toLowerCase() : redirect.from

  for (const target of targets) {
    const candidate = caseInsensitive ? target.toLowerCase() : target

    if (redirect.match === 'startsWith') {
      if (candidate.startsWith(from)) {
        return redirect.to
      }
    } else if (redirect.match === 'endsWith') {
      if (candidate.endsWith(from)) {
        return redirect.to
      }
    } else if (redirect.match === 'contains') {
      if (candidate.includes(from)) {
        return redirect.to
      }
    } else if (candidate === from) {
      // `match` is absent → exact path match.
      return redirect.to
    }
  }

  return null
}

/**
 * Open-redirect guard. When the STORED destination is a relative path (begins
 * with `/`), the FINAL destination (after regex substitution) must be a plain
 * absolute path — it may not begin with `//` or `/\`, which browsers treat as
 * protocol-relative URLs to another origin. Blocks patterns like
 * `^/r/(.+)$` → `/$1` turning `/r//evil.com` into `https://evil.com`.
 */
const isSafeDestination = (storedTo: string, finalDestination: string): boolean => {
  if (!storedTo.startsWith('/')) {
    return true
  }
  return /^\/(?![/\\])/.test(finalDestination)
}

/** The canonical `path?search` of a destination (fragment ignored), or null when it's on another origin. */
const sameOriginPathSearch = (destination: string, request: URL): null | string => {
  try {
    const url = new URL(destination, request)
    if (url.origin !== request.origin) {
      return null
    }
    return `${canonicalizePathname(url.pathname)}${canonicalizeSearch(url.search)}`
  } catch {
    return stripFragment(destination)
  }
}

/** Why a MATCHED redirect was skipped instead of being issued. */
export type ResolveRedirectSkipReason = 'open-redirect' | 'self-redirect'

/**
 * Diagnostic emitted when `resolveRedirect` matches an entry but then skips it.
 * Framework-neutral by design (no request objects) so non-Next adapters can
 * reuse it: `destination` is the FINAL destination (after regex substitution),
 * `redirect` is the offending entry, `reason` says which guard rejected it.
 */
export type ResolveRedirectSkipEvent = {
  destination: string
  reason: ResolveRedirectSkipReason
  redirect: CachedRedirect
}

export type ResolveRedirectOptions = {
  /** Invoked for every MATCHED entry that is skipped; scanning then continues. */
  onSkip?: (event: ResolveRedirectSkipEvent) => void
}

/**
 * Framework-agnostic redirect resolution — usable from Express, Hono, Next.js
 * middleware, or anything with a request URL. Scans the ordered list, returns
 * the first safe, non-looping match, or `null`. Does NOT apply `forwardQuery`
 * (that needs the full request URL to join against — see `mergeForwardedQuery`).
 *
 * `options.onSkip` is called whenever a matched entry is skipped (open-redirect
 * guard or self-redirect), so callers can explain "why didn't my redirect
 * fire?" without duplicating the guard logic. Plain non-matches never fire it.
 */
export const resolveRedirect = (
  redirects: CachedRedirect[],
  url: string | URL,
  options?: ResolveRedirectOptions,
): null | ResolvedRedirect => {
  let parsed: URL
  try {
    parsed = typeof url === 'string' ? new URL(url, 'https://payload.local') : url
  } catch {
    return null
  }

  const targets = getNormalizedRequestTargets({
    pathname: parsed.pathname,
    search: parsed.search,
  })
  const requestPathSearch = `${canonicalizePathname(parsed.pathname)}${canonicalizeSearch(parsed.search)}`

  for (const redirect of redirects) {
    const destination = matchRedirect(redirect, targets)
    if (destination === null) {
      continue
    }

    // Security: reject destinations that would escape to another origin.
    if (!isSafeDestination(redirect.to, destination)) {
      options?.onSkip?.({ destination, reason: 'open-redirect', redirect })
      continue
    }

    // Self-redirect skip. Fragments are ignored on purpose: they are never
    // sent to the server, so `/pricing` → `/pricing#plans` would loop. Another
    // origin with the same path (`/x` → `https://other.com/x`) is not a loop.
    if (sameOriginPathSearch(destination, parsed) === requestPathSearch) {
      options?.onSkip?.({ destination, reason: 'self-redirect', redirect })
      continue
    }

    return { destination, redirect }
  }

  return null
}

/**
 * Merges the incoming request query into a destination: the destination's own
 * params always win, and request params whose key isn't already present are
 * appended. The destination's fragment position is preserved (`/x?a=1#f`).
 */
export const mergeForwardedQuery = (destination: string, requestSearch: string): string => {
  if (!requestSearch || requestSearch === '?') {
    return destination
  }

  const hashIndex = destination.indexOf('#')
  const fragment = hashIndex === -1 ? '' : destination.slice(hashIndex)
  const base = hashIndex === -1 ? destination : destination.slice(0, hashIndex)

  const queryIndex = base.indexOf('?')
  const path = queryIndex === -1 ? base : base.slice(0, queryIndex)
  const destinationSearch = queryIndex === -1 ? '' : base.slice(queryIndex)

  const params = new URLSearchParams(destinationSearch)
  const existingKeys = new Set(params.keys())

  const incoming = new URLSearchParams(requestSearch)
  for (const [key, value] of incoming.entries()) {
    if (!existingKeys.has(key)) {
      params.append(key, value)
    }
  }

  const merged = params.toString()
  return `${path}${merged ? `?${merged}` : ''}${fragment}`
}

/**
 * Appends a trailing slash to the PATH part of a relative destination
 * (`/about?x=1#f` → `/about/?x=1#f`), preserving query and fragment. No-op when
 * the path is `/`, already ends with `/`, or its last segment contains a `.`
 * (mirrors Next's file-extension exemption — `/logo.png` stays slashless).
 * Intended for paths only; pass a `path(?search)(#hash)` string.
 */
export const appendTrailingSlash = (destination: string): string => {
  const queryIndex = destination.indexOf('?')
  const hashIndex = destination.indexOf('#')

  let splitAt = destination.length
  if (queryIndex !== -1) {
    splitAt = Math.min(splitAt, queryIndex)
  }
  if (hashIndex !== -1) {
    splitAt = Math.min(splitAt, hashIndex)
  }

  const path = destination.slice(0, splitAt)
  const rest = destination.slice(splitAt)

  if (path === '/' || path.endsWith('/')) {
    return destination
  }

  const lastSegment = path.slice(path.lastIndexOf('/') + 1)
  if (lastSegment.includes('.')) {
    return destination
  }

  return `${path}/${rest}`
}
