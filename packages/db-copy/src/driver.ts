import { createRequire } from 'node:module'
import path from 'node:path'

import { DbCopyError } from './errors.js'

/**
 * Loads a database driver from the site, which already has it: Payload's database adapters
 * come with one each. So this package brings none of its own.
 *
 * `through` is where else to look, for package managers that don't let a project use what
 * its dependencies depend on. Each is a path from one package to the next.
 */
export const loadDriver = <T>(name: string, directory: string, through: string[][]): T => {
  const start = path.join(directory, 'package.json')
  for (const steps of [[], ...through]) {
    try {
      let from = start
      for (const step of steps) {
        from = createRequire(from).resolve(step)
      }
      return createRequire(from)(name) as T
    } catch (error) {
      const { code } = error as { code?: string }
      if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
        throw error
      }
    }
  }
  throw new DbCopyError(
    `This needs the \`${name}\` package, which usually comes with ${through[0]?.[0]}. Install it in this project and try again.`,
  )
}
