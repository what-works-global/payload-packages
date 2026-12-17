import type { LooseRules, Rule } from '../../types.js'

import { DbCopyError } from '../../errors.js'
import { checkUnmatched, type Unmatched } from '../rules.js'
import { GLOBALS, INTERNAL, isOwn, MIGRATIONS, versionsOf } from './names.js'
import { pluralize } from './pluralize.js'

/** What's in a database, as far as planning needs to know. */
export type Inventory = {
  /** Collection names, and what kind each is. */
  collections: Map<string, { capped?: boolean; type: string }>
  /** The `globalType` of each global that has been saved. */
  globals: string[]
}

export type CopyPlan = {
  /** Loaded from the source, whole or filtered. */
  copy: { name: string; query?: Record<string, unknown> }[]
  /** Replaced with nothing. */
  empty: string[]
  /** Not touched, because a rule says so. */
  kept: string[]
  /** Globals share one collection, so kept ones are added to the copied ones. */
  keptGlobals: string[]
  /** Not touched, because no rule covers them. */
  leftAlone: { source: string[]; target: string[] }
  /** Has a `copy` rule, but the source has no such collection. */
  missing: string[]
  /** Anything worth saying before someone agrees to this. */
  notes: string[]
}

const isListed = (rules: LooseRules | Rule | undefined): rules is LooseRules =>
  typeof rules === 'object'

const find = (slug: string, inventory: Inventory, override?: string): string | undefined => {
  const candidates = override ? [override] : [...new Set([pluralize(slug), slug])]
  const found = candidates.filter((name) => inventory.collections.has(name))
  if (found.length > 1) {
    throw new DbCopyError(
      `"${slug}" could be ${found.map((name) => `"${name}"`).join(' or ')} in the database. Add the right one to \`names\` in the config.`,
    )
  }
  return found[0]
}

/** Works out what happens to every collection in both databases. */
export const buildPlan = ({
  collections: rules,
  globals,
  names = {},
  source,
  target,
  versions = 'latest',
}: {
  collections: LooseRules
  globals?: LooseRules | Rule
  names?: Record<string, string>
  source: Inventory
  target: Inventory
  versions?: 'all' | 'latest'
}): CopyPlan => {
  const plan: CopyPlan = {
    copy: [],
    empty: [],
    kept: [],
    keptGlobals: [],
    leftAlone: { source: [], target: [] },
    missing: [],
    notes: [],
  }
  const unmatched: Unmatched[] = []
  const seen = new Set<string>()

  /** Applies a rule to one real collection, wherever it exists. */
  const apply = (
    rule: Rule,
    {
      inSource,
      inTarget,
      query,
    }: {
      inSource?: string
      inTarget?: string
      query?: Record<string, unknown>
    },
  ): void => {
    for (const name of [inSource, inTarget]) {
      if (name) {
        seen.add(name)
      }
    }
    if (rule === 'keep') {
      if (inTarget) {
        plan.kept.push(inTarget)
      }
      return
    }
    for (const [name, inventory] of [
      [inSource, source],
      [inTarget, target],
    ] as const) {
      const kind = name ? inventory.collections.get(name) : undefined
      if (kind && (kind.type !== 'collection' || kind.capped)) {
        throw new DbCopyError(
          `"${name}" is a ${kind.capped ? 'capped collection' : kind.type}, which can't be copied or emptied. Give it the rule 'keep'.`,
        )
      }
    }
    if (rule === 'copy' && inSource) {
      plan.copy.push({ name: inSource, ...(query ? { query } : {}) })
      return
    }
    // Emptied, or copied from a source that has none of it.
    const name = inSource ?? inTarget
    if (name) {
      plan.empty.push(name)
    }
  }

  const applyTo = (slug: string, rule: Rule): void => {
    const inSource = find(slug, source, names[slug])
    const inTarget = find(slug, target, names[slug])
    if (!inSource && !inTarget && !INTERNAL.includes(slug) && rule !== 'copy') {
      const usual = names[slug] ?? pluralize(slug)
      unmatched.push({ slug, isNamed: slug in names, kind: 'collection', rule, usual })
    }
    if (rule === 'copy' && !inSource) {
      // Usually a collection that's new on this branch. The target's own is left as it is,
      // versions included.
      plan.missing.push(slug)
      for (const name of [inTarget, findVersions(slug, target)]) {
        if (name) {
          seen.add(name)
        }
      }
      return
    }
    apply(rule, { inSource, inTarget })
    applyToVersions(slug, rule)
  }

  /** Payload names versions after the collection's own name in the database, if it has one. */
  const findVersions = (slug: string, inventory: Inventory): string | undefined =>
    find(
      versionsOf(slug),
      inventory,
      names[versionsOf(slug)] ?? (names[slug] ? versionsOf(names[slug]) : undefined),
    )

  const applyToVersions = (slug: string, rule: Rule): void => {
    apply(rule, {
      inSource: findVersions(slug, source),
      inTarget: findVersions(slug, target),
      ...(versions === 'latest' ? { query: { latest: true } } : {}),
    })
  }

  const { default: fallback, ...listed } = rules
  for (const [slug, rule] of Object.entries(listed)) {
    if (rule) {
      applyTo(slug, rule)
    }
  }
  for (const slug of INTERNAL) {
    if (!listed[slug]) {
      applyTo(slug, fallback ?? 'empty')
    }
  }

  // Globals all share one collection, with a collection of versions each.
  const ruleForGlobal = (slug: string): Rule => {
    if (!isListed(globals)) {
      return globals ?? 'copy'
    }
    // With no default, one that isn't listed is left alone.
    return globals[slug] ?? globals.default ?? 'keep'
  }
  const slugs = new Set([
    ...(isListed(globals) ? Object.keys(globals).filter((name) => name !== 'default') : []),
    ...source.globals,
    ...target.globals,
  ])
  const byRule: Record<Rule, string[]> = { copy: [], empty: [], keep: [] }
  for (const slug of slugs) {
    const rule = ruleForGlobal(slug)
    byRule[rule].push(slug)
    applyToVersions(slug, rule)
  }
  const globalsIn = {
    inSource: find(GLOBALS, source),
    inTarget: find(GLOBALS, target),
  }
  if (!byRule.copy.length && !byRule.empty.length) {
    apply('keep', globalsIn)
  } else {
    plan.keptGlobals = byRule.keep.filter((slug) => target.globals.includes(slug))
    const isWhole = !byRule.keep.length && !byRule.empty.length
    apply(byRule.copy.some((slug) => source.globals.includes(slug)) ? 'copy' : 'empty', {
      ...globalsIn,
      ...(isWhole ? {} : { query: { globalType: { $in: byRule.copy } } }),
    })
  }

  // The records follow the source, so the list of migrations they've had does too.
  apply('copy', { inSource: find(MIGRATIONS, source), inTarget: find(MIGRATIONS, target) })

  const rest = (inventory: Inventory): string[] =>
    [...inventory.collections.keys()].filter(
      (name) => !seen.has(name) && !isOwn(name) && !name.startsWith('system.'),
    )
  const byDefault =
    fallback === 'empty' ? rest(target).filter((name) => !/^_.*_versions$/.test(name)) : []
  plan.notes.push(...checkUnmatched(unmatched, { collection: byDefault, global: [] }))
  if (fallback) {
    for (const name of new Set([...rest(source), ...rest(target)])) {
      apply(fallback, {
        inSource: source.collections.has(name) ? name : undefined,
        inTarget: target.collections.has(name) ? name : undefined,
      })
    }
  }
  plan.leftAlone = { source: rest(source), target: rest(target) }
  return plan
}

/** Every collection the target gets a new version of. */
export const replaced = (plan: CopyPlan): string[] => [
  ...plan.copy.map(({ name }) => name),
  ...plan.empty,
]
