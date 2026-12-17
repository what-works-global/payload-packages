export const pluginKey = '@whatworks/payload-algolia-search'

export const reindexActionPath = `${pluginKey}/rsc#ReindexActionServer`

/** The part of a record a `records` callback writes; the rest is assigned. */
export interface SearchRecordInput {
  [key: string]: unknown
  /** Ancestor titles + own title (only present when the doc has more than one). */
  breadcrumbs?: string[]
  /** All indexable text compressed into one attribute, in document order. */
  content?: string
  /** Pathname the search UI links to. */
  path?: string
  title?: string
}

/**
 * The shape every document is indexed as. Lean and text-only — Algolia
 * matches, ranks, highlights, and snippets server-side, so the record only
 * needs the text worth searching plus what the UI displays. A document makes
 * one record unless its collection sets `records` or `splitContent`.
 *
 * Lives here (dependency-free) because it's shared between the server-side
 * builder and the `/react` frontend entry.
 */
export interface SearchRecord extends SearchRecordInput {
  /** Slug of the collection the document belongs to. Added automatically. */
  collection: string
  /**
   * `<collection>:<id>`, the same on every record of a document. Only present
   * in an index where some collection makes several records per document.
   */
  documentID?: string
  /**
   * `<collection>:<id>` — assigned automatically, cannot be overridden. When a
   * document makes several records, the second one on end in `#1`, `#2`, …
   */
  objectID: string
  /** Position among the document's records, when it can make several. */
  recordIndex?: number
}

/**
 * Records are keyed `<collection>:<id>` so ids may repeat across collections
 * (Postgres serials) without colliding in the shared index.
 */
export const getObjectID = ({
  id,
  collectionSlug,
}: {
  collectionSlug: string
  id: unknown
}): string => `${collectionSlug}:${String(id)}`
