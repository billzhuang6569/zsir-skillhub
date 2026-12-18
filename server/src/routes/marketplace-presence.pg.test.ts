import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import sensible from '@fastify/sensible'
import { PrismaClient } from '@prisma/client'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const postgresUrl = process.env['SKILLHUB_PG_TEST_URL']
const describePostgres = postgresUrl ? describe : describe.skip

describePostgres('marketplace presence consistency with independent PostgreSQL connections', () => {
  let db: PrismaClient
  let other: PrismaClient
  let app: FastifyInstance
  let sync: typeof import('./marketplace-experience.js').syncMarketplacePresence
  const users = [randomUUID(), randomUUID()]
  const ids = Array.from({ length: 501 }, () => randomUUID())
  const versions = ids.map(() => randomUUID())
  const submissions = ids.map(() => randomUUID())
  const body = (activeListingIds: string[], deviceId = 'desktop-device-1') => ({ deviceId, activeListingIds, mode: 'snapshot' as const, removedListingIds: [] })
  const headers = (user = users[0]!) => ({ authorization: 'Bearer local-test', 'x-user': user })
  const post = async (payload: unknown, user = users[0]!) => app.inject({ method: 'POST', url: '/api/marketplace/presence/sync', headers: headers(user), payload })

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: postgresUrl } } })
    other = new PrismaClient({ datasources: { db: { url: postgresUrl } } })
    vi.doMock('../db.js', () => ({ db }))
    const auth = async (request: FastifyRequest): Promise<void> => {
      if (!request.headers.authorization) return
      request.user = { id: String(request.headers['x-user']), email: 'presence@example.test', displayName: 'Presence', marketplaceRole: 'user' }
    }
    vi.doMock('../middleware/auth.js', () => ({ authMiddleware: auth, optionalAuthMiddleware: auth }))
    const routes = await import('./marketplace-experience.js')
    sync = routes.syncMarketplacePresence
    app = Fastify()
    await app.register(sensible)
    await app.register(routes.marketplaceExperienceRoutes, { prefix: '/api/marketplace' })
    await app.ready()
    await db.user.createMany({ data: users.map(id => ({ id, email: `${id}@example.test`, displayName: 'Presence' })) })
    await db.skill.createMany({ data: ids.map((id, index) => ({ id, authorId: users[0]!, name: `presence-${id}`, displayName: `Presence ${index}` })) })
    await db.skillVersion.createMany({ data: ids.map((skillId, index) => ({ id: versions[index]!, skillId, version: '0.1.0' })) })
    await db.marketplaceSubmission.createMany({ data: ids.map((skillId, index) => ({ id: submissions[index]!, skillId, versionId: versions[index]!, submittedById: users[0]!, status: 'approved', skillName: `presence-${skillId}`, displayName: 'Presence', sourceContent: '# Presence' })) })
    await db.marketplaceListing.createMany({ data: ids.map((skillId, index) => ({ skillId, versionId: versions[index]!, submissionId: submissions[index]! })) })
  })
  beforeEach(async () => {
    await db.marketplaceManagedPresence.deleteMany({ where: { listingSkillId: { in: ids } } })
    await db.marketplaceListing.updateMany({ where: { skillId: { in: ids } }, data: { activeUserCount: 0 } })
  })
  afterAll(async () => {
    await app?.close()
    await db?.skill.deleteMany({ where: { id: { in: ids } } })
    await db?.user.deleteMany({ where: { id: { in: users } } })
    await other?.$disconnect()
    await db?.$disconnect()
    vi.doUnmock('../db.js')
    vi.doUnmock('../middleware/auth.js')
  })

  it('blocks the second writer until the first count commits, then sees both users', async () => {
    let release!: () => void
    let ready!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const prepared = new Promise<void>(resolve => { ready = resolve })
    const first = db.$transaction(async tx => {
      await sync(tx, users[0]!, body([ids[0]!]))
      ready()
      await hold
    }, { timeout: 10_000 })
    await prepared
    let secondPid = 0
    let secondWrote = false
    const second = other.$transaction(async tx => {
      secondPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]!.pid
      await sync(tx, users[1]!, body([ids[0]!]))
      secondWrote = true
    }, { timeout: 10_000 })
    try {
      await expect.poll(async () => secondPid ? (await db.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = ${secondPid}
      `)[0]?.waiting : false, { timeout: 3000 }).toBe(true)
      expect(secondWrote).toBe(false)
    } finally { release(); await Promise.all([first, second]) }
    expect((await db.marketplaceListing.findUniqueOrThrow({ where: { skillId: ids[0] } })).activeUserCount).toBe(2)
    expect(await db.marketplaceManagedPresence.count({ where: { listingSkillId: ids[0], active: true } })).toBe(2)
  })

  it('counts a user once across devices and removes only after the last device leaves', async () => {
    await Promise.all([post(body([ids[0]!], 'first-device')), post(body([ids[0]!], 'second-device'))])
    expect((await db.marketplaceListing.findUniqueOrThrow({ where: { skillId: ids[0] } })).activeUserCount).toBe(1)
    await post(body([], 'first-device'))
    expect((await db.marketplaceListing.findUniqueOrThrow({ where: { skillId: ids[0] } })).activeUserCount).toBe(1)
    await post(body([], 'second-device'))
    expect((await db.marketplaceListing.findUniqueOrThrow({ where: { skillId: ids[0] } })).activeUserCount).toBe(0)
  })

  it('accepts 500 legacy entries, rejects 501, and preserves the snapshot on a rejected request', async () => {
    expect((await post(body(ids.slice(0, 500)))).statusCode).toBe(200)
    expect((await post(body(ids))).statusCode).toBe(400)
    expect(await db.marketplaceManagedPresence.count({ where: { userId: users[0], active: true } })).toBe(500)
  })

  it('finishes a 501-entry delta, keeps absent rows during interruption, and applies explicit removals', async () => {
    await post(body([ids[500]!]))
    const chunk = { ...body(ids.slice(0, 500)), mode: 'delta' }
    const partial = await post(chunk)
    expect(partial.statusCode).toBe(200)
    expect(partial.json().activeListingIds).toEqual([...ids].sort())
    // No final request: a partial incremental report must not deactivate item 501.
    expect(await db.marketplaceManagedPresence.count({ where: { userId: users[0], active: true } })).toBe(501)
    const removed = await post({ ...body([]), mode: 'delta', removedListingIds: [ids[0]] })
    expect(removed.statusCode).toBe(200)
    expect(removed.json().activeListingIds).toHaveLength(500)
    expect((await post({ ...body([ids[500]!]), mode: 'delta' })).statusCode).toBe(200)
    expect(await db.marketplaceManagedPresence.count({ where: { userId: users[0], active: true } })).toBe(500)
    // Invalid overlap fails atomically and old complete snapshots still reconcile.
    expect((await post({ ...chunk, removedListingIds: [ids[1]] })).statusCode).toBe(400)
    await post(body([ids[1]!]))
    expect(await db.marketplaceManagedPresence.count({ where: { userId: users[0], active: true } })).toBe(1)
  })

  it('reuses a web intent, rejects wrong listing/user, and keeps completion monotonic', async () => {
    const webBody = { idempotencyKey: randomUUID(), clientId: 'browser-device', source: 'web' }
    const created = await app.inject({ method: 'POST', url: `/api/marketplace/${ids[0]}/install-intents`, payload: webBody })
    expect(created.statusCode, created.body).toBe(201)
    const intent = created.json()
    expect((await app.inject({ method: 'POST', url: `/api/marketplace/${ids[0]}/install-intents`, payload: webBody })).json().id).toBe(intent.id)
    const reuse = await app.inject({ method: 'POST', url: `/api/marketplace/${ids[0]}/install-intents`, headers: headers(), payload: { intentId: intent.id, idempotencyKey: randomUUID(), clientId: 'desktop-device' } })
    expect(reuse.statusCode).toBe(200)
    expect(reuse.json().id).toBe(intent.id)
    // The browser committed, but its response was lost: Desktop knows only
    // the original key and must reuse it despite its different device ID.
    const lostResponse = await app.inject({ method: 'POST', url: `/api/marketplace/${ids[0]}/install-intents`, headers: headers(), payload: { ...webBody, clientId: 'desktop-device' } })
    expect(lostResponse.statusCode).toBe(200)
    expect(lostResponse.json().id).toBe(intent.id)
    expect((await app.inject({ method: 'POST', url: `/api/marketplace/${ids[1]}/install-intents`, headers: headers(), payload: webBody })).statusCode).toBe(409)
    expect((await app.inject({ method: 'POST', url: `/api/marketplace/${ids[0]}/install-intents`, headers: headers(), payload: { ...webBody, intentId: randomUUID() } })).statusCode).toBe(404)
    expect((await db.marketplaceListing.findUniqueOrThrow({ where: { skillId: ids[0] } })).installClickCount).toBe(1)
    const finish = async (listingSkillId: string, user = users[0]!, status = 'completed') => app.inject({ method: 'PATCH', url: `/api/marketplace/install-intents/${intent.id}`, headers: headers(user), payload: { status, listingSkillId } })
    expect((await finish(ids[1]!)).statusCode).toBe(409)
    expect((await finish(ids[0]!)).json()).toMatchObject({ userId: users[0], status: 'completed' })
    expect((await finish(ids[0]!, users[1]!)).statusCode).toBe(403)
    expect((await app.inject({ method: 'POST', url: `/api/marketplace/${ids[0]}/install-intents`, headers: headers(users[1]!), payload: webBody })).statusCode).toBe(403)
    expect((await app.inject({ method: 'PATCH', url: `/api/marketplace/install-intents/${randomUUID()}`, headers: headers(), payload: { status: 'completed', listingSkillId: ids[0] } })).statusCode).toBe(404)
    expect((await finish(ids[0]!, users[0]!, 'failed')).json().status).toBe('completed')
    const oldLink = await app.inject({ method: 'POST', url: `/api/marketplace/${ids[0]}/install-intents`, headers: headers(), payload: { idempotencyKey: randomUUID(), clientId: 'desktop-device' } })
    expect(oldLink.statusCode).toBe(201)
    expect((await app.inject({ method: 'PATCH', url: `/api/marketplace/install-intents/${oldLink.json().id}`, headers: headers(), payload: { status: 'completed' } })).statusCode).toBe(200)
  })
})
