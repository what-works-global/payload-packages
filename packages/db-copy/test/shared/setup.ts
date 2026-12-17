import type { TestProject } from 'vitest/node'

import { MongoMemoryServer } from 'mongodb-memory-server'
import { spawnSync } from 'node:child_process'

import { findTools, prepareTools, type Tools } from '../../src/engines/mongo/tools.js'

declare module 'vitest' {
  export interface ProvidedContext {
    tools: null | Tools
  }
}

/**
 * Gets what the tests share ready once, before any of them start. Files run side by side,
 * and on a new machine they'd all try to download MongoDB, or build the image, at once.
 */
export default async (project: TestProject): Promise<void> => {
  await (await MongoMemoryServer.create()).stop()

  let tools: null | Tools = null
  try {
    tools = findTools({ image: process.env.DB_COPY_TEST_IMAGE })
  } catch (error) {
    // Skipping has to be because there's no way to run them, not because something broke.
    if (process.env.CI || spawnSync('docker', ['version']).status === 0) {
      throw error
    }
    // eslint-disable-next-line no-console
    console.warn('Skipping the MongoDB copies: no dump tools here, and Docker isn’t running.')
  }
  if (tools) {
    // eslint-disable-next-line no-console
    prepareTools(tools, console.log)
  }
  project.provide('tools', tools)
}
