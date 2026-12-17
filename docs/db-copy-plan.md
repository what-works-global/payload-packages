# Plan: replacing switch-env

Status: both packages are built and tested, and their first version is 0.1.0. Neither has been used on a real site yet. Last updated 2026-12-17.

How to use them is in their READMEs: [`db-copy`](../packages/db-copy/README.md) and [`shared-uploads`](../packages/shared-uploads/README.md). This is the why, and the rollout.

This repository is public. Keep client names, bucket names and details of live sites out of this file.

## Goal

Get a site running locally, with production's content, in a few commands. Downloading media files should never be part of it, and nothing done in development or staging should be able to damage production.

`@whatworks/payload-switch-env` does this today from inside the admin. Four things replace it:

1. **Limited access.** Development and staging hold keys that can't change production. This is the real barrier; the packages are the second one.
2. **`env:use`** picks the environment. Already built, in our site template (`payload-base`).
3. **`@whatworks/payload-db-copy`**, a command-line tool, copies the database.
4. **`@whatworks/payload-shared-uploads`**, a Payload plugin, shows production's files without copying them, and never changes them.

## Decisions

- Environments change by rewriting `.env.local` and restarting, never while the app is running.
- Staging stays. Several feature branches merge into it for client previews.
- Production is sometimes edited from a local dev server, through `env:use production`.
- Each environment stores its own uploads. Development uses local disk. Staging uses either a folder in production's bucket or a bucket of its own, chosen per site.
- The official S3 plugin stays. We don't write our own storage adapter.
- The database tool is a standalone CLI. It has no Payload plugin, admin button or HTTP endpoint.
- On MongoDB the standard dump tools do the copying, and we only write the safety around them. Postgres and SQLite need records left out and links cleared, so there the tool streams the rows itself.
- A `keep` option lets staging hold on to its own records, such as logins.
- The command names where the data goes: `db-copy staging`. The names come from the config. Plain `db-copy` only ever writes to a local database.
- One `from`, the live site. Production is never listed as a target, and nothing can write to it, whatever is typed.
- Staging is refreshed from a button in GitHub, so nobody needs a terminal or staging's login.
- The packages never read our own variable names, and never guess which environment they're in. The app tells them.
- switch-env gets no more work. Sites move off it using the path below, then it's deprecated.

## Day to day

| Job                | How                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| Set up a site      | `bun install`, `bun run env:use development`, `bun run setup`                                     |
| Refresh local data | `bun run db:copy`                                                                                 |
| Refresh staging    | GitHub → Actions → **Refresh staging** → Run. Or `bun run db:copy staging` with staging's login   |
| Edit production    | `bun run env:use production`, `bun run dev`, then **`bun run env:use development`** when finished |

`setup` is a new script in `payload-base`. It starts the local database, copies production into it and starts the site.

## Part 1: access

Each environment holds only what it needs. This comes first because it protects every site straight away, whichever package they use.

|                       | Production     | Staging                           | Development |
| --------------------- | -------------- | --------------------------------- | ----------- |
| Production's database | Read and write | Read-only, only to run `db-copy`  | Read-only   |
| Its own database      | (the same)     | Read and write                    | Local       |
| Production's bucket   | Write          | Read-only, or write to its folder | Read-only   |
| Its own bucket        | (the same)     | Write, if it has one              | None        |

- The deployed staging site doesn't need a production database login at all. Only whatever runs `db-copy` does: GitHub for staging, and each laptop for local copies.
- **Old keys are cancelled, not just replaced.** Production gets new credentials first, then the old S3 key and database login are revoked. Copies of them can be sitting in old `.env` backups, and the bucket rules below exempt production's user, so its old key would still get through.
- The read-only bucket key is for private files. Public ones load from their normal address.
- Bucket names aren't secret, and every environment needs all of them, so they're committed as constants.
- A separate staging bucket needs public read for public files, and CORS for uploads from the browser. Production's bucket needs CORS for `localhost` if people upload while editing production locally.

### Bucket rules

Versioning is on, with old versions kept for 30 days. The bucket then refuses changes whatever a key allows. Both rules list what **is** allowed, so a new kind of action is refused by default:

1. Everyone but production and an admin can only read.
2. Everyone but an admin, including production, can only read, add, replace and delete files. Nobody else can permanently delete old versions, or change the bucket's lifecycle, versioning, policy or public access. Without this, a lifecycle rule could still expire everything.

```json
[
  {
    "Sid": "OnlyProductionChangesFiles",
    "Effect": "Deny",
    "Principal": "*",
    "NotAction": ["s3:GetObject*", "s3:GetBucket*", "s3:ListBucket*"],
    "Resource": ["arn:aws:s3:::SITE-production", "arn:aws:s3:::SITE-production/*"],
    "Condition": {
      "ArnNotLike": { "aws:PrincipalArn": ["PRODUCTION-USER-ARN", "ADMIN-ROLE-ARN"] }
    }
  },
  {
    "Sid": "OnlyAdminChangesTheBucket",
    "Effect": "Deny",
    "Principal": "*",
    "NotAction": [
      "s3:GetObject*",
      "s3:GetBucket*",
      "s3:ListBucket*",
      "s3:PutObject",
      "s3:PutObjectAcl",
      "s3:PutObjectTagging",
      "s3:DeleteObject",
      "s3:AbortMultipartUpload",
      "s3:ListMultipartUploadParts"
    ],
    "Resource": ["arn:aws:s3:::SITE-production", "arn:aws:s3:::SITE-production/*"],
    "Condition": { "ArnNotLike": { "aws:PrincipalArn": "ADMIN-ROLE-ARN" } }
  }
]
```

**When staging shares the bucket**, staging's user joins the first rule's exceptions, and a third rule applies only to it: the same read-only list, with `"NotResource": "arn:aws:s3:::SITE-production/staging/*"` in place of `Resource`.

**These are added to the bucket's existing policy, never saved over it.** Saving a policy replaces the whole thing, and the existing one is what makes public images public. The same goes for lifecycle rules.

One script sets this up for a new or existing bucket. It saves the old policy first, then checks the result and puts the old one back if anything fails: a public file still loads, production can still upload and delete, and every other key is refused when it tries. Also check that each site's Atlas plan includes backups.

## Part 2: `db-copy`

### Config

```ts
// db-copy.config.ts
import type { Config } from './src/app/(payload)/payload-types'
import { defineConfig } from '@whatworks/payload-db-copy'

export default defineConfig<Config>({
  from: process.env.PRODUCTION_DATABASE_URI,

  // The places data can go. The names are yours.
  targets: {
    local: {
      to: process.env.DEVELOPMENT_DATABASE_URI,
      after: 'bun run payload migrate',
    },
    staging: {
      to: process.env.STAGING_DATABASE_URI,
      // Staging keeps its own logins. Users point at roles by ID, so keep both or neither.
      collections: {
        users: 'keep',
        accounts: 'keep',
        twoFactors: 'keep',
        passkeys: 'keep',
        roles: 'keep',
      },
      globals: { analytics: 'keep' },
    },
  },

  versions: 'latest', // or 'all'

  // The usual rules, for every target that doesn't say otherwise
  collections: {
    pages: 'copy',
    media: 'copy',
    redirects: 'copy',
    'payload-folders': 'copy',
    roles: 'copy',
    users: 'empty', // payload-base creates its dev admin on the next start
    accounts: 'empty',
    twoFactors: 'empty',
    passkeys: 'empty',
    sessions: 'empty',
    verifications: 'empty',
    rateLimits: 'empty',
    'activity-log': 'empty',
  },
})
```

| Rule    | What the target ends up with           |
| ------- | -------------------------------------- |
| `copy`  | Production's records and indexes       |
| `empty` | No records, but production's indexes   |
| `keep`  | Its own records and indexes, untouched |

- **`from` and `to` take the connection strings themselves,** read from your own variables. The env files are loaded before the config. If one is empty, the tool stops and says which.
- **A target can be called anything.** What the tool does depends on whether the database is local, never on its name.
- **A target's own rules are added to the usual ones,** so it lists only what's different.
- **`collections` and `globals` work the same way.** Give each one a rule, or set a `default` and list only the exceptions. To use one rule for all globals, write `globals: 'copy'`. Leaving `globals` out copies them all.
- **Without a `default`, every collection needs a rule.** The types come from the app's generated types, so a missing or misspelled name is a type error.
- **Collections can't default to `copy`,** because that would also copy anything sensitive added later. Globals can.
- **Payload's internal collections are optional.** `payload-kv`, `payload-jobs`, `payload-locked-documents` and `payload-preferences` are emptied unless there's a rule or a `default`. `payload-migrations` is handled by the tool.
- **A rule covers a collection's versions too.** There is no "no versions" option: a collection with drafts shows nothing in the admin list unless each record's latest version is there.
- **Only listed collections are copied.** Anything else in either database is left alone and reported.
- **`empty` isn't a privacy barrier.** It keeps those records off the laptop, but the read-only login could still read them in production. Where that matters, give the login an Atlas role limited to the copied collections.

### Finding the real collection names

MongoDB's names aren't always Payload's. Mongoose lowercases and pluralises them, so `twoFactors` is stored as `twofactors` and `activity-log` as `activity-logs`. Taking the config literally would silently skip the collections it was told to empty.

The tool looks for each name both ways in each database, and stops if it finds both. `names: { 'activity-log': 'activity-logs' }` settles anything unusual, such as a collection with its own `dbName`.

A `copy` collection that production doesn't have yet is usually new on this branch. The target's own is left as it is, and the plan it prints says so.

### Commands

| Command                          | What it does                                                         |
| -------------------------------- | -------------------------------------------------------------------- |
| `db-copy`                        | Copies to the only local target. If there isn't exactly one, name it |
| `db-copy staging`                | Copies to that target                                                |
| `db-copy local --from staging`   | This time, takes the data from another target instead of `from`      |
| `db-copy staging --dry-run`      | Reports what would happen and changes nothing                        |
| `db-copy --yes`                  | Skips the question, for a local target only                          |
| `db-copy staging --confirm <db>` | Answers the question by naming the database, for scripts and GitHub  |
| `db-copy restore staging`        | Undoes the last copy to a target that isn't local                    |
| `--allow-writable-source`        | Allows a production login that can write                             |
| `--accept-migrations a,b`        | Uses `keep` although these migrations differ. See below              |
| `--docker`                       | Always uses Docker, even if the dump tools are installed             |

Copying only some collections (`--only`) is left for later. It can leave pages pointing at media that wasn't copied, and it complicates `restore`.

| What it decides for itself | Local database                 | Any other database       |
| -------------------------- | ------------------------------ | ------------------------ |
| Confirming                 | Yes or no                      | Type the database's name |
| Old data                   | Removed once the copy succeeds | Kept, for `restore`      |
| Running it without a name  | Allowed                        | Never                    |

### The GitHub button

`payload-base` gets a workflow that anyone with access to the repository can run by hand. It runs `db-copy staging --confirm <db>`, then redeploys staging. Production's read-only login and staging's login are stored as GitHub secrets, and the data passes through GitHub's machine while it runs.

### What it refuses to do

- **Write to the database set as `from`,** even when `--from` takes the data from somewhere else, or to the one it's reading. The connection strings aren't trusted to settle it:
  - **MongoDB** gives every collection a unique ID that a copy doesn't share. A database restored from an Atlas snapshot shares them too, so it's refused until it's emptied.
  - **Postgres** reports when its server started and the database's number. A read replica is a separate server, so its system ID is compared as well. A restored snapshot is allowed.
  - **SQLite** files are compared on disk. Hosted ones have no ID, so it compares how they're laid out and what Payload noted when it made them. It mustn't compare anything people change: counting records looked right until someone saved one between the two counts.
- **Write to anything that isn't a named target.** `db-copy production` fails, because production isn't one.
- **Read through a production login that can write.** It lists what the login is allowed to do, and anything outside a short read-only list counts as writing. "Can't tell" does too.
- **Use `keep` when the two databases have run different migrations.** See below.
- **Start while another copy is running,** or while an interrupted one hasn't been dealt with.

**Local** means a local address and a server that doesn't report being somewhere else. A tunnel to a remote server can still look local, so the first copy into a database that already holds data asks for its name, even locally.

### What a run does (MongoDB)

1. Load the env files and config. The app's Payload config is never loaded.
2. Make the checks above.
3. Print the plan and ask for confirmation. This includes any kept records that point at something the copy removes. It doesn't list the other direction, copied records that point at emptied ones such as `createdBy`, because that's expected. Then take a lock in the target, and make the checks and the plan again.
4. `mongodump` the `copy` collections straight into `mongorestore`, under temporary names in the target, stopping at the first error. Skipped data never leaves production. The latest versions need one extra dump for each collection that has them.
5. Check the result before touching anything real: both programs succeeded, and every collection has the expected records and indexes.
6. Swap: rename each old collection aside and the new one into place. The list of collections is written down **before** the first rename. `keep` collections are never touched. Globals share one collection, so production's copied ones and the target's kept ones are combined first.
7. Run the target's `after` command, if it has one.

**If it fails before step 6,** nothing has changed, and the temporary collections are removed. Ctrl-C and closing the terminal count too. Connection strings left by a run that was killed outright are removed by the next one.

**The lock is checked again before each rename,** in case this run was asleep for long enough that another one took over.

**If it's interrupted during step 6,** the next run offers to undo it from the written list. The app can recreate a collection in the moment it's missing, so each swap replaces whatever is there.

**Old collections** are removed after a successful local copy, which saves space and doesn't leave old personal data behind. On staging they stay until the next copy, so `restore` can put them back. It also removes collections the copy added.

**Edits made during a copy** can be caught halfway, because each collection is read at a slightly different moment. The same applies to anyone editing staging during the swap. The confirmation says both, and running it again fixes the first.

### Keeping the `after` command away from production

Left alone, `payload migrate` picks its own database, so running it with the wrong environment set would migrate production. The tool therefore gives the command a changed environment. It doesn't try to work out which addresses are production's, because one database can have several. Every address of the same kind of database is replaced with the target's, and anything that names production's server on its own, such as `PGHOST`, is blanked. Next.js and Bun both let these values win over `.env.local`.

An address written into the code can't be caught.

### While it waits for an answer

Nothing is open on production then. An open read there makes a migration wait on Postgres, and every page that needs the same table waits behind it. On a SQLite file, nothing can be saved. So the tool disconnects, asks, connects again, takes the lock and works the plan out a second time. If the answer would have been about something else, it stops.

### Connection strings

They never appear in the arguments of a command, where other programs could read them. The dump tools get them from a temporary file only the user can read, and Docker gets the same file mounted read-only. Output shows only the server and database name, and error messages are cleaned the same way.

### Finding the dump tools

1. The ones installed on the computer.
2. Docker, if they aren't installed or are older than 100.10. Both tools run in one short-lived container, joined inside it. Joining two containers from outside can hang, because Docker sometimes loses the end of a short stream.
3. If Docker isn't running either, it stops before touching anything and shows how to install the tools or start Docker.

The image is as small as it can be: official Alpine with only the two tools, 54 MB. MongoDB's own is 1.27 GB, because it holds the whole database. It's built on each computer rather than downloaded from us or anyone else, because it's given production's login. `dockerImage` in the config uses another.

`--docker` skips the first step. Each run prints which one it's using. A container can't reach the computer's own `localhost` by that name, so local addresses are rewritten.

### Why `keep` needs matching migrations

A database has one list of the migrations it has run. If staging is two ahead, production's copied records still need those two, but staging's kept records have already had them. No single list is right for both.

So `keep` stops when the lists differ, and names the migrations. If none of them touches a kept collection, `--accept-migrations` with their names takes production's list, and staging's next deploy runs them on the copied records. If one does, wait until the feature ships.

### Postgres and SQLite

The rules, commands and checks are the same. What's different:

- **No dump tools.** The driver comes from the site's own database adapter. Postgres rows go through its `COPY` command, the way `pg_dump` sends them, so there's no version of `pg_dump` to match and no Docker.
- **One collection is many tables:** lists, blocks, translations, links and versions. They're found from the links between tables, never from names, because `posts_tags` could be a list in `posts` or a collection of its own.
- **Definitions come from production,** including indexes and options. Nothing from the branch is needed. Tables that only exist on the target's branch are removed, so its migrations can make them again.
- **Links have to lead somewhere.** An optional one is cleared, and a required one stops the copy before anything changes. `keep` works too, with the same rule the other way round. Both are listed first, and `restore` puts back the links kept records lost.
- **And to the right record.** Payload numbers records by default, so staging's role 1 and production's role 1 are different roles. A link between something kept and something copied only stays if the ID and the moment it was created both match. Only those two columns are read for records that aren't being copied.
- **Everything is one transaction on Postgres.** New tables are built in a schema of their own, then moved into place. Stopping at any point leaves the target as it was. On SQLite the rows are loaded next to the old ones, and the swap is one transaction.
- **One moment in time** on Postgres and SQLite files. Hosted SQLite is read a page at a time.
- **Row security.** A login that isn't allowed to see some rows gets fewer rows and no error. The tool asks Postgres to fail instead.
- **Each table keeps staging's owner and permissions.** Triggers and access policies are lost, and it says so.
- **The mark that says "this is a copy"** is a comment on a schema in Postgres, which any login can read, and `user_version` in SQLite. `shared-uploads` checks for all three kinds.

It adds any Postgres extension the tables need. It stops, with an explanation, for partitioned tables, and for links or views from outside the schema.

## Part 3: `shared-uploads`

Copying the database brings each file's record: its name, folder and alt text. The file itself stays in production's bucket. This package shows those files in every environment, and makes sure an environment can only delete files it stored itself.

It is a thin layer around the official `@payloadcms/storage-s3` plugin, which still does all the uploading, including large files sent straight to S3.

### Stores, not environments

The package never needs to know what an environment means. You name the places files can live, and it follows two rules:

- **View** files from any store.
- **Add or delete** files only in the current one.

```ts
import { sharedUploads } from '@whatworks/payload-shared-uploads'
import { s3Store } from '@whatworks/payload-shared-uploads/s3'

sharedUploads({
  current: env.APP_ENV, // our own variable, passed in by the app

  // The official plugin's own options, given once
  collections: {
    media: { prefix: 'public', disablePayloadAccessControl: true },
    privateMedia: { prefix: 'private' },
  },
  clientUploads: true,

  // Where files can live
  stores: {
    production: s3Store({ bucket: 'acme-production', region, credentials }),
    staging: s3Store({ bucket: 'acme-staging', region, credentials: stagingCredentials }),
    // or a folder in production's bucket:
    // staging: { in: 'production', folder: 'staging', credentials: stagingCredentials },
  },
})
```

| Option        | Default                                    | Set it when                                |
| ------------- | ------------------------------------------ | ------------------------------------------ |
| `current`     | None. Always required                      |                                            |
| `unlabelled`  | `'production'`                             | No store is called `production`            |
| `development` | A store on local disk, added automatically | Development uses a bucket, or another name |

- **The official plugin runs once on the app, for the current store.** Running it there once per store would upload to and delete from all of them. For the other stores it runs on a throwaway config, only to borrow its code for reading private files.
- **`credentials` are whatever this environment holds for that store:** read-only for every store but the current one.
- **`url` on a store** sets its public address, for a CDN or custom domain. It's a string, or a function for anything unusual.
- **A site's own `generateFileURL` still works,** and is told which store the file is in. `signedDownloads` applies to every store.
- **`locateUpload(record)`** gives app code the bucket, key and address of any file. Code that builds S3 paths by hand should use it.

Other names work the same way:

```ts
sharedUploads({
  current: process.env.SITE_ENV,
  unlabelled: 'live',
  stores: { live: s3Store({ ... }), uat: s3Store({ ... }), laptop: localDisk() },
  collections: { media: true },
})
```

### Saying which store is current

`current` is always required, even with only production and development. An empty or unknown name stops the app and lists the valid ones.

It doesn't fall back to `NODE_ENV`, because that says how the code runs, not which data it uses. It's `production` for a production build on a laptop and for a Vercel preview, and treating those as production would turn the protection off.

A wrong but valid name is still possible, such as a preview site set to `production` while using a copied database. So `db-copy` marks the databases it writes to. If `current` is the `unlabelled` store and the database carries that mark, the app still runs but refuses every upload, replacement and file delete, and says why at each start. It doesn't refuse to start, because that could take down a live site whose database began as a copy. The message says how to clear the mark. A database copied any other way has no mark, so this is a safety net, not a guarantee.

### How it works

- **A hidden field, `storedIn`, holds the name of the store a file is in.** The server sets it when a file arrives, and it follows the file if an old version is restored. Blank means the `unlabelled` store, which never writes it, so production's files need no changes.
- **Addresses come from the record.** A hook on the address field points each file at the right store every time it's read, so one collection can hold files from several. A file kept on someone's local disk can't be seen anywhere else.
- **On local disk the storage plugin is turned off** with its own `enabled` setting, so nothing can write to a bucket, whatever the key allows. Each store has its own local folder, because Payload also clears local files with a matching name when a record is deleted.
- **Private files** are fetched with the read-only key for the store they're in.
- **The fields it depends on are always loaded,** through `forceSelect`, even when a query asks for fewer.
- **Every environment has the same fields,** through the official plugin's `alwaysInsertFields`, so Postgres tables match.
- **Payload's filename rule is left alone.** From 3.94.2 it picks a free name across the whole collection, so a staging upload can't clash with one of production's. switch-env had to change the database's index for this.
- **Admin thumbnails** are included, replacing `adminThumbnail` from switch-env.

### The delete guard

With a separate bucket, the official plugin can't reach production's files at all. With a shared bucket it can, so the package wraps the two hooks the plugin adds. Each one goes ahead only if **both** are true:

1. The record says the file is in the current store.
2. Every path the plugin would touch, including image sizes, is inside the current store's folder. Payload exports the function that works those paths out.

Checking only the record isn't enough. Payload can work out different paths for saving and deleting, and on 3.90.1 a copied image that was cropped and then deleted could take production's original with it. If the second check fails, the record is deleted, the file is left behind, and a warning is logged.

When a file is replaced, the plugin still saves the new one, but isn't told about the old one unless both are true.

The app refuses to start when:

- The plugin didn't add the hooks we expect to every collection listed. They're found by comparing the config before and after it runs, not by position. This also catches Payload versions that work differently.
- A listed collection is handled by another storage plugin. A forgotten `s3Storage` entry would delete files with no guard at all. This is checked twice: when the plugin runs, and again on the finished config, because the entry could come later in the list.
- switch-env is still installed.

**It needs Payload 3.94.2 or later, below version 4.** On 3.90.1 an edited copy can show production's original, and filenames can clash. Version 4 sets storage up differently.

**A shared bucket also requires the limited staging key from Part 1.** The guard depends on how the official plugin deletes files, which Payload doesn't document. With the limited key, a change there means an error instead of a lost file.

### Watch for

- **Files uploaded through the admin sit in a folder named by a random UUID,** after the prefix: `staging/public/<uuid>/photo.png`. Payload keeps the UUID in the record's `_objectKey` field. Every address must include it when it's there.
- **Collections with no folder on production.** Payload fills in the current store's folder when it reads those records, which would give copied files the wrong address. The address has to come from what was saved.
- **Cropping or duplicating a private image on S3** fails in Payload itself when `serverURL` is set, on production too: it refuses its own request for the original. `externalFileHeaderFilter` on the collection gets past it.
- **What the guard can't see.** Code that talks to S3 directly, or anything done after `env:use production`.

### Other storage providers

S3 first. Payload's other official plugins are built on the same layer, so the protection should fit them too, but each needs its own way to build addresses and read private files, and the same tests. A store is an interface from the start, so adding one won't break existing configs.

## Part 4: `payload-base`

For the move itself:

- Add the two packages, `db-copy.config.ts`, and the `setup` and `db:copy` scripts. Remove switch-env.
- Give each bucket its own variables, and commit the bucket names.
- Add `STAGING_DATABASE_URI`, which only GitHub needs, and the **Refresh staging** workflow.
- Make `PRODUCTION_DATABASE_URI` optional outside production. The site refuses to start without it today, so staging would still need a production login.
- `Media.ts` assumes one bucket address, including for inline SVGs. Use `locateUpload`.
- Allow images from every store in `next.config.mjs`.

To make the rest safe:

- `env:use production` refuses unless the checkout is a clean, up-to-date `main`. Saving a page from an older branch deletes any blocks and fields that branch doesn't know about.
- `env:export` leaves production out by default.
- Local production sessions: no automatic index creation or scheduled jobs, a clear banner in the admin, and a refresh of the live site's cache afterwards.
- Remove the example migration. Payload runs it and records it, so the two lists would differ after one deploy.
- Run migrations as part of the Vercel build. `next build` alone doesn't.
- Clear the site's cached data when staging is refreshed. It can outlast a deploy.
- Use the public seed password only in development. Staging's first admin gets a random one.
- Send no email outside production, except to an allowed list.

## Moving a site off switch-env

The sites are very alike: MongoDB, a `public/` folder in one bucket, and staging in `staging/` in the same bucket. So this becomes one section of `payload-base`'s template sync guide, like every other template change. There's no automatic converter.

### What maps to what

| switch-env                                           | Replaced by                                             |
| ---------------------------------------------------- | ------------------------------------------------------- |
| "Switch" button, to see production's content         | `bun run db:copy`                                       |
| "Switch" button, to edit production                  | `bun run env:use production`                            |
| "Copy" button on staging                             | The **Refresh staging** button in GitHub                |
| `developmentFileStorage`, `prefix: 'staging'`        | `staging: { in: 'production', folder: 'staging' }`      |
| `copy.versions` `none`                               | `versions: 'latest'`. Both keep only the latest version |
| `copy.versions` left out, or `all`                   | `versions: 'all'`                                       |
| `adminThumbnail`                                     | Nothing. `shared-uploads` does it                       |
| `createdDuringDevelopment`, `developmentStorageMode` | `storedIn`                                              |

### Steps for each site

Every step works on its own and can be undone by reverting it, so a site can stop between any two.

1. **Upgrade Payload to 3.94.2 or later, and add `env:use`.** Both are already in the sync guide, sections 5.10 and 5.11.
2. **Add `db-copy` beside switch-env,** with the **Refresh staging** button. Run each with `--dry-run` first. Nothing is removed yet.
3. **Set up access,** from Part 1. This comes after `db-copy`, because switch-env's way of refreshing a laptop needs a production login that can write.
4. **Swap the plugins in one pull request.** Replace both `s3Storage` and `switchEnvPlugin` with `sharedUploads`, using the same collections. Remove `adminThumbnail`, then regenerate the types and import map. They can't run side by side: `shared-uploads` refuses to start if it finds either.
5. **Merge to staging** and choose what happens to its existing uploads. See below.
6. **Check staging:** an old image, a private file, an upload, a replacement, a crop and a delete. Confirm in S3 that production's files haven't changed.
7. **Merge to production.** It keeps using the official plugin as before. The only difference is a hidden, blank field.
8. **Each developer** runs `env:use development` and `db:copy`, then deletes their old local media folder.

### Staging's existing uploads

They have no `storedIn`, so they count as production's. They keep displaying, because their records still point at the right place in the shared bucket, but deleting one leaves its file behind. Nothing is lost either way.

- **Refresh staging (recommended).** `db:copy` replaces every media record, so nothing uses the old files. Delete the `staging/` folder later, once staging looks right.
- **Keep staging's content.** Run `labelExistingUploads` once. It sets `storedIn` to `staging` on records that switch-env marked as staging's **and** whose folder starts with `staging/`. It reports first, changes nothing until told to, and refuses to run on production.

Don't move these files. If the site is switching to a separate bucket, refresh staging instead of labelling: a label would point them at the new bucket, where they don't exist.

### Going back

Revert the pull request. The old code ignores `storedIn`. Files uploaded to staging in between have none of switch-env's marks, so it treats them as production's and leaves them alone.

### Left behind

On MongoDB, switch-env's two fields and its `switchEnv` global stay in the database, unused and harmless. On Postgres, add the `storedIn` column in the migration that ships with the swap, and drop the old columns in a later one, so going back stays possible.

### The Postgres app and its monorepo

Last, because it needs more:

- `db-copy` supports Postgres now. Try it on a copy of that app's database before relying on it, with a read-only login that can see every row.
- Its own code reads switch-env's two fields and builds S3 paths by hand in several places. Those move to `locateUpload` first, in their own pull request.
- Its apps on MongoDB can move earlier, but they share code with the Postgres one, so plan them together.

## Order of work

1. **Both packages,** tested here against real databases and every supported Payload version.
2. **`payload-base`:** `db-copy` to a laptop, the staging button, then `shared-uploads`.
3. **One client site,** following the steps above. Write the sync guide section from what that teaches.
4. **The other client sites,** as they're next worked on. Each gets its limited access as part of the move, straight after `db-copy`.
5. **The Postgres app and its monorepo.**
6. **Deprecate switch-env** on npm once nothing uses it.

A site's access can be locked down sooner, but then its laptops can't refresh until it has `db-copy`.

## What has been tested

Both suites run in CI. `shared-uploads` runs on the oldest and newest supported Payload.

**`shared-uploads`,** with the official S3 plugin and the real AWS client against a stand-in for S3, on Payload 3.94.2 and 3.97.0:

- Deleting, replacing, cropping, refocusing, duplicating, bulk deletes, trash, scripts, racing requests, old versions and forged values. In staging with its own bucket, staging in a folder, and development, with and without folders on production. Every environment held a key that could change everything.
- A test fails if a write to one of production's files is even attempted. Without the guard, 68 of those 74 fail.
- Setting it up wrong: a copied database run as production, through every way Payload can write a file and through a hot reload, two stores with one bucket, folders that overlap, and a custom store that ignores being turned off.
- Showing private files from trash, published records and drafts, in every environment.
- Refusing to start: a leftover storage plugin or switch-env, before or after it in the list, an unknown environment, and Payload 3.90.1.
- Staging's database on a laptop, limited keys, signed downloads, a copy run as production by mistake, and labelling switch-env's uploads.
- By hand, in the admin: viewing, selecting everything and deleting it, and uploading straight to the bucket.
- Once, on SQLite: every environment gets the same columns, with the same defaults.

**`db-copy`,** with real MongoDB servers and the real dump tools through Docker, on a Mac and on Ubuntu:

- Every rule, globals, versions, indexes, undoing a copy, and copying between targets.
- Writing to production: by its own address, by another, while reading from staging, and while it's empty. All refused.
- A swap stopped at every step, undoing stopped part way, Ctrl-C and a closed terminal, two copies at once, and one that lost its turn.
- A collection that appears on production during the copy, and a login limited to what's copied.
- MongoDB's read-only roles accepted, and ones that can write refused.
- The `after` command, with other addresses for the same database.
- 200,000 records (400 MB) in about 4 seconds, on one computer.

**`db-copy` on Postgres and SQLite,** with real Payload sites that use every kind of field:

- The same tests run on Postgres 17, SQLite files, and the server Turso is built on. The last needs `DB_COPY_TEST_LIBSQL=1` and Docker, so it isn't part of CI.
- Every record reads back the same through Payload, which then adds, changes and deletes records as normal. In development Payload finds nothing to change in the tables.
- Writing to production: by another address, a symlink, a pooled connection, and a read replica. All refused.
- Stopping part way, two copies at once, a swap that fails, undoing after a later migration, logins that can write, row security, permissions, UUIDs, and a schema other than `public`.
- By hand, between Postgres 15, 17 and 18, and through a connection pooler.
- Saving records, and changing a table, on production while it waits for an answer.
- Two databases that number their records the same way, and a hosted SQLite site in use while it's checked.
- 200,000 records (400 MB) in about 4 seconds on Postgres, on one computer.

**The tests themselves:** two reviewers read each package without seeing our conclusions, and broke the code on purpose to see what the tests missed. Everything they found was fixed with a test. Since then, about 90 protections have been removed one at a time across both packages, and a test failed each time.

**Both together:** a production site copied with `db-copy` and opened with `shared-uploads`.

**Not tested:**

- Real S3, Atlas, Vercel or GitHub, and the bucket rules.
- The dump tools installed directly. Every run used Docker.
- Atlas Search indexes. The dump tools don't include them, so staging's are probably lost in a copy.
- GraphQL, and database changes that roll back.
- Real Supabase, Neon or Turso. Pooled connections, a read replica and a restored snapshot were tested with local servers.
- Labelling existing uploads on Postgres or SQLite. `labelExistingUploads` is MongoDB only.

## Open questions

1. Is Docker available in Claude's cloud sessions? If not, they need another way to get data.
2. Should staging show a maintenance page during the swap? It takes moments, and the confirmation already warns people.

## Not included

Copying media files, incremental sync, promoting staging content to production, and a backups plugin. Atlas backups and bucket versioning cover recovery.
