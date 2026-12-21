import type { Run } from './config.js'
import type { LooseConfig } from './types.js'

/** What a copy would do, in words the person running it can check. */
export type Summary = {
  /** Links that will be removed because what they point at won't be there. SQL only. */
  cleared?: { from: string; to: string }[]
  copied: string[]
  emptied: string[]
  kept: string[]
  /** No rule covers these, so they aren't touched. */
  leftAlone: string[]
  /** Kept records that point at something about to be replaced. */
  links: { from: string; records: number; to: string }[]
  /** Whether those links are removed, because the database won't allow a broken one. */
  linksAreCleared?: boolean
  /** Has a rule, but the source has nothing for it. Usually new on this branch. */
  missing: string[]
  /** What happens to the target's own version of those. */
  missingAre: 'left as they are' | 'removed until a migration adds them'
  /** Anything else worth reading before saying yes. */
  notes?: string[]
  versions: 'all' | 'latest' | false
}

/** The copy that can still be undone. */
export type Previous = {
  /** Tables made since, which undoing it removes. SQL only. */
  added?: string[]
  at: Date
  names: string[]
  state: 'done' | 'swapping'
}

/** One run, connected to its databases. Nothing here asks or decides: `run.ts` does. */
export type Session = {
  close: () => Promise<void>
  /** Removes whatever `load` added, unless another run has taken over and it could be theirs. */
  discard: () => Promise<void>
  /** Forgets the last copy, so it can't be undone and its old data is gone. */
  dropPrevious: () => Promise<void>
  /** Whether the target holds data this tool didn't put there. */
  hasUnmarkedData: () => Promise<boolean>
  /** Other names for the source's server, to recognise it by. None when undoing a copy. */
  hosts: string[]
  /** Whether the target really is on this computer, as far as its server can say. */
  isLocal: () => Promise<boolean>
  /** Whether the target and the source are the same database, however they're addressed. */
  isSameAsSource: () => Promise<boolean>
  /** Puts the new data next to the old, and checks it. */
  load: (say: (text: string) => void) => Promise<void>
  /** Stops anyone else copying into the target, and checks nobody has before a swap. */
  lock: () => Promise<() => Promise<void>>
  /** The migrations each side has run, if the target has records to keep. */
  migrations: () => Promise<{ source: string[]; target: string[] } | undefined>
  /**
   * Lets go of both databases while someone decides. Nothing may be held on the source
   * then: an open snapshot there can make a live site's own changes wait.
   */
  pause: () => Promise<void>
  /** Works out what will happen. Has to be called before `load`, and again after `resume`. */
  plan: () => Promise<Summary>
  /** Gets anything it needs before it starts, such as a Docker image. */
  prepare: (say: (text: string) => void) => void
  previous: () => Promise<null | Previous>
  /** Picks up again after `pause`. What was planned before it may be out of date. */
  resume: () => Promise<void>
  /** Stops a load that's running. */
  stop: () => void
  /** Puts the new data in place. The text says where it came from. */
  swap: (from: string) => Promise<void>
  /** How the data will be moved, if that's worth saying. */
  tools?: string
  undo: () => Promise<void>
  /** What the source's login could change. Empty if it can only read, or there's no source. */
  writePrivileges: () => Promise<string[]>
}

export type OpenArgs = {
  config: LooseConfig
  /** The site's folder. Drivers are loaded from here. */
  directory: string
  docker?: boolean
  run: Run
}

/** A kind of database. */
export type Engine = {
  /** The name someone types to confirm. */
  databaseName: (uri: string) => string
  /** A database without its login. */
  describe: (uri: string) => string
  /** Whether an address is on this computer. What answers there could still be a tunnel. */
  hasLocalAddress: (uri: string) => boolean
  /** The servers an address names, without ports. */
  hostsOf: (uri: string) => string[]
  /** Whether some text can only be the address of one of these databases. */
  isAddress: (text: string) => boolean
  matches: (uri: string) => boolean
  /**
   * Whether a login points exactly where a pinned `address` says, and nowhere else. Stricter
   * than `pointsAtSame`: anything it can't be sure of doesn't match.
   */
  matchesPin: (uri: string, address: string) => boolean
  /** What to do when a target looks like the source and isn't. */
  mistakenHint: string
  name: string
  open: (args: OpenArgs) => Promise<Session>
  /** Whether two addresses name the same database, with any login. */
  pointsAtSame: (uri: string, other: string, hosts?: string[]) => boolean
  /** Passwords and tokens in an address. */
  secrets: (uri: string) => string[]
  /** Environment variables its driver connects by when an address leaves something out. */
  variables: string[]
}

/** The source's address, for the steps only a copy takes. Undoing one has no source. */
export const sourceOf = (run: { source?: string }): string => {
  if (!run.source) {
    throw new Error('Only a copy reads from a source.')
  }
  return run.source
}
