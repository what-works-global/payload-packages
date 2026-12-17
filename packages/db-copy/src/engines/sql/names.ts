// Payload names its tables with the `to-snake-case` package. This is what it does, for the
// names a collection can have.

const SEPARATOR = /[\W_]+(.|$)/g

const splitCamel = (name: string): string =>
  name.replace(
    /(.)([A-Z]+)/g,
    (_, previous: string, capitals: string) =>
      `${previous} ${capitals.toLowerCase().split('').join(' ')}`,
  )

/** `twoFactors` is stored as `two_factors`, and `activity-log` as `activity_log`. */
export const snakeCase = (name: string): string => {
  const words = /[_\-.:]/.test(name)
    ? name.replace(SEPARATOR, (_, next: string) => (next ? ` ${next}` : '')) || name
    : /[a-z][A-Z]|[A-Z][a-z]/.test(name)
      ? splitCamel(name)
      : name
  return words
    .toLowerCase()
    .replace(SEPARATOR, (_, next: string) => (next ? ` ${next}` : ''))
    .trim()
    .replace(/\s/g, '_')
}

export const versionsOf = (table: string): string => `_${table}_v`

export const MIGRATIONS = 'payload_migrations'
export const INTERNAL = [
  'payload-jobs',
  'payload-kv',
  'payload-locked-documents',
  'payload-preferences',
]

/** Puts a name in a statement. Both databases take double quotes. */
export const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`
