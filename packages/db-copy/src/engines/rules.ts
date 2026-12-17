import type { Rule } from '../types.js'

import { DbCopyError } from '../errors.js'

export type Kind = 'collection' | 'global'

export type Unmatched = {
  /** Whether the config already gives its real name. */
  isNamed: boolean
  kind: Kind
  rule: Rule
  slug: string
  /** The name it was looked for by. */
  usual: string
}

/**
 * Rules for something neither database has. That's normal for a collection that's new on a
 * branch. But it's also what a wrong name looks like, and then the real one gets the default
 * rule instead. For `keep`, that could empty the very thing it was meant to protect.
 */
export const checkUnmatched = (
  unmatched: Unmatched[],
  /** What the target has that the default rule will replace. */
  byDefault: Record<Kind, string[]>,
): string[] => {
  const atRisk = unmatched.find(
    ({ isNamed, kind, rule }) => rule === 'keep' && !isNamed && byDefault[kind].length,
  )
  if (atRisk) {
    const { slug, kind, usual } = atRisk
    const others = byDefault[kind]
    throw new DbCopyError(
      `"${slug}" has the rule 'keep', but neither database has anything called "${usual}". These have no rule of their own, so they'd be replaced: ${others.join(', ')}.\n\nIf one of them is "${slug}", add \`names: { '${slug}': '${others[0]}' }\` to the config. If not, add \`names: { '${slug}': '${usual}' }\`.`,
    )
  }
  return unmatched.length
    ? [
        `These have a rule, but neither database has them: ${unmatched.map(({ slug }) => slug).join(', ')}. That's fine if they're new. If one has a name of its own in the database, add it to \`names\`.`,
      ]
    : []
}

export const wholeVersionsNote = (names: string[]): string[] =>
  names.length
    ? [
        `Every version is copied for these, because Payload hasn't marked which is the latest: ${names.join(', ')}`,
      ]
    : []
