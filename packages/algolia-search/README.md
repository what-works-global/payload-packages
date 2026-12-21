# @whatworks/payload-algolia-search

<a href="https://whatworks.com.au/?utm_source=github.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/blackbanner.svg">
    <img alt="Algolia Search" src="../../assets/whitebanner.svg">
  </picture>
</a>

&nbsp;

Algolia search sync for Payload with defaults that hold up in production: draft-aware indexing, a best-effort text extractor that turns any collection into lean search records with **zero per-collection code**, admin reindex buttons, and index settings managed as code.

- **Best-effort records by default.** The plugin walks each collection's field config alongside the document and compresses every `text`, `textarea`, and `richText` value — through tabs, groups, rows, collapsibles, arrays, and blocks — into a single `content` attribute, in document order. Add a block with a text field and it's searchable the moment an editor saves. `title`, `path`, and `breadcrumbs` come along automatically.
- **Draft- and autosave-aware.** First drafts are never indexed, autosaves on top of a published doc don't overwrite the published record, unpublishing/trashing/deleting removes the record. Safe with `autosave` intervals in the hundreds of milliseconds.
- **Long pages and page sections.** `splitContent` spreads long text over several records instead of cutting it off, and `records` can make one per section so that a result links straight to it. See [Several records per document](#several-records-per-document).
- **More than one index.** Keep public and members-only text in separate indexes, each with its own record shaping. See [Several indexes](#several-indexes).
- **Reindex from the admin.** An icon in the admin header opens a modal to rebuild the whole index or a single collection, plus an access-controlled endpoint and a programmatic `runAlgoliaReindex(payload)` for scripts and cron. Full reindexes are **atomic** (`replaceAllObjects`) — search keeps working mid-rebuild and stale records are pruned.
- **Index settings live in code.** `searchableAttributes`, snippeting, and faceting are pushed to Algolia on every reindex, so relevance config is reviewable and reproducible instead of hand-edited in the dashboard.
- **Headless frontend search.** A `/react` entry ships `useAlgoliaSearch` (debounced search-as-you-type, typed to the record shape), `useHitCursor` (keyboard navigation), `useInsights` (click/conversion analytics), and dependency-free `<Highlight>`/`<Snippet>` components — a complete quick-search UI without `react-instantsearch`, with zero styling imposed.
- **Serverless-safe.** Algolia writes are awaited inside hooks by default, so they aren't frozen when the response is sent.

## Demo

![Algolia Search reindex button](docs/assets/demo-1.png)

![Algolia Search reindex modal](docs/assets/demo-2.png)

## Installation

```sh
pnpm add @whatworks/payload-algolia-search
```

Requires Payload **3.39.0+** — earlier versions don't pass the request to admin header actions,
so the reindex icon's access gate would silently hide it for everyone.

## Usage

```ts
import { algoliaSearchPlugin } from '@whatworks/payload-algolia-search'
import { buildConfig } from 'payload'

export default buildConfig({
  // ...
  plugins: [
    algoliaSearchPlugin({
      algolia: {
        appId: process.env.ALGOLIA_APP_ID || '',
        apiKey: process.env.ALGOLIA_ADMIN_API_KEY || '', // admin key — server-side only
        index: process.env.ALGOLIA_INDEX || '',
      },
      collections: {
        pages: true,
        news: true,
      },
      getPath: ({ collection, doc }) => getPath(collection.slug, doc),
    }),
  ],
})
```

Then regenerate the import map so the admin panel can resolve the reindex header action:

```sh
payload generate:importmap
```

Missing credentials don't crash the boot: the plugin logs a warning and pauses sync, while hooks, endpoint, and admin components stay registered so the generated import map is identical across environments.

## The record shape

Every document becomes one lean, text-only record, unless you ask for [several](#several-records-per-document):

```jsonc
{
  "objectID": "news:6a45d3f153222a49f8454d1f", // <collection>:<id> — collision-proof across collections
  "collection": "news",
  "title": "Weather info",
  "path": "/news/weather-info",
  "breadcrumbs": ["Learn More", "Weather info"], // only when the doc has a trail
  "content": "…all indexable text, compressed, in document order…",
}
```

- `title` — the collection's `useAsTitle` field (falls back to `doc.title`).
- `path` — your `getPath` result, falling back to the **last breadcrumb's `url`** (nested-docs stores the full path there).
- `breadcrumbs` — nested-docs labels, only when there's more than one (ancestors + own title).
- `content` — the best-effort extraction, capped at `contentLimit` (default 4000 chars) to stay well under Algolia's record size limit.

The matching default index settings (pushed on every reindex):

```ts
{
  searchableAttributes: ['title', 'breadcrumbs', 'content'], // order = ranking priority
  attributesToHighlight: ['title', 'breadcrumbs'],
  attributesToSnippet: ['content:20'],
  attributesForFaceting: ['filterOnly(collection)'],
  snippetEllipsisText: '…',
}
```

With `react-instantsearch` this gives you title highlighting and a match-centred `content` excerpt (`<Snippet attribute="content" hit={hit} />`) with no extra work.

## Searching from the frontend

For the common quick-search case you don't need `react-instantsearch` at all — the `/react` entry is a headless layer typed to the record shape above, built on the Algolia lite client the package already depends on:

```tsx
'use client'

import {
  Highlight,
  Snippet,
  useAlgoliaSearch,
  useHitCursor,
  useInsights,
} from '@whatworks/payload-algolia-search/react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'

const appId = process.env.NEXT_PUBLIC_ALGOLIA_APP_ID ?? ''
const indexName = process.env.NEXT_PUBLIC_ALGOLIA_INDEX ?? ''
const searchApiKey = process.env.NEXT_PUBLIC_ALGOLIA_SEARCH_KEY ?? '' // search-only key — never the admin key

export const Search: React.FC = () => {
  const router = useRouter()

  const { query, setQuery, hits } = useAlgoliaSearch({
    appId,
    clickAnalytics: true, // stamp __queryID/__position so clicks are attributable
    indexName,
    searchApiKey,
  })

  const { sendClick } = useInsights({ appId, indexName, searchApiKey })

  const { activeItemRef, cursor, onKeyDown, setCursor } = useHitCursor(hits, {
    onSelect: (hit) => {
      if (hit.path) {
        sendClick(hit)
        router.push(hit.path)
      }
    },
  })

  return (
    <div>
      <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKeyDown} />
      {hits.map((hit) => (
        <Link
          data-active={hit.objectID === cursor || undefined}
          href={hit.path ?? ''}
          key={hit.objectID}
          onClick={() => sendClick(hit)}
          onMouseEnter={() => setCursor(hit.objectID)}
          ref={hit.objectID === cursor ? activeItemRef : undefined}
        >
          <Highlight attribute="title" hit={hit} />
          {hit.breadcrumbs && <div>{hit.breadcrumbs.join(' / ')}</div>}
          <Snippet attribute="content" hit={hit} />
        </Link>
      ))}
    </div>
  )
}
```

- **`useAlgoliaSearch`** — debounced search-as-you-type: typed hits, out-of-order responses dropped, no request for an empty query. Options: `filters` (e.g. `'collection:news'`), `hitsPerPage`, `debounceMs`, `enabled` (pause while a modal is closed), `clickAnalytics` (see `useInsights`), and raw `searchParams`. Extra attributes added by a `record` transform are typed via the generic: `useAlgoliaSearch<SearchHit & { section: string }>({ … })`.
- **`useHitCursor`** — wrap-around ArrowUp/ArrowDown keyboard cursor, Enter-to-select, and an `activeItemRef` that keeps the active hit scrolled into view (attach it to the active element only, as above).
- **`useInsights`** — Algolia [Insights](https://www.algolia.com/doc/guides/sending-events/getting-started/) click/conversion tracking, built on the official `search-insights` client (an **optional peer dependency**, loaded lazily the first time the hook runs, so it stays out of bundles that never track — install it only in apps that call `useInsights`). Returns `sendClick(hit)` / `sendConversion(hit)`; attach `onClick={() => sendClick(hit)}` to each result. Combine with `useAlgoliaSearch({ clickAnalytics: true })` so hits carry the `__queryID`/`__position` that make clicks `clickedObjectIDsAfterSearch`. `search-insights` manages the anonymous cookie token (override with a logged-in id via `userToken`); `enabled` gates loading and sending on consent.
- **`<Highlight>` / `<Snippet>`** — render `_highlightResult`/`_snippetResult` as React nodes, matches wrapped in `<mark>` — no `dangerouslySetInnerHTML`. Style via `className`/`highlightedTag`; array attributes like `breadcrumbs` are joined with `separator`. Snippeting `content` works out of the box because the plugin's default index settings request it.

Everything is unstyled — the components render a single `<span>` and you own all surrounding markup. If you need facets or pagination, reach for `react-instantsearch` instead; the records and index settings work with it as-is.

## Controlling what gets indexed

**Global and per-collection exclude lists.** By default these field names are skipped at any depth: `slug`, `meta` (the SEO plugin's group), `metadata`, `breadcrumbs`, `filename`, `mimeType`, `url`, `thumbnailURL`, `apiKey` — plus each collection's `useAsTitle` field, which is indexed separately as `title`. Entries match a field name at any depth (`'internalNotes'`) or a dot-path from the document root (`'hero.eyebrow'`).

```ts
import { algoliaSearchPlugin, defaultExcludeFields } from '@whatworks/payload-algolia-search'

algoliaSearchPlugin({
  // ...
  excludeFields: [...defaultExcludeFields, 'legalDisclaimer'], // global (replaces the default list)
  collections: {
    pages: true,
    news: {
      excludeFields: ['slug', 'excerpt'], // replaces the effective list for news only
    },
  },
})
```

**Field-level flags beat every list.** On any field:

```ts
{
  name: 'internalNotes',
  type: 'textarea',
  custom: { algoliaSearch: false }, // never indexed
},
{
  name: 'region',
  type: 'select', // non-text types are skipped by default…
  custom: { algoliaSearch: true }, // …unless opted in (value is stringified)
  options: [...],
}
```

**Per-collection record shaping.** The `record` transform receives the default record and the doc — typed from your generated Payload types for that collection. Return `undefined` to keep the default, a record to index (spread `defaultRecord` to extend), or `null` to keep the doc out of the index entirely — existing records are removed, so a `hideFromSearch` checkbox works retroactively:

```ts
collections: {
  pages: {
    record: ({ defaultRecord, doc }) => {
      if (doc.hideFromSearch) return null
      return { ...defaultRecord, section: doc.section }
    },
  },
},
```

**Rich text.** Lexical states go through the official `convertLexicalToPlaintext` when `@payloadcms/richtext-lexical` is installed (it's an optional peer). Pass `richTextConverters` to teach it custom nodes (e.g. blocks inside rich text), or replace extraction entirely with `richTextToText: (value) => string`. Without the package, a dependency-free extractor collects text nodes from Lexical and Slate states alike, including stringified ones.

## Several records per document

One record per document suits short pages. For long ones, either option below makes as many records as needed, and both can be used together.

**`splitContent: true`** keeps all of a document's text. Instead of cutting `content` off at `contentLimit`, it starts another record, dividing at the end of a paragraph (or, when a single paragraph is too long, a sentence, then a word). Every part repeats the title, path and other attributes. `contentLimit` becomes the size of each part, measured in bytes because that is how Algolia limits records.

**`records`** lets you decide, e.g. one record per section so that a result can link to it:

```ts
collections: {
  pages: {
    splitContent: true, // long sections are divided too
    records: ({ defaultRecord, doc }) => {
      if (doc.hideFromSearch) return null // or [] — removes what was indexed
      return doc.sections.map((section) => ({
        title: defaultRecord.title,
        section: section.heading,
        content: section.text,
        path: `${defaultRecord.path}#${section.anchor}`,
      }))
    },
  },
},
```

Use `records` or `record` for a collection, not both. Return `undefined` to index the default record alone.

Each record gets these attributes, which a callback can't override:

```jsonc
{
  "objectID": "pages:12#1", // the first record is "pages:12", then #1, #2, …
  "documentID": "pages:12", // the same on all of them
  "recordIndex": 1,
  "collection": "pages",
  "_tags": ["pages:12"], // added to any tags you set
}
```

- **Saving** writes the new records, then removes any left over from a longer version. **Unpublishing, trashing or deleting** removes them all. They are found by `_tags`, which Algolia can always filter on, so this works before the first reindex and with `indexSettings: false`.
- **Results are grouped.** The default index settings gain `attributeForDistinct: 'documentID'` and `distinct: true`, so each document appears once, as its best-matching record. To show several sections per document, pass a number: `useAlgoliaSearch({ …, searchParams: { distinct: 3 } })`.
- **Reindex once** after adding or removing either option.
- Each save also runs a `deleteBy`, which Algolia [rate-limits](https://support.algolia.com/hc/articles/4406975251089-Is-there-a-rate-limit-for-indexing-on-Algolia). A bulk import of thousands of documents can reach that limit; failures are logged, and a reindex afterwards puts them right.

## Several indexes

Use `indexes` in place of `algolia.index` and `collections`:

```ts
algoliaSearchPlugin({
  algolia: { appId, apiKey },
  indexes: {
    public: {
      index: process.env.ALGOLIA_PUBLIC_INDEX,
      collections: { pages: { records: publicSections }, news: true },
    },
    members: {
      index: process.env.ALGOLIA_MEMBERS_INDEX,
      collections: { pages: { records: allSections }, news: true },
      indexSettings: { hitsPerPage: 10 }, // replaces the top-level one
    },
  },
})
```

- Every save updates each index that holds the collection. They are written separately, so one failing doesn't stop the others.
- A rebuild covers all of them, and reads each document once.
- Two entries with the same index name stop the app from starting, because that would mix what you meant to keep apart. If any name is missing, all sync pauses.
- The plugin decides what is _written_ where. Who may _search_ the members index is up to your app: never put a key that can read it in the browser.

## Reindexing

- **Admin header action** — an icon next to the other header controls opens the reindex modal: rebuild everything atomically, reindex one collection at a time, and see per-collection record counts as runs finish. Hide it for everyone with `reindex.button: false`.
- **Endpoint** — `POST /api/algolia-search/reindex` (all collections, atomic) or `POST /api/algolia-search/reindex?collection=pages`. Default access: any authenticated user; override with `reindex.access`, which both guards the endpoint and decides whether a given user sees the header icon.
- **Programmatic** — from a script, migration, or cron job:

  ```ts
  import { runAlgoliaReindex } from '@whatworks/payload-algolia-search'

  const result = await runAlgoliaReindex(payload) // or (payload, { collection: 'pages' })
  // { indexed: { pages: 42, news: 128 }, mode: 'all', total: 170 } — counts of records
  ```

Only published documents are fetched for drafts-enabled collections; trashed documents are skipped.

**Refusing a rebuild that would empty the index.** A half-finished import, or a server pointed at the wrong database, can make a rebuild replace live search with almost nothing. Set `reindex.maxShrink` to the largest share of records a rebuild may remove, e.g. `0.5` for half. Beyond that it stops before writing anything: the admin modal explains and offers "Rebuild anyway", the endpoint answers `409` (repeat with `?force=true`), and `runAlgoliaReindex` throws a `ReindexShrinkError` (pass `force: true`). Every index is checked before any is written.

## All options

```ts
algoliaSearchPlugin({
  // appId / apiKey / index may be undefined (e.g. straight off process.env) —
  // sync pauses with a warning until they're set
  algolia: { appId, apiKey, index, clientOptions? },

  indexes?: {                         // in place of algolia.index + collections
    [key]: { index, collections, indexSettings? },
  },

  collections: {
    pages: true,  // defaults
    drafts: false, // same as omitting — handy for conditional config
    news: {
      excludeFields?: string[],       // replace the effective exclude list
      contentLimit?: number,          // per-collection content cap (bytes per part with splitContent)
      splitContent?: boolean,         // several records instead of cutting long text off
      getPath?: ({ collection, doc, req }) => string | null | undefined, // override the global getPath
      record?: ({ collection, doc, req, defaultRecord }) => record | null | undefined,
      records?: ({ collection, doc, req, defaultRecord }) => record[] | null | undefined, // instead of record
      // ^ doc is typed from your generated Payload types in every callback
    },
  },

  getPath?: ({ collection, doc, req }) => string | null | undefined,
  excludeFields?: string[],           // replace defaultExcludeFields
  contentLimit?: number,              // default 4000
  awaitSync?: boolean,                // default true — await Algolia writes in hooks (see below)
  waitUntil?: (promise) => void,      // scheduler for background writes when awaitSync: false (auto-detected on Vercel)
  enabled?: boolean,                  // false returns the config untouched
  indexSettings?: IndexSettings | false, // merged over defaultIndexSettings; false = never write
  richTextConverters?: {...},         // forwarded to convertLexicalToPlaintext
  richTextToText?: (value) => string, // replace rich text extraction

  reindex?: boolean | {               // true/omitted = defaults, false disables all of it
    path?: string,                    // default '/algolia-search/reindex'
    access?: ({ req }) => boolean | Promise<boolean>, // guards the endpoint + header icon; default: any authenticated user
    batchSize?: number,               // default 100
    depth?: number,                   // default 0
    maxShrink?: number,               // 0–1, refuse a rebuild removing more than this share; default: no check
    button?: boolean,                 // false hides the admin header icon
  },
})
```

## Blocking vs background sync (`awaitSync`)

By default hooks await the Algolia write, so every save waits one Algolia round trip. That is
durable everywhere, which is why it's the default. Set `awaitSync: false` to let saves return
immediately and sync in the background — but only where background work is guaranteed to finish:

- **Vercel** — works out of the box; no `waitUntil` option needed:

  ```ts
  algoliaSearchPlugin({
    // ...
    awaitSync: false, // that's it — waitUntil is picked up automatically
  })
  ```

  The plugin reads the runtime's request context (`Symbol.for('@vercel/request-context')` — the
  same global `@vercel/functions` reads) and hands the write to its `waitUntil`, which keeps the
  invocation alive until the write lands without delaying the response. Passing the official
  `@vercel/functions` export via the `waitUntil` option also works, but is redundant.

- **Long-lived servers** (Docker, VPS, `next start` self-hosted) — safe; the process outlives the
  request anyway.
- **Other platforms with a `waitUntil` primitive** — pass it via the `waitUntil` option, e.g.
  Cloudflare Workers via OpenNext: `waitUntil: (p) => getCloudflareContext().ctx.waitUntil(p)`.
- **Runtimes that freeze after the response** (bare AWS Lambda and anything built on it) and
  **scripts that exit immediately** (seeds using the Local API) — keep the default. There is no
  after-response hook to attach to, so background writes can be silently dropped.

The promise handed to `waitUntil` never rejects — sync failures are logged through
`payload.logger` either way.

## How draft handling works

With [several records per document](#several-records-per-document), "record" below means all of them.

| Event                                      | Index action                          |
| ------------------------------------------ | ------------------------------------- |
| First draft (never published)              | ignored                               |
| Autosave/draft save over a published doc   | ignored — published record stays live |
| Publish / restore published version        | record saved                          |
| Unpublish (no published version remains)   | record removed                        |
| Trash (`deletedAt`)                        | record removed                        |
| Permanent delete                           | record removed                        |
| Collection `record` transform returns null | record removed                        |

Sync failures never block a save — errors are logged through `payload.logger` and the document operation succeeds.

## Credits

Draft/unpublish semantics adapted from [`payload-plugin-algolia`](https://github.com/wkentdag/payload-plugin-algolia) by Will Kent-Daggett (MIT).
