import type { Config, Payload } from 'payload'

import { buildConfig, getPayload } from 'payload'

/** A site with every kind of field that gets a table, column or link of its own. */
export const siteConfig: Pick<Config, 'collections' | 'globals' | 'localization'> = {
  collections: [
    {
      slug: 'roles',
      fields: [
        { name: 'name', type: 'text', unique: true },
        { name: 'permissions', type: 'select', hasMany: true, options: ['read', 'write'] },
      ],
    },
    {
      slug: 'users',
      auth: true,
      fields: [{ name: 'roles', type: 'relationship', hasMany: true, relationTo: 'roles' }],
    },
    // Stored as two_factors, and can't exist without its user.
    {
      slug: 'twoFactors',
      fields: [
        { name: 'secret', type: 'text' },
        { name: 'user', type: 'relationship', relationTo: 'users', required: true },
      ],
    },
    {
      slug: 'media',
      fields: [
        { name: 'alt', type: 'text' },
        { name: 'filename', type: 'text' },
        { name: 'createdBy', type: 'relationship', relationTo: 'users' },
      ],
    },
    {
      slug: 'pages',
      fields: [
        { name: 'title', type: 'text', localized: true },
        { name: 'slug', type: 'text', unique: true },
        { name: 'createdBy', type: 'relationship', relationTo: 'users' },
        // Its column is called parent_id, like the ones that tie a list to its record.
        { name: 'parent', type: 'relationship', relationTo: 'pages' },
        { name: 'related', type: 'relationship', hasMany: true, relationTo: ['pages', 'users'] },
        { name: 'tags', type: 'text', hasMany: true },
        { name: 'scores', type: 'number', hasMany: true },
        { name: 'audience', type: 'select', hasMany: true, options: ['public', 'staff'] },
        { name: 'kind', type: 'select', options: ['basic', 'landing'] },
        {
          name: 'links',
          type: 'array',
          fields: [
            { name: 'label', type: 'text' },
            { name: 'children', type: 'array', fields: [{ name: 'url', type: 'text' }] },
          ],
        },
        {
          name: 'layout',
          type: 'blocks',
          blocks: [
            {
              slug: 'hero',
              fields: [
                { name: 'heading', type: 'text', localized: true },
                { name: 'image', type: 'upload', relationTo: 'media' },
              ],
            },
          ],
        },
        { name: 'extra', type: 'json' },
        { name: 'published', type: 'date' },
      ],
      versions: { drafts: true },
    },
    { slug: 'activity-log', fields: [{ name: 'ip', type: 'text' }] },
  ],
  globals: [
    {
      slug: 'header',
      fields: [
        { name: 'logo', type: 'upload', relationTo: 'media' },
        { name: 'items', type: 'array', fields: [{ name: 'label', type: 'text' }] },
      ],
      versions: { drafts: true },
    },
    { slug: 'analytics', fields: [{ name: 'tag', type: 'text' }] },
  ],
  localization: { defaultLocale: 'en', locales: ['en', 'fr'] },
}

// Payload's uploads need files. Nothing here does, so `media` is an ordinary collection.
const withoutUploads = (config: typeof siteConfig): typeof siteConfig =>
  JSON.parse(JSON.stringify(config).replaceAll('"type":"upload"', '"type":"relationship"'))

let count = 0

export const startPayload = async (
  db: Config['db'],
  changes: (config: typeof siteConfig) => typeof siteConfig = (config) => config,
): Promise<Payload> => {
  const config = buildConfig({
    ...changes(withoutUploads(siteConfig)),
    db,
    logger: { options: { level: 'silent' } } as never,
    secret: 'secret',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  return getPayload({ config, key: `db-copy-${++count}` } as never)
}
