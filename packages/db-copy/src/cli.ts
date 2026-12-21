#!/usr/bin/env node
import { parseArgs } from 'node:util'

import { describeDatabases, loadConfig, loadEnv, resolveRun } from './config.js'
import { redact } from './engines/index.js'
import { DbCopyError } from './errors.js'
import { copy, restore } from './run.js'
import { terminal } from './terminal.js'

const HELP = `Copies a Payload database into another, using the databases in db-copy.config.ts.

  db-copy                               List the databases, and change nothing
  db-copy --from <name>                 Copy into the database on this computer
  db-copy --from <name> --to <name>     Copy into another database
  db-copy restore <name>                Undo the last copy into a database

A login is only fetched for the databases a run uses. Nothing is copied into a database
without a \`write\` login, or into one whose login points away from its \`address\`.

Options
  --dry-run                     Show what would happen and change nothing
  --yes                         Don't ask. Only for a database on this computer
  --confirm <name>              Answer by naming the target, for scripts
  --docker                      Use Docker, even if MongoDB's dump tools are installed
  --allow-writable-source       Allow a source login that can write
  --accept-migrations <a,b>     Keep records although these migrations differ
  --config <file>               Use another config file
`

// Closing the terminal closes these too. Printing to them mustn't stop the tidying up.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', () => {})
}

const main = async (): Promise<void> => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'accept-migrations': { type: 'string' },
      'allow-writable-source': { type: 'boolean' },
      config: { type: 'string' },
      confirm: { type: 'string' },
      docker: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      from: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      to: { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
    },
  })
  const output = terminal()
  if (values.help) {
    output.say(HELP)
    return
  }
  const isRestore = positionals[0] === 'restore'
  const [restoreName, ...extra] = isRestore ? positionals.slice(1) : positionals
  if (!isRestore && restoreName) {
    throw new DbCopyError(
      `A database is named with --from and --to now. Did you mean: db-copy --from <name> --to ${restoreName}`,
    )
  }
  if (extra.length) {
    throw new DbCopyError(`Too many names: ${positionals.join(' ')}. Try db-copy --help.`)
  }
  if (isRestore && !restoreName) {
    throw new DbCopyError('Say which database to undo the last copy in: db-copy restore <name>')
  }
  if (isRestore && values.to !== undefined && values.to !== restoreName) {
    throw new DbCopyError('Name the database once: db-copy restore <name>')
  }

  const directory = process.cwd()
  loadEnv(directory)
  const config = await loadConfig(directory, values.config)
  if (!isRestore && values.from === undefined) {
    output.say(describeDatabases(config))
    process.exitCode = 1
    return
  }
  const targetName = isRestore ? restoreName : values.to
  const run = await resolveRun(config, { from: values.from, isRestore, to: targetName })
  const options = {
    acceptMigrations: values['accept-migrations']
      ?.split(',')
      .map((name) => name.trim())
      .filter(Boolean),
    allowWritableSource: values['allow-writable-source'],
    confirm: values.confirm,
    directory,
    docker: values.docker,
    dryRun: values['dry-run'],
    isNamed: Boolean(targetName),
    yes: values.yes,
  }
  await (isRestore ? restore(config, run, options, output) : copy(config, run, options, output))
}

main().catch((error: unknown) => {
  const { name, code, message, severity } = error as { code?: unknown; severity?: unknown } & Error
  const isExpected =
    error instanceof DbCopyError || (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS'))
  // eslint-disable-next-line no-console
  console.error(
    isExpected
      ? message
      : name?.startsWith('Mongo') || name === 'LibsqlError' || severity
        ? `The database said: ${redact(message, [])}`
        : error,
  )
  process.exitCode = 1
})
