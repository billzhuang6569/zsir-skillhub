import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import sensible from '@fastify/sensible'
import { PrismaClient } from '@prisma/client'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const postgresUrl = process.env['SKILLHUB_PG_TEST_URL']
const AUTHOR = '55555555-0000-4000-8000-000000000001'
const MEMBER = '55555555-0000-4000-8000-000000000002'
const OTHER = '55555555-0000-4000-8000-000000000003'
const STRANGER = '55555555-0000-4000-8000-000000000004'
const EXTRA = Array.from({ length: 21 }, (_, i) => `55555555-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`)
const USERS = [AUTHOR, MEMBER, OTHER, STRANGER, ...EXTRA]
const TEAM = '55555555-0000-4000-8000-0000000000aa'
const TEAM_B = '55555555-0000-4000-8000-0000000000bb'
const mockConfig = vi.hoisted(() => ({
  SKILLHUB_PROFILE: 'yitan-official', SKILL_CARD_STORAGE_DIR: '',
  AI_MODEL: 'test-model', AI_PROTOCOL: 'openai', AI_RATE_LIMIT_PER_MINUTE: 100,
  AI_GLOBAL_DAILY_LIMIT: 1000, AI_MAX_CONCURRENT: 2, AI_TIMEOUT_MS: 30000,
  SKILL_MAX_PER_USER: 50, SKILL_MAX_VERSIONS_PER_SKILL: 30,
  SKILL_MAX_STORAGE_BYTES_PER_USER: 250 * 1024 * 1024, SKILL_VERSION_WRITES_PER_HOUR: 30,
  LIBRARY_CARD_UPLOADS_PER_HOUR: 10000, LIBRARY_CARD_DOWNLOADS_PER_MINUTE: 10000,
  SKILL_AVATARS_ENABLED: false, SKILL_AVATAR_MODEL_READS: 'legacy',
}))

const zipCrcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < table.length; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function zipCrc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) crc = (zipCrcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function createStoredSkillZip(skillMd = '# Packaged Skill\n'): Buffer {
  const name = Buffer.from('SKILL.md', 'utf8')
  const data = Buffer.from(skillMd, 'utf8')
  const crc = zipCrc32(data)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x0800, 6)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(0x0314, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt32LE((0o100644 * 0x10000) >>> 0, 38)
  central.writeUInt32LE(0, 42)

  const centralOffset = local.length + name.length + data.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length + name.length, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  return Buffer.concat([local, name, data, central, name, eocd])
}



const headers = (id: string): { 'x-test-user': string } => ({ 'x-test-user': id })

;(postgresUrl ? describe : describe.skip)('PostgreSQL change proposals', () => {
  let prisma: PrismaClient
  let app: FastifyInstance
  let skillId: string
  let baseVersionId: string
  let nextVersionId: string
  let headCardSha256: string

  async function cleanup(): Promise<void> {
    await prisma.skillChangeProposal.deleteMany({ where: { proposerId: { in: USERS } } })
    await prisma.credentialAuditEvent.deleteMany({ where: { actorId: { in: USERS } } })
    await prisma.teamSkillAcquisition.deleteMany({ where: { userId: { in: USERS } } })
    await prisma.skill.deleteMany({ where: { authorId: { in: USERS } } })
    await prisma.team.deleteMany({ where: { id: { in: [TEAM, TEAM_B] } } })
    await prisma.cardGrant.deleteMany({ where: { userId: { in: USERS } } })
    await prisma.skillCard.deleteMany({ where: { createdById: { in: USERS } } })
    await prisma.user.deleteMany({ where: { id: { in: USERS } } })
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: postgresUrl } } })
    mockConfig.SKILL_CARD_STORAGE_DIR = mkdtempSync(join(tmpdir(), 'skillhub-555-pg-'))
    vi.doMock('../db.js', () => ({ db: prisma }))
    vi.doMock('../config.js', () => ({ config: mockConfig }))
    vi.doMock('../middleware/auth.js', () => ({
      authMiddleware: async (request: FastifyRequest): Promise<void> => {
        const id = String(request.headers['x-test-user'] ?? AUTHOR)
        request.user = { id, displayName: id, email: `${id}@proposal.test` }
      },
    }))
    const [{ skillsRoutes }, { libraryRoutes }, { teamsRoutes }] = await Promise.all([
      import('./skills.js'), import('./library.js'), import('./teams.js'),
    ])
    app = Fastify()
    await app.register(sensible)
    await app.register(skillsRoutes, { prefix: '/api/skills' })
    await app.register(libraryRoutes, { prefix: '/api' })
    await app.register(teamsRoutes, { prefix: '/api/teams' })
    await app.ready()
  })

  beforeEach(async () => {
    mockConfig.SKILLHUB_PROFILE = 'yitan-official'
    await cleanup()
    await prisma.user.createMany({ data: USERS.map(id => ({ id, email: `${id}@proposal.test`, displayName: id })) })
    for (const teamId of [TEAM, TEAM_B]) await prisma.team.create({ data: {
      id: teamId, name: 'Proposals', ownerId: AUTHOR, members: { create: USERS.filter(id => id !== STRANGER).map(userId => ({ userId, role: userId === AUTHOR ? 'owner' : 'member' })) },
    } })
    const bytes = createStoredSkillZip()
    const skill = await prisma.skill.create({ data: {
      authorId: AUTHOR, name: 'proposal-test', displayName: 'Proposal Test', versions: { create: [
        { version: '0.1.0', packageData: bytes, packageSha256: createHash('sha256').update(bytes).digest('hex') },
        { version: '0.1.1', packageData: bytes, packageSha256: createHash('sha256').update(bytes).digest('hex') },
      ] },
    }, include: { versions: { orderBy: { version: 'asc' } } } })
    skillId = skill.id
    baseVersionId = skill.versions[0]!.id
    nextVersionId = skill.versions[1]!.id
    await prisma.skillTeamShare.createMany({ data: [TEAM, TEAM_B].map(teamId => ({ teamId, skillId, sharedById: AUTHOR, versionId: baseVersionId })) })
    const { prepareCard, registerCard, grantCard } = await import('../lib/skill-cards.js')
    const card = await prepareCard(createStoredSkillZip('# Proposed content\n'))
    headCardSha256 = card.sha256
    await prisma.$transaction(async tx => {
      await registerCard(tx, card, MEMBER)
      for (const id of [MEMBER, OTHER, ...EXTRA]) await grantCard(tx, id, card.sha256, 'upload', null)
    })
  })

  afterAll(async () => {
    if (!postgresUrl) return
    await cleanup()
    await app?.close()
    await prisma?.$disconnect()
    rmSync(mockConfig.SKILL_CARD_STORAGE_DIR, { recursive: true, force: true })
  })

  function submit(user = MEMBER, changes: Record<string, unknown> = {}): ReturnType<typeof app.inject> {
    return app.inject({ method: 'POST', url: `/api/skills/${skillId}/proposals`, headers: headers(user),
      payload: { teamId: TEAM, baseVersionId, headCardSha256, note: 'Improve examples', ...changes } })
  }
  function push(ids: string[], teamId = TEAM): ReturnType<typeof app.inject> {
    return app.inject({ method: 'PUT', url: `/api/skills/${skillId}/shares/${teamId}`, headers: headers(AUTHOR),
      payload: { versionId: nextVersionId, expectedVersionId: baseVersionId, mergedProposalIds: ids } })
  }
  function close(pid: string, user = AUTHOR): ReturnType<typeof app.inject> {
    return app.inject({ method: 'POST', url: `/api/skills/${skillId}/proposals/${pid}/close`, headers: headers(user) })
  }

  it.each(['selfhost', 'yitan-official'])('grants only the author head access and filters history (%s)', async profile => {
    mockConfig.SKILLHUB_PROFILE = profile
    const response = await submit()
    expect(response.statusCode, response.body).toBe(201)
    const proposal = response.json()
    expect(await prisma.cardGrant.findUnique({ where: { userId_cardSha256: { userId: AUTHOR, cardSha256: headCardSha256 } } })).toMatchObject({ reason: 'proposal', sourceRef: `proposal:${proposal.id}` })
    const read = async (user: string): Promise<number> => (await app.inject({ method: 'GET', url: `/api/cards/${headCardSha256}`, headers: headers(user) })).statusCode
    expect(await read(AUTHOR)).toBe(200)
    expect(await read(STRANGER)).toBe(404)
    expect(await prisma.notification.findFirst({ where: { userId: AUTHOR, type: 'skill_change_proposal' } })).toMatchObject({ payload: expect.objectContaining({ message: `${MEMBER} 发来了修改建议` }) })
    expect((await submit(OTHER)).statusCode).toBe(201)
    for (const [id, count] of [[AUTHOR, 2], [MEMBER, 1], [STRANGER, 0]] as const) {
      const list = await app.inject({ method: 'GET', url: `/api/skills/${skillId}/proposals?teamId=${TEAM}&status=open`, headers: headers(id) })
      expect(list.statusCode).toBe(200)
      expect(list.json()).toHaveLength(count)
    }
  })

  it('rejects nonmembers, absent sharing, unrelated bases, and cards without acquisition', async () => {
    expect((await submit(STRANGER)).statusCode).toBe(403)
    expect((await submit(MEMBER, { teamId: randomUUID() })).statusCode).toBe(403)
    expect((await submit(MEMBER, { baseVersionId: randomUUID() })).statusCode).toBe(400)
    const unrelated = await prisma.skill.create({ data: { authorId: AUTHOR, name: 'unrelated', displayName: 'Other', versions: { create: { version: '0.1.0' } } }, include: { versions: true } })
    expect((await submit(MEMBER, { baseVersionId: unrelated.versions[0]!.id })).statusCode).toBe(400)
    expect((await submit(MEMBER, { headCardSha256: 'a'.repeat(64) })).statusCode).toBe(403)
    await prisma.team.update({ where: { id: TEAM }, data: { dissolvedAt: new Date() } })
    expect((await submit()).statusCode).toBe(403)
    expect(await prisma.skillChangeProposal.count()).toBe(0)
    expect(await prisma.cardGrant.count({ where: { userId: AUTHOR } })).toBe(0)
  })

  it('serializes duplicate submissions across teams and enforces note limits', async () => {
    for (const note of ['', '  ', 'a'.repeat(201)]) {
      const invalid = await submit(MEMBER, { note })
      expect(invalid.statusCode).toBe(409)
      expect(invalid.json().code).toBe('PROPOSAL_NOTE_INVALID')
    }
    const responses = await Promise.all([submit(), submit(MEMBER, { teamId: TEAM_B })])
    expect(responses.map(r => r.statusCode).sort()).toEqual([201, 409])
    expect(responses.find(r => r.statusCode === 409)!.json().code).toBe('PROPOSAL_ALREADY_OPEN')
    expect(await prisma.skillChangeProposal.count({ where: { status: 'open' } })).toBe(1)
    expect(await prisma.notification.count({ where: { type: 'skill_change_proposal' } })).toBe(1)
  })

  it('serializes submissions at the 20 open limit', async () => {
    await prisma.skillChangeProposal.createMany({ data: EXTRA.slice(0, 19).map(proposerId => ({ skillId, teamId: TEAM, proposerId, baseVersionId, headCardSha256, note: 'Existing' })) })
    const results = await Promise.all([submit(MEMBER), submit(OTHER)])
    expect(results.map(r => r.statusCode).sort()).toEqual([201, 409])
    expect(results.find(r => r.statusCode === 409)!.json().code).toBe('PROPOSAL_LIMIT_REACHED')
    expect(await prisma.skillChangeProposal.count({ where: { skillId, status: 'open' } })).toBe(20)
  })

  it('atomically merges on push, sends one adoption notice, and rejects stale concurrent pushes', async () => {
    const proposal = (await submit()).json()
    const results = await Promise.all([push([proposal.id]), push([proposal.id])])
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 409])
    expect(await prisma.skillChangeProposal.findUnique({ where: { id: proposal.id } })).toMatchObject({ status: 'merged', mergedVersionId: nextVersionId, resolvedAt: expect.any(Date) })
    expect(await prisma.notification.count({ where: { userId: MEMBER, type: 'skill_change_proposal_merged' } })).toBe(1)
    expect((await close(proposal.id)).statusCode).toBe(409)
    expect(await prisma.skillTeamShare.findUnique({ where: { skillId_teamId: { skillId, teamId: TEAM_B } } })).toMatchObject({ versionId: baseVersionId })
  })

  it('never partially publishes invalid or cross-team proposal IDs', async () => {
    const proposal = (await submit()).json()
    for (const ids of [[proposal.id, randomUUID()], [proposal.id, proposal.id]]) {
      expect((await push(ids)).statusCode).toBeGreaterThanOrEqual(400)
    }
    expect((await push([proposal.id], TEAM_B)).statusCode).toBe(409)
    expect(await prisma.skillTeamShare.findUnique({ where: { skillId_teamId: { skillId, teamId: TEAM } } })).toMatchObject({ versionId: baseVersionId })
    expect(await prisma.skillChangeProposal.findUnique({ where: { id: proposal.id } })).toMatchObject({ status: 'open' })
    expect(await prisma.notification.count({ where: { type: 'skill_change_proposal_merged' } })).toBe(0)
  })

  it('serializes a new submission with a push adopting another member suggestion', async () => {
    const proposal = (await submit()).json()
    const [published, submitted] = await Promise.all([push([proposal.id]), submit(OTHER)])
    expect(published.statusCode, published.body).toBe(200)
    expect(submitted.statusCode, submitted.body).toBe(201)
    expect(await prisma.skillChangeProposal.findUnique({ where: { id: proposal.id } })).toMatchObject({ status: 'merged', mergedVersionId: nextVersionId })
    expect(await prisma.skillChangeProposal.findUnique({ where: { id: submitted.json().id } })).toMatchObject({ status: 'open', mergedVersionId: null })
  })

  it('supports author decline and proposer withdrawal with idempotent notifications', async () => {
    const first = (await submit()).json()
    expect((await close(first.id, OTHER)).statusCode).toBe(403)
    expect((await close(first.id)).statusCode).toBe(200)
    expect((await close(first.id)).statusCode).toBe(200)
    expect(await prisma.notification.count({ where: { type: 'skill_change_proposal_closed', userId: MEMBER } })).toBe(1)
    const second = (await submit()).json()
    expect((await close(second.id, MEMBER)).statusCode).toBe(200)
    expect(await prisma.notification.count({ where: { type: 'skill_change_proposal_closed', userId: MEMBER } })).toBe(1)
    expect((await push([first.id])).statusCode).toBe(409)
  })

  it.each(['unshare', 'leave', 'remove', 'author-leave', 'dissolve', 'delete'])('closes affected proposals but keeps permanent grants on %s', async action => {
    const proposal = (await submit()).json()
    const unaffected = (await submit(OTHER, { teamId: TEAM_B })).json()
    let response
    if (action === 'unshare') response = await app.inject({ method: 'DELETE', url: `/api/skills/${skillId}/shares/${TEAM}`, headers: headers(AUTHOR) })
    if (action === 'leave') response = await app.inject({ method: 'POST', url: `/api/teams/${TEAM}/leave`, headers: headers(MEMBER) })
    if (action === 'remove') response = await app.inject({ method: 'DELETE', url: `/api/teams/${TEAM}/members/${MEMBER}`, headers: headers(AUTHOR) })
    if (action === 'author-leave') {
      await prisma.team.update({ where: { id: TEAM }, data: { ownerId: OTHER } })
      response = await app.inject({ method: 'POST', url: `/api/teams/${TEAM}/leave`, headers: headers(AUTHOR) })
    }
    if (action === 'dissolve') response = await app.inject({ method: 'DELETE', url: `/api/teams/${TEAM}`, headers: headers(AUTHOR) })
    if (action === 'delete') response = await app.inject({ method: 'DELETE', url: `/api/skills/${skillId}`, headers: headers(AUTHOR) })
    expect(response!.statusCode, response!.body).toBe(204)
    expect(await prisma.skillChangeProposal.findUnique({ where: { id: proposal.id } })).toMatchObject({ status: 'closed', resolvedAt: expect.any(Date) })
    expect(await prisma.skillChangeProposal.findUnique({ where: { id: unaffected.id } })).toMatchObject({ status: action === 'delete' ? 'closed' : 'open' })
    expect((await app.inject({ method: 'GET', url: `/api/cards/${headCardSha256}`, headers: headers(AUTHOR) })).statusCode).toBe(200)
  })

  it('serializes submission and lifecycle revocation under the shared Team lock', async () => {
    const results = await Promise.all([
      submit(),
      app.inject({ method: 'POST', url: `/api/teams/${TEAM}/leave`, headers: headers(MEMBER) }),
    ])
    expect(results[1].statusCode, results[1].body).toBe(204)
    expect([201, 403]).toContain(results[0].statusCode)
    expect(await prisma.skillChangeProposal.count({ where: { proposerId: MEMBER, status: 'open' } })).toBe(0)
  })
})
