import { createInterface } from 'node:readline/promises'

import { DbCopyError } from './errors.js'

/** What a run shows and asks. Tests pass their own. */
export type Terminal = {
  /** Undefined when nobody is there to answer. */
  ask?: (question: string) => Promise<string>
  say: (text: string) => void
}

export const terminal = (): Terminal => ({
  ask: process.stdin.isTTY
    ? async (question) => {
        const prompt = createInterface({ input: process.stdin, output: process.stdout })
        const stopped = new AbortController()
        // Ctrl-C, and Ctrl-D, which closes it without an answer.
        prompt.once('SIGINT', () => stopped.abort())
        prompt.once('close', () => stopped.abort())
        try {
          return await prompt.question(question, { signal: stopped.signal })
        } catch (error) {
          throw stopped.signal.aborted ? new DbCopyError('Stopped. Nothing was changed.') : error
        } finally {
          prompt.close()
        }
      }
    : undefined,
  // eslint-disable-next-line no-console
  say: (text) => console.log(text),
})
