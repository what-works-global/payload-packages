import type { MemoryReplSet } from '@whatworks/dev-fixture/memory-db'
import type { Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { createMemoryReplSet } from '@whatworks/dev-fixture/memory-db'
import { buildConfig, createLocalReq, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { RbacPluginConfig } from '../../src/index.js'

import { rbacPlugin } from '../../src/index.js'

/**
 * End-to-end reproduction of the onInit seeding failures on a replica set.
 *
 * A replica set (not a standalone mongod) is required: it's what makes Payload
 * wrap local writes in transactions, and the transaction is what turns the
 * fresh-database seed race into `WriteConflict` (112) /
 * `OperationNotSupportedInTransaction` (263). `next build` collects page data in
 * several worker processes at once, so many Payload instances seed the same
 * fresh database concurrently — simulated here by booting N instances with
 * distinct cache keys against one replica set.
 *
 * Not part of the CI peer matrix (that runs the fast, mocked `test:peer` suite);
 * run with `pnpm --filter @whatworks/payload-rbac test:mongo`.
 */

let replSet: MemoryReplSet

const buildRbacConfig = (
  uri: string,
  { dbName, plugin = {} }: { dbName?: string; plugin?: Partial<RbacPluginConfig> } = {},
) =>
  buildConfig({
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'posts', fields: [{ name: 'title', type: 'text' }] },
      { slug: 'tags', fields: [{ name: 'name', type: 'text' }] },
    ],
    // `dbName` isolates a test from the shared seed state on this replica set.
    db: mongooseAdapter({ url: uri, ...(dbName ? { connectOptions: { dbName } } : {}) }),
    plugins: [
      rbacPlugin({
        adminRole: 'Super Admin',
        roles: [
          { name: 'Admin', permissions: ['*'], protected: true },
          { name: 'Viewer', permissions: ['*:read'] },
          { name: 'Post Editor', permissions: ['posts:*', '*:read'] },
        ],
        ...plugin,
      }),
    ],
    secret: 'rbac-mongo-int-secret',
    telemetry: false,
  })

// Mirrors a real app that seeds an admin user in its own `onInit` (the common
// `next build` bootstrap). A plain `create` is transactional on a replica set,
// so the rbac `assignFirstUserRole` beforeChange hook runs *inside* that
// transaction — the exact path that used to fail with
// "Cannot run 'count' in a multi-document transaction" (263).
const buildConfigWithUserSeed = (uri: string) =>
  buildConfig({
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'posts', fields: [{ name: 'title', type: 'text' }] },
    ],
    db: mongooseAdapter({ url: uri }),
    onInit: async (payload) => {
      await payload.create({
        collection: 'users',
        data: { email: 'admin@example.com', password: 'test-password-123' },
      })
    },
    plugins: [
      rbacPlugin({
        adminRole: 'Super Admin',
        roles: [{ name: 'Viewer', permissions: ['*:read'] }],
      }),
    ],
    secret: 'rbac-mongo-firstuser-secret',
    telemetry: false,
  })

// A self-registration setup: anonymous visitors may create users (the
// README's public-form pattern). The roles field must still be closed to them.
const buildPublicSignupConfig = (uri: string) =>
  buildConfig({
    collections: [{ slug: 'users', access: { create: () => true }, auth: true, fields: [] }],
    db: mongooseAdapter({ url: uri, connectOptions: { dbName: 'rbac-public-signup' } }),
    plugins: [rbacPlugin({ adminRole: 'Super Admin' })],
    secret: 'rbac-mongo-public-signup-secret',
    telemetry: false,
    typescript: { autoGenerate: false },
  })

describe('rbac seeding on a replica set', () => {
  beforeAll(async () => {
    replSet = await createMemoryReplSet({ dbName: 'rbac-seed-int' })
  }, 120_000)

  afterAll(async () => {
    await replSet?.stop()
  })

  it('seeds a fresh database from many concurrent boots without errors or duplicates', async () => {
    const CONCURRENCY = 8
    const payloads = await Promise.all(
      Array.from({ length: CONCURRENCY }, async (_unused, i) => {
        const config = await buildRbacConfig(replSet.uri)
        // Distinct keys defeat getPayload's per-process cache, forcing an
        // independent init (and onInit seed) per "worker".
        return getPayload({ config, key: `rbac-seed-int-${i}` })
      }),
    )

    const roles = await payloads[0].find({ collection: 'roles', depth: 0, limit: 1000 })
    const names = roles.docs.map((doc) => (doc as unknown as { name: string }).name).sort()

    // Every predefined role exists exactly once — no boot crashed, no duplicates
    // slipped past the unique-index race guard.
    expect(names).toEqual(['Admin', 'Post Editor', 'Super Admin', 'Viewer'])

    await Promise.all(payloads.map((payload: Payload) => payload.db.destroy?.()))
  })

  it('seeds the first user inside a transaction without hitting count-in-transaction (263)', async () => {
    // If the `assignFirstUserRole` hook ran an unfiltered `count` inside the
    // create's transaction, init would throw 263 and getPayload would reject.
    const config = await buildConfigWithUserSeed(replSet.uri)
    const payload = await getPayload({ config, key: 'rbac-firstuser-int' })

    const users = await payload.find({ collection: 'users', depth: 0, limit: 10 })
    expect(users.docs).toHaveLength(1)

    // The bootstrap hook assigned the admin role to the first user.
    const user = users.docs[0] as unknown as { roles?: unknown[] }
    expect(Array.isArray(user.roles) ? user.roles.length : 0).toBeGreaterThan(0)

    await payload.db.destroy?.()
  })

  it('drops roles from an anonymous public signup but not from a trusted seed', async () => {
    const config = await buildPublicSignupConfig(replSet.uri)
    const payload = await getPayload({ config, key: 'rbac-public-signup-int' })

    const {
      docs: [adminRole],
    } = await payload.find({
      collection: 'roles',
      depth: 0,
      where: { name: { equals: 'Super Admin' } },
    })
    expect(adminRole).toBeDefined()

    // The owner, seeded over the local API (overrideAccess: true by default):
    // the bootstrap hook makes them the administrator.
    const owner = await payload.create({
      collection: 'users',
      data: { email: 'owner@example.com', password: 'test-password-123' },
    })
    expect((owner as unknown as { roles: unknown[] }).roles).toHaveLength(1)

    const rolesOf = (doc: unknown) =>
      ((doc as { roles?: unknown[] }).roles ?? []).map((r) =>
        typeof r === 'object' && r ? (r as { id: unknown }).id : r,
      )

    // Anonymous signups asking for the admin role, the way REST/GraphQL run
    // them (overrideAccess: false, no user) and the way a server action that
    // enforces access as anonymous would. Each is created — but without roles.
    for (const payloadAPI of ['REST', 'GraphQL', 'local'] as const) {
      const req = await createLocalReq({}, payload)
      req.payloadAPI = payloadAPI
      const signup = await payload.create({
        collection: 'users',
        data: {
          email: `mallory-${payloadAPI.toLowerCase()}@example.com`,
          password: 'test-password-123',
          roles: [adminRole!.id],
        } as never,
        overrideAccess: false,
        req,
      })
      expect(rolesOf(signup)).toEqual([])
    }

    // A trusted local API write may still assign roles explicitly.
    const seeded = await payload.create({
      collection: 'users',
      data: {
        email: 'seeded-admin@example.com',
        password: 'test-password-123',
        roles: [adminRole!.id],
      } as never,
    })
    expect(rolesOf(seeded).map(String)).toEqual([String(adminRole!.id)])

    await payload.db.destroy?.()
  })

  it('writes nothing on init when seedRoles is false', async () => {
    // What a read-only credential needs: init must complete without a single
    // write. Seeding is the only init-time writer, and its very first step is an
    // index build — so on a read-only connection this path is the difference
    // between booting and throwing. Runs against its own database so the roles
    // seeded by the tests above cannot be mistaken for a write by this one.
    const config = await buildRbacConfig(replSet.uri, {
      dbName: 'rbac-seed-disabled',
      plugin: { seedRoles: false },
    })
    const payload = await getPayload({ config, key: 'rbac-seed-disabled-int' })

    // `warnIfAdminRoleUnheld` still reads the roles collection on init, so the
    // driver may create the collection; what must not exist is a seeded document.
    const roles = await payload.find({ collection: 'roles', depth: 0, limit: 1000 })
    expect(roles.docs).toHaveLength(0)

    await payload.db.destroy?.()
  })
})
