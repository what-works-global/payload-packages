import type { Run } from './config.js'
import type { Engine, OpenArgs, Session, Summary } from './engine.js'
import type { Terminal } from './terminal.js'
import type { LooseConfig } from './types.js'

import { type Environment, environmentFor, runAfter } from './after.js'
import { engineFor, redact } from './engines/index.js'
import { DbCopyError } from './errors.js'

export type RunOptions = {
  acceptMigrations?: string[]
  allowWritableSource?: boolean
  /** The target's name in the config, typed ahead of time. */
  confirm?: string
  directory: string
  docker?: boolean
  dryRun?: boolean
  environment?: Environment
  /** Replaced in tests, where every database is on this computer. */
  isLocal?: () => Promise<boolean>
  /** Whether a target was named with --to. Without one, only a local database will do. */
  isNamed: boolean
  /** Replaced in tests. */
  open?: (args: OpenArgs) => Promise<Session>
  yes?: boolean
}

/** Connects to everything a run needs, and closes it all again. */
const withSession = async <T>(
  config: LooseConfig,
  run: Run,
  options: RunOptions,
  work: (session: Session, engine: Engine) => Promise<T>,
): Promise<T> => {
  const engine = engineFor(run.target)
  if (run.source && engineFor(run.source) !== engine) {
    throw new DbCopyError(
      `"${run.sourceName}" is ${engineFor(run.source).name}, and "${run.targetName}" is ${engine.name}. Both have to be the same kind.`,
    )
  }
  const { directory, docker } = options
  const session = await (options.open ?? engine.open)({ config, directory, docker, run })
  try {
    return await work(session, engine)
  } finally {
    await session.close()
  }
}

/**
 * The checks that protect the source. Nothing gets past them, whatever was typed. Where a
 * target may point was checked before connecting, against its `address`.
 */
const assertSafe = async (
  run: Run,
  session: Session,
  engine: Engine,
  { allowWritableSource }: RunOptions,
): Promise<void> => {
  if (!run.source) {
    return
  }
  if (
    engine.pointsAtSame(run.target, run.source, session.hosts) ||
    (await session.isSameAsSource())
  ) {
    throw new DbCopyError(
      `"${run.targetName}" and "${run.sourceName}" are the same database. Nothing was changed.\n\n${engine.mistakenHint}`,
    )
  }
  if (!allowWritableSource) {
    const privileges = await session.writePrivileges()
    if (privileges.length) {
      const shown = privileges.slice(0, 5).join(', ')
      throw new DbCopyError(
        `The login for "${run.sourceName}" can change it (${shown}${privileges.length > 5 ? '…' : ''}). Use one that can only read, or add --allow-writable-source.`,
      )
    }
  }
}

const listed = (names: string[]): string =>
  names.length ? [...names].sort().join(', ') : 'nothing'

const describeSummary = (summary: Summary): string => {
  const { versions } = summary
  const lines = [
    `  Copy    ${listed(summary.copied)}${versions ? `, with ${versions === 'all' ? 'all versions' : 'the latest versions'}` : ''}`,
    `  Empty   ${listed(summary.emptied)}`,
    `  Keep    ${listed(summary.kept)}`,
  ]
  if (summary.missing.length) {
    lines.push(`  Not in the source yet, so ${summary.missingAre}: ${listed(summary.missing)}`)
  }
  if (summary.leftAlone.length) {
    lines.push(`  No rule, so left alone: ${listed(summary.leftAlone)}`)
  }
  if (summary.cleared?.length) {
    lines.push('', 'Copied records will lose these links, because what they point at stays behind:')
    for (const { from, to } of summary.cleared) {
      lines.push(`  ${from} to ${to}`)
    }
  }
  if (summary.links.length) {
    lines.push(
      '',
      `These kept records point at things that are about to be replaced${summary.linksAreCleared ? ', so those links will be cleared' : ''}:`,
    )
    for (const { from, records, to } of summary.links) {
      lines.push(`  ${records} in ${from}, pointing at ${to}`)
    }
  }
  for (const note of summary.notes ?? []) {
    lines.push('', note)
  }
  return lines.join('\n')
}

const isYes = (answer: string | undefined): boolean => /^y(?:es)?$/i.test((answer ?? '').trim())

const confirm = async ({
  name,
  hasUnmarkedData,
  local,
  needsCare,
  options,
  question,
  terminal,
}: {
  /** Data this tool didn't put there. */
  hasUnmarkedData: boolean
  local: boolean
  /** The target's name in the config, which is what's typed. */
  name: string
  /** Something worth stopping for, even with --yes. */
  needsCare?: boolean
  options: RunOptions
  question: string
  terminal: Terminal
}): Promise<void> => {
  if (options.confirm !== undefined) {
    if (options.confirm !== name) {
      throw new DbCopyError(
        `--confirm says "${options.confirm}", but the target is "${name}". Nothing was changed.`,
      )
    }
    return
  }
  const isEasy = local && !hasUnmarkedData
  if (options.yes && isEasy && !needsCare) {
    return
  }
  if (!terminal.ask || (options.yes && isEasy)) {
    throw new DbCopyError(
      local && isEasy && !needsCare
        ? 'Nobody is here to confirm this. Add --yes.'
        : `This needs confirming by name. Add --confirm ${name}`,
    )
  }
  if (isEasy) {
    if (!isYes(await terminal.ask(`${question} (y/N) `))) {
      throw new DbCopyError('Nothing was changed.')
    }
    return
  }
  const reason = local ? ' It already holds data that wasn’t copied there.' : ''
  const typed = await terminal.ask(`${question}${reason}\nType ${name} to go ahead: `)
  if (typed.trim() !== name) {
    throw new DbCopyError("That didn't match. Nothing was changed.")
  }
}

const assertMigrations = async (session: Session, accepted: string[] = []): Promise<void> => {
  const migrations = await session.migrations()
  if (!migrations) {
    return
  }
  const { source, target } = migrations
  const different = [
    ...source.filter((name) => !target.includes(name)),
    ...target.filter((name) => !source.includes(name)),
  ]
  const unexpected = different.filter((name) => !accepted.includes(name))
  if (unexpected.length) {
    throw new DbCopyError(
      `The two databases have run different migrations, so kept records and copied ones would need different things done to them:\n\n  ${unexpected.join('\n  ')}\n\nIf none of these touches a collection you keep, add --accept-migrations ${different.join(',')}\nOtherwise wait until both have run them.`,
    )
  }
}

/** Undoes a swap that stopped part way, after asking. */
const finishInterrupted = async (
  session: Session,
  name: string,
  run: Run,
  options: RunOptions,
  terminal: Terminal,
): Promise<void> => {
  const isInterrupted = async () => (await session.previous())?.state === 'swapping'
  if (!(await isInterrupted())) {
    return
  }
  // It also looks this way while another copy is in the middle of its swap. That one has the
  // lock, so this stops here.
  const unlock = await session.lock()
  try {
    if (!(await isInterrupted())) {
      return
    }
    const isAllowed =
      options.yes ||
      options.confirm === name ||
      isYes(
        await terminal.ask?.(
          'The last copy stopped part way through. Put everything back first? (y/N) ',
        ),
      )
    if (!isAllowed) {
      throw new DbCopyError(
        `The last copy stopped part way through. Run \`db-copy restore ${run.targetName}\` to put everything back.`,
      )
    }
    await session.undo()
    terminal.say('Put back what the last copy had replaced.')
  } finally {
    await unlock()
  }
}

/** Runs work that can be stopped with Ctrl-C, or by closing the terminal. */
const stoppable = async (
  session: Session,
  work: (control: {
    /** Throws if it's been stopped. */
    check: () => void
    /** From here it can't be stopped. */
    finish: () => void
  }) => Promise<void>,
): Promise<void> => {
  let isStopped = false
  let isFinishing = false
  const stop = () => {
    // Once the swap starts it takes moments, and stopping it would leave half of each.
    if (!isFinishing && !isStopped) {
      isStopped = true
      session.stop()
    }
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  signals.forEach((signal) => process.on(signal, stop))
  const check = () => {
    if (isStopped) {
      throw new DbCopyError('Stopped. Nothing was changed.')
    }
  }
  try {
    await work({
      check,
      finish: () => {
        check()
        isFinishing = true
      },
    })
  } catch (error) {
    // Stopping breaks whatever was running, which then says something less useful.
    if (!isFinishing) {
      check()
    }
    throw error
  } finally {
    signals.forEach((signal) => process.off(signal, stop))
  }
}

/** What has to still be true after someone has said yes. Counts can move on a busy site. */
const promiseOf = (summary: Summary, hasUnmarkedData: boolean): string =>
  JSON.stringify({
    ...summary,
    hasUnmarkedData,
    links: summary.links.map(({ from, to }) => [from, to]),
  })

/** Both ends and where their logins came from, before anything connects. */
const sayEnds = (run: Run, say: (text: string) => void): void => {
  const engine = engineFor(run.target)
  if (run.source) {
    say(`From  ${engine.describe(run.source)} ("${run.sourceName}")`)
    if (run.sourceHint) {
      say(`      login: ${run.sourceHint}`)
    }
  }
  const isHere = engine.hasLocalAddress(run.target)
  say(
    `${run.source ? 'To  ' : 'In  '}  ${engine.describe(run.target)} ("${run.targetName}"${isHere ? ', on this computer' : ''})`,
  )
  if (run.targetHint) {
    say(`      login: ${run.targetHint}`)
  }
  say('')
}

export const copy = async (
  config: LooseConfig,
  run: Run,
  options: RunOptions,
  terminal: Terminal,
): Promise<void> => {
  const { say } = terminal
  let hosts: string[] = []
  sayEnds(run, say)

  await withSession(config, run, options, async (session, engine) => {
    ;({ hosts } = session)
    const name = run.targetName
    const local = await (options.isLocal ?? session.isLocal)()
    if (!options.isNamed && !local) {
      throw new DbCopyError(
        `"${run.targetName}" has a local address, but its server says it's somewhere else. If that's right, name it: db-copy --from ${run.sourceName} --to ${run.targetName}`,
      )
    }
    await assertSafe(run, session, engine, options)
    if (!options.dryRun) {
      await finishInterrupted(session, name, run, options, terminal)
    } else if ((await session.previous())?.state === 'swapping') {
      say('The last copy stopped part way through. A real run offers to put everything back first.')
      say('')
    }
    const summary = await session.plan()

    const source = run.source as string
    say(describeSummary(summary))
    say('')
    await assertMigrations(session, options.acceptMigrations)
    if (session.tools) {
      say(`Using ${session.tools}.`)
    }
    if (options.dryRun) {
      say('This was a dry run, so nothing was changed.')
      return
    }

    const hasUnmarkedData = await session.hasUnmarkedData()
    await session.pause()
    await confirm({
      name,
      hasUnmarkedData,
      local,
      needsCare: summary.links.length > 0,
      options,
      question: `Replace what's in "${run.targetName}" (${engine.describe(run.target)})?${local ? '' : ' Edits made there during the copy can be lost.'}`,
      terminal,
    })
    session.prepare(say)
    await session.resume()

    let unlock: (() => Promise<void>) | undefined
    let isSwapping = false
    try {
      await stoppable(session, async ({ check, finish }) => {
        await assertSafe(run, session, engine, options)
        unlock = await session.lock()
        await session.discard()
        const now = await session.plan()
        if (
          promiseOf(now, await session.hasUnmarkedData()) !== promiseOf(summary, hasUnmarkedData)
        ) {
          throw new DbCopyError(
            'One of the databases changed while this was waiting, so nothing was copied. Run it again to see what it would do now.',
          )
        }
        await assertMigrations(session, options.acceptMigrations)
        check()
        await session.load(say)
        finish()
        isSwapping = true
        await session.swap(engine.describe(source))
      })
    } catch (error) {
      const isHalfDone =
        isSwapping && (await session.previous().catch(() => null))?.state === 'swapping'
      if (isHalfDone) {
        throw new DbCopyError(
          `The swap stopped part way through, so "${run.targetName}" is half replaced: ${redact((error as Error).message, [run.source, run.target])}\n\nPut everything back with: db-copy restore ${run.targetName}`,
        )
      }
      await session.discard().catch(() => {})
      throw error
    } finally {
      await unlock?.().catch(() => {})
    }

    if (local) {
      // It can be copied again in moments, and this can be old personal data.
      await session.dropPrevious()
      say(`Done. "${run.targetName}" now has a copy.`)
    } else {
      say(`Done. "${run.targetName}" now has a copy. To undo it: db-copy restore ${run.targetName}`)
    }
  })

  if (run.after && !options.dryRun) {
    say(`Running ${run.after}`)
    await runAfter(
      run.after,
      environmentFor(options.environment ?? process.env, {
        hosts,
        pinned: run.pinned,
        source: run.source,
        target: run.target,
      }),
      options.directory,
    )
  }
}

export const restore = async (
  config: LooseConfig,
  run: Run,
  options: RunOptions,
  terminal: Terminal,
): Promise<void> => {
  sayEnds(run, terminal.say)
  return withSession(config, run, options, async (session, engine) => {
    const previous = await session.previous()
    if (!previous) {
      throw new DbCopyError(
        `There's no copy to undo in "${run.targetName}". Only the last one can be, and only where the old data was kept.`,
      )
    }
    terminal.say(
      `This puts back ${previous.names.length} ${engine.name === 'MongoDB' ? 'collections' : 'tables'} in ${engine.describe(run.target)}, as they were before ${previous.at.toLocaleString()}. Changes to them since then are lost.`,
    )
    if (previous.added?.length) {
      terminal.say(`It also removes tables added since: ${listed(previous.added)}.`)
    }
    if (options.dryRun) {
      terminal.say('This was a dry run, so nothing was changed.')
      return
    }
    const local = await (options.isLocal ?? session.isLocal)()
    await session.pause()
    await confirm({
      name: run.targetName,
      hasUnmarkedData: false,
      local,
      options,
      question: `Undo the last copy to "${run.targetName}" (${engine.describe(run.target)})?`,
      terminal,
    })
    await session.resume()
    const unlock = await session.lock()
    try {
      if (JSON.stringify(await session.previous()) !== JSON.stringify(previous)) {
        throw new DbCopyError(
          `"${run.targetName}" changed while this was waiting, so nothing was put back. Run it again.`,
        )
      }
      await session.undo()
    } finally {
      await unlock()
    }
    terminal.say('Done. Everything is back as it was.')
  })
}
