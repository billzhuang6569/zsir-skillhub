import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import sensible from '@fastify/sensible'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decryptKeyValue, encryptCredentialValue, encryptKeyValue } from '../lib/credential-crypto.js'

const mocks = vi.hoisted(() => {
  const delegate = (): Record<string, ReturnType<typeof vi.fn>> => Object.fromEntries(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findMany', 'create', 'createMany', 'update', 'updateMany', 'upsert', 'deleteMany', 'count', 'groupBy'].map(name => [name, vi.fn()]))
  return { $transaction: vi.fn(), $queryRaw: vi.fn(), key: delegate(), keyVersion: delegate(), keyGrant: delegate(), keyAccessNotice: delegate(), keyUsageEvent: delegate(), skillKeySelection: delegate(), user: delegate(), teamMember: delegate(), skillVersion: delegate(), skillCard: delegate(), skill: delegate(), libraryEntry: delegate(), skillTeamShare: delegate(), teamSkillAcquisition: delegate(), cardGrant: delegate(), credentialAuditEvent: delegate(), notification: delegate(), teamCredential: delegate(), teamCredentialVersion: delegate(), legacyTeamCredentialMigration: delegate() }
})
const storage = vi.hoisted(() => ({ readCardBytes: vi.fn(), onValidate: vi.fn() }))
vi.mock('../lib/card-store.js', () => ({ readCardBytes: storage.readCardBytes }))
vi.mock('../lib/skill-package.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/skill-package.js')>()
  return { ...actual, validateSkillPackage: (bytes: Buffer): ReturnType<typeof actual.validateSkillPackage> => {
    storage.onValidate()
    return actual.validateSkillPackage(bytes)
  } }
})
const settings = vi.hoisted(() => ({ SKILLHUB_PROFILE: 'selfhost', CREDENTIAL_KEK_BASE64: Buffer.alloc(32, 0x42).toString('base64'), CREDENTIAL_KEK_VERSION: 1, CREDENTIAL_KEK_KEYRING_JSON: undefined, CREDENTIAL_MAX_VALUE_BYTES: 1024, CREDENTIAL_WRITES_PER_HOUR: 30, RUNTIME_ENV_FETCHES_PER_MINUTE: 60 }))
vi.mock('../db.js', () => ({ db: mocks }))
vi.mock('../config.js', () => ({ config: settings }))
vi.mock('../lib/instance-identity.js', () => ({ getInstanceIdentity: () => ({ id: 'test-instance' }) }))
vi.mock('../middleware/auth.js', () => ({ authMiddleware: async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
  if (!request.headers.authorization) { await reply.code(401).send({ error: 'Unauthorized' }); return }
  const id = request.headers['x-user'] as string
  request.user = { id, email: 'test@example.invalid', displayName: 'Test', marketplaceRole: 'user' }
  request.verifiedAuthToken = { sub: id, ver: 0 }
} }))
import { keysRoutes } from './keys.js'

const owner = randomUUID(), recipient = randomUUID(), teamOwner = randomUUID(), outsider = randomUUID(), keyId = randomUUID(), teamId = randomUUID(), skillId = randomUUID(), versionId = randomUUID()
const secret = 'fake-private-value'
const kek = Buffer.alloc(32, 0x42)
const document = '---\nname: test\ndescription: test\nmetadata:\n  skillhub:\n    env:\n      - key: API_KEY\n---\nRun'
function skillZip(skillMd: string): Buffer {
  const name = Buffer.from('SKILL.md'), data = Buffer.from(skillMd)
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  }
  crc = (crc ^ 0xffffffff) >>> 0
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x0800, 6)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(0x0314, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt32LE((0o100644 * 0x10000) >>> 0, 38)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + name.length, 12)
  end.writeUInt32LE(local.length + name.length + data.length, 16)
  return Buffer.concat([local, name, data, central, name, end])
}

function key(): Record<string, unknown> {
  return { id: keyId, ownerId: owner, envName: 'API_KEY', note: 'Company', revision: 1, status: 'active', owner: { id: owner, displayName: 'Owner' }, grants: [
    { id: randomUUID(), userId: recipient, teamId: null, user: { id: recipient, displayName: 'Recipient' }, team: null },
    { id: randomUUID(), userId: null, teamId, user: null, team: { id: teamId, name: 'Team', dissolvedAt: null, members: [{ userId: owner }, { userId: recipient }, { userId: teamOwner }] } },
  ] }
}

describe.each(['selfhost', 'yitan-official'])('unified keys (%s)', profile => {
  let app: FastifyInstance
  const headers = (id = owner): Record<string, string> => ({ authorization: 'Bearer test', 'x-user': id })
  beforeEach(async () => {
    vi.resetAllMocks()
    settings.SKILLHUB_PROFILE = profile
    mocks.$transaction.mockImplementation(async (fn: (tx: typeof mocks) => Promise<unknown>) => fn(mocks))
    mocks.$queryRaw.mockResolvedValue([])
    mocks.user.findUnique.mockResolvedValue({ id: owner, tokenVersion: 0 })
    mocks.teamMember.findMany.mockResolvedValue([{ teamId }])
    mocks.teamMember.findFirst.mockResolvedValue({ userId: owner })
    mocks.key.findUnique.mockResolvedValue(key())
    mocks.key.findUniqueOrThrow.mockResolvedValue(key())
    mocks.key.findMany.mockResolvedValue([key()])
    mocks.key.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }): Promise<Record<string, unknown>> => ({ ...key(), ...data, owner: { id: owner, displayName: 'Owner' }, grants: [] }))
    mocks.key.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }): Promise<Record<string, unknown>> => ({ ...key(), ...data }))
    mocks.keyAccessNotice.findMany.mockResolvedValue([])
    mocks.keyAccessNotice.findFirst.mockResolvedValue(null)
    mocks.keyAccessNotice.createMany.mockResolvedValue({ count: 1 })
    mocks.keyGrant.findFirst.mockResolvedValue(null)
    mocks.keyGrant.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }): Promise<Record<string, unknown>> => ({ id: randomUUID(), userId: null, teamId: null, ...data }))
    mocks.keyUsageEvent.findUnique.mockResolvedValue(null)
    mocks.keyUsageEvent.groupBy.mockResolvedValue([])
    mocks.credentialAuditEvent.findMany.mockResolvedValue([])
    mocks.credentialAuditEvent.count.mockResolvedValue(0)
    mocks.skillVersion.findFirst.mockResolvedValue({ id: versionId, skillId, skill: { authorId: owner, deletedAt: null }, sourceContent: document, packageData: null, card: null })
    mocks.keyVersion.findUniqueOrThrow.mockResolvedValue({ keyId, envName: 'API_KEY', revision: 1, ...encryptKeyValue(secret, { keyId, envName: 'API_KEY', ownerId: owner, revision: 1 }, kek, 1) })
    mocks.keyVersion.findMany.mockResolvedValue([{ keyId, envName: 'API_KEY', revision: 1, ...encryptKeyValue(secret, { keyId, envName: 'API_KEY', ownerId: owner, revision: 1 }, kek, 1) }])
    app = Fastify()
    await app.register(sensible)
    await app.register(keysRoutes, { prefix: '/api/keys' })
    await app.ready()
  })
  afterEach(async () => { await app.close() })

  it('requires Bearer authentication on every API', async () => {
    for (const [method, path] of [['GET', '/'], ['GET', '/sync'], ['POST', '/values'], ['GET', '/selections'], ['POST', `/${keyId}/authorize-run`]] as const) expect((await app.inject({ method, url: '/api/keys' + path })).statusCode).toBe(401)
  })
  it('returns one metadata object with the union of user/team paths and no grants for recipients', async () => {
    const response = await app.inject({ url: '/api/keys', headers: headers(recipient) })
    expect(response.json().keys).toHaveLength(1)
    expect(response.json().keys[0].sources.map((source: { kind: string }) => source.kind)).toEqual(['user', 'team'])
    expect(response.json().keys[0]).not.toHaveProperty('grants')
    expect(response.body).not.toMatch(/ciphertext|wrappedDek|fake-private-value/)
    expect(mocks.key.findMany.mock.calls[0][0].select.grants.select.team.select.members)
      .toEqual({ where: { userId: recipient }, select: { userId: true } })
  })
  it('returns a complete identity-bound nonpaginated snapshot, and fails instead of truncating', async () => {
    const response = await app.inject({ url: '/api/keys/sync', headers: headers() })
    expect(response.json()).toMatchObject({ complete: true, instanceId: 'test-instance', userId: owner })
    expect(mocks.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' })
    mocks.key.findMany.mockResolvedValue(Array.from({ length: 5001 }, key))
    const tooLarge = await app.inject({ url: '/api/keys/sync', headers: headers() })
    expect(tooLarge.statusCode).toBe(413)
    expect(tooLarge.json().reasonCode).toBe('KEY_SNAPSHOT_TOO_LARGE')
  })
  it('keeps the key snapshot complete with over 500 pending notices', async () => {
    mocks.keyAccessNotice.findMany.mockResolvedValue(
      Array.from({ length: 501 }, () => ({ id: randomUUID(), keyId, envName: 'API_KEY' }))
    )
    const response = await app.inject({ url: '/api/keys/sync', headers: headers() })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ complete: true, moreNotices: true })
    expect(response.json().notices).toHaveLength(500)
    expect(response.json().keys).toHaveLength(1)
    expect(mocks.keyAccessNotice.findMany.mock.calls[0][0].take).toBe(501)
  })

  it('creates independently even for the same name and encrypts without echoing the value', async () => {
    mocks.key.findUnique.mockResolvedValue(null)
    const ids: string[] = []
    for (let count = 0; count < 2; count++) {
      const response = await app.inject({ method: 'POST', url: '/api/keys', headers: headers(), payload: { envName: 'API_KEY', value: secret, operationId: randomUUID() } })
      expect(response.statusCode).toBe(201)
      ids.push(response.json().keyId as string)
      expect(response.body).not.toContain(secret)
    }
    expect(ids[0]).not.toBe(ids[1])
    const data = mocks.key.create.mock.calls[0][0].data
    expect(decryptKeyValue(data.versions.create, { keyId: data.id, ownerId: owner, envName: 'API_KEY', revision: 1 }, new Map([[1, kek]]))).toBe(secret)
    expect(JSON.stringify(mocks.credentialAuditEvent.create.mock.calls)).not.toContain(secret)
  })
  it('retries a creation operation without another key or audit event', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/keys', headers: headers(), payload: { envName: 'API_KEY', note: 'Company', value: secret, operationId: randomUUID() } })
    expect(response.statusCode).toBe(200)
    expect(response.json().keyId).toBe(keyId)
    expect(mocks.key.create).not.toHaveBeenCalled()
  })
  it.each([
    { envName: 'OTHER_KEY' }, { note: 'Another note' }, { value: 'different-length-value' },
  ])('rejects reused operation IDs when content differs: %j', async change => {
    const response = await app.inject({
      method: 'POST', url: '/api/keys', headers: headers(),
      payload: { envName: 'API_KEY', note: 'Company', value: secret, operationId: randomUUID(), ...change },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().reasonCode).toBe('KEY_OPERATION_CONFLICT')
    expect(mocks.keyVersion.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { keyId_revision: { keyId, revision: 1 } },
    })
    expect(mocks.key.create).not.toHaveBeenCalled()
  })
  it('compares idempotent retries with the latest encrypted revision', async () => {
    mocks.key.findUnique.mockResolvedValue({ ...key(), revision: 2 })
    mocks.keyVersion.findUniqueOrThrow.mockResolvedValue({
      keyId, envName: 'API_KEY', revision: 2,
      ...encryptKeyValue('latest-value', { keyId, ownerId: owner, envName: 'API_KEY', revision: 2 }, kek, 1),
    })
    const request = { method: 'POST' as const, url: '/api/keys', headers: headers() }
    const payload = { envName: 'API_KEY', note: 'Company', value: secret, operationId: randomUUID() }
    expect((await app.inject({ ...request, payload })).statusCode).toBe(409)
    expect((await app.inject({ ...request, payload: { ...payload, value: 'latest-value' } })).statusCode).toBe(200)
  })
  it('uses the same denial for unknown and unauthorized key and legacy IDs', async () => {
    const request = { method: 'PATCH' as const, url: `/api/keys/${keyId}`, headers: headers(outsider), payload: { expectedRevision: 1, value: secret } }
    const forbidden = await app.inject(request)
    mocks.key.findUnique.mockResolvedValue(null)
    const missing = await app.inject(request)
    expect(missing.statusCode).toBe(403)
    expect(missing.json()).toEqual(forbidden.json())
    mocks.teamCredential.findUnique.mockResolvedValue(null)
    const legacy = await app.inject({
      method: 'POST', url: `/api/keys/legacy-team-credentials/${randomUUID()}/stop`,
      headers: headers(), payload: { operationId: randomUUID() },
    })
    expect(legacy.statusCode).toBe(403)
    expect(legacy.json().reasonCode).toBe('LEGACY_PROVIDER_REQUIRED')
    mocks.key.findUnique.mockResolvedValue(key())
    mocks.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }): Promise<unknown> =>
      where.id === owner ? { id: owner, tokenVersion: 0 } : null)
    const user = await app.inject({
      method: 'POST', url: `/api/keys/${keyId}/grants`,
      headers: headers(), payload: { userId: randomUUID() },
    })
    expect(user.statusCode).toBe(403)
  })
  it('logs only error name and Prisma code, never message or meta', async () => {
    const log = vi.spyOn(app.log, 'error')
    mocks.key.findMany.mockRejectedValue(new Prisma.PrismaClientKnownRequestError(secret, {
      code: 'P2024', clientVersion: 'test', meta: { value: secret },
    }))
    const response = await app.inject({ url: '/api/keys', headers: headers() })
    expect(response.statusCode).toBe(503)
    expect(log).toHaveBeenCalledWith({
      action: 'key_list', errorName: 'PrismaClientKnownRequestError', code: 'P2024',
    }, 'Key operation failed')
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret)
    expect(response.body).not.toContain(secret)
  })

  it.each([recipient, teamOwner, outsider])('rejects update, delete and re-sharing by non-owner %s', async user => {
    for (const [method, path, payload] of [['PATCH', `/${keyId}`, { expectedRevision: 1, value: secret }], ['DELETE', `/${keyId}`, undefined], ['POST', `/${keyId}/grants`, { userId: outsider }], ['DELETE', `/${keyId}/grants/${randomUUID()}`, undefined]] as const) {
      const response = await app.inject({ method, url: '/api/keys' + path, headers: headers(user), ...(payload ? { payload } : {}) })
      expect(response.statusCode).toBe(403)
      expect(response.json().reasonCode).toBe('KEY_OWNER_REQUIRED')
    }
  })
  it('rejects ownerId injection and missing/stale expectedRevision', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/keys', headers: headers(), payload: { envName: 'API_KEY', value: secret, operationId: randomUUID(), ownerId: recipient } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PATCH', url: `/api/keys/${keyId}`, headers: headers(), payload: { value: secret } })).statusCode).toBe(400)
    const conflict = await app.inject({ method: 'PATCH', url: `/api/keys/${keyId}`, headers: headers(), payload: { expectedRevision: 2, value: secret } })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json().reasonCode).toBe('KEY_REVISION_CONFLICT')
    expect(mocks.keyVersion.create).not.toHaveBeenCalled()
  })
  it('renames by creating a new authenticated revision while preserving old AAD', async () => {
    const response = await app.inject({ method: 'PATCH', url: `/api/keys/${keyId}`, headers: headers(), payload: { expectedRevision: 1, envName: 'OTHER_KEY' } })
    expect(response.statusCode).toBe(200)
    const data = mocks.keyVersion.create.mock.calls[0][0].data
    expect(decryptKeyValue(data, { keyId, ownerId: owner, envName: 'OTHER_KEY', revision: 2 }, new Map([[1, kek]]))).toBe(secret)
  })
  it('requires current team membership under Team then Key locks when sharing', async () => {
    mocks.teamMember.findFirst.mockResolvedValue(null)
    const response = await app.inject({ method: 'POST', url: `/api/keys/${keyId}/grants`, headers: headers(), payload: { teamId } })
    expect(response.statusCode).toBe(403)
    expect(mocks.keyGrant.create).not.toHaveBeenCalled()
    const names = mocks.$queryRaw.mock.calls.map(call => call[1])
    expect(names.indexOf(`skillhub:team:${teamId}`)).toBeLessThan(names.indexOf(`skillhub:key:${keyId}`))
  })
  it('does not fetch a revoked/deleted/stale revision; values downloads do not count usage', async () => {
    const missing = randomUUID(), deleted = randomUUID(), stale = randomUUID()
    mocks.key.findMany.mockResolvedValue([{ ...key(), id: deleted, status: 'deleted' }, { ...key(), id: stale, revision: 2 }, key()])
    const response = await app.inject({ method: 'POST', url: '/api/keys/values', headers: headers(), payload: [missing, deleted, stale, keyId].map(keyId => ({ keyId, revision: 1 })) })
    expect(response.json().values.map((row: { status: string }) => row.status)).toEqual(['revoked', 'deleted', 'revision_changed', 'ok'])
    expect(response.json().values[3].value).toBe(secret)
    expect(mocks.key.findMany).toHaveBeenCalledOnce()
    expect(mocks.keyVersion.findMany).toHaveBeenCalledOnce()
    expect(mocks.keyVersion.findMany).toHaveBeenCalledWith({ where: { OR: [{ keyId, revision: 1 }] } })
    expect(mocks.keyUsageEvent.create).not.toHaveBeenCalled()
  })
  it('audits every requested keyId in a value batch', async () => {
    const missingId = randomUUID()
    mocks.key.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(key())
    const response = await app.inject({
      method: 'POST', url: '/api/keys/values', headers: headers(),
      payload: [{ keyId: missingId, revision: 1 }, { keyId, revision: 1 }],
    })
    expect(response.statusCode).toBe(200)
    expect(mocks.credentialAuditEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      action: 'key_values', bindingIds: [missingId, keyId],
    }) })
  })
  it('batch-reads 100 values once and preserves request order under sorted locks', async () => {
    const ids = Array.from({ length: 100 }, () => randomUUID())
    mocks.key.findMany.mockResolvedValue(ids.map(id => ({ ...key(), id, grants: [] })))
    mocks.keyVersion.findMany.mockResolvedValue(ids.map(id => ({ keyId: id, envName: 'API_KEY', revision: 1,
      ...encryptKeyValue(secret, { keyId: id, envName: 'API_KEY', ownerId: owner, revision: 1 }, kek, 1) })))
    const requested = [...ids].reverse()
    const response = await app.inject({ method: 'POST', url: '/api/keys/values', headers: headers(), payload: requested.map(keyId => ({ keyId, revision: 1 })) })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json().values.map((row: { keyId: string }) => row.keyId)).toEqual(requested)
    expect(mocks.key.findMany).toHaveBeenCalledOnce()
    expect(mocks.keyVersion.findMany).toHaveBeenCalledOnce()
    const locks = mocks.$queryRaw.mock.calls.map(call => call[1]).filter(value => String(value).startsWith('skillhub:key:'))
    expect(locks).toEqual([...ids].sort().map(id => `skillhub:key:${id}`))
  })

  it('rechecks revoked bearer under User lock before decrypting', async () => {
    mocks.user.findUnique.mockResolvedValue({ tokenVersion: 1 })
    const response = await app.inject({ method: 'POST', url: '/api/keys/values', headers: headers(), payload: [{ keyId, revision: 1 }] })
    expect(response.statusCode).toBe(401)
    expect(mocks.keyVersion.findUniqueOrThrow).not.toHaveBeenCalled()
  })
  it('reuses configured write/fetch limits without treating downloads as usage', async () => {
    mocks.credentialAuditEvent.count.mockResolvedValue(60)
    const response = await app.inject({ method: 'POST', url: '/api/keys/values', headers: headers(), payload: [{ keyId, revision: 1 }] })
    expect(response.statusCode).toBe(429)
    expect(response.json().reasonCode).toBe('KEY_RATE_LIMITED')
    expect(mocks.keyVersion.findUniqueOrThrow).not.toHaveBeenCalled()
    expect(mocks.keyUsageEvent.create).not.toHaveBeenCalled()
    expect((await app.inject({ method: 'PATCH', url: `/api/keys/${keyId}`, headers: headers(), payload: { expectedRevision: 1, value: secret } })).statusCode).toBe(429)
  })
  it('rejects invented source-team context even for the Skill author', async () => {
    mocks.skillTeamShare.findFirst.mockResolvedValue(null)
    const response = await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(), payload: { runId: randomUUID(), envName: 'API_KEY', skill: { serverSkillId: skillId, versionId, sourceTeamId: teamId } } })
    expect(response.json().reasonCode).toBe('SKILL_ACCESS_DENIED')
    expect(mocks.keyUsageEvent.create).not.toHaveBeenCalled()
  })
  it('rejects a team library card that is not the target team published/acquired version', async () => {
    const entryId = randomUUID()
    mocks.libraryEntry.findFirst.mockResolvedValue({ id: entryId, sourceKind: 'team', sourceSkillId: skillId, authorSkillId: null, sourceVersionId: versionId, cardSha256: 'a'.repeat(64), card: {}, currentVersionReceipt: { formalVersionId: versionId, cardSha256: 'a'.repeat(64) } })
    mocks.skillVersion.findFirst.mockResolvedValue({ id: versionId, skillId, cardSha256: 'a'.repeat(64), skill: { authorId: owner, deletedAt: null } })
    mocks.skillTeamShare.findFirst.mockResolvedValue({ versionId: randomUUID() })
    mocks.teamSkillAcquisition.findFirst.mockResolvedValue(null)
    const response = await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(), payload: { runId: randomUUID(), envName: 'API_KEY', skill: { librarySkillId: entryId, versionId, sourceTeamId: teamId } } })
    expect(response.json().reasonCode).toBe('SKILL_ACCESS_DENIED')
    expect(mocks.$transaction).not.toHaveBeenCalled()
    expect(mocks.keyUsageEvent.create).not.toHaveBeenCalled()
  })
  it.each(['card', 'package'])('parses the actual %s before mutation locks, ahead of sourceContent', async source => {
    const hash = 'a'.repeat(64)
    const card = { sha256: hash, storageKey: 'test.zip', storageProvider: 'filesystem', storageNamespace: null }
    mocks.skillCard.findUnique.mockResolvedValue(card)
    storage.readCardBytes.mockResolvedValue(skillZip(document))
    mocks.skillVersion.findFirst.mockResolvedValue({
      id: versionId, skillId, cardSha256: source === 'card' ? hash : null,
      packageSha256: null, packageData: skillZip(document),
      sourceContent: '# No declaration in fallback', skill: { authorId: owner, deletedAt: null },
    })
    const response = await app.inject({
      method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(),
      payload: { runId: randomUUID(), envName: 'API_KEY', skill: { serverSkillId: skillId, versionId } },
    })
    expect(response.statusCode, response.body).toBe(200)
    expect(storage.onValidate).toHaveBeenCalledOnce()
    expect(storage.onValidate.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.$transaction.mock.invocationCallOrder[0]!)
    if (source === 'card') {
      expect(storage.readCardBytes).toHaveBeenCalledOnce()
      expect(storage.readCardBytes.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.$transaction.mock.invocationCallOrder[0]!)
    }
  })
  it('does not fall back to sourceContent when the actual card lacks a declaration', async () => {
    const hash = 'a'.repeat(64)
    mocks.skillVersion.findFirst.mockResolvedValue({
      id: versionId, skillId, cardSha256: hash, packageSha256: null,
      sourceContent: document, skill: { authorId: owner, deletedAt: null },
    })
    mocks.skillCard.findUnique.mockResolvedValue({ sha256: hash, storageKey: 'test.zip', storageProvider: 'filesystem', storageNamespace: null })
    storage.readCardBytes.mockResolvedValue(skillZip('# No actual declaration'))
    const response = await app.inject({
      method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(),
      payload: { runId: randomUUID(), envName: 'API_KEY', skill: { serverSkillId: skillId, versionId } },
    })
    expect(response.json().reasonCode).toBe('DECLARATION_MISMATCH')
    expect(mocks.$transaction).not.toHaveBeenCalled()
  })
  it('rejects a changed content identity without downloading or parsing under locks', async () => {
    const version = {
      id: versionId, skillId, cardSha256: 'a'.repeat(64), packageSha256: null,
      skill: { authorId: owner, deletedAt: null },
    }
    mocks.skillVersion.findFirst.mockResolvedValue(version)
    mocks.skillCard.findUnique.mockResolvedValue({ sha256: version.cardSha256, storageKey: 'test.zip', storageProvider: 'filesystem', storageNamespace: null })
    storage.readCardBytes.mockResolvedValue(skillZip(document))
    mocks.$transaction.mockImplementation(async (fn: (tx: typeof mocks) => Promise<unknown>): Promise<unknown> => {
      mocks.skillVersion.findFirst.mockResolvedValue({ ...version, cardSha256: 'b'.repeat(64) })
      return fn(mocks)
    })
    const response = await app.inject({
      method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(),
      payload: { runId: randomUUID(), envName: 'API_KEY', skill: { serverSkillId: skillId, versionId } },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().reasonCode).toBe('DECLARATION_MISMATCH')
    expect(storage.readCardBytes).toHaveBeenCalledOnce()
    expect(storage.onValidate).toHaveBeenCalledOnce()
    expect(mocks.keyUsageEvent.create).not.toHaveBeenCalled()
  })
  it('pins library declarations and usage to the receipt formal version', async () => {
    const entryId = randomUUID(), hash = 'b'.repeat(64)
    const card = { sha256: hash, storageKey: 'formal.zip', storageProvider: 'filesystem', storageNamespace: null }
    mocks.libraryEntry.findFirst.mockResolvedValue({
      id: entryId, revision: 2, sourceKind: 'local', authorSkillId: skillId,
      cardSha256: hash, sourceVersionId: null,
      currentVersionReceipt: { id: randomUUID(), formalVersionId: versionId, cardSha256: hash },
    })
    mocks.skillVersion.findFirst.mockResolvedValue({
      id: versionId, skillId, cardSha256: hash, packageSha256: null,
      sourceContent: '# No fallback declaration', skill: { authorId: owner, deletedAt: null },
    })
    mocks.skillCard.findUnique.mockResolvedValue(card)
    storage.readCardBytes.mockResolvedValue(skillZip(document))
    const request = { method: 'POST' as const, url: `/api/keys/${keyId}/authorize-run`, headers: headers() }
    const payload = { runId: randomUUID(), envName: 'API_KEY', skill: { librarySkillId: entryId } }
    const response = await app.inject({ ...request, payload })
    expect(response.statusCode, response.body).toBe(200)
    expect(storage.readCardBytes).toHaveBeenCalledWith('formal.zip', hash, card)
    expect(mocks.keyUsageEvent.create.mock.calls[0][0].data).toMatchObject({
      skillKind: 'library', skillId: entryId, versionId,
    })
    expect(mocks.$queryRaw.mock.calls.map(call => call[1])).toContain(`skillhub:skill:${skillId}`)
    const mismatch = await app.inject({
      ...request, payload: { ...payload, skill: { librarySkillId: entryId, versionId: randomUUID() } },
    })
    expect(mismatch.json().reasonCode).toBe('DECLARATION_MISMATCH')
  })
  it.each(['removed', 'added'])('rejects library content with %s declarations outside its formal receipt', async direction => {
    const entryId = randomUUID(), formalHash = 'a'.repeat(64), currentHash = 'b'.repeat(64)
    mocks.libraryEntry.findFirst.mockResolvedValue({
      id: entryId, revision: 2, sourceKind: 'local', authorSkillId: skillId,
      cardSha256: currentHash, currentVersionReceipt: {
        id: randomUUID(), formalVersionId: versionId, cardSha256: formalHash,
      },
    })
    mocks.skillVersion.findFirst.mockResolvedValue({
      id: versionId, skillId, cardSha256: formalHash, packageSha256: null,
      sourceContent: direction === 'removed' ? document : '# No declaration',
      skill: { authorId: owner, deletedAt: null },
    })
    storage.readCardBytes.mockImplementation(async (_key: string, hash: string): Promise<Buffer> =>
      skillZip((hash === formalHash) === (direction === 'removed') ? document : '# No declaration'))
    const response = await app.inject({
      method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(),
      payload: { runId: randomUUID(), envName: 'API_KEY', skill: { librarySkillId: entryId, versionId } },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().reasonCode).toBe('DECLARATION_MISMATCH')
    expect(mocks.$transaction).not.toHaveBeenCalled()
    expect(storage.readCardBytes).not.toHaveBeenCalled()
    expect(mocks.keyUsageEvent.create).not.toHaveBeenCalled()
  })

  it('records a successful local authorization once and rechecks access on retries', async () => {
    const runId = randomUUID()
    const payload = { runId, envName: 'API_KEY', skill: { localSkill: true } }
    const response = await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(recipient), payload })
    expect(response.json()).toEqual({ ok: true, revision: 1 })
    const event = mocks.keyUsageEvent.create.mock.calls[0][0].data
    expect(event).toMatchObject({ keyId, runId, actorId: recipient, skillKind: 'localSkill', skillId: null, versionId: null })
    mocks.keyUsageEvent.findUnique.mockResolvedValue(event)
    await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(recipient), payload })
    expect(mocks.keyUsageEvent.create).toHaveBeenCalledOnce()
    mocks.key.findUnique.mockResolvedValue({ ...key(), grants: [] })
    expect((await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(recipient), payload })).json().reasonCode).toBe('KEY_REVOKED')
  })
  it('counts runId rather than individual key authorizations toward the runtime limit', async () => {
    const runId = randomUUID()
    mocks.credentialAuditEvent.count.mockResolvedValue(60)
    mocks.keyUsageEvent.findFirst.mockResolvedValue({ id: randomUUID() })
    mocks.keyUsageEvent.groupBy.mockResolvedValue(Array.from({ length: 60 }, () => ({ runId: randomUUID() })))
    const response = await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(), payload: { runId, envName: 'API_KEY', skill: { localSkill: true } } })
    expect(response.statusCode).toBe(200)
    expect(mocks.keyUsageEvent.groupBy).not.toHaveBeenCalled()
    mocks.keyUsageEvent.findFirst.mockResolvedValue(null)
    const limited = await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(), payload: { runId: randomUUID(), envName: 'API_KEY', skill: { localSkill: true } } })
    expect(limited.statusCode).toBe(429)
  })
  it('authorizes an unrelated owned Skill by actual declaration, and rejects detected/manual-only names', async () => {
    const payload = { runId: randomUUID(), envName: 'API_KEY', skill: { serverSkillId: skillId, versionId } }
    expect((await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(), payload })).statusCode).toBe(200)
    mocks.skillVersion.findFirst.mockResolvedValue({ id: versionId, skillId, skill: { authorId: owner, deletedAt: null }, sourceContent: '---\nname: test\ndescription: test\n---\nNo declaration', envDependencies: [{ key: 'API_KEY' }] })
    const denied = await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(), payload: { ...payload, runId: randomUUID() } })
    expect(denied.json().reasonCode).toBe('DECLARATION_MISMATCH')
    expect(mocks.keyUsageEvent.create).toHaveBeenCalledOnce()
  })
  it('distinguishes revision change and Skill access denial without recording failed usage', async () => {
    const payload = { runId: randomUUID(), envName: 'API_KEY', expectedRevision: 2, skill: { serverSkillId: skillId, versionId } }
    expect((await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(), payload })).json().reasonCode).toBe('KEY_REVISION_CHANGED')
    mocks.skillVersion.findFirst.mockResolvedValue(null)
    expect((await app.inject({ method: 'POST', url: `/api/keys/${keyId}/authorize-run`, headers: headers(), payload: { ...payload, expectedRevision: 1 } })).json().reasonCode).toBe('SKILL_ACCESS_DENIED')
    expect(mocks.keyUsageEvent.create).not.toHaveBeenCalled()
  })
  it('saves only this user selection; the stable identity excludes keyId/version', async () => {
    const payload = { envName: 'API_KEY', keyId, skill: { serverSkillId: skillId, versionId } }
    expect((await app.inject({ method: 'PUT', url: '/api/keys/selections', headers: headers(), payload })).statusCode).toBe(200)
    expect(mocks.skillKeySelection.upsert.mock.calls[0][0].where).toEqual({ userId_skillKind_skillId_sourceTeamId_envName: { userId: owner, skillKind: 'server', skillId, sourceTeamId: '', envName: 'API_KEY' } })
    expect((await app.inject({ method: 'PUT', url: '/api/keys/selections', headers: headers(), payload: { ...payload, userId: recipient } })).statusCode).toBe(400)
  })
  it('limits usage to the owner and hides inaccessible Skill IDs and titles', async () => {
    expect((await app.inject({ url: `/api/keys/${keyId}/usage`, headers: headers(teamOwner) })).statusCode).toBe(403)
    mocks.keyUsageEvent.groupBy.mockResolvedValue([{ actorId: recipient, skillKind: 'server', skillId, versionId, sourceTeamId: null, _count: { _all: 3 }, _max: { createdAt: new Date() } }])
    mocks.skillVersion.findFirst.mockResolvedValue(null)
    const response = await app.inject({ url: `/api/keys/${keyId}/usage?days=90`, headers: headers() })
    expect(response.json().usage[0].skill).toEqual({ hidden: true })
    expect(response.body).not.toContain(skillId)
    expect((await app.inject({ url: `/api/keys/${keyId}/usage?days=91`, headers: headers() })).statusCode).toBe(400)
  })
  it('acknowledges only the current recipient notices', async () => {
    const id = randomUUID()
    await app.inject({ method: 'POST', url: '/api/keys/notices/ack', headers: headers(recipient), payload: { noticeIds: [id] } })
    expect(mocks.keyAccessNotice.updateMany).toHaveBeenCalledWith({ where: { id: { in: [id] }, recipientId: recipient, ackAt: null }, data: { ackAt: expect.any(Date) } })
  })
  it('requires explicit scope consent and the current revision provider, not credential creator/team owner', async () => {
    const credentialId = randomUUID()
    mocks.teamCredential.findUnique.mockResolvedValue({ id: credentialId, teamId, envKey: 'API_KEY', currentRevision: 2, status: 'active', createdById: owner, aliases: [] })
    mocks.teamCredentialVersion.findUnique.mockResolvedValue({ createdById: recipient, revision: 2 })
    const url = `/api/keys/legacy-team-credentials/${credentialId}/claim`
    expect((await app.inject({ method: 'POST', url, headers: headers(), payload: { operationId: randomUUID() } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url, headers: headers(), payload: { acceptScopeChange: true, operationId: randomUUID() } })).json().reasonCode).toBe('LEGACY_PROVIDER_REQUIRED')
    expect(mocks.key.create).not.toHaveBeenCalled()
  })
  it('re-encrypts a confirmed legacy value and alias as independent team-shared keys, with atomic mapping/switch', async () => {
    const credentialId = randomUUID(), operationId = randomUUID()
    mocks.teamCredential.findUnique.mockResolvedValue({ id: credentialId, teamId, envKey: 'API_KEY', currentRevision: 2, status: 'active', createdById: recipient, aliases: [{ envKey: 'ALIAS_KEY' }] })
    mocks.teamCredentialVersion.findUnique.mockResolvedValue({ createdById: owner, revision: 2, ...encryptCredentialValue(secret, { credentialId, teamId, envKey: 'API_KEY', revision: 2 }, kek, 1) })
    const oldEvent = { id: randomUUID(), actorId: recipient, skillId, teamId, createdAt: new Date(), metadata: {} }
    mocks.credentialAuditEvent.findMany.mockResolvedValue([oldEvent, { ...oldEvent, id: randomUUID(), metadata: { viaKey: 'API_KEY' } }])
    const response = await app.inject({ method: 'POST', url: `/api/keys/legacy-team-credentials/${credentialId}/claim`, headers: headers(), payload: { operationId, acceptScopeChange: true } })
    expect(response.statusCode).toBe(200)
    expect(mocks.key.create).toHaveBeenCalledTimes(2)
    const ids: string[] = []
    for (const [args] of mocks.key.create.mock.calls) {
      const data = args.data
      ids.push(data.id)
      expect(data.grants.create).toEqual({ teamId })
      expect(decryptKeyValue(data.versions.create, { keyId: data.id, ownerId: owner, envName: data.envName, revision: 1 }, new Map([[1, kek]]))).toBe(secret)
    }
    expect(ids[0]).not.toBe(ids[1])
    expect(mocks.legacyTeamCredentialMigration.create).toHaveBeenCalledWith({ data: expect.objectContaining({ credentialId, keyId: ids[0], aliasKeyIds: { ALIAS_KEY: ids[1] }, confirmedById: owner, status: 'migrated' }) })
    expect(mocks.teamCredential.update).toHaveBeenCalledWith({ where: { id: credentialId }, data: { switchedToKeyId: ids[0], switchedAt: expect.any(Date) } })
    expect(response.body).not.toContain(secret)
    expect(mocks.keyUsageEvent.createMany).toHaveBeenCalledWith({ data: [{ keyId: ids[0], revision: null, actorId: recipient, skillKind: 'legacy', skillId, sourceTeamId: teamId, runId: `legacy:${oldEvent.id}`, createdAt: oldEvent.createdAt }], skipDuplicates: true })
    expect(mocks.credentialAuditEvent.findMany.mock.calls[0][0].where).toMatchObject({
      OR: [{ teamId }, { teamId: null }], bindingIds: { array_contains: [credentialId] },
    })
  })
})
