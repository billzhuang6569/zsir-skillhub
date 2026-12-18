import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import sensible from '@fastify/sensible'
import { PrismaClient } from '@prisma/client'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { lockTeamMutation } from '../lib/mutation-lock.js'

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
    await prisma.skillTeamShareRevision.deleteMany({ where: { teamId: { in: [TEAM, TEAM_B] } } })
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
    const [{ skillsRoutes }, { libraryRoutes }, { teamsRoutes }, { runtimeRoutes }, { operationReceiptRoutes }] = await Promise.all([
      import('./skills.js'), import('./library.js'), import('./teams.js'), import('./runtime.js'), import('./operation-receipts.js'),
    ])
    app = Fastify()
    await app.register(sensible)
    await app.register(skillsRoutes, { prefix: '/api/skills' })
    await app.register(libraryRoutes, { prefix: '/api' })
    await app.register(teamsRoutes, { prefix: '/api/teams' })
    await app.register(runtimeRoutes, { prefix: '/api/runtime' })
    await app.register(operationReceiptRoutes)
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

  function shareState(userId = AUTHOR): ReturnType<typeof app.inject> {
    return app.inject({ url: `/api/skills/${skillId}/share-state/${TEAM}`, headers: headers(userId) })
  }

  async function pinIntent(versionId = baseVersionId) {
    const state = await shareState()
    expect(state.statusCode, state.body).toBe(200)
    const { shareRevision, membershipId } = state.json()
    return { teamId: TEAM, versionId, clientOperationId: randomUUID(), expectedShareRevision: shareRevision, membershipId }
  }

  function pin(payload: Awaited<ReturnType<typeof pinIntent>>): ReturnType<typeof app.inject> {
    return app.inject({ method: 'POST', url: `/api/skills/${skillId}/shares/pinned`, headers: headers(AUTHOR), payload })
  }

  function revoke(userId = AUTHOR): ReturnType<typeof app.inject> {
    return app.inject({ method: 'DELETE', url: `/api/skills/${skillId}/shares/${TEAM}`, headers: headers(userId) })
  }

  async function whilePackagePrepares(invoke: () => ReturnType<typeof app.inject>, concurrent: () => Promise<void>) {
    const cards = await import('../lib/skill-cards.js')
    const load = cards.loadVersionPackage
    let start = () => {}
    let resume = () => {}
    const preparing = new Promise<void>(resolve => { start = resolve })
    const unblocked = new Promise<void>(resolve => { resume = resolve })
    const read = vi.spyOn(cards, 'loadVersionPackage').mockImplementationOnce(async (...args) => {
      start()
      await unblocked
      return load(...args)
    })
    const pending = invoke()
    try {
      await Promise.race([preparing, pending.then(response => {
        throw new Error(`Share returned before reading the package: ${response.statusCode} ${response.body}`)
      })])
      await concurrent()
    } finally {
      resume()
      read.mockRestore()
    }
    return pending
  }

  it.each(['selfhost', 'yitan-official'] as const)('pins A during publication of B and uses A for bytes, notices and keys on %s', async profile => {
    mockConfig.SKILLHUB_PROFILE = profile
    expect((await revoke()).statusCode).toBe(204)
    const bytesA = createStoredSkillZip('---\nname: demo\nmetadata:\n  skillhub:\n    env:\n      - key: VERSION_A_KEY\n---\n')
    const bytesB = createStoredSkillZip('# Version B\n')
    const hashA = createHash('sha256').update(bytesA).digest('hex')
    await prisma.skillVersion.update({ where: { id: baseVersionId }, data: { packageData: bytesA, packageSha256: hashA } })
    await prisma.teamCredential.createMany({ data: ['VERSION_A_KEY', 'VERSION_B_KEY'].map(envKey => ({
      teamId: TEAM, createdById: MEMBER, envKey, currentRevision: 1,
    })) })
    expect((await shareState()).json()).toMatchObject({ shared: false, versionId: null, shareRevision: 1 })
    expect((await shareState(MEMBER)).statusCode).toBe(403)
    expect((await app.inject({ url: `/api/skills/${skillId}/shares/${TEAM}`, headers: headers(AUTHOR) })).statusCode).toBe(404)
    const confirmed = await pinIntent()
    const teams = await app.inject({ url: '/api/teams', headers: headers(AUTHOR) })
    expect(teams.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: TEAM, membershipId: confirmed.membershipId })]))
    const response = await whilePackagePrepares(() => pin(confirmed), async () => {
      const concurrentDuplicate = await pin(confirmed)
      expect(concurrentDuplicate.statusCode).toBe(409)
      expect(concurrentDuplicate.json().code).toBe('OPERATION_PENDING')
      const published = await app.inject({
        method: 'POST', url: `/api/skills/${skillId}/versions`, headers: headers(AUTHOR),
        payload: {
          version: '0.1.2', skillMd: '# Version B', envDependencies: [{ key: 'VERSION_B_KEY' }],
          packageBase64: bytesB.toString('base64'), packageSha256: createHash('sha256').update(bytesB).digest('hex'),
        },
      })
      expect(published.statusCode, published.body).toBe(201)
    })
    expect(response.statusCode, response.body).toBe(201)
    expect(response.json()).toMatchObject({ versionId: baseVersionId, version: '0.1.0', current: { shareRevision: 2 } })
    const replay = await pin(confirmed)
    expect(replay.statusCode).toBe(200)
    expect(replay.json().receipt).toEqual(response.json().receipt)
    expect((await pin({ ...confirmed, versionId: nextVersionId })).json().code).toBe('OPERATION_DIGEST_MISMATCH')
    expect((await pin(await pinIntent())).json().outcome).toBe('unchanged')
    expect((await pin(await pinIntent(nextVersionId))).json()).toMatchObject({ code: 'TEAM_SHARE_ALREADY_PINNED', versionId: baseVersionId })
    const download = await app.inject({ url: `/api/skills/${skillId}/package?teamId=${TEAM}`, headers: headers(MEMBER) })
    expect(download.headers['x-skill-version-id']).toBe(baseVersionId)
    expect(download.rawPayload).toEqual(bytesA)
    const options = await app.inject({
      url: `/api/runtime/env/options?skillId=${skillId}&teamId=${TEAM}&sourceVersionId=${baseVersionId}`, headers: headers(MEMBER),
    })
    expect(options.statusCode, options.body).toBe(200)
    expect(options.json()).toMatchObject({ dependencies: [{ key: 'VERSION_A_KEY' }], sources: [{ key: 'VERSION_A_KEY' }] })
    const notices = await prisma.notification.findMany({ where: { userId: MEMBER, type: 'team_key_scope_added' } })
    expect(notices).toHaveLength(1)
    expect(notices[0]?.payload).toMatchObject({ keys: ['VERSION_A_KEY'] })
    expect(await prisma.teamActivity.count({ where: { teamId: TEAM, type: 'skill_shared' } })).toBe(1)
    const versionB = await prisma.skillVersion.findUniqueOrThrow({ where: { skillId_version: { skillId, version: '0.1.2' } } })
    const pushB = await app.inject({ method: 'PUT', url: `/api/skills/${skillId}/shares/${TEAM}`, headers: headers(AUTHOR),
      payload: { versionId: versionB.id, expectedVersionId: baseVersionId },
    })
    expect(pushB.statusCode, pushB.body).toBe(200)
    for (const [versionId, key] of [[baseVersionId, 'VERSION_A_KEY'], [undefined, 'VERSION_B_KEY']] as const) {
      const currentOptions = await app.inject({
        url: `/api/runtime/env/options?skillId=${skillId}&teamId=${TEAM}${versionId ? `&sourceVersionId=${versionId}` : ''}`, headers: headers(MEMBER),
      })
      expect(currentOptions.statusCode, currentOptions.body).toBe(200)
      expect(currentOptions.json()).toMatchObject({ dependencies: [{ key }], sources: [{ key }] })
    }
    expect((await app.inject({ method: 'POST', url: `/api/teams/${TEAM}/leave`, headers: headers(MEMBER) })).statusCode).toBe(204)
    const afterLeave = await app.inject({
      url: `/api/runtime/env/options?skillId=${skillId}&teamId=${TEAM}&sourceVersionId=${baseVersionId}`, headers: headers(MEMBER),
    })
    expect(afterLeave.json().sources).toEqual([])
  })

  it('rejects late creation after an absent revoke and never restores a completed operation', async () => {
    await prisma.team.update({ where: { id: TEAM }, data: { ownerId: OTHER } })
    expect((await revoke(OTHER)).statusCode).toBe(204)
    const pending = await pinIntent()
    const late = await whilePackagePrepares(() => pin(pending), async () => {
      expect((await revoke(OTHER)).statusCode).toBe(204)
    })
    expect(late.json()).toMatchObject({ code: 'TEAM_SHARE_CHANGED', current: { shared: false, shareRevision: 2 } })
    const winning = await pinIntent()
    expect((await pin(winning)).statusCode).toBe(201)
    expect((await revoke(OTHER)).statusCode).toBe(204)
    const afterRevoke = await pin(winning)
    expect(afterRevoke.json()).toMatchObject({
      receipt: { resultRef: { outcome: 'applied', revision: 3, versionId: baseVersionId } },
      current: { shared: false, versionId: null, shareRevision: 4 },
    })
    expect((await pin(await pinIntent())).statusCode).toBe(201)
    const afterRecreate = await pin(winning)
    expect(afterRecreate.json()).toMatchObject({
      receipt: { resultRef: { revision: 3 } },
      current: { shared: true, versionId: baseVersionId, shareRevision: 5 },
    })
    const receiptUrl = `/api/operations/share.pin/${winning.clientOperationId}`
    expect((await app.inject({ url: receiptUrl, headers: headers(AUTHOR) })).json()).toEqual(afterRecreate.json().receipt)
    expect((await app.inject({ url: receiptUrl, headers: headers(MEMBER) })).statusCode).toBe(404)
  })

  it.each(['leave', 'kick', 'dissolve', 'delete'] as const)('blocks a first pin preparing a package across %s', async action => {
    await prisma.team.update({ where: { id: TEAM }, data: { ownerId: OTHER } })
    expect((await revoke(OTHER)).statusCode).toBe(204)
    const pending = await pinIntent()
    const late = await whilePackagePrepares(() => pin(pending), async () => {
      const removal = {
        leave: { method: 'POST', url: `/api/teams/${TEAM}/leave`, headers: headers(AUTHOR) },
        kick: { method: 'DELETE', url: `/api/teams/${TEAM}/members/${AUTHOR}`, headers: headers(OTHER) },
        dissolve: { method: 'DELETE', url: `/api/teams/${TEAM}`, headers: headers(OTHER) },
        delete: { method: 'DELETE', url: `/api/skills/${skillId}`, headers: headers(AUTHOR) },
      } as const
      expect((await app.inject(removal[action])).statusCode).toBe(204)
      if (action === 'leave' || action === 'kick') {
        const join = await app.inject({ method: 'POST', url: `/api/teams/${TEAM}/requests`, headers: headers(AUTHOR) })
        expect(join.statusCode).toBe(201)
        const approve = await app.inject({ method: 'POST', url: `/api/teams/${TEAM}/requests/${join.json().id}/approve`, headers: headers(OTHER) })
        expect(approve.statusCode).toBe(204)
        expect((await shareState()).json().membershipId).not.toBe(pending.membershipId)
      }
      if (action === 'delete') {
        expect((await app.inject({ method: 'POST', url: `/api/skills/${skillId}/restore`, headers: headers(AUTHOR) })).statusCode).toBe(200)
      }
    })
    expect(late.statusCode, late.body).toBe(action === 'dissolve' ? 410 : 409)
    if (action !== 'dissolve') {
      expect(late.json().code).toBe(action === 'delete' ? 'TEAM_SHARE_CHANGED' : 'TEAM_MEMBERSHIP_CHANGED')
    }
    expect(await prisma.skillTeamShare.findUnique({ where: { skillId_teamId: { skillId, teamId: TEAM } } })).toBeNull()
  })

  it('replays a legacy CLI push after merging proposals and binds the operation to the proposal set', async () => {
    const proposal = (await submit()).json()
    const second = (await submit(OTHER)).json()
    const payload = {
      clientOperationId: randomUUID(), versionId: nextVersionId, expectedVersionId: baseVersionId,
      mergedProposalIds: [proposal.id, second.id],
    }
    const invoke = (ids: string[]) => app.inject({ method: 'PUT', url: `/api/skills/${skillId}/shares/${TEAM}`,
      headers: headers(AUTHOR), payload: { ...payload, mergedProposalIds: ids, packageSha256: 'legacy-ignored-field' },
    })
    const applied = await invoke(payload.mergedProposalIds)
    expect(applied.statusCode, applied.body).toBe(200)
    const replay = await invoke([second.id, proposal.id, proposal.id])
    expect(replay.statusCode).toBe(200)
    expect(replay.json().receipt).toEqual(applied.json().receipt)
    const mismatch = await invoke([proposal.id])
    expect(mismatch.json().code).toBe('OPERATION_DIGEST_MISMATCH')
    expect(await prisma.notification.count({ where: { type: 'skill_change_proposal_merged' } })).toBe(2)
    expect(await prisma.teamActivity.count({ where: { teamId: TEAM, type: 'skill_version_published' } })).toBe(1)
  })

  it.each([
    { withId: false, rejoin: false },
    { withId: true, rejoin: false },
    { withId: false, rejoin: true },
    { withId: true, rejoin: true },
  ])('rejects an old PUT after the share is recreated ($withId, rejoin $rejoin)', async ({ withId, rejoin }) => {
    if (rejoin) await prisma.team.update({ where: { id: TEAM }, data: { ownerId: OTHER } })
    const clientOperationId = withId ? randomUUID() : undefined
    const invoke = () => app.inject({ method: 'PUT', url: `/api/skills/${skillId}/shares/${TEAM}`, headers: headers(AUTHOR),
      payload: { versionId: nextVersionId, expectedVersionId: baseVersionId, clientOperationId },
    })
    const response = await whilePackagePrepares(invoke, async () => {
      if (rejoin) {
        const remove = await app.inject({ method: 'DELETE', url: `/api/teams/${TEAM}/members/${AUTHOR}`, headers: headers(OTHER) })
        expect(remove.statusCode).toBe(204)
        const join = await app.inject({ method: 'POST', url: `/api/teams/${TEAM}/requests`, headers: headers(AUTHOR) })
        expect(join.statusCode).toBe(201)
        const approve = await app.inject({ method: 'POST', url: `/api/teams/${TEAM}/requests/${join.json().id}/approve`, headers: headers(OTHER) })
        expect(approve.statusCode).toBe(204)
      } else {
        expect((await revoke()).statusCode).toBe(204)
      }
      expect((await pin(await pinIntent())).statusCode).toBe(201)
    })
    const code = rejoin ? 'TEAM_MEMBERSHIP_CHANGED' : 'TEAM_SHARE_CHANGED'
    expect(response.statusCode, response.body).toBe(409)
    expect(response.json()).toMatchObject({ code, current: { versionId: baseVersionId } })
    if (withId) {
      const replay = await invoke()
      expect(replay.statusCode).toBe(409)
      expect(replay.json()).toMatchObject({ code, receipt: response.json().receipt })
    }
    expect(await prisma.teamActivity.count({ where: { teamId: TEAM, type: 'skill_version_published' } })).toBe(0)
  })

  it('keeps the first legacy CLI confirmation when a second lease is claimed', async () => {
    const clientOperationId = randomUUID()
    const invoke = () => app.inject({ method: 'PUT', url: `/api/skills/${skillId}/shares/${TEAM}`, headers: headers(AUTHOR),
      payload: { versionId: nextVersionId, expectedVersionId: baseVersionId, clientOperationId },
    })
    const first = await whilePackagePrepares(invoke, async () => {
      expect((await revoke()).statusCode).toBe(204)
      expect((await pin(await pinIntent())).statusCode).toBe(201)
      await prisma.operationReceipt.update({
        where: { ownerId_kind_clientOperationId: { ownerId: AUTHOR, kind: 'share.push', clientOperationId } },
        data: { leaseUntil: new Date(0) },
      })
      const recovered = await invoke()
      expect(recovered.statusCode, recovered.body).toBe(409)
      expect(recovered.json()).toMatchObject({ code: 'TEAM_SHARE_CHANGED', current: { versionId: baseVersionId } })
    })
    expect(first.statusCode).toBe(409)
    expect(first.json().code).toBe('OPERATION_LEASE_LOST')
    expect((await invoke()).json().code).toBe('TEAM_SHARE_CHANGED')
    expect(await prisma.teamActivity.count({ where: { teamId: TEAM, type: 'skill_version_published' } })).toBe(0)
  })

  it.each([
    { rejection: 'VERSION_NOT_OWNED_BY_SKILL', status: 400 },
    { rejection: 'TEAM_SHARE_NOT_FOUND', status: 404 },
    { rejection: 'PROPOSAL_NOT_OPEN', status: 409 },
  ])('replays the original status and code for $rejection', async ({ rejection, status }) => {
    if (status === 404) expect((await revoke()).statusCode).toBe(204)
    const payload = {
      versionId: status === 400 ? randomUUID() : nextVersionId, expectedVersionId: baseVersionId,
      mergedProposalIds: status === 409 ? [randomUUID()] : [], clientOperationId: randomUUID(),
    }
    const invoke = () => app.inject({
      method: 'PUT', url: `/api/skills/${skillId}/shares/${TEAM}`, headers: headers(AUTHOR), payload,
    })
    const first = await invoke()
    expect(first.statusCode, first.body).toBe(status)
    expect(first.json()).toMatchObject({ code: rejection, receipt: { resultRef: { rejection: { status, code: rejection } } } })
    const replay = await invoke()
    expect(replay.statusCode, replay.body).toBe(status)
    expect(replay.json()).toMatchObject({ code: rejection, receipt: first.json().receipt })
  })

  it('rejects a pinned push after its confirmation was revoked and recreated at the same version', async () => {
    const state = await pinIntent()
    const { expectedShareRevision, membershipId, clientOperationId } = state
    expect((await revoke()).statusCode).toBe(204)
    expect((await pin(await pinIntent())).statusCode).toBe(201)
    const stale = await app.inject({ method: 'PUT', url: `/api/skills/${skillId}/shares/pinned/${TEAM}`, headers: headers(AUTHOR),
      payload: { expectedShareRevision, membershipId, clientOperationId, versionId: nextVersionId, expectedVersionId: baseVersionId },
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toMatchObject({ code: 'TEAM_SHARE_CHANGED', current: { versionId: baseVersionId } })
  })

  it('keeps legacy null pins distinct from absence and only fixes them through an explicit push', async () => {
    await prisma.skillTeamShare.update({ where: { skillId_teamId: { skillId, teamId: TEAM } }, data: { versionId: null } })
    expect((await shareState()).json()).toMatchObject({ shared: true, versionId: null, version: null })
    const intent = await pinIntent()
    expect((await pin(intent)).json()).toMatchObject({ code: 'TEAM_SHARE_ALREADY_PINNED', current: { shared: true, versionId: null } })
    const pushed = await app.inject({ method: 'PUT', url: `/api/skills/${skillId}/shares/pinned/${TEAM}`, headers: headers(AUTHOR),
      payload: { expectedShareRevision: intent.expectedShareRevision, membershipId: intent.membershipId,
        clientOperationId: randomUUID(), versionId: baseVersionId, expectedVersionId: null },
    })
    expect(pushed.statusCode, pushed.body).toBe(200)
    expect(pushed.json()).toMatchObject({ versionId: baseVersionId, current: { shareRevision: intent.expectedShareRevision + 1 } })
  })

  it('queues an exact writer behind a separate Team transaction and rechecks membership', async () => {
    await revoke()
    const intent = await pinIntent()
    const control = new PrismaClient({ datasources: { db: { url: postgresUrl } } })
    const where = { teamId_userId: { teamId: TEAM, userId: AUTHOR } }
    const operation: { pending?: ReturnType<typeof pin> } = {}
    try {
      await control.$transaction(async tx => {
        await lockTeamMutation(tx, TEAM)
        const [locker] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
        operation.pending = pin(intent)
        let blocked = false
        for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
          const [lock] = await tx.$queryRaw<{ blocked: boolean }[]>`
            SELECT EXISTS(
              SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted AND ${locker!.pid} = ANY(pg_blocking_pids(pid))
            ) AS blocked
          `
          blocked = lock?.blocked ?? false
          if (!blocked) await delay(10)
        }
        expect(blocked).toBe(true)
        await tx.teamMember.delete({ where })
        await tx.teamMember.create({ data: { teamId: TEAM, userId: AUTHOR, role: 'owner' } })
      })
      const response = await operation.pending
      expect(response?.statusCode, response?.body).toBe(409)
      expect(response?.json()).toMatchObject({ code: 'TEAM_MEMBERSHIP_CHANGED', current: { shared: false } })
    } finally {
      await operation.pending
      await control.$disconnect()
    }
  })

  it.each([
    { label: 'disagrees with the card digest', corruptCard: true, fallbackMatchesCard: false, packageMatchesUsedBytes: true, status: 409 },
    { label: 'disagrees with the package digest', corruptCard: false, fallbackMatchesCard: true, packageMatchesUsedBytes: false, status: 409 },
    { label: 'matches both digests', corruptCard: true, fallbackMatchesCard: true, packageMatchesUsedBytes: true, status: 201 },
  ])('checks the actual bytes when the package $label', async fixture => {
    expect((await revoke()).statusCode).toBe(204)
    const original = createStoredSkillZip(`# Card ${fixture.label}\n`)
    const different = createStoredSkillZip('# Other valid package\n')
    const fallback = fixture.fallbackMatchesCard ? original : different
    const { prepareCard, registerCard } = await import('../lib/skill-cards.js')
    const card = await prepareCard(original)
    await prisma.$transaction(tx => registerCard(tx, card, AUTHOR))
    if (fixture.corruptCard) writeFileSync(join(mockConfig.SKILL_CARD_STORAGE_DIR, card.storageKey), different)
    const reference = fixture.packageMatchesUsedBytes ? fallback : different
    const packageSha256 = createHash('sha256').update(reference).digest('hex')
    await prisma.skillVersion.update({ where: { id: baseVersionId }, data: {
      cardSha256: card.sha256, packageData: fallback, packageSha256,
      envDependencies: [],
    } })

    const pinned = await pin(await pinIntent())
    expect(pinned.statusCode, pinned.body).toBe(fixture.status)
    if (fixture.status === 409) {
      expect(pinned.json().code).toBe('TEAM_VERSION_PACKAGE_INVALID')
      const legacy = await app.inject({
        method: 'POST', url: `/api/skills/${skillId}/shares`, headers: headers(AUTHOR), payload: { teamId: TEAM },
      })
      expect(legacy.statusCode, legacy.body).toBe(409)
      expect(legacy.json().code).toBe('TEAM_VERSION_PACKAGE_INVALID')
    }
    expect((await shareState()).json().shared).toBe(fixture.status === 201)
  })

  it('rechecks the authorship of matching fallback bytes after package preparation starts', async () => {
    expect((await revoke()).statusCode).toBe(204)
    const bytes = createStoredSkillZip('# Matching bytes with changed grant\n')
    const { prepareCard, registerCard } = await import('../lib/skill-cards.js')
    const card = await prepareCard(bytes)
    await prisma.$transaction(tx => registerCard(tx, card, AUTHOR))
    await prisma.skillVersion.update({ where: { id: baseVersionId }, data: {
      cardSha256: card.sha256, packageData: bytes, packageSha256: card.sha256, envDependencies: [],
    } })
    writeFileSync(join(mockConfig.SKILL_CARD_STORAGE_DIR, card.storageKey), Buffer.from('damaged card'))
    const intent = await pinIntent()
    const result = await whilePackagePrepares(() => pin(intent), async () => {
      await prisma.cardGrant.upsert({
        where: { userId_cardSha256: { userId: AUTHOR, cardSha256: card.sha256 } },
        create: { userId: AUTHOR, cardSha256: card.sha256, reason: 'catalog' },
        update: { reason: 'catalog' },
      })
    })
    expect(result.statusCode, result.body).toBe(409)
    expect(result.json().code).toBe('CATALOG_NOT_AUTHORED')
    expect((await shareState()).json().shared).toBe(false)
    expect(await prisma.teamActivity.count({ where: { teamId: TEAM, type: 'skill_shared' } })).toBe(0)
  })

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
