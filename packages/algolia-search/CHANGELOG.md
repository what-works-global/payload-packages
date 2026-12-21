# @whatworks/payload-algolia-search

## 0.3.0

### Minor Changes

- a99bf60: Index long documents and page sections properly, and keep public and private text in separate indexes. Everything here is opt-in; existing setups behave as before.

  - **`records`** (per collection) makes several records from one document, e.g. one per page section. Saves replace all of a document's records, and unpublishing, trashing or deleting removes them all. Records carry a shared `documentID`, and results are grouped by it by default.
  - **`splitContent`** (per collection) spreads long text over as many records as it needs, divided where paragraphs end, instead of cutting it off at `contentLimit`.
  - **`indexes`** syncs into several indexes, each with its own collections, record shaping and settings, in place of `algolia.index` and `collections`. Two entries sharing an index name are refused.
  - **`reindex.maxShrink`** refuses a rebuild that would remove more than a given share of the records, before anything is written. Override with "Rebuild anyway" in the admin modal, `?force=true` or `force: true`.

  Reindex once after turning on `records` or `splitContent`.

## 0.2.0

### Minor Changes

- 1a0cc20: Add Algolia Insights support to the `/react` entry. New `useInsights` hook returns `sendClick`/`sendConversion` for click/conversion tracking, built on the official `search-insights` client — added as an **optional peer dependency** and loaded lazily the first time the hook runs, so it stays out of bundles that never track (install it only in apps that call `useInsights`). `useAlgoliaSearch` gains a `clickAnalytics` option that surfaces a `queryID` and stamps `__queryID`/`__position` on every hit, so clicks are reported as `clickedObjectIDsAfterSearch` and attributed to the search that surfaced them. Closes the previous gap that required dropping down to `react-instantsearch` for analytics.

## 0.1.0

### Minor Changes

- beb2e61: Initial release. Algolia search sync for Payload with draft/autosave-aware indexing, a best-effort text extractor that compresses every text/textarea/richText field (through tabs, groups, arrays, and blocks) into one `content` attribute, automatic `title`/`path`/`breadcrumbs`, global + per-collection + field-level (`custom.algoliaSearch`) exclude controls, per-collection `record` transforms and `getPath` overrides (both receiving a `doc` typed from your generated Payload types), Lexical `convertLexicalToPlaintext` integration with a dependency-free fallback, an admin header icon opening a reindex modal (per-collection runs with record counts, or an atomic full rebuild), an access-controlled reindex endpoint with atomic full rebuilds via `replaceAllObjects`, programmatic `runAlgoliaReindex`, background sync via `awaitSync: false` (auto-attaching to Vercel's `waitUntil`, with a `waitUntil` option for other platforms), and index settings managed as code.
- c51cd63: Add a headless frontend entry, `@whatworks/payload-algolia-search/react`: `useAlgoliaSearch` (debounced search-as-you-type over the Algolia lite client — typed hits, stale responses dropped, no request for empty queries), `useHitCursor` (wrap-around ArrowUp/ArrowDown keyboard cursor with Enter-to-select and scroll-into-view of the active hit), dependency-free `<Highlight>`/`<Snippet>` components that render Algolia's highlight/snippet results as React nodes without `dangerouslySetInnerHTML`, and the `SearchRecord`/`SearchHit` types — a complete unstyled quick-search UI without `react-instantsearch`.
