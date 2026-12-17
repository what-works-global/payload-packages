/** Something the person running the command can fix. Shown without a stack trace. */
export class DbCopyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DbCopyError'
  }
}
