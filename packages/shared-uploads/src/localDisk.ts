import type { DiskStore } from './types.js'

/** Files on this computer, in each collection's `staticDir` unless `dir` is given. */
export const localDisk = ({ dir }: { dir?: string } = {}): DiskStore => ({ type: 'disk', dir })
