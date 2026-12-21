import { spawn } from 'node:child_process'

import { findEngine } from './engines/index.js'
import { DbCopyError } from './errors.js'

export type Environment = Record<string, string | undefined>

/**
 * The environment for a target's `after` command. Left alone, `payload migrate` picks its
 * own database, so with the wrong environment set it could migrate the source, or anything
 * else the config names.
 *
 * One database can have many addresses, so this doesn't try to recognise each one. Every
 * address of the same kind of database is replaced with the target's, and anything else
 * that names the source's server, or a server the config pins, is blanked. Blank, not
 * removed: tools that load `.env` files fill in whatever is missing.
 */
export const environmentFor = (
  environment: Environment,
  {
    hosts = [],
    pinned = [],
    source,
    target,
  }: { hosts?: string[]; pinned?: string[]; source?: string; target: string },
): Environment => {
  const engine = findEngine(target)
  if (!engine) {
    return environment
  }
  const others = [source, ...pinned].filter(
    (uri): uri is string => uri !== undefined && findEngine(uri) === engine,
  )
  const elsewhere = new Set(
    [
      ...others.flatMap((uri) => engine.hostsOf(uri)),
      ...hosts.map((host) => host.replace(/:\d+$/, '')),
    ].map((host) => host.toLowerCase()),
  )
  const valueFor = (name: string, value: string | undefined): string | undefined => {
    if (!value) {
      return value
    }
    if (
      engine.isAddress(value) ||
      (engine.matches(value) && others.some((other) => engine.pointsAtSame(value, other)))
    ) {
      return target
    }
    const isPart = elsewhere.has(value.trim().toLowerCase().replace(/:\d+$/, ''))
    return engine.variables.includes(name) || isPart ? '' : value
  }
  return Object.fromEntries(
    Object.entries(environment).map(([name, value]) => [name, valueFor(name, value)]),
  )
}

export const runAfter = async (
  command: string,
  environment: Environment,
  directory: string,
): Promise<void> => {
  const status = await new Promise<null | number>((resolve, reject) => {
    const child = spawn(command, {
      cwd: directory,
      env: environment as NodeJS.ProcessEnv,
      shell: true,
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('close', resolve)
  })
  if (status !== 0) {
    throw new DbCopyError(
      `The data was copied, but \`${command}\` failed. Run it again once it's fixed.`,
    )
  }
}
