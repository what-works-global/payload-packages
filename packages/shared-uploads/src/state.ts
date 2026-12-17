import type { Payload, PayloadRequest } from 'payload'

import { COPY_MARK } from './constants.js'

/** The parts of each database adapter that are needed to look for the mark. */
type Databases = {
  client?: { execute?: (sql: string) => Promise<{ rows: unknown[] }> }
  connection?: {
    db?: {
      collection: (name: string) => { findOne: (query: object) => Promise<null | object> }
    }
  }
  drizzle?: unknown
  execute?: (args: { drizzle: unknown; raw: string }) => Promise<{ rows: unknown[] }>
  sessions?: Record<string, { db: unknown } | undefined>
}

/** Whether `@whatworks/payload-db-copy` wrote this database. */
export const hasCopyMark = async (payload: Payload, req?: PayloadRequest): Promise<boolean> => {
  const db = payload.db as unknown as Databases
  const { name } = payload.db
  if (name === 'mongoose' && db.connection?.db) {
    const marks = db.connection.db.collection(COPY_MARK.collection)
    return Boolean(await marks.findOne({ _id: COPY_MARK.id }))
  }
  if (name === 'postgres' && db.execute) {
    // On the request's own connection. It could be holding the only one there is.
    const transaction = await req?.transactionID
    const session = transaction === undefined ? undefined : db.sessions?.[transaction]?.db
    const { rows } = await db.execute({
      drizzle: session ?? db.drizzle,
      raw: `SELECT 1 FROM pg_namespace WHERE nspname = '${COPY_MARK.schema}' AND obj_description(oid, 'pg_namespace') = '${COPY_MARK.comment}'`,
    })
    return rows.length > 0
  }
  // Cloudflare's D1 calls itself SQLite too, but `db-copy` can't write to it.
  if (name === 'sqlite' && typeof db.client?.execute === 'function') {
    const { rows } = await db.client.execute('PRAGMA user_version')
    return (
      Number((rows[0] as { user_version?: bigint | number })?.user_version) === COPY_MARK.version
    )
  }
  return false
}

/**
 * Whether the database is a marked copy although the current store is the one that owns the
 * original files. Someone has the environment wrong, so nothing is added or deleted.
 */
export type CopyCheck = (req: PayloadRequest) => Promise<boolean>

/**
 * Asked for each write rather than once at start-up. Payload's hot reload swaps in a new
 * config without running `onInit`, and a database can be copied into while the app runs.
 */
export const createCopyCheck = (isOwner: boolean): CopyCheck => {
  const answers = new WeakMap<PayloadRequest, Promise<boolean>>()
  return (req) => {
    if (!isOwner) {
      return Promise.resolve(false)
    }
    const answer = answers.get(req) ?? hasCopyMark(req.payload, req)
    answers.set(req, answer)
    return answer
  }
}

const DELETING = 'sharedUploadsDeleting'

/**
 * The full stored record of each document being deleted in this request. What reaches
 * `afterDelete` can be missing fields, when the caller used `select` or another hook
 * changed it, and a path worked out from half a record could be the wrong one.
 */
export const deletingRecords = (req: PayloadRequest): Map<string, unknown> => {
  req.context ??= {}
  const existing = req.context[DELETING]
  if (existing instanceof Map) {
    return existing as Map<string, unknown>
  }
  const created = new Map<string, unknown>()
  req.context[DELETING] = created
  return created
}
