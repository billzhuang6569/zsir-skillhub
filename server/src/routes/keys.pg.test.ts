import Fastify, { type FastifyInstance } from 'fastify'
import sensible from '@fastify/sensible'
import jwt from '@fastify/jwt'
import { PrismaClient } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { lockTeamMutation } from '../lib/mutation-lock.js'
import { revokeUnifiedTeamAccess } from '../lib/unified-keys.js'
import { encryptCredentialValue } from '../lib/credential-crypto.js'

const url = process.env.SKILLHUB_PG_TEST_URL
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {}
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe.skipIf(!url).each(['selfhost', 'yitan-official'] as const)('unified keys PostgreSQL (%s)', profile => {
  let prisma: PrismaClient, app: FastifyInstance
  let owner: string, member: string, leader: string, teamId: string
  const keyIds: string[] = [], legacyIds: string[] = []
  const otherTeamIds: string[] = []
  const skillIds: string[] = []
  const kek = Buffer.alloc(32, 0x42)
  const headers = (id: string): Record<string, string> => ({ authorization: `Bearer ${app.jwt.sign({ sub: id, ver: 0 })}` })
  const create = async (operationId = randomUUID()): Promise<string> => {
    const response = await app.inject({ method: 'POST', url: '/api/keys', headers: headers(owner), payload: { envName: 'API_KEY', value: 'fake-pg-secret', operationId } })
    expect(response.statusCode, response.body).toBe(201)
    const id = response.json().keyId as string
    keyIds.push(id)
    return id
  }
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } }, log: [] })
    vi.doMock('../db.js', () => ({ db: prisma }))
    const actual = await vi.importActual<typeof import('../config.js')>('../config.js')
    vi.doMock('../config.js', () => ({ config: { ...actual.config, SKILLHUB_PROFILE: profile, CREDENTIAL_KEK_BASE64: kek.toString('base64'), CREDENTIAL_KEK_VERSION: 1 } }))
    const { keysRoutes } = await import('./keys.js')
    const { teamCredentialsRoutes } = await import('./team-credentials.js')
    const { teamsRoutes } = await import('./teams.js')
    const { runtimeRoutes } = await import('./runtime.js')
    app = Fastify()
    await app.register(sensible)
    await app.register(jwt, { secret: 'pg-test-signature-only-not-for-production' })
    await app.register(keysRoutes, { prefix: '/api/keys' })
    await app.register(teamCredentialsRoutes, { prefix: '/api/teams' })
    await app.register(teamsRoutes, { prefix: '/api/teams' })
    await app.register(runtimeRoutes, { prefix: '/api/runtime' })
    await app.ready()
  })
  beforeEach(async () => {
    owner = randomUUID(); member = randomUUID(); leader = randomUUID(); teamId = randomUUID()
    await prisma.user.createMany({ data: [owner, member, leader].map(id => ({ id, email: `${id}@keys.invalid`, displayName: 'PG Test' })) })
    await prisma.team.create({ data: { id: teamId, name: 'Keys PG Team', ownerId: leader, members: { create: [{ userId: owner }, { userId: member }, { userId: leader, role: 'owner' }] } } })
  })
  afterEach(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: [owner, member, leader] } } })
    await prisma.credentialAuditEvent.deleteMany({ where: { actorId: { in: [owner, member, leader] } } })
    const keys = await prisma.key.findMany({ where: { ownerId: owner }, select: { id: true } })
    const ids = [...new Set([...keyIds.splice(0), ...keys.map(key => key.id)])]
    await prisma.legacyTeamCredentialMigration.deleteMany({ where: { credentialId: { in: legacyIds } } })
    await prisma.teamCredential.deleteMany({ where: { id: { in: legacyIds.splice(0) } } })
    await prisma.skillKeySelection.deleteMany({ where: { keyId: { in: ids } } })
    await prisma.keyAccessNotice.deleteMany({ where: { keyId: { in: ids } } })
    await prisma.keyUsageEvent.deleteMany({ where: { keyId: { in: ids } } })
    await prisma.keyGrant.deleteMany({ where: { keyId: { in: ids } } })
    await prisma.keyVersion.deleteMany({ where: { keyId: { in: ids } } })
    await prisma.key.deleteMany({ where: { id: { in: ids } } })
    await prisma.skill.deleteMany({ where: { id: { in: skillIds.splice(0) } } })
    await prisma.team.deleteMany({ where: { id: { in: [teamId, ...otherTeamIds.splice(0)] } } })
    await prisma.user.deleteMany({ where: { id: { in: [owner, member, leader] } } })
  })
  afterAll(async () => { await app?.close(); await prisma?.$disconnect(); vi.doUnmock('../db.js'); vi.doUnmock('../config.js'); vi.resetModules() })

  it('applies the expand migration and enforces XOR, both partial unique targets, immutable ownership and idempotent creation', async () => {
    expect(await prisma.$queryRaw<Array<{ migration_name: string }>>`SELECT migration_name FROM "_prisma_migrations" WHERE migration_name = '20261031120000_unified_keys' AND finished_at IS NOT NULL`).toHaveLength(1)
    const operationId = randomUUID(), id = await create(operationId)
    const retry = await app.inject({ method: 'POST', url: '/api/keys', headers: headers(owner), payload: { envName: 'API_KEY', value: 'fake-pg-secret', operationId } })
    expect(retry.statusCode).toBe(200); expect(retry.json().keyId).toBe(id)
    for (const changed of [
      { envName: 'OTHER_KEY', value: 'fake-pg-secret' },
      { envName: 'API_KEY', note: 'Changed', value: 'fake-pg-secret' },
      { envName: 'API_KEY', value: 'changed-but-same-operation' },
    ]) {
      const conflict = await app.inject({
        method: 'POST', url: '/api/keys', headers: headers(owner),
        payload: { ...changed, operationId },
      })
      expect(conflict.statusCode).toBe(409)
      expect(conflict.json().reasonCode).toBe('KEY_OPERATION_CONFLICT')
    }
    const indexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE indexname IN (
        'key_usage_events_actorId_createdAt_idx',
        'key_usage_events_actorId_runId_idx',
        'key_access_notices_pending_createdAt_idx',
        'credential_audit_events_teamId_createdAt_idx'
      )
    `
    expect(indexes).toHaveLength(4)
    expect(await create()).not.toBe(id)
    await expect(prisma.keyGrant.create({ data: { keyId: id } })).rejects.toThrow()
    await expect(prisma.keyGrant.create({ data: { keyId: id, userId: member, teamId } })).rejects.toThrow()
    await prisma.keyGrant.create({ data: { keyId: id, userId: member } })
    await expect(prisma.keyGrant.create({ data: { keyId: id, userId: member } })).rejects.toThrow()
    await prisma.keyGrant.create({ data: { keyId: id, teamId } })
    await expect(prisma.keyGrant.create({ data: { keyId: id, teamId } })).rejects.toThrow()
    await expect(prisma.key.update({ where: { id }, data: { ownerId: member } })).rejects.toThrow()
    expect((await prisma.key.findUniqueOrThrow({ where: { id } })).ownerId).toBe(owner)
  })

  it('serializes concurrent revision updates and counts a run only once; deleting one access path preserves another', async () => {
    const id = await create(), runId = randomUUID()
    const updates = await Promise.all([1, 2].map(() => app.inject({ method: 'PATCH', url: `/api/keys/${id}`, headers: headers(owner), payload: { expectedRevision: 1, value: 'fake-new-value' } })))
    expect(updates.map(row => row.statusCode).sort()).toEqual([200, 409])
    const grant = await prisma.keyGrant.create({ data: { keyId: id, userId: member } })
    await prisma.keyGrant.create({ data: { keyId: id, teamId } })
    await app.inject({ method: 'DELETE', url: `/api/keys/${id}/grants/${grant.id}`, headers: headers(owner) })
    expect(await prisma.keyAccessNotice.count({ where: { keyId: id, recipientId: member } })).toBe(0)
    const runs = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: `/api/keys/${id}/authorize-run`, headers: headers(member), payload: { runId, envName: 'API_KEY', expectedRevision: 2, skill: { localSkill: true } } })))
    expect(runs.map(row => row.statusCode)).toEqual([200, 200])
    expect(await prisma.keyUsageEvent.count({ where: { keyId: id, runId } })).toBe(1)
  })

  it('source-team run authorization checks that exact live team grant even for the key owner', async () => {
    const id = await create()
    const authorize = async (requiredTeamId?: string): Promise<number> => {
      const response = await app.inject({ method: 'POST', url: `/api/keys/${id}/authorize-run`, headers: headers(owner), payload: { runId: randomUUID(), envName: 'API_KEY', expectedRevision: 1, skill: { localSkill: true }, ...(requiredTeamId ? { requiredTeamId } : {}) } })
      return response.statusCode
    }
    const grant = await prisma.keyGrant.create({ data: { keyId: id, teamId } })
    expect(await authorize(teamId)).toBe(200)
    await prisma.keyGrant.delete({ where: { id: grant.id } })
    expect(await authorize(teamId)).toBe(403)
    expect(await authorize()).toBe(200) // Existing personal/old-client contract is unchanged.
    await prisma.keyGrant.create({ data: { keyId: id, teamId } })
    await prisma.teamMember.delete({ where: { teamId_userId: { teamId, userId: owner } } })
    expect(await authorize(teamId)).toBe(403)
    expect(await prisma.key.count({ where: { id, ownerId: owner, status: 'active' } })).toBe(1)
  })

  it('a leave transaction prevents in-flight sharing from reviving a grant; rejoining does not restore it', async () => {
    const id = await create()
    await prisma.keyGrant.create({ data: { keyId: id, teamId } })
    const locked = deferred(), release = deferred()
    const leave = prisma.$transaction(async tx => {
      await lockTeamMutation(tx, teamId)
      locked.resolve()
      await release.promise
      await tx.teamMember.deleteMany({ where: { teamId, userId: owner } })
      await revokeUnifiedTeamAccess(tx, teamId, 'leave-event', owner)
    }, { timeout: 10000 })
    await locked.promise
    // inject begins while Team is held; both serial orders are safe, no timing sleep.
    const sharing = app.inject({ method: 'POST', url: `/api/keys/${id}/grants`, headers: headers(owner), payload: { teamId } }).then(response => response)
    try {
      let waiting = false
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        const rows = await prisma.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted) AS waiting`
        waiting = rows[0]?.waiting === true
      }
      expect(waiting).toBe(true)
    } finally { release.resolve() }
    await leave
    expect((await sharing).statusCode).toBe(403)
    expect(await prisma.keyGrant.count({ where: { keyId: id, teamId } })).toBe(0)
    expect(await prisma.keyAccessNotice.count({ where: { keyId: id, recipientId: member, reason: 'TEAM_MEMBER_LEFT' } })).toBe(1)
    await prisma.teamMember.create({ data: { teamId, userId: owner } })
    expect(await prisma.keyGrant.count({ where: { keyId: id, teamId } })).toBe(0)
    // A duplicate lifecycle call cannot create another notification for that event.
    await prisma.$transaction(async tx => { await lockTeamMutation(tx, teamId); await revokeUnifiedTeamAccess(tx, teamId, 'leave-event', owner) })
    expect(await prisma.keyAccessNotice.count({ where: { keyId: id, recipientId: member } })).toBe(1)
  })

  it('rolls back membership, grant and notice together; the real remove-member API then revokes without transferring ownership', async () => {
    const id = await create()
    await prisma.keyGrant.create({ data: { keyId: id, teamId } })
    const rollback = new Error('rollback lifecycle fixture')
    await expect(prisma.$transaction(async tx => {
      await lockTeamMutation(tx, teamId)
      await tx.teamMember.deleteMany({ where: { teamId, userId: owner } })
      await revokeUnifiedTeamAccess(tx, teamId, 'rollback-event', owner)
      throw rollback
    })).rejects.toBe(rollback)
    expect(await prisma.keyGrant.count({ where: { keyId: id, teamId } })).toBe(1)
    expect(await prisma.teamMember.count({ where: { teamId, userId: owner } })).toBe(1)
    expect(await prisma.keyAccessNotice.count({ where: { keyId: id } })).toBe(0)
    const kicked = await app.inject({ method: 'DELETE', url: `/api/teams/${teamId}/members/${owner}`, headers: headers(leader) })
    expect(kicked.statusCode, kicked.body).toBe(204)
    expect(await prisma.keyGrant.count({ where: { keyId: id, teamId } })).toBe(0)
    expect((await prisma.key.findUniqueOrThrow({ where: { id } })).ownerId).toBe(owner)
    expect(await prisma.keyAccessNotice.count({ where: { keyId: id, recipientId: owner, reason: 'OWNER_TEAM_SHARE_REMOVED' } })).toBe(1)
  })

  it('the dissolve API removes all target-team grants, preserves keys and other grants, and notifies only final-path recipients', async () => {
    const id = await create(), onlyTeamKey = await create()
    const otherTeam = await prisma.team.create({ data: {
      name: 'Unaffected Team', ownerId: owner,
      members: { create: [{ userId: owner, role: 'owner' }, { userId: member }] },
    } })
    otherTeamIds.push(otherTeam.id)
    await prisma.keyGrant.createMany({ data: [
      { keyId: id, teamId }, { keyId: onlyTeamKey, teamId },
      { keyId: id, userId: member }, { keyId: id, teamId: otherTeam.id },
    ] })
    const response = await app.inject({
      method: 'DELETE', url: `/api/teams/${teamId}`, headers: headers(leader),
    })
    expect(response.statusCode, response.body).toBe(204)
    expect(await prisma.keyGrant.count({ where: { teamId } })).toBe(0)
    expect(await prisma.keyGrant.count({ where: { keyId: id, userId: member } })).toBe(1)
    expect(await prisma.keyGrant.count({ where: { keyId: id, teamId: otherTeam.id } })).toBe(1)
    expect(await prisma.key.count({ where: {
      id: { in: [id, onlyTeamKey] }, ownerId: owner, status: 'active',
    } })).toBe(2)
    expect(await prisma.keyAccessNotice.count({ where: {
      keyId: onlyTeamKey, recipientId: member, reason: 'TEAM_DISSOLVED',
    } })).toBe(1)
    expect(await prisma.keyAccessNotice.count({ where: {
      keyId: id, recipientId: member,
    } })).toBe(0)
  })

  it('concurrent legacy update and claim cannot migrate an obsolete provider value or restore a switched asset', async () => {
    const credentialId = randomUUID()
    legacyIds.push(credentialId)
    await prisma.teamCredential.create({ data: { id: credentialId, teamId, envKey: 'API_KEY', currentRevision: 1, createdById: owner,
      versions: { create: { revision: 1, createdById: owner, ...encryptCredentialValue('fake-original', { credentialId, teamId, envKey: 'API_KEY', revision: 1 }, kek, 1) } },
    } })
    const responses = await Promise.all([
      app.inject({ method: 'POST', url: `/api/keys/legacy-team-credentials/${credentialId}/claim`, headers: headers(owner), payload: { operationId: randomUUID(), acceptScopeChange: true } }),
      app.inject({ method: 'PUT', url: `/api/teams/${teamId}/credentials/API_KEY`, headers: headers(leader), payload: { value: 'fake-rotated-by-another-provider' } }),
    ])
    const credential = await prisma.teamCredential.findUniqueOrThrow({ where: { id: credentialId } })
    if (responses[0].statusCode === 200) {
      expect(responses[1].statusCode).toBe(409)
      expect(credential.currentRevision).toBe(1)
      expect(credential.switchedToKeyId).not.toBeNull()
    } else {
      expect(responses[0].statusCode, responses[0].body).toBe(403)
      expect(responses[1].statusCode, responses[1].body).toBe(200)
      expect(credential.currentRevision).toBe(2)
      expect(credential.switchedAt).toBeNull()
      expect(await prisma.key.count({ where: { ownerId: owner } })).toBe(0)
    }
  })

  it('migration and old writes share the Team lock; confirmation uses the last version writer, aliases split and legacy reads/writes cannot restore it', async () => {
    const expectTeamKeys = async (total: number): Promise<void> => {
      const list = await app.inject({ method: 'GET', url: '/api/teams', headers: headers(member) })
      expect(list.json().find((team: { id: string }) => team.id === teamId).credentialCount).toBe(total)
      const detail = await app.inject({ method: 'GET', url: `/api/teams/${teamId}`, headers: headers(member) })
      expect(detail.json().credentialCount).toBe(total)
      const keys = await app.inject({ method: 'GET', url: `/api/teams/${teamId}/keys`, headers: headers(member) })
      expect(keys.statusCode).toBe(200)
      expect(keys.json().total).toBe(total)
      expect(keys.json().keys).toHaveLength(total)
      expect(keys.body).not.toMatch(/ciphertext|fake-legacy-value|wrappedDek/)
    }
    const credentialId = randomUUID(), operationId = randomUUID()
    legacyIds.push(credentialId)
    await prisma.teamCredential.create({ data: { id: credentialId, teamId, envKey: 'API_KEY', currentRevision: 1, createdById: leader,
      versions: { create: { revision: 1, createdById: owner, ...encryptCredentialValue('fake-legacy-value', { credentialId, teamId, envKey: 'API_KEY', revision: 1 }, kek, 1) } },
      aliases: { create: { teamId, envKey: 'ALIAS_KEY', createdById: owner } },
    } })
    const url = `/api/keys/legacy-team-credentials/${credentialId}/claim`
    await expectTeamKeys(1)
    expect((await app.inject({ method: 'POST', url, headers: headers(leader), payload: { operationId, acceptScopeChange: true } })).statusCode).toBe(403)
    const locked = deferred(), release = deferred()
    const blocker = prisma.$transaction(async tx => { await lockTeamMutation(tx, teamId); locked.resolve(); await release.promise }, { timeout: 10000 })
    await locked.promise
    const claim = app.inject({ method: 'POST', url, headers: headers(owner), payload: { operationId, acceptScopeChange: true } })
    release.resolve(); await blocker
    const response = await claim
    expect(response.statusCode, response.body).toBe(200)
    const migration = await prisma.legacyTeamCredentialMigration.findUniqueOrThrow({ where: { credentialId } })
    expect(migration.confirmedById).toBe(owner)
    expect(await prisma.key.count({ where: { ownerId: owner } })).toBe(2)
    expect(await prisma.keyGrant.count({ where: { teamId } })).toBe(2)
    await expectTeamKeys(2) // Each migrated alias is a real asset; the old row is excluded.
    const retry = await app.inject({ method: 'POST', url, headers: headers(owner), payload: { operationId, acceptScopeChange: true } })
    expect(retry.statusCode).toBe(200)
    for (const method of ['PUT', 'DELETE'] as const) {
      const old = await app.inject({ method, url: `/api/teams/${teamId}/credentials/API_KEY`, headers: headers(leader), ...(method === 'PUT' ? { payload: { value: 'fake-old-update' } } : {}) })
      expect(old.statusCode).toBe(409); expect(old.json().reasonCode).toBe('KEY_MODEL_UPGRADE_REQUIRED')
    }
    const values = await app.inject({ method: 'POST', url: '/api/keys/values', headers: headers(member), payload: [{ keyId: migration.keyId, revision: 1 }] })
    expect(values.json().values[0].value).toBe('fake-legacy-value')
    const fresh = await create()
    const grant = await prisma.keyGrant.create({ data: { keyId: fresh, teamId } })
    await expectTeamKeys(3)
    await prisma.keyGrant.delete({ where: { id: grant.id } })
    await expectTeamKeys(2)
    await prisma.key.update({ where: { id: migration.keyId }, data: { status: 'deleted', deletedAt: new Date() } })
    await expectTeamKeys(1)
    const outsider = await app.inject({ method: 'GET', url: `/api/teams/${teamId}/keys`, headers: headers(randomUUID()) })
    expect([401, 403]).toContain(outsider.statusCode)
  })

  it('stopping a legacy asset permanently blocks old main/alias writes and reports an upgrade at runtime', async () => {
    const credentialId = randomUUID(), skillId = randomUUID()
    legacyIds.push(credentialId); skillIds.push(skillId)
    await prisma.teamCredential.create({ data: {
      id: credentialId, teamId, envKey: 'API_KEY', currentRevision: 1, createdById: owner,
      versions: { create: {
        revision: 1, createdById: owner,
        ...encryptCredentialValue('fake-stop-value', {
          credentialId, teamId, envKey: 'API_KEY', revision: 1,
        }, kek, 1),
      } },
      aliases: { create: { teamId, envKey: 'ALIAS_KEY', createdById: owner } },
    } })
    await prisma.skill.create({ data: {
      id: skillId, name: 'stopped-key-test', displayName: 'Stopped key test', authorId: owner,
      envDependencies: [{ key: 'API_KEY' }, { key: 'ALIAS_KEY' }],
      teamShares: { create: { teamId, sharedById: owner } },
    } })
    const stopped = await app.inject({
      method: 'POST', url: `/api/keys/legacy-team-credentials/${credentialId}/stop`,
      headers: headers(owner), payload: { operationId: randomUUID() },
    })
    expect(stopped.statusCode, stopped.body).toBe(200)
    for (const envName of ['API_KEY', 'ALIAS_KEY']) {
      const write = await app.inject({
        method: 'PUT', url: `/api/teams/${teamId}/credentials/${envName}`,
        headers: headers(member), payload: { value: 'fake-new-value' },
      })
      expect(write.statusCode, write.body).toBe(409)
      expect(write.json().reasonCode).toBe('KEY_MODEL_UPGRADE_REQUIRED')
      const runtime = await app.inject({
        method: 'POST', url: '/api/runtime/env', headers: headers(member),
        payload: { skillId, sources: [{ key: envName, teamId }] },
      })
      expect(runtime.statusCode, runtime.body).toBe(409)
      expect(runtime.json().reasonCode).toBe('KEY_MODEL_UPGRADE_REQUIRED')
    }
    expect(await prisma.teamCredential.count({ where: { teamId } })).toBe(1)
    expect(await prisma.key.count({ where: { ownerId: owner } })).toBe(0)
  })
})
