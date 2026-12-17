# @whatworks/payload-shared-uploads

<a href="https://whatworks.com.au/?utm_source=github.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/blackbanner.svg">
    <img alt="@whatworks/payload-shared-uploads" src="../../assets/whitebanner.svg">
  </picture>
</a>

&nbsp;

See production's uploads in every environment, without copying them or being able to delete them.

When you copy a [Payload](https://payloadcms.com) site's database to your laptop or to staging, you get a record of every image but none of the files. This plugin shows them from where they already are, and makes sure each environment can only delete files it stored itself.

- **Nothing to download.** A copied site shows production's images, thumbnails and private files straight away.
- **Production's files are safe.** Delete, replace, crop, duplicate or bulk-delete as you like. Only the copy's record changes.
- **New uploads go to their own place:** local disk in development, and a separate bucket or folder for staging.
- **Any number of environments,** with any names.
- **Still the official storage plugin.** It does all the uploading, including large files sent straight to the bucket. This adds a thin layer around it.

To copy the database, use it with [`@whatworks/payload-db-copy`](../db-copy).

## Install

```sh
pnpm add @whatworks/payload-shared-uploads @payloadcms/storage-s3 @payloadcms/plugin-cloud-storage
```

Needs Payload 3.94.2 or later, below 4. Keep the two `@payloadcms` packages on the same version as `payload`.

## Set up

Replace your `s3Storage` plugin with this:

```ts
import { sharedUploads } from '@whatworks/payload-shared-uploads'
import { s3Store } from '@whatworks/payload-shared-uploads/s3'

sharedUploads({
  // Which store this environment uses.
  current: process.env.APP_ENV,

  // The same as in s3Storage
  collections: {
    media: { prefix: 'public', disablePayloadAccessControl: true },
    documents: { prefix: 'private' },
  },
  clientUploads: true,

  // Every place files can be. `development`, on local disk, is added for you.
  stores: {
    production: s3Store({
      bucket: 'acme-production',
      region: 'ap-southeast-2',
      credentials: productionKeys,
    }),
    staging: s3Store({
      bucket: 'acme-staging',
      region: 'ap-southeast-2',
      credentials: stagingKeys,
    }),
  },
})
```

Files can be **seen** from any store, but only **added or deleted** in the current one.

On Postgres or SQLite, this adds a `stored_in` column to each collection, and the official plugin's own columns if they aren't there, so create a migration. They're the same in every environment.

### Say which environment you're in

`current` is always required, and an empty or unknown name stops the app. It's never guessed, because a wrong guess could delete production's files.

**Don't use `NODE_ENV`.** It's `production` for a production build on your laptop, and for a Vercel preview.

Two stores can't have the same bucket, because each would delete the other's files. The app doesn't start if they do. To share one, use a folder:

### Staging in production's bucket

Staging can use a folder in production's bucket instead of its own:

```ts
staging: { in: 'production', folder: 'staging', credentials: stagingKeys }
```

**Give it a key that can only change that folder.** With its own bucket, staging has no way to reach production's files. Here, this plugin is the only thing stopping it, so the key is your second line of defence.

### Keys

`credentials` are whatever this environment holds for that store. The safest set-up is a key that can write to the current store, and one that can only read from the others. Reading is only needed for private files, because public ones load from their normal address.

## Options

| Option                 | What it's for                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `current`              | The store this environment uses                                                                                    |
| `stores`               | Every place files can be: `s3Store()`, `localDisk()`, or a folder in another store                                 |
| `unlabelled`           | The store that owns your existing files. Defaults to `'production'`, and is required if no store has that name     |
| `collections`          | As in the official plugin. `generateFileURL` is also given the `store` and the file's full `key`                   |
| `clientUploads`        | As in the official plugin                                                                                          |
| `signedDownloads`      | As in the official plugin. It also applies to collections with options of their own, unless they set it themselves |
| `useCompositePrefixes` | As in the official plugin                                                                                          |

`s3Store` takes `bucket`, `region`, `endpoint`, `credentials`, `acl`, `url` for a CDN or custom domain, and `config` for anything else the AWS client takes.

`localDisk` takes an optional `dir`. Without it, files go in each collection's `staticDir`.

## Finding a file from your own code

Code that builds a path from a bucket name and `prefix` is wrong for any file in another store. Use `locateUpload`:

```ts
import { locateUpload } from '@whatworks/payload-shared-uploads'

const file = await locateUpload({ payload, collection: 'documents', doc })
// { store: 'production', bucket: 'acme-production', key: 'private/…/report.pdf', url, read }

const response = await file.read() // from a bucket or from disk
```

It doesn't check who's asking, so check access first.

## How it works

A hidden field, `storedIn`, records which store each file is in. It's blank for production's, so your existing files need no changes.

- **Addresses** are worked out from the record each time it's read, so one collection can hold files from several stores.
- **In development** the storage plugin is turned off, so nothing can write to a bucket, whatever the keys allow. To crop or duplicate one of production's images, its file is downloaded first.
- **Deleting** goes through a check on every bucket. The file has to be labelled as ours, **and** its path has to be inside our store. If either is wrong, the record is deleted and the file stays.

The app refuses to start if that check can't be trusted: if another storage plugin is handling the same collection, or if the official one doesn't work the way this version expects. Other plugins are looked for again before each change, in case start-up was skipped.

It can't stop code that talks to the bucket directly, or anything you do with `current` set to production.

If you run production's environment on a copied database by mistake, and [`db-copy`](../db-copy) made the copy, uploads and deletes are turned off and the log says why. That includes cropping and duplicating. It's checked for each change, so hot reload can't turn it off.

## Moving from `@whatworks/payload-switch-env`

1. Replace both `s3Storage` and `switchEnvPlugin` with `sharedUploads`. They can't run together.
2. Use `staging: { in: 'production', folder: 'staging' }` if you used `prefix: 'staging'`.
3. Remove `adminThumbnail`. The name of an image size works on its own.
4. Regenerate your types and import map.

Staging's existing uploads keep showing, but they count as production's, so deleting one leaves its file behind. Refreshing staging's database replaces them all. To keep them instead, run this once on staging:

```ts
import { labelExistingUploads } from '@whatworks/payload-shared-uploads'

await labelExistingUploads({ payload, store: 'staging' }) // reports what it would do
await labelExistingUploads({ payload, store: 'staging', dryRun: false })
```

## Other storage providers

Only S3, and anything that speaks its API, has been tested. Payload's other storage plugins work the same way, so a store for one needs its official plugin and a way to write an address:

```ts
import type { RemoteStore } from '@whatworks/payload-shared-uploads'

const gcsStore = (bucket: string): RemoteStore => ({
  type: 'remote',
  bucket,
  location: `google/${bucket}`,
  // Pass every option on. `enabled` is how it's kept off in development.
  createPlugin: (options) => gcsStorage({ ...options, bucket, options: googleOptions }),
  getURL: ({ key }) => `https://storage.googleapis.com/${bucket}/${key}`,
})
```

`location` is how two stores with the same bucket are noticed.

## License

MIT
