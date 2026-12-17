import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { DbCopyError } from '../../errors.js'
import { redact } from '../index.js'
import { NEW } from './names.js'
import { databaseName, fromContainer, withoutDatabase } from './uri.js'

/**
 * The smallest image that works: Alpine, which packages MongoDB's tools, with only the two
 * this uses. About 54 MB, where MongoDB's own image is over 1 GB because it holds the whole
 * database. It's built here, not downloaded from us, because it's given the live login.
 */
const SMALL_IMAGE = {
  name: 'payload-db-copy-tools:alpine3.23',
  dockerfile: `FROM alpine:3.23
RUN apk add --no-cache mongodb-tools \\
  && cd /usr/bin && rm bsondump mongoexport mongofiles mongoimport mongostat mongotop
`,
}

/** The first Database Tools release made for MongoDB 8. */
const OLDEST = [100, 10] as const

export type Tools = {
  /** How to say it to the person running the command. */
  description: string
  /** The Docker image to use. Without one, the installed tools are used. */
  image?: string
}

const run = (command: string, args: string[]) =>
  spawnSync(command, args, { encoding: 'utf8', timeout: 20_000 })

const installedVersion = (tool: string): number[] | undefined => {
  const { status, stdout } = run(tool, ['--version'])
  const version = /version:?\s*v?(\d+)\.(\d+)/.exec(stdout ?? '')
  return status === 0 && version ? [Number(version[1]), Number(version[2])] : undefined
}

const isRecent = ([major, minor]: number[]): boolean =>
  major > OLDEST[0] || (major === OLDEST[0] && minor >= OLDEST[1])

/** Finds MongoDB's dump tools: the installed ones, then Docker. */
export const findTools = ({
  docker,
  image = SMALL_IMAGE.name,
}: {
  docker?: boolean
  /** Someone's own image, in place of the small one. */
  image?: string
}): Tools => {
  const versions = docker ? [] : ['mongodump', 'mongorestore'].map(installedVersion)
  if (!docker && versions.every((version) => version && isRecent(version))) {
    return { description: `mongodump ${versions[0]?.join('.')}, installed here` }
  }
  if (run('docker', ['version', '--format', '{{.Server.Version}}']).status === 0) {
    return {
      description: `mongodump in Docker${image === SMALL_IMAGE.name ? '' : `, from ${image}`}`,
      image,
    }
  }
  if (docker) {
    throw new DbCopyError("Docker isn't running. Start it and try again.")
  }
  const old = versions.find((version) => version && !isRecent(version))
  throw new DbCopyError(
    `${old ? `The MongoDB dump tools installed here are version ${old.join('.')}, and ${OLDEST.join('.')} or later is needed` : "The MongoDB dump tools aren't installed"}, and Docker isn't running. Start Docker, or install them:\n\n  brew install mongodb/brew/mongodb-database-tools\n\nOther systems: https://www.mongodb.com/docs/database-tools/installation/`,
  )
}

/** Gets the image first, where the person can see it happening. */
export const prepareTools = (tools: Tools, say: (text: string) => void): void => {
  if (!tools.image || run('docker', ['image', 'inspect', tools.image]).status === 0) {
    return
  }
  if (tools.image !== SMALL_IMAGE.name) {
    say(`Downloading ${tools.image}. This only happens once.`)
    if (spawnSync('docker', ['pull', tools.image], { stdio: 'inherit' }).status !== 0) {
      throw new DbCopyError(`Docker couldn't download ${tools.image}.`)
    }
    return
  }
  say('Getting the dump tools ready in Docker. This only happens once.')
  const { status, stderr } = spawnSync('docker', ['build', '--tag', SMALL_IMAGE.name, '-'], {
    encoding: 'utf8',
    input: SMALL_IMAGE.dockerfile,
  })
  if (status !== 0) {
    throw new DbCopyError(
      `Docker couldn't build the image for the dump tools:\n\n${stderr.trim().split('\n').slice(-8).join('\n')}\n\nTo use another one that has them, set \`dockerImage: 'mongo:8.0'\` in the config.`,
    )
  }
}

const CONFIG_IN_CONTAINER = '/db-copy'

/** Puts text in a shell script without the shell reading anything into it. */
const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * Runs both tools in one container, joined by a pipe inside it. Two containers joined from
 * outside can hang: Docker sometimes loses the end of a short stream that finishes while
 * the second container is starting.
 *
 * Prints each tool's exit status, then what each said. Plain `sh`, which every image has.
 */
const pipeline = (dump: string[], restore: string[]): string => `
{ mongodump ${dump.map(quote).join(' ')} 2>/tmp/dump.log; echo $? >/tmp/dump.status; } |
  mongorestore ${restore.map(quote).join(' ')} 2>/tmp/restore.log
restored=$?
cat /tmp/dump.status; echo "$restored"
cat /tmp/dump.log; echo '--db-copy--'; cat /tmp/restore.log
`

export type Load = {
  /** One collection. Otherwise it's everything in `included`. */
  collection?: string
  /** Left out of what's read. */
  excluded?: string[]
  /**
   * The only ones written. The tool that reads can't be given a list like this, so it would
   * also pass on a collection that has appeared since the plan was made.
   */
  included?: string[]
  query?: Record<string, unknown>
}

/** A name in the tools' patterns, where `*` means anything. */
const literal = (name: string): string => name.replace(/[*\\]/g, '\\$&')

const FOLDER = /^db-copy-(\d+)-/

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // It's there, but someone else's.
    return (error as { code?: string }).code === 'EPERM'
  }
}

/** Removes connection strings left behind by a run that was killed before it could. */
export const removeLeftovers = async (): Promise<void> => {
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    const pid = Number(FOLDER.exec(name)?.[1])
    if (pid && !isRunning(pid)) {
      await rm(path.join(tmpdir(), name), { force: true, recursive: true }).catch(() => {})
    }
  }
}

type Result = { output: string; status: null | number }
type Results = { dump: Result; restore: Result }

const finished = (child: ChildProcess): Promise<null | number> =>
  new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })

/**
 * Streams collections from one database into temporary ones in another. The data is never
 * written to disk.
 */
export class Loader {
  private readonly children = new Set<ChildProcess>()
  private container?: string
  private directory?: string
  private stopped = false

  constructor(private readonly options: { source: string; target: string; tools: Tools }) {}

  private configIn(directory: string, tool: string): string {
    return `--config=${directory}/${tool}.yaml`
  }

  private async runInContainer(image: string, dump: string[], restore: string[]): Promise<Results> {
    this.container = `db-copy-${randomUUID()}`
    const child = this.start('docker', [
      'run',
      '--rm',
      `--name=${this.container}`,
      `--volume=${this.directory}:${CONFIG_IN_CONTAINER}:ro`,
      ...(process.platform === 'linux' ? ['--network=host'] : []),
      '--entrypoint=sh',
      image,
      '-c',
      pipeline(
        [this.configIn(CONFIG_IN_CONTAINER, 'mongodump'), ...dump],
        [this.configIn(CONFIG_IN_CONTAINER, 'mongorestore'), ...restore],
      ),
    ])
    let [printed, problem] = ['', '']
    child.stdout?.on('data', (chunk) => (printed += String(chunk)))
    child.stderr?.on('data', (chunk) => (problem += String(chunk)))
    const status = await finished(child)
    this.container = undefined
    const [, dumped, restored, rest] = /^(\d+)\n(\d+)\n([\s\S]*)$/.exec(printed) ?? []
    if (status !== 0 || rest === undefined) {
      return {
        dump: { output: problem || printed, status: status || 1 },
        restore: { output: '', status: 1 },
      }
    }
    const [dumpOutput, restoreOutput = ''] = rest.split('--db-copy--\n')
    return {
      dump: { output: dumpOutput, status: Number(dumped) },
      restore: { output: restoreOutput, status: Number(restored) },
    }
  }

  private async runInstalled(dumpArgs: string[], restoreArgs: string[]): Promise<Results> {
    const directory = this.directory as string
    const dump = this.start('mongodump', [this.configIn(directory, 'mongodump'), ...dumpArgs])
    const restore = this.start('mongorestore', [
      this.configIn(directory, 'mongorestore'),
      ...restoreArgs,
    ])
    const output = { dump: '', restore: '' }
    dump.stderr?.on('data', (chunk) => (output.dump += String(chunk)))
    restore.stderr?.on('data', (chunk) => (output.restore += String(chunk)))
    // Either side can stop first. What it printed says why, not the broken pipe.
    dump.stdout?.on('error', () => {})
    restore.stdin?.on('error', () => {})
    if (dump.stdout && restore.stdin) {
      dump.stdout.pipe(restore.stdin)
    }
    const [dumped, restored] = await Promise.all([finished(dump), finished(restore)])
    return {
      dump: { output: output.dump, status: dumped },
      restore: { output: output.restore, status: restored },
    }
  }

  private start(command: string, args: string[]): ChildProcess {
    const child = spawn(command, args)
    this.children.add(child)
    child.once('close', () => this.children.delete(child))
    child.once('error', () => this.children.delete(child))
    return child
  }

  async close(): Promise<void> {
    this.stopped = true
    if (this.container) {
      run('docker', ['kill', this.container])
    }
    for (const child of this.children) {
      child.kill('SIGTERM')
    }
    if (this.directory) {
      await rm(this.directory, { force: true, recursive: true })
      this.directory = undefined
    }
  }

  /** Loads one batch and returns how many records arrived. */
  async load({ collection, excluded = [], included, query }: Load): Promise<number> {
    const { source, target, tools } = this.options
    const from = databaseName(source)
    const dumpArgs = [
      '--archive',
      // Needed when the address doesn't name one.
      `--db=${from}`,
      ...(collection ? [`--collection=${collection}`] : []),
      ...(query ? [`--query=${JSON.stringify(query)}`] : []),
      ...excluded.map((name) => `--excludeCollection=${name}`),
    ]
    const restoreArgs = [
      '--archive',
      '--stopOnError',
      ...(included ?? [collection ?? '']).map(
        (name) => `--nsInclude=${literal(from)}.${literal(name)}`,
      ),
      `--nsFrom=${from}.$name$`,
      `--nsTo=${databaseName(target)}.${NEW}$name$`,
    ]
    const { dump, restore } = tools.image
      ? await this.runInContainer(tools.image, dumpArgs, restoreArgs)
      : await this.runInstalled(dumpArgs, restoreArgs)
    if (this.stopped) {
      throw new DbCopyError('Stopped. Nothing was changed.')
    }

    const totals = /(\d+) document\(s\) restored successfully\. (\d+) document\(s\) failed/.exec(
      restore.output,
    )
    if (dump.status !== 0 || restore.status !== 0 || totals?.[2] !== '0') {
      const said = dump.status !== 0 ? dump.output : restore.output
      throw new DbCopyError(
        `${dump.status !== 0 ? 'Reading from the source' : 'Writing to the target'} failed, so nothing was changed:\n\n${redact(
          said.trim().split('\n').slice(-8).join('\n'),
          [source, target],
        )}`,
      )
    }
    return Number(totals[1])
  }

  /** Writes the connection strings where only this user, and the dump tools, can read them. */
  async open(): Promise<void> {
    const { source, target, tools } = this.options
    const address = (uri: string) => (tools.image ? fromContainer(uri, process.platform) : uri)
    await removeLeftovers()
    this.directory = await mkdtemp(path.join(tmpdir(), `db-copy-${process.pid}-`))
    await chmod(this.directory, 0o700)
    for (const [tool, uri] of [
      ['mongodump', address(source)],
      ['mongorestore', withoutDatabase(address(target))],
    ]) {
      // A JSON string is a valid YAML one.
      await writeFile(path.join(this.directory, `${tool}.yaml`), `uri: ${JSON.stringify(uri)}\n`, {
        mode: 0o600,
      })
    }
  }
}
