import type { PayloadRequest, SanitizedCollectionConfig } from 'payload'

import type { AlgoliaSearchContext, BlocksMap, SearchRecord, SearchRecordInput } from './types.js'

import { extractDocumentText } from './extractText.js'
import { isGroupedIndex, makesSeveralRecords } from './indexContexts.js'
import { loadLexicalConverter } from './richText.js'
import { getObjectID } from './shared.js'
import { splitText } from './splitText.js'

const toText = (value: unknown): string | undefined => {
  if (typeof value === 'string' && value.trim()) {
    return value
  }
  if (typeof value === 'number') {
    return String(value)
  }
  return undefined
}

type Breadcrumb = { label?: unknown; url?: unknown }

/**
 * Nested-docs stores the full path of a document as the `url` of its last
 * breadcrumb — the same rule sites use to route to the doc — which makes it
 * the right default `path` when no `getPath` is supplied (or it returns nothing).
 */
const breadcrumbPath = (doc: Record<string, unknown>): string | undefined => {
  const crumbs = doc.breadcrumbs
  if (!Array.isArray(crumbs) || crumbs.length === 0) {
    return undefined
  }
  const url = (crumbs[crumbs.length - 1] as Breadcrumb | undefined)?.url
  return typeof url === 'string' && url ? url : undefined
}

/** Breadcrumb labels, only when there is an actual trail (more than one). */
const breadcrumbLabels = (doc: Record<string, unknown>): string[] | undefined => {
  const crumbs = doc.breadcrumbs
  if (!Array.isArray(crumbs)) {
    return undefined
  }
  const labels = crumbs
    .map((crumb) => (crumb as Breadcrumb | undefined)?.label)
    .filter((label): label is string => typeof label === 'string' && label.trim() !== '')
  return labels.length > 1 ? labels : undefined
}

export interface BuildRecordArgs {
  /** Registered blocks map; defaults to `req.payload.blocks` when available. */
  blocks?: BlocksMap
  collection: SanitizedCollectionConfig
  context: AlgoliaSearchContext
  doc: Record<string, unknown>
  req?: PayloadRequest
}

/**
 * The best-effort record: title / path / breadcrumbs / compressed content. With
 * `splitContent` the content is complete, one paragraph per line.
 */
export const buildDefaultRecord = ({
  blocks,
  collection,
  context,
  doc,
  req,
}: BuildRecordArgs): SearchRecord => {
  const slug = collection.slug
  const collectionOptions = context.collections[slug] ?? {}

  const useAsTitle = collection.admin?.useAsTitle
  const titleField =
    useAsTitle && useAsTitle !== 'id'
      ? useAsTitle
      : typeof doc.title === 'string'
        ? 'title'
        : undefined
  const title = titleField ? toText(doc[titleField]) : undefined

  const exclude = [...(collectionOptions.excludeFields ?? context.excludeFields)]
  if (titleField) {
    exclude.push(titleField)
  }

  const getPath = collectionOptions.getPath ?? context.getPath
  const path = toText(getPath?.({ collection, doc, req })) ?? breadcrumbPath(doc)
  const breadcrumbs = breadcrumbLabels(doc)

  const content = extractDocumentText({
    blocks: blocks ?? (req?.payload as unknown as { blocks?: BlocksMap } | undefined)?.blocks,
    data: doc,
    exclude,
    fields: collection.fields,
    keepParagraphs: collectionOptions.splitContent,
    limit: collectionOptions.splitContent
      ? undefined
      : (collectionOptions.contentLimit ?? context.contentLimit),
    richTextToText: context.richTextToText,
  })

  return {
    ...(title !== undefined ? { title } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(breadcrumbs !== undefined ? { breadcrumbs } : {}),
    ...(content ? { content } : {}),
    collection: slug,
    objectID: getObjectID({ id: doc.id, collectionSlug: slug }),
  }
}

/**
 * Give each record the keys that deletes and per-collection reindexes rely on.
 * They are applied last, so a transform can't override them.
 *
 * The document's id also goes into `_tags`, because Algolia can always filter
 * on that: removing an unpublished document's records must not depend on an
 * index setting having been pushed first.
 */
const assignKeys = (
  records: SearchRecordInput[],
  { collection, context, doc }: BuildRecordArgs,
): SearchRecord[] => {
  const slug = collection.slug
  const documentID = getObjectID({ id: doc.id, collectionSlug: slug })
  const group = isGroupedIndex(context.collections) ? { documentID } : {}
  if (!makesSeveralRecords(context.collections[slug])) {
    return records.map((record) => ({
      ...record,
      ...group,
      collection: slug,
      objectID: documentID,
    }))
  }
  return records.map((record, recordIndex) => ({
    ...record,
    ...group,
    _tags: [...new Set([documentID, ...[record._tags ?? []].flat()])],
    collection: slug,
    objectID: recordIndex === 0 ? documentID : `${documentID}#${recordIndex}`,
    recordIndex,
  }))
}

const splitContent = (record: SearchRecordInput, maxBytes: number): SearchRecordInput[] => {
  if (typeof record.content !== 'string') {
    return [record]
  }
  const parts = splitText(record.content, maxBytes)
  if (parts.length === 0) {
    return [record]
  }
  return parts.map((part) => ({ ...record, content: part.replace(/\s+/g, ' ') }))
}

/**
 * Every record a document makes: the default one run through the collection's
 * `record` / `records` transform, then divided when `splitContent` is on.
 * Empty when the document should be kept out of the index.
 */
export const buildSearchRecords = async (args: BuildRecordArgs): Promise<SearchRecord[]> => {
  // make sure the (memoized) Lexical plaintext converter had a chance to load
  await loadLexicalConverter()
  const defaultRecord = buildDefaultRecord(args)
  const options = args.context.collections[args.collection.slug] ?? {}
  const transformArgs = {
    collection: args.collection,
    defaultRecord,
    doc: args.doc,
    req: args.req,
  }

  let records: null | SearchRecordInput[] | undefined
  if (options.records) {
    records = await options.records(transformArgs)
  } else if (options.record) {
    const record = await options.record(transformArgs)
    records = record && [record]
  }
  if (records === null) {
    return []
  }
  records ??= [defaultRecord]

  if (options.splitContent) {
    const maxBytes = options.contentLimit ?? args.context.contentLimit
    records = records.flatMap((record) => splitContent(record, maxBytes))
  }
  return assignKeys(records, args)
}

/**
 * The document's record, or `null` when it should be kept out of the index.
 * Only the first one for a collection that makes several; see
 * {@link buildSearchRecords}.
 */
export const buildSearchRecord = async (args: BuildRecordArgs): Promise<null | SearchRecord> =>
  (await buildSearchRecords(args))[0] ?? null
