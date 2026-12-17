import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeDeleteHook,
  CollectionConfig,
  PayloadRequest,
} from 'payload'

import type { CopyCheck } from './state.js'
import type { StoreMap } from './stores.js'
import type { UploadRecord } from './types.js'

import { SharedUploadsError } from './errors.js'
import { deletingRecords } from './state.js'
import { filenamesOf, folderOf, isInside, keyIn, storeOf } from './stores.js'

/**
 * Whether this environment may delete a record's files. Both have to be true:
 *
 * 1. The record says its file is in the current store.
 * 2. Every path the plugin would touch is inside the current store.
 *
 * The first alone isn't enough. Payload can save a file to one path and work out another
 * when deleting it, and the second can be a file that belongs to production.
 */
const mayDelete = ({
  slug,
  map,
  record,
  req,
}: {
  map: StoreMap
  record: null | undefined | UploadRecord
  req: PayloadRequest
  slug: string
}): boolean => {
  if (!record || storeOf(map, record)?.name !== map.current.name) {
    return false
  }
  const outside = filenamesOf(record)
    .map((filename) => keyIn(map, map.current, slug, folderOf(record), filename))
    .filter((key) => !isInside(map, map.current, key))
  if (outside.length > 0) {
    req.payload.logger.warn(
      `[shared-uploads] Left ${outside.join(', ')} in place. The ${slug} record says it's in "${map.current.name}", but that path belongs to another store.`,
    )
    return false
  }
  return true
}

/**
 * The hooks the official plugin adds. It deletes from the first two. The third first
 * appeared in the versions this package supports: before it, filenames could clash and an
 * edited copy could show production's original.
 */
const EXPECTED_HOOKS = ['afterChange', 'afterDelete', 'beforeOperation'] as const

type HookKind = (typeof EXPECTED_HOOKS)[number]

/**
 * With local disk as the current store, the storage plugin is told to stay off and only add
 * its fields. One that doesn't listen would delete from the bucket with nothing guarding it.
 */
export const assertIdle = (
  before: CollectionConfig | undefined,
  after: CollectionConfig | undefined,
): void => {
  const added = Object.entries(after?.hooks ?? {}).some(([kind, hooks]) => {
    const existing = new Set<unknown>(
      (before?.hooks as Record<string, unknown[]> | undefined)?.[kind] ?? [],
    )
    return Array.isArray(hooks) && hooks.some((hook) => !existing.has(hook))
  })
  if (added) {
    throw new SharedUploadsError(
      `The storage plugin added hooks to "${after?.slug}" although it was turned off, so it could change files in the bucket from here. A store's \`createPlugin\` has to pass \`enabled\` on to the plugin.`,
    )
  }
}

const hooksOf = (collection: CollectionConfig | undefined, kind: HookKind): unknown[] =>
  collection?.hooks?.[kind] ?? []

/**
 * Puts a check in front of the two hooks the official plugin deletes files from. They're
 * found by comparing each collection before and after the plugin ran, never by position.
 */
export const guardCollection = ({
  after,
  before,
  isMislabelledCopy,
  map,
}: {
  after: CollectionConfig
  before: CollectionConfig
  isMislabelledCopy: CopyCheck
  map: StoreMap
}): CollectionConfig => {
  const { slug } = after
  for (const kind of EXPECTED_HOOKS) {
    const existing = new Set(hooksOf(before, kind))
    if (hooksOf(after, kind).filter((hook) => !existing.has(hook)).length !== 1) {
      throw new SharedUploadsError(
        `The storage plugin didn't add exactly one ${kind} hook to "${slug}", so it can't be guarded. This package needs Payload 3.94.2 or later, below 4.`,
      )
    }
  }
  const existing = new Set([...hooksOf(before, 'afterChange'), ...hooksOf(before, 'afterDelete')])

  const rememberRecord: CollectionBeforeDeleteHook = async ({ id, req }) => {
    const record = await req.payload.db.findOne({
      collection: slug,
      req,
      where: { id: { equals: id } },
    })
    if (record) {
      deletingRecords(req).set(`${slug}:${id}`, record)
    }
  }

  return {
    ...after,
    hooks: {
      ...after.hooks,
      afterChange: after.hooks?.afterChange?.map((hook): CollectionAfterChangeHook => {
        if (existing.has(hook)) {
          return hook
        }
        return async (args) => {
          if (await isMislabelledCopy(args.req)) {
            return args.doc
          }
          // This hook also saves the new file, so it always runs. It just isn't told about a
          // previous file it must not delete.
          return hook(
            mayDelete({ slug, map, record: args.previousDoc as UploadRecord, req: args.req })
              ? args
              : { ...args, previousDoc: undefined as never },
          )
        }
      }),
      afterDelete: after.hooks?.afterDelete?.map((hook): CollectionAfterDeleteHook => {
        if (existing.has(hook)) {
          return hook
        }
        return async (args) => {
          const id = `${slug}:${args.id}`
          const record = deletingRecords(args.req).get(id) as undefined | UploadRecord
          deletingRecords(args.req).delete(id)
          if (
            record &&
            !(await isMislabelledCopy(args.req)) &&
            mayDelete({ slug, map, record, req: args.req })
          ) {
            await hook({ ...args, doc: record as never })
          }
          return args.doc
        }
      }),
      beforeDelete: [...(after.hooks?.beforeDelete ?? []), rememberRecord],
    },
  }
}
