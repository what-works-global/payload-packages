/** The hidden field that says which store a file is in. */
export const STORED_IN = 'storedIn'

/** Set on every collection this plugin handles, so another storage plugin can't go unnoticed. */
export const ADAPTER_NAME = 'shared-uploads'

/**
 * Where `@whatworks/payload-db-copy` marks the databases it writes to: a collection in
 * MongoDB, a comment on a schema in Postgres, and `user_version` in SQLite.
 */
export const COPY_MARK = {
  id: 'mark',
  collection: '__db_copy',
  comment: 'This database is a copy.',
  schema: '__db_copy',
  version: 0x64_62_63_70,
} as const

/** How to say that a copy has become the real thing. */
export const CLEAR_MARK: Record<string, string> = {
  mongoose: `drop its "${COPY_MARK.collection}" collection`,
  postgres: `run: COMMENT ON SCHEMA ${COPY_MARK.schema} IS NULL`,
  sqlite: 'run: PRAGMA user_version = 0',
}
