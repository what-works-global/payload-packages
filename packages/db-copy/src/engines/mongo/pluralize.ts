// Mongoose's rules for turning a model name into a collection name, from
// mongoose/lib/helpers/pluralize.js (MIT). Payload leaves them on, so `twoFactors` is
// stored as `twofactors` and `activity-log` as `activity-logs`.

const RULES: [RegExp, string][] = [
  [/human$/gi, 'humans'],
  [/(m)an$/gi, '$1en'],
  [/(pe)rson$/gi, '$1ople'],
  [/(child)$/gi, '$1ren'],
  [/^(ox)$/gi, '$1en'],
  [/(ax|test)is$/gi, '$1es'],
  [/(octop|vir)us$/gi, '$1i'],
  [/(alias|status)$/gi, '$1es'],
  [/(bu)s$/gi, '$1ses'],
  [/(buffal|tomat|potat)o$/gi, '$1oes'],
  [/([ti])um$/gi, '$1a'],
  [/sis$/gi, 'ses'],
  [/(?:([^f])fe|([lr])f)$/gi, '$1$2ves'],
  [/(hive)$/gi, '$1s'],
  [/([^aeiouy]|qu)y$/gi, '$1ies'],
  [/(x|ch|ss|sh)$/gi, '$1es'],
  [/(matr|vert|ind)ix|ex$/gi, '$1ices'],
  [/([m|l])ouse$/gi, '$1ice'],
  [/(kn|w|l)ife$/gi, '$1ives'],
  [/(quiz)$/gi, '$1zes'],
  [/^goose$/i, 'geese'],
  [/s$/gi, 's'],
  [/([^a-z])$/, '$1'],
  [/$/g, 's'],
]

const UNCOUNTABLE = new Set(
  'advice energy excretion digestion cooperation health justice labour machinery equipment information pollution sewage paper money species series rain rice fish sheep moose deer news expertise status media'.split(
    ' ',
  ),
)

export const pluralize = (name: string): string => {
  const lower = name.toLowerCase()
  if (UNCOUNTABLE.has(lower)) {
    return lower
  }
  // `search` ignores `lastIndex`, which these shared global expressions would keep.
  const rule = RULES.find(([pattern]) => lower.search(pattern) !== -1)
  return rule ? lower.replace(rule[0], rule[1]) : lower
}
