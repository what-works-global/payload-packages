#!/usr/bin/env node
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import url from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const packagesDir = path.join(root, 'packages')

// ---------------------------------------------------------------------------
// Work out which packages the release workflow is about to publish, so it only
// builds and checks those.
//
// `changeset publish` publishes every public package whose package.json
// version isn't on the registry yet, and nothing else. We apply the same test
// here: ask npm for each package's published versions and keep the ones that
// don't list the local version (a package npm has never seen counts too).
//
// On an ordinary push to main, changesets only opens or updates the "Version
// Packages" PR and every local version is already published, so this resolves
// to no packages and the workflow skips the build. After that PR merges, it
// resolves to exactly the packages the PR bumped.
//
// Any registry error other than a 404 fails the script: guessing "nothing to
// publish" would skip the checks for a release that then goes ahead anyway.
// ---------------------------------------------------------------------------

async function publishedVersions(name) {
  try {
    const { stdout } = await execFileAsync('npm', ['view', name, 'versions', '--json'], {
      maxBuffer: 16 * 1024 * 1024,
    })
    const parsed = JSON.parse(stdout || '[]')
    // npm prints a bare string when exactly one version is published.
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch (error) {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`
    if (/\bE404\b/.test(output)) return []
    throw new Error(`npm view ${name} failed:\n${output || error.message}`)
  }
}

const dirs = (await fs.readdir(packagesDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()

const candidates = []
for (const dir of dirs) {
  let pkg
  try {
    pkg = JSON.parse(await fs.readFile(path.join(packagesDir, dir, 'package.json'), 'utf8'))
  } catch {
    continue
  }
  if (pkg.private || !pkg.name || !pkg.version) continue
  candidates.push({ dir, name: pkg.name, version: pkg.version })
}

const results = await Promise.all(
  candidates.map(async (candidate) => ({
    ...candidate,
    published: (await publishedVersions(candidate.name)).includes(candidate.version),
  })),
)

const releaseDirs = results.filter((result) => !result.published).map((result) => result.dir)

// pnpm --filter args scoping build/check:exports to the packages being released.
const filterArgs = releaseDirs.map((dir) => `--filter ./packages/${dir}`).join(' ')
// Bare directory names for scripts that take a package allowlist (e.g. check:use-client).
const releaseList = releaseDirs.join(' ')
const hasWork = releaseDirs.length > 0

for (const result of results) {
  console.log(
    `${result.published ? '  already published' : '→ to publish       '}  ${result.name}@${result.version}`,
  )
}
console.log(`filterArgs=${filterArgs}`)
console.log(`releaseList=${releaseList}`)
console.log(`hasWork=${hasWork}`)

if (process.env.GITHUB_OUTPUT) {
  await fs.appendFile(
    process.env.GITHUB_OUTPUT,
    [`filterArgs=${filterArgs}`, `releaseList=${releaseList}`, `hasWork=${hasWork}`].join('\n') +
      '\n',
  )
}
