import { startWorld } from '../test/shared/world.js'
import { MONGO_PORT, S3_PORT } from './ports.js'

/* eslint-disable no-console */

const world = await startWorld({
  folders: { media: 'public', private: 'private' },
  ports: { mongo: MONGO_PORT, s3: S3_PORT },
})
for (const environment of ['development', 'staging']) {
  await world.copyDatabase(world.production, world.urlFor(environment))
}
// Each environment makes its own user when it starts.
const client = (world.production.payload.db as any).connection.getClient()
for (const environment of ['production', 'development', 'staging']) {
  await client.db(environment).collection('users').deleteMany({})
}

console.log(`Ready. Production has ${world.originals.size} files. Press Ctrl-C to stop.`)

let shown = 0
setInterval(() => {
  for (const { key, method } of world.s3.writes.slice(shown)) {
    const isProductions = key.startsWith('production/') && !key.startsWith('production/staging/')
    console.log(`${method} ${key}${isProductions ? "   <- production's" : ''}`)
  }
  shown = world.s3.writes.length
}, 500)

process.on('SIGINT', () => {
  void world.stop().then(() => process.exit(0))
})
