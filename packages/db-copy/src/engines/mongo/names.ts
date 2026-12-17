/** Everything this tool adds to a target. None of it is ever copied. */
export const JOURNAL = '__db_copy'
export const NEW = '__new_'
export const OLD = '__old_'

export const GLOBALS = 'globals'
export const MIGRATIONS = 'payload-migrations'
export const INTERNAL = [
  'payload-jobs',
  'payload-kv',
  'payload-locked-documents',
  'payload-preferences',
]

export const isOwn = (name: string): boolean =>
  name === JOURNAL || name.startsWith(NEW) || name.startsWith(OLD)

export const versionsOf = (slug: string): string => `_${slug}_versions`
