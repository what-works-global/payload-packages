import type { Summary } from '../../engine.js'
import type { LooseConfig, LooseRules, Rule } from '../../types.js'

import { DbCopyError } from '../../errors.js'
import { checkUnmatched, type Kind, type Unmatched } from '../rules.js'
import { INTERNAL, MIGRATIONS, quote, snakeCase, versionsOf } from './names.js'

export type ForeignKey = {
  columns: string[]
  /** Where the database names it. */
  name?: string
  onDelete: 'cascade' | 'no action' | 'restrict' | 'set default' | 'set null'
  refColumns: string[]
  refTable: string
}

export type SqlTable = {
  columns: { isGenerated?: boolean; isNumber?: boolean; name: string; notNull: boolean }[]
  foreignKeys: ForeignKey[]
  name: string
}

export type SqlInventory = Map<string, SqlTable>

/** One table the target gets a new version of. */
export type NewTable = {
  table: string
  /** Which of the source's records to load, as a condition. Undefined is all, null is none. */
  where?: null | string
}

export type SqlPlan = {
  create: NewTable[]
  /** The target's own tables that make way and aren't replaced. */
  remove: string[]
  /** The target's tables that aren't touched, whether a rule says so or none does. */
  stay: string[]
  summary: Omit<Summary, 'links' | 'missingAre'>
  /** Versions tables that should have been limited to the latest, but nothing says which it is. */
  wholeVersions: string[]
}

/**
 * Ties a list, block or translation to its record. Payload always calls the column one of
 * these, always requires it, and always deletes the row along with the record. A field
 * that's simply named `parent` has the same column, but none of the rest.
 */
const ownerKey = (table: SqlTable): ForeignKey | undefined =>
  table.foreignKeys.find(
    ({ columns: [column, ...others], onDelete }) =>
      !others.length &&
      (column === '_parent_id' || column === 'parent_id') &&
      onDelete === 'cascade' &&
      table.columns.some(({ name, notNull }) => name === column && notNull),
  )

/** The table each table belongs to, up to the one that holds the records themselves. */
const pathToRoot = (inventory: SqlInventory, name: string): string[] => {
  const path = [name]
  for (;;) {
    const table = inventory.get(path[path.length - 1])
    const owner = table && ownerKey(table)
    if (!owner || path.includes(owner.refTable)) {
      return path
    }
    path.push(owner.refTable)
  }
}

const rootOf = (inventory: SqlInventory, name: string): string =>
  pathToRoot(inventory, name).at(-1) as string

/** Payload gives every collection two required dates, and every global two optional ones. */
const kindOf = (table: SqlTable | undefined): 'collection' | 'global' | 'other' => {
  const dates = ['created_at', 'updated_at'].map((name) =>
    table?.columns.find((column) => column.name === name),
  )
  if (dates.some((date) => !date)) {
    return 'other'
  }
  if (dates.every((date) => date?.notNull)) {
    return 'collection'
  }
  return dates.every((date) => !date?.notNull) ? 'global' : 'other'
}

/** Limits a versions table, and everything in it, to the latest version of each record. */
const latestOnly = (source: SqlInventory, table: string): string => {
  const path = pathToRoot(source, table)
  let condition = `${quote('latest')} = true`
  for (const child of path.slice(0, -1).reverse()) {
    const owner = ownerKey(source.get(child) as SqlTable) as ForeignKey
    condition = `${quote(owner.columns[0])} IN (SELECT ${quote(owner.refColumns[0])} FROM ${quote(owner.refTable)} WHERE ${condition})`
  }
  return condition
}

/**
 * Works out what happens to every table in both databases.
 *
 * A collection is many tables: one for its records, and more for its lists, blocks,
 * translations, links and versions. They're all found from the links between them, never
 * from their names, because `posts_tags` could be a list in `posts` or a collection of its
 * own.
 */
export const buildSqlPlan = ({
  collections: rules,
  globals,
  hasLatest,
  names = {},
  source,
  tables = {},
  target,
  versions = 'latest',
}: {
  collections: LooseRules
  globals?: LooseRules | Rule
  /** Versions tables that have at least one record marked as the latest. */
  hasLatest: Set<string>
  source: SqlInventory
  target: SqlInventory
} & Pick<LooseConfig, 'names' | 'tables' | 'versions'>): SqlPlan => {
  const ruleFor = new Map<string, Rule>()
  const { default: fallback, ...listed } = rules
  const summary: SqlPlan['summary'] = {
    copied: [],
    emptied: [],
    kept: [],
    leftAlone: [],
    missing: [],
    versions: false,
  }

  const add = (root: string, rule: Rule): void => {
    ruleFor.set(root, rule)
    ruleFor.set(versionsOf(root), rule)
  }
  const unmatched: Unmatched[] = []
  const addListed = (kind: Kind, slug: string, rule: Rule): void => {
    const usual = names[slug] ?? snakeCase(slug)
    add(usual, rule)
    if (!source.has(usual) && !target.has(usual)) {
      unmatched.push({ slug, isNamed: slug in names, kind, rule, usual })
    }
  }
  for (const [slug, rule] of Object.entries(listed)) {
    if (rule) {
      addListed('collection', slug, rule)
    }
  }
  for (const slug of INTERNAL) {
    if (!listed[slug]) {
      add(names[slug] ?? snakeCase(slug), fallback ?? 'empty')
    }
  }
  const globalRules = typeof globals === 'object' ? globals : undefined
  for (const [slug, rule] of Object.entries(globalRules ?? {})) {
    if (rule && slug !== 'default') {
      addListed('global', slug, rule)
    }
  }
  for (const [table, rule] of Object.entries(tables)) {
    ruleFor.set(table, rule)
  }
  // The records follow the source, so the list of migrations they've had does too.
  ruleFor.set(MIGRATIONS, 'copy')

  const otherGlobals: Rule | undefined =
    typeof globals === 'string' ? globals : globalRules ? globalRules.default : 'copy'
  const roots = new Set(
    [source, target].flatMap((inventory) =>
      [...inventory.keys()].map((name) => rootOf(inventory, name)),
    ),
  )
  // What isn't listed can still be recognised by its dates.
  const byDefault: Record<Kind, string[]> = { collection: [], global: [] }
  for (const root of roots) {
    if (!ruleFor.has(root) && !root.startsWith('_')) {
      const kind = kindOf(source.get(root) ?? target.get(root))
      const rule = kind === 'global' ? otherGlobals : kind === 'collection' ? fallback : undefined
      if (rule) {
        add(root, rule)
        if (kind !== 'other' && rule !== 'keep' && target.has(root)) {
          byDefault[kind].push(root)
        }
      }
    }
  }

  summary.notes = checkUnmatched(unmatched, byDefault)

  const tablesOf = (inventory: SqlInventory, root: string): string[] =>
    [...inventory.keys()].filter((name) => rootOf(inventory, name) === root)
  const isVersions = (root: string): boolean => root.startsWith('_') && root.endsWith('_v')

  const plan: SqlPlan = { create: [], remove: [], stay: [], summary, wholeVersions: [] }
  for (const root of [...roots].sort()) {
    const rule = ruleFor.get(root)
    const here = tablesOf(target, root)
    const there = tablesOf(source, root)
    const say = (list: keyof typeof summary) => {
      if (!isVersions(root)) {
        ;(summary[list] as string[]).push(root)
      }
    }
    if (!rule) {
      plan.stay.push(...here)
      say('leftAlone')
      continue
    }
    if (rule === 'keep' && here.length) {
      plan.stay.push(...here)
      say('kept')
      continue
    }
    if (!there.length) {
      // New on this branch. A migration would fail if it found its tables already there.
      plan.remove.push(...here)
      say('missing')
      continue
    }
    // Kept, but the target has none of it yet: its tables still have to be there.
    const isCopied = rule === 'copy'
    if (isCopied && isVersions(root)) {
      summary.versions = versions
      if (versions === 'latest' && !hasLatest.has(root)) {
        plan.wholeVersions.push(root)
      }
    }
    const isFiltered = isCopied && isVersions(root) && versions === 'latest' && hasLatest.has(root)
    plan.create.push(
      ...there.map((table) => ({
        table,
        where: isCopied ? (isFiltered ? latestOnly(source, table) : undefined) : null,
      })),
    )
    plan.remove.push(...here.filter((table) => !there.includes(table)))
    say(isCopied ? 'copied' : 'emptied')
  }

  assertLinks(plan, source, target)
  summary.cleared = clearedLinks(plan, source)
  return plan
}

/** Every copied table's links have to lead somewhere. */
const assertLinks = (plan: SqlPlan, source: SqlInventory, target: SqlInventory): void => {
  const created = new Set(plan.create.map(({ table }) => table))
  const stay = new Set(plan.stay)
  for (const { table } of plan.create) {
    for (const { refTable } of source.get(table)?.foreignKeys ?? []) {
      if (!created.has(refTable) && !stay.has(refTable) && !target.has(refTable)) {
        const root = rootOf(source, refTable)
        throw new DbCopyError(
          `"${table}" links to "${refTable}", and no rule covers "${root}". Add one for that collection. If its table has a name of its own, add it to \`names\` too. If it isn't Payload's, add \`tables: { ${root}: 'copy' }\`.`,
        )
      }
    }
  }
}

export type Cleared = { from: string; to: string }

/** A link from copied records, by the names people know. */
export const clearedLink = (source: SqlInventory, table: string, refTable: string): Cleared => ({
  from: rootOf(source, table).replace(/^_(.*)_v$/, '$1'),
  to: rootOf(source, refTable),
})

export const mergeCleared = (...lists: (Cleared[] | undefined)[]): Cleared[] => {
  const found = new Map(
    lists.flatMap((list) => (list ?? []).map((link) => [`${link.from} ${link.to}`, link] as const)),
  )
  return [...found.keys()].sort().map((name) => found.get(name) as Cleared)
}

/** Links from some tables to others that come from the same place. */
export const linksBetween = <T extends SqlTable>(
  catalog: { tables: Map<string, T> },
  from: string[],
  to: Set<string>,
): { key: T['foreignKeys'][number]; table: T }[] =>
  from.flatMap((name) => {
    const table = catalog.tables.get(name) as T
    return table.foreignKeys
      .filter(({ refTable }) => to.has(refTable))
      .map((key) => ({ key, table }))
  })

/**
 * Plans twice. Only once it's known what's being copied can the versions tables be looked
 * into, because the login may not be allowed to read the rest.
 */
export const planTables = async ({
  config,
  has,
  run,
  source,
  target,
}: {
  config: LooseConfig
  /** Whether the source has any records like this. */
  has: (table: string, where: string) => Promise<boolean>
  run: { collections: LooseRules; globals?: LooseRules | Rule; tables?: Record<string, Rule> }
  source: SqlInventory
  target: SqlInventory
}): Promise<SqlPlan> => {
  const { names, versions } = config
  const { collections, globals, tables } = run
  const args = { collections, globals, names, source, tables, target, versions }
  const hasLatest = new Set<string>()
  for (const { table, where } of buildSqlPlan({ ...args, hasLatest }).create) {
    if (
      where !== null &&
      table.startsWith('_') &&
      source.get(table)?.columns.some(({ name }) => name === 'latest') &&
      (await has(table, 'latest = true'))
    ) {
      hasLatest.add(table)
    }
  }
  return buildSqlPlan({ ...args, hasLatest })
}

/** The links to what's emptied, which is sure to be missing. */
const clearedLinks = (plan: SqlPlan, source: SqlInventory): Cleared[] => {
  const loads = new Map(plan.create.map(({ table, where }) => [table, where]))
  return mergeCleared(
    plan.create.flatMap(({ table, where }) =>
      where === null
        ? []
        : (source.get(table)?.foreignKeys ?? [])
            .filter(({ refTable }) => loads.get(refTable) === null)
            .map(({ refTable }) => clearedLink(source, table, refTable)),
    ),
  )
}

/**
 * How to tell that a record is the same one in two databases. Both can have a user number 1,
 * and they're different people. So a number only counts along with the moment the record was
 * made, and not at all where that isn't kept. Other ids are never used twice.
 */
export type Matching = 'id' | 'id and date' | 'never'

export const matchingOf = (
  { columns, refTable }: { columns: string[]; refTable: string },
  ...inventories: SqlInventory[]
): Matching => {
  const tables = inventories.flatMap((inventory) => inventory.get(refTable) ?? [])
  const isNumbered = tables.some((table) =>
    table.columns.some(({ name, isNumber }) => isNumber && columns.includes(name)),
  )
  if (!isNumbered) {
    return 'id'
  }
  const hasDates = tables.every((table) => table.columns.some(({ name }) => name === 'created_at'))
  return hasDates && tables.length === inventories.length ? 'id and date' : 'never'
}

/**
 * Finds records whose link leads nowhere, or to a different record from the one it meant.
 * The names are already quoted.
 */
export const brokenWhere = ({
  at,
  key,
  matching,
  records,
  twins,
}: {
  /** The linking table, as the statement calls it. */
  at: string
  key: Pick<ForeignKey, 'columns' | 'refColumns'>
  matching: Matching
  /** What the link would lead to. Null if there's nothing. */
  records: null | string
  /** The other database's version of the same table, with at least its ids and dates. */
  twins: null | string
}): string => {
  const isSet = key.columns.map((column) => `${at}.${quote(column)} IS NOT NULL`).join(' AND ')
  if (records === null || matching === 'never' || (matching === 'id and date' && !twins)) {
    return isSet
  }
  const leadsTo = key.columns
    .map((column, index) => `r.${quote(key.refColumns[index])} = ${at}.${quote(column)}`)
    .join(' AND ')
  const isTwin = key.refColumns.map((column) => `o.${quote(column)} = r.${quote(column)}`)
  const join =
    matching === 'id and date'
      ? ` JOIN ${twins} AS o ON ${[...isTwin, 'o.created_at = r.created_at'].join(' AND ')}`
      : ''
  return `${isSet} AND NOT EXISTS (SELECT 1 FROM ${records} AS r${join} WHERE ${leadsTo})`
}

/** Links that go between something that stays and something that's replaced, either way. */
export const crossingLinks = <T extends SqlTable>(
  plan: SqlPlan,
  source: Map<string, T>,
  target: Map<string, T>,
): {
  /** From what stays to what's replaced. */
  toReplaced: { key: T['foreignKeys'][number]; matching: Matching; table: T }[]
  /** From copied records to what stays. */
  toStaying: {
    key: T['foreignKeys'][number]
    matching: Matching
    table: T
    where?: null | string
  }[]
} => {
  const changing = new Set([...plan.create.map(({ table }) => table), ...plan.remove])
  const stay = new Set(plan.stay)
  const match = (key: ForeignKey) =>
    matchingOf({ columns: key.refColumns, refTable: key.refTable }, source, target)
  return {
    toReplaced: plan.stay.flatMap((name) => {
      const table = target.get(name) as T
      return table.foreignKeys
        .filter(({ refTable }) => changing.has(refTable))
        .map((key) => ({ key, matching: match(key), table }))
    }),
    toStaying: plan.create.flatMap(({ table: name, where }) => {
      const table = source.get(name) as T
      return table.foreignKeys
        .filter(({ refTable }) => stay.has(refTable))
        .map((key) => ({ key, matching: match(key), table, where }))
    }),
  }
}

/** Whether losing what it points at would leave a record that isn't allowed to exist. */
export const isRequired = (table: SqlTable, key: ForeignKey): boolean =>
  key.onDelete !== 'cascade' &&
  (key.onDelete !== 'set null' ||
    key.columns.every((column) =>
      table.columns.some(({ name, notNull }) => name === column && notNull),
    ))

/**
 * Copied records that need something the copy leaves behind, such as a post whose author
 * is required when users are emptied. Returns what to count in the source.
 */
export const requiredLinks = (
  plan: SqlPlan,
  source: SqlInventory,
): { key: ForeignKey; table: string; where?: string }[] => {
  const loads = new Map(plan.create.map(({ table, where }) => [table, where]))
  return plan.create.flatMap(({ table, where }) =>
    where === null
      ? []
      : (source.get(table) as SqlTable).foreignKeys
          .filter(
            (key) =>
              loads.get(key.refTable) === null && isRequired(source.get(table) as SqlTable, key),
          )
          .map((key) => ({ key, table, where })),
  )
}

export const explainRequired = (
  problems: { table: string; to: string }[],
  why = 'which is being emptied',
): string =>
  `Some records can't be copied without something that's being left behind:\n\n${problems
    .map(({ table, to }) => `  "${table}" needs its "${to}", ${why}`)
    .join('\n')}\n\nGive both the same rule: copy them, or empty them.`

export const explainKept = ({
  from,
  records,
  to,
}: {
  from: string
  records: number
  to: string
}): string =>
  `${records} kept ${records === 1 ? 'record' : 'records'} in "${from}" need a "${to}" that's about to be replaced. Give both the same rule.`
