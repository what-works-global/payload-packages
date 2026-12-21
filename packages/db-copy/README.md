# @whatworks/payload-db-copy

<a href="https://whatworks.com.au/?utm_source=github.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/blackbanner.svg">
    <img alt="@whatworks/payload-db-copy" src="../../assets/whitebanner.svg">
  </picture>
</a>

&nbsp;

Copies a [Payload](https://payloadcms.com) site's database from one place to another, such as production to your computer, or to staging, from the command line.

```sh
db-copy --from production                  # production → your computer
db-copy --from production --to staging     # production → staging
```

- **A rule for each collection:** copy it, empty it, or keep what's already there. Staging can take the live site's pages and keep its own logins.
- **Nothing is copied into a database without a `write` login.** Give production only a `read` login, and nothing you can type will write to it.
- **Logins are fetched only when they're used,** so they can come from a secrets manager, and nobody needs a login for a database they aren't copying.
- **Nothing changes until everything has arrived.** The new data loads alongside the old, is checked, and is swapped in within moments.
- **You can undo a copy to staging.**
- **Typed against your own collections,** so a missing or misspelled one shows up in your editor.

Works with MongoDB, Postgres and SQLite, hosted or not. Both databases have to be the same kind.

To show the live site's images without downloading them, use it with [`@whatworks/payload-shared-uploads`](../shared-uploads).

## Install

```sh
pnpm add -D @whatworks/payload-db-copy
```

It connects with the driver your site already has, from Payload's database adapter.

**Postgres and SQLite** need nothing else.

**MongoDB** also needs either Docker running, or its [Database Tools](https://www.mongodb.com/docs/database-tools/installation/) 100.10 or later. With Docker, the first run builds a 54 MB image from Alpine that holds only the two tools it needs.

## Set up

Add `db-copy.config.ts` next to your `package.json`:

```ts
import type { Config } from './src/payload-types'
import { defineConfig } from '@whatworks/payload-db-copy'

export default defineConfig<Config>({
  // The names are yours: they're what you type.
  databases: {
    production: {
      read: process.env.PRODUCTION_READONLY_DATABASE_URI,
    },
    staging: {
      address: 'mongodb+srv://cluster0.example.mongodb.net/staging',
      read: process.env.STAGING_READONLY_DATABASE_URI,
      write: process.env.STAGING_DATABASE_URI,
      // Rules that are different when staging is the target.
      collections: { users: 'keep', roles: 'keep' },
      globals: { analytics: 'keep' },
    },
    local: {
      write: process.env.DATABASE_URI,
      after: 'pnpm payload migrate',
    },
  },

  collections: {
    pages: 'copy',
    media: 'copy',
    roles: 'copy',
    users: 'empty',
    enquiries: 'empty',
  },
})
```

`.env` files are loaded the way Next.js loads them, before the config.

- **`read` lets a database be copied from, and `write` lets it be copied into.** Production has no `write` here, so nothing can be copied into it.
- **A database that's written to and isn't on this computer needs an `address`:** where it is, without the password. Its logins have to point there, or nothing connects, so a login pasted into the wrong place stops the run.
- **Use a `read` login that can only read.** It refuses one that can write, unless you add `--allow-writable-source`.

A login can also be a function. It's only called when its database is picked, and `hint` says where it comes from, before anything connects:

```ts
production: {
  read: { uri: () => fetchSecret('production-readonly'), hint: 'the vault (production-readonly)' },
},
```

<details>
<summary>Making one on Postgres</summary>

```sql
CREATE ROLE reader LOGIN PASSWORD '…' BYPASSRLS;
GRANT USAGE ON SCHEMA public TO reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader;
-- So it can read tables that later migrations add. Run this as the login that runs them.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO reader;
```

`BYPASSRLS` only matters if row security is on, as it can be on Supabase. Without it some rows would be hidden, so the copy stops instead of leaving them out.

</details>

<details>
<summary>Addresses for SQLite</summary>

- **A file:** `file:./data/site.db`, from the folder you run the command in. Its contents can't be changed, though SQLite may tidy its own `-wal` file. The site can't save anything while records are being read, which is usually a moment.
- **Hosted, such as Turso:** put the token in the address: `libsql://site-org.turso.io?authToken=…`. Make a read-only one for `read`.

</details>

### Rules

| Rule    | What the target ends up with           |
| ------- | -------------------------------------- |
| `copy`  | The source's records and indexes       |
| `empty` | No records, but the same indexes       |
| `keep`  | Its own records and indexes, untouched |

- **A database's own rules are added to the usual ones when it's the target,** so it lists only what's different.
- **Every collection needs a rule,** unless you set `default: 'empty'` or `default: 'keep'`. There's no `default: 'copy'`, because that would also copy anything sensitive you add later.
- **Globals are all copied** unless you say otherwise. Use one rule for all of them (`globals: 'keep'`), or a `default` with exceptions (`globals: { default: 'copy', analytics: 'keep' }`).
- **Payload's own collections** (jobs, locks, preferences and the key-value store) are emptied unless they have a rule.
- **A rule covers a collection's versions.** Only the latest of each is copied. Set `versions: 'all'` for the whole history.
- **If you keep users, keep whatever they point at too,** such as roles. Before a copy, it lists any kept records that point at something about to be replaced.
- **A rule that matches nothing is pointed out.** If it's a `keep`, and something else is about to be replaced by the default rule, the copy stops: the name could be wrong.

### Options

| Option        | What it's for                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| `databases`   | Where data can come from and go, by name                                                                           |
| `collections` | The usual rule for each collection                                                                                 |
| `globals`     | The usual rule for each global                                                                                     |
| `versions`    | `'latest'` (the default) or `'all'`                                                                                |
| `names`       | The database's name for a collection or global with its own `dbName`. Payload's usual names are worked out for you |
| `tables`      | Postgres and SQLite: rules for tables that aren't Payload's. Any that aren't listed are left alone                 |
| `schema`      | Postgres: the schema Payload uses, if it isn't `public`                                                            |
| `dockerImage` | MongoDB: your own image with the dump tools, such as `mongo:8.0`                                                   |

Each database can have:

| Key                                | What it's for                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| `read`                             | A login that can only read. With one, it can be copied from                       |
| `write`                            | A login that can write. With one, it can be copied into                           |
| `address`                          | Where it is, without a password. Needed for a `write` that isn't on this computer |
| `after`                            | A command to run after a copy into it succeeds, such as migrations                |
| `collections`, `globals`, `tables` | Rules that are different when it's the target                                     |

A login is a connection string, a function that returns one, or `{ uri, hint }`.

## Commands

| Command                             | What it does                                                                           |
| ----------------------------------- | -------------------------------------------------------------------------------------- |
| `db-copy`                           | Lists the databases and where their logins come from. Fetches none, changes nothing    |
| `db-copy --from <name>`             | Copies into the database on this computer. If the config has more than one, add `--to` |
| `db-copy --from <name> --to <name>` | Copies into another database                                                           |
| `db-copy restore <name>`            | Undoes the last copy into a database that isn't on this computer                       |
| `--dry-run`                         | Shows what a copy or `restore` would do and changes nothing                            |
| `--yes`                             | Doesn't ask. Only for a database on this computer                                      |
| `--confirm <name>`                  | Answers the question by naming the target, for scripts                                 |
| `--docker`                          | Uses Docker even if MongoDB's dump tools are installed                                 |
| `--allow-writable-source`           | Allows a `read` login that can write                                                   |
| `--accept-migrations <a,b>`         | Keeps records although the two databases have run different migrations                 |
| `--config <file>`                   | Uses another config file                                                               |

It asks before it changes anything. For a database on your computer that's yes or no. For any other, or one that already holds data it didn't put there, you type its name from the config. Nothing is held open on the source while it waits. If either database changes in a way that matters before you answer, it stops, and you run it again.

## Links between records in Postgres and SQLite

In these databases a link has to lead somewhere, and to the right record, so leaving some behind affects what points at them.

- **An optional link is cleared.** If you copy pages and empty users, a page's "created by" ends up blank. The same goes for a kept record that points at something being replaced. It lists these before you say yes, and `restore` puts the kept ones back.
- **A required link stops the copy,** before anything changes. A two-factor record can't exist without its user, so give both the same rule.
- **Numbered IDs mean different things in each database.** User 1 on staging isn't user 1 on the live site. So a link between something kept and something copied only stays if it's the same record in both: the same ID, made at the same moment. Otherwise it's treated like any other missing record. UUIDs don't have this problem.

Tables that only exist on your branch are removed, because a migration would fail if it found them there. Running `payload migrate` afterwards makes them again.

## Refreshing staging from GitHub

With this workflow, anyone with access to the repository can refresh staging, and nobody needs its login. Run it from **Actions → Refresh staging → Run workflow**.

```yaml
# .github/workflows/refresh-staging.yml
name: Refresh staging

on:
  workflow_dispatch:

concurrency: refresh-staging

jobs:
  refresh:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm db-copy --from production --to staging --confirm staging
        env:
          PRODUCTION_READONLY_DATABASE_URI: ${{ secrets.PRODUCTION_READONLY_DATABASE_URI }}
          STAGING_DATABASE_URI: ${{ secrets.STAGING_DATABASE_URI }}
      # Redeploy staging, so it runs its migrations.
      - run: curl --fail --request POST "$DEPLOY_HOOK"
        env:
          DEPLOY_HOOK: ${{ secrets.STAGING_DEPLOY_HOOK }}
```

The data passes through GitHub's machine while it runs, and both databases have to accept connections from it.

## How it stays safe

- **Nothing is copied into a database without a `write` login.** Give production only `read`.
- **A login has to point where its database's `address` says,** checked before anything connects. A database that's written to and isn't on this computer must have one. On MongoDB every server in the login has to be one the address names, and an `+srv` login needs an `+srv` address. On Supabase the address has to name the project, and the login has to reach that project and no other. Anything it can't be sure of is refused.
- **The target can't be the source,** whatever the addresses say. It asks both servers which database they are, so a second address, a pooled connection or a read replica is recognised too.
  - On MongoDB, a database restored from a snapshot looks the same as the original, so empty it before copying into it.
  - Hosted SQLite has no ID to ask for, so it compares how the two databases are laid out inside. A clone looks the same as the original, so delete its tables before copying into it.
- **The source's login has to be read-only,** unless you add `--allow-writable-source`.
- **`after` is kept away from other databases.** `payload migrate` picks its own database. So every connection string in its environment is replaced with the target's, and variables that name the source's server, or any server the config gives an `address` for, are blanked. It can't do anything about an address written into your code, or one your command loads for itself.
- **Logins are fetched only for the databases a run uses.** Listing the databases fetches none.
- **One copy at a time.** A second one into the same database is refused. If one stops for over two minutes, because the computer was asleep for example, another can take over, and the first gives way.
- **You can stop it with Ctrl-C,** or by closing the terminal, at any time until the swap. Nothing is left behind.
- **An interrupted swap can be undone.** On Postgres and SQLite the swap is one transaction, so it either happens or it doesn't. On MongoDB, what's about to be replaced is written down first. The next run offers to put it back, or use `db-copy restore`.
- **Old data isn't left on your computer.** It's removed once a local copy succeeds. On other targets it stays until the next copy, so `restore` can use it.
- **Logins stay out of sight.** The dump tools read them from a temporary file that only you can read, never from their arguments, and they're removed from anything that's printed.

### Good to know

- **`empty` isn't a privacy barrier.** Those records never reach the target, but a login that can read the whole source could still read them there. Where that matters, give it a role limited to what you copy:
  - **Postgres:** grant `SELECT` on only those tables, and on `payload_migrations`.
  - **MongoDB:** a role with `find` and `listIndexes` on those collections and `payload-migrations`, `listIndexes` on the rest, and `listCollections` on the database.
- **Edits made during a copy can be caught halfway** on MongoDB and hosted SQLite, because each collection is read at a slightly different moment. Running it again fixes that. Postgres and SQLite files are read as they were at one moment. Edits made on staging during a copy can be lost.
- **`keep` needs both databases to have run the same migrations.** Copied records would need the missing ones, and kept records have already had them. It names the ones that differ. If none touches a collection you keep, pass them to `--accept-migrations`.
- **Undo a copy before deploying new migrations.** `restore` brings back the old list of migrations, so ones that changed a table you keep would run on it twice. It also removes tables added since the copy, and names them first.
- **Postgres and SQLite triggers aren't copied or kept,** and nor are Postgres access policies. Payload doesn't make any. It says which tables have them.
- **Don't run `pnpm dev` on a hosted SQLite database you've copied to.** Payload's development mode offers to delete the tables that `restore` needs.
- **A tunnel to another server can look like your own computer.** A target on this computer is only compared with the source, so don't point its login through a tunnel at a database you can't afford to lose. It asks you to type the target's name when it holds data it didn't put there, and shows its address.
- **An error from a login function is shown,** with anything that looks like a login in an address hidden. Keep secrets out of what your function throws.

## Upgrading from 0.1

`from` and `targets` are now one list of `databases`:

```ts
// 0.1
from: process.env.PRODUCTION_DATABASE_URI,
targets: {
  local: { to: process.env.DATABASE_URI, after: 'pnpm payload migrate' },
  staging: { to: process.env.STAGING_DATABASE_URI },
},

// 0.2
databases: {
  production: { read: process.env.PRODUCTION_DATABASE_URI },
  local: { write: process.env.DATABASE_URI, after: 'pnpm payload migrate' },
  staging: { address: 'mongodb+srv://cluster0.example.mongodb.net/staging', write: process.env.STAGING_DATABASE_URI },
},
```

- **Say where to copy from:** `db-copy` is now `db-copy --from production`, and `db-copy staging` is `db-copy --from production --to staging`. Without `--from` it lists the databases.
- **`--confirm` takes the name from the config** (`staging`), not the database's own name.
- **A database that's written to and isn't on this computer needs an `address`.**
- **`restore` needs no source,** so it only fetches the target's login.

## License

MIT
