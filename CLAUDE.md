# Repository guidelines

## Formatting

- Always run `pnpm format` after making code changes, then commit the result. Formatting is Prettier across the repo (`**/*.{ts,tsx,js,mjs,cjs,json,md}`); committing the formatted output keeps CI green.

## Publishing

- **Publish only with pnpm — never `npm publish`/`yarn publish`.** Each package's top-level `exports`/`main`/`types` point at `./src/*.ts` for live-TS development inside the monorepo; the publishable `./dist/*.js` paths live under `publishConfig`. **Only pnpm applies `publishConfig` field overrides when packing.** npm/yarn ignore them and ship the `./src/*.ts` paths verbatim — but the tarball only contains `dist/` (see each package's `files`), so every consumer hits `ERR_MODULE_NOT_FOUND`. This is exactly how `@whatworks/payload-heading-field@1.0.0` shipped broken.
- **Release via `pnpm release`** (runs `changeset publish`, which invokes `pnpm publish` for each package whose version isn't on npm yet; each package's `prepublishOnly` builds it). CI's `release.yml` does this on push to `main`, and builds and `check:exports` only the packages about to be published (`scripts/resolve-release-packages.mjs`), so nothing is built on pushes that publish nothing. Add a changeset (`pnpm changeset`) with every consumer-affecting change.
- A `prepublishOnly` guard (`scripts/guard-publish.mjs`) hard-fails any publish whose client isn't pnpm. Keep it in new publishable packages' `prepublishOnly`. It does **not** catch `npm pack` followed by `npm publish <tarball>` (publishing a prebuilt tarball runs no lifecycle scripts) — so still always release through `pnpm release`.
- `scripts/sync-publish-config.mjs` derives each `publishConfig` from the top-level `exports`; run `pnpm sync:publish-config` after changing an `exports` map. CI's `check:publish-config` fails on drift, and `check:exports` runs `attw` against the pnpm-packed tarball.

## Package conventions

- `scripts/sync-package-scripts.mjs` keeps every package's `scripts` block on the shared conventions (build/lint/typecheck/dev:payload/etc. values are enforced; `dev` and `test:peer` must exist but may vary). Run `pnpm sync:package-scripts` after adding a package or changing scripts; CI's `check:package-scripts` fails on drift. Note `test:peer` is what CI runs (check job + pinned-payload peer matrix) — a package whose tests only live under a `test` script is invisible to CI.
- **`payload`, `@payloadcms/*`, `react`, `react-dom` and `next` are peer dependencies only** (plus `devDependencies` for tests), never `dependencies`. `@payloadcms/*` packages pin their siblings exactly, so a package that ships its own copy makes the app install a second `@payloadcms/ui`, which splits the admin's React contexts. CI's `check:peer-dependencies` enforces this. Don't declare a peer the package never imports either: package managers keep a top-level copy just to satisfy it, and that copy can stay on an old version after the app upgrades Payload, holding an old `@payloadcms/ui` with it.
- Dev sandboxes (`dev/payload.config.ts`) build on `buildDevConfig` from `@whatworks/dev-fixture/dev-config`, which supplies the shared boilerplate: autoLogin dev user, `users` auth collection, dev-user seeding, local-Mongo fallback (`dbName`), import map + generated types rooted in `dev/`, and disabled telemetry. Pass regular Payload config keys to override any of it (see `packages/sitemap` for a custom-db example, `packages/switch-env` for heavy overrides).
- **Anything that imports an optional peer dependency must live in its own entry point / export, never in a shared one.** Bundlers resolve even dynamic `import()`s with literal specifiers at build time, so a single `import '@some/optional-pkg'` anywhere reachable from a shared entry forces _every_ consumer of that entry to install the dep — including those using only the default feature set. Give the optional-dep code a dedicated `exports` subpath (e.g. `./edge-config`), import the peer dep statically there, and declare it in `peerDependencies` with `peerDependenciesMeta.<pkg>.optional = true`. Reaching for the subpath is then the consumer's explicit opt-in to installing the dep. See `packages/redirects` — the `@vercel/edge-config` adapter lives at `src/exports/edge-config.ts` (its own `./edge-config` export) precisely so `fileCache`/`memoryCache` users never need `@vercel/edge-config`.

## Payload spawns orphaned `generate:types` workers (high-CPU zombies)

Whenever Payload boots outside production with `typescript.autoGenerate` enabled (its default), it spawns a detached `payload/bin.js generate:types` child process. If the parent exits without reaping it — vitest finishing an int-test run, a killed dev server — the child is orphaned (PPID=1) and spins at ~100% CPU forever.

- **Every test that boots Payload via `getPayload()`/`buildConfig` must set `typescript: { autoGenerate: false }`** (types are irrelevant to tests). See `packages/switch-env/test/shared/configDefaults.ts` for the shared-defaults approach.
- Dev sandboxes should keep autoGenerate on for normal `pnpm dev`, but gate it off via an env flag when booted by e2e tests (see `packages/redirects` — `REDIRECTS_DEV_DISABLE_AUTOGEN`).
- Sweep strays with `pkill -9 -f "payload/bin.js generate:types"`; find them with `ps -eo pid,ppid,%cpu,command | awk '$2==1' | grep payload`.

## Adding a package: places that enumerate every package

Most tooling auto-discovers `packages/*`, but these files list packages by name and must be updated by hand when a package is added (or renamed/removed):

- `README.md` — the Packages table.
- `.github/ISSUE_TEMPLATE/bug_report.yml` — the package dropdown `options`.
- `.github/ISSUE_TEMPLATE/feature_request.yml` — the package dropdown `options`.

If you introduce a new file that enumerates package names, add it to this list.
