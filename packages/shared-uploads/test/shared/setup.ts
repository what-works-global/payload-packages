import { MongoMemoryServer } from 'mongodb-memory-server'

/** Files run side by side, and on a new machine they'd all try to download MongoDB at once. */
export default async (): Promise<void> => {
  await (await MongoMemoryServer.create()).stop()
}
