# @whatworks/payload-db-copy

## 0.2.0

### Minor Changes

- 6384aa4: **Breaking:** say where to copy from, and name every database. See "Upgrading from 0.1" in the README.

  - **One list of `databases`** replaces `from` and `targets`. Each has a `read` login, which lets it be copied from, a `write` login, which lets it be copied into, or both. One without `write`, such as production, can never be a target.
  - **`--from <name>` is required.** `db-copy --from production` copies into the database on this computer; add `--to <name>` for any other. Without `--from`, `db-copy` lists the databases and where their logins come from, and changes nothing. `db-copy staging` now points you to `--to`.
  - **Logins can be functions,** called only when their database is picked, so a login can come from a secrets manager and is never fetched for a run that doesn't use it. `{ uri, hint }` says where it comes from, which is shown before anything connects.
  - **`address` pins where a database is,** without its password. A database that's written to and isn't on this computer needs one, and a login that points anywhere else is refused before connecting.
  - **`--confirm` and the typed answer take the target's name from the config,** not the database's own name, which can be the same in two places (Supabase's `postgres`).
  - **`restore <name>` needs no source,** and fetches only the target's login.
  - **The source's login is checked for write access on every run,** including ones that used to take the data from another target.
  - **Per-target `tables` rules,** like `collections` and `globals`.
  - **Postgres copies send their statements in batches.** Making, finishing, moving and sharing tables used to take about twenty round trips per table, which added up to over 15 minutes when the database was across an ocean. They now take a handful in all, so a copy's round trips grow by about one per table, for loading it.

## 0.1.0

### Minor Changes

- First release. Copies a live Payload database to your computer or to staging from the command line, with a rule for each collection: copy it, empty it, or keep what's there. The live database is only ever read. Works with MongoDB, Postgres and SQLite.
