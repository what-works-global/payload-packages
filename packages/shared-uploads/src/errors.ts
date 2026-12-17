/** A setup problem. Thrown while the app starts, so it never runs unprotected. */
export class SharedUploadsError extends Error {
  constructor(message: string) {
    super(`[shared-uploads] ${message}`)
    this.name = 'SharedUploadsError'
  }
}
