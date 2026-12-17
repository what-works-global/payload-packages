/** What happens to a collection or global in the target. */
export type Rule =
  /** The source's records and indexes. */
  | 'copy'
  /** No records. */
  | 'empty'
  /** Whatever the target has now. */
  | 'keep'

/** The `Config` type Payload generates. */
export type GeneratedConfig = { collections: object; globals: object }

/** Payload's own collections. They're emptied unless a rule says otherwise. */
export type InternalCollection =
  | 'payload-jobs'
  | 'payload-kv'
  | 'payload-locked-documents'
  | 'payload-preferences'

type CollectionSlug<C extends GeneratedConfig> = Exclude<
  keyof C['collections'] & string,
  'payload-migrations'
>
type GlobalSlug<C extends GeneratedConfig> = keyof C['globals'] & string

/** A rule for every name, except those that have one anyway. */
type Every<Name extends string, Optional extends string = never> = {
  default?: undefined
} & Partial<Record<Optional, Rule>> &
  Record<Exclude<Name, Optional>, Rule>

/** A rule for everything, and any exceptions. */
type WithDefault<Default extends Rule, Name extends string> = { default: Default } & Partial<
  Record<Name, Rule>
>

/**
 * Collections can't default to `copy`, because that would also copy anything sensitive
 * that's added later.
 */
export type CollectionRules<C extends GeneratedConfig> =
  | Every<CollectionSlug<C>, InternalCollection>
  | WithDefault<'empty' | 'keep', CollectionSlug<C>>

export type GlobalRules<C extends GeneratedConfig> =
  | Every<GlobalSlug<C>>
  | Rule
  | WithDefault<Rule, GlobalSlug<C>>

export type Target<C extends GeneratedConfig = GeneratedConfig> = {
  /**
   * A command to run once the copy succeeds, such as migrations. Anything in its
   * environment that points at the `from` database points at this one instead.
   */
  after?: string
  /** Rules that are different for this target. The rest come from the usual ones. */
  collections?: { default?: 'empty' | 'keep' } & Partial<Record<CollectionSlug<C>, Rule>>
  /** Rules that are different for this target. The rest come from the usual ones. */
  globals?: ({ default?: Rule } & Partial<Record<GlobalSlug<C>, Rule>>) | Rule
  /** The connection string. */
  to: string | undefined
}

export type DbCopyConfig<C extends GeneratedConfig = GeneratedConfig> = {
  /** The usual rule for each collection. */
  collections: CollectionRules<C>
  /**
   * An image with MongoDB's dump tools, such as `mongo:8.0`. By default it builds a small one
   * of its own.
   */
  dockerImage?: string
  /** The live site's connection string. It's only ever read from. */
  from: string | undefined
  /** The usual rule for each global. Every global is copied if this is left out. */
  globals?: GlobalRules<C>
  /**
   * Database names that can't be worked out, as `{ slug: name }`. Only needed for a
   * collection or global with its own `dbName`.
   */
  names?: Partial<Record<CollectionSlug<C> | GlobalSlug<C>, string>>
  /** The Postgres schema Payload uses. Defaults to `public`. */
  schema?: string
  /**
   * Postgres and SQLite tables that aren't Payload's, as `{ table: rule }`. Any that aren't
   * listed are left alone.
   */
  tables?: Record<string, Rule>
  /** The places data can go. The names are yours: `db-copy staging` uses `staging`. */
  targets: Record<string, Target<C>>
  /** How much history to copy with each record. Defaults to `latest`. */
  versions?: 'all' | 'latest'
}

/** The config with its types removed, as the tool reads it. */
export type LooseRules = { [slug: string]: Rule | undefined; default?: Rule }

export type LooseConfig = {
  collections: LooseRules
  dockerImage?: string
  from?: string
  globals?: LooseRules | Rule
  names?: Record<string, string>
  schema?: string
  tables?: Record<string, Rule>
  targets: Record<
    string,
    { after?: string; collections?: LooseRules; globals?: LooseRules | Rule; to?: string }
  >
  versions?: 'all' | 'latest'
}
