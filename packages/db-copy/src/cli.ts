#!/usr/bin/env node
import { parseArgs } from 'node:util'

import { loadConfig, loadEnv, resolveRun } from './config.js'
import { redact } from './engines/index.js'
import { DbCopyError } from './errors.js'
import { copy, restore } from './run.js'
import { terminal } from './terminal.js'

const HELP = `Copies a Payload database. The live one, \`from\` in db-copy.config.ts, is only ever read.

  db-copy                       Copy to the database on this computer
  db-copy <target>              Copy to a target in the config
  db-copy <target> --from <t>   This time, take the data from another target
  db-copy restore <target>      Undo the last copy to a target

Options
  --dry-run                     Show what would happen and change nothing
  --yes                         Don't ask. Only for a database on this computer
  --confirm <database>          Answer by naming the target's database, for scripts
  --docker                      Use Docker, even if MongoDB's dump tools are installed
  --allow-writable-source       Allow a live login that can write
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
      yes: { type: 'boolean', short: 'y' },
    },
  })
  const output = terminal()
  if (values.help) {
    output.say(HELP)
    return
  }
  const isRestore = positionals[0] === 'restore'
  const [targetName, ...extra] = isRestore ? positionals.slice(1) : positionals
  if (extra.length) {
    throw new DbCopyError(`Too many names: ${positionals.join(' ')}. Try db-copy --help.`)
  }
  if (isRestore && !targetName) {
    throw new DbCopyError('Say which target to restore: db-copy restore <target>')
  }

  const directory = process.cwd()
  loadEnv(directory)
  const config = await loadConfig(directory, values.config)
  const run = resolveRun(config, { fromTarget: values.from, targetName })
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
