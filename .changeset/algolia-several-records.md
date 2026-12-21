---
'@whatworks/payload-algolia-search': minor
---

Index long documents and page sections properly, and keep public and private text in separate indexes. Everything here is opt-in; existing setups behave as before.

- **`records`** (per collection) makes several records from one document, e.g. one per page section. Saves replace all of a document's records, and unpublishing, trashing or deleting removes them all. Records carry a shared `documentID`, and results are grouped by it by default.
- **`splitContent`** (per collection) spreads long text over as many records as it needs, divided where paragraphs end, instead of cutting it off at `contentLimit`.
- **`indexes`** syncs into several indexes, each with its own collections, record shaping and settings, in place of `algolia.index` and `collections`. Two entries sharing an index name are refused.
- **`reindex.maxShrink`** refuses a rebuild that would remove more than a given share of the records, before anything is written. Override with "Rebuild anyway" in the admin modal, `?force=true` or `force: true`.

Reindex once after turning on `records` or `splitContent`.
