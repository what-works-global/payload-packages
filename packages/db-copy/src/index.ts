import type { DbCopyConfig, GeneratedConfig } from './types.js'

/**
 * Types a `db-copy.config.ts`. Pass the `Config` type Payload generates, so a missing or
 * misspelled collection is an error in your editor.
 */
export const defineConfig = <C extends GeneratedConfig>(config: DbCopyConfig<C>): DbCopyConfig<C> =>
  config

export type {
  CollectionRules,
  Database,
  DbCopyConfig,
  GeneratedConfig,
  GlobalRules,
  InternalCollection,
  Login,
  Rule,
  Uri,
} from './types.js'
