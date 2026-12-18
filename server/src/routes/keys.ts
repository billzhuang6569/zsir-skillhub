import type { FastifyPluginAsync, FastifyReply, FastifyRequest, RouteGenericInterface } from 'fastify'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { Prisma, type KeyAccessNotice, type LegacyTeamCredentialMigration, type SkillKeySelection } from '@prisma/client'
import { z } from 'zod'
import { db } from '../db.js'
import { config } from '../config.js'
import { authMiddleware } from '../middleware/auth.js'
import { isEnvKey } from '../lib/credential-lifecycle.js'
import { decodeCredentialKekKeyring, decryptCredentialValue, decryptKeyValue, destroyCredentialKekKeyring, encryptKeyValue } from '../lib/credential-crypto.js'
import { getInstanceIdentity } from '../lib/instance-identity.js'
import { accessibleKeys, checkKeyRate, checkKeyRunRate, deliverKeyNotices, KeyError,
  keyAudit, keyDto, keyMetadataFor, keyMetadataSelect, keySources, lockKeyRequest,
  notifyLostKeyAccess, prepareSkillDeclaration, requireKey, verifySkillContext,
  type KeyDto, type KeyUserDto,
} from '../lib/unified-keys.js'

const uuid = z.string().uuid()
const env = z.string().refine(isEnvKey)
const value = z.string().min(1).max(65536).refine(input => !/[\0\r\n]/.test(input)).refine(input => Buffer.byteLength(input) <= config.CREDENTIAL_MAX_VALUE_BYTES)
const note = z.string().trim().max(500).refine(input => !/[\p{Cc}]/u.test(input))
const keyParams = z.object({ keyId: uuid })
const createBody = z.object({ envName: env, note: note.default(''), value, operationId: uuid }).strict()
const updateBody = z.object({ expectedRevision: z.number().int().positive(), envName: env.optional(), note: note.optional(), value: value.optional() }).strict()
const skillContext = z.union([
  z.object({ librarySkillId: uuid, versionId: uuid.optional(), sourceTeamId: uuid.optional() }).strict(),
  z.object({ serverSkillId: uuid, versionId: uuid, sourceTeamId: uuid.optional() }).strict(),
  z.object({ localSkill: z.literal(true) }).strict(),
])
const runBody = z.object({ runId: uuid, envName: env, expectedRevision: z.number().int().positive().optional(), requiredTeamId: uuid.optional(), skill: skillContext }).strict()
const selectionBody = z.object({ skill: skillContext, envName: env, keyId: uuid }).strict()
const usageQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(30), cursor: z.string().max(2048).optional() }).strict()
const grantBody = z.union([z.object({ userId: uuid }).strict(), z.object({ teamId: uuid }).strict()])

type KeyRoute = { Params: { keyId: string } }
type CreateRoute = { Body: z.input<typeof createBody> }
type UpdateRoute = KeyRoute & { Body: z.input<typeof updateBody> }
type GrantRoute = KeyRoute & { Body: z.input<typeof grantBody> }
type UnshareRoute = { Params: { keyId: string; grantId: string } }
type RunRoute = KeyRoute & { Body: z.input<typeof runBody> }
type SelectionRoute = { Body: z.input<typeof selectionBody> }
type ValuesRoute = { Body: { keyId: string; revision: number }[] }
type AckRoute = { Body: { noticeIds: string[] } }
type LeaveRoute = { Querystring: { teamId: string } }
type UsageRoute = KeyRoute & { Querystring: { days?: string; cursor?: string } }
type LegacyRoute = {
  Params: { credentialId: string }
  Body: { operationId: string; acceptScopeChange?: true }
}
type KeySyncDto = {
  complete: true
  snapshotAt: string
  instanceId: string
  userId: string
  keys: KeyDto[]
  notices: Pick<KeyAccessNotice, 'id' | 'keyId' | 'envName' | 'note' | 'reason' | 'createdAt'>[]
  moreNotices: boolean
}
type KeyValueDto =
  | { keyId: string; status: 'ok'; revision: number; value: string }
  | { keyId: string; status: 'revoked' | 'deleted' }
  | { keyId: string; status: 'revision_changed'; revision: number }
type KeyUsageSkillDto =
  | { hidden: true }
  | { localSkill: true }
  | { id: string; name: string; versionId: string | null }
type KeyUsageDto = {
  days: number
  usage: {
    actor: KeyUserDto | null
    skill: KeyUsageSkillDto
    count: number
    lastAt: Date | null
  }[]
  nextCursor: string | null
}

function parse<S extends z.ZodType<unknown>>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new KeyError(400, 'INVALID_KEY_REQUEST')
  return parsed.data
}

function handler<Route extends RouteGenericInterface = RouteGenericInterface>(
  action: string,
  fn: (request: FastifyRequest<Route>, reply: FastifyReply) => Promise<FastifyReply>
): (request: FastifyRequest<Route>, reply: FastifyReply) => Promise<FastifyReply> {
  return async (request: FastifyRequest<Route>, reply: FastifyReply): Promise<FastifyReply> => {
    try { return await fn(request, reply) } catch (error: unknown) {
      // Prisma message/meta may contain parameters; retain only diagnostic codes.
      request.log.error({
        action,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        ...(error instanceof Prisma.PrismaClientKnownRequestError ? { code: error.code } : {}),
      }, 'Key operation failed')
      if (error instanceof KeyError) return reply.code(error.statusCode).send({ error: error.code, reasonCode: error.code })
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return reply.code(409).send({ error: 'KEY_OPERATION_CONFLICT', reasonCode: 'KEY_OPERATION_CONFLICT' })
      return reply.code(503).send({ error: 'KEY_SERVICE_UNAVAILABLE', reasonCode: 'KEY_SERVICE_UNAVAILABLE' })
    }
  }
}

function keyring(): Map<number, Buffer> {
  return decodeCredentialKekKeyring(config.CREDENTIAL_KEK_BASE64, config.CREDENTIAL_KEK_VERSION, config.CREDENTIAL_KEK_KEYRING_JSON)
}

export const keysRoutes: FastifyPluginAsync = async (fastify): Promise<void> => {
  fastify.addHook('onRequest', async (_request, reply): Promise<void> => { reply.header('Cache-Control', 'no-store, private'); reply.header('Pragma', 'no-cache') })
  fastify.addHook('onRequest', authMiddleware)
  fastify.addHook('onResponse', async (): Promise<void> => { await deliverKeyNotices(db) })

  fastify.post<CreateRoute>('/', handler<CreateRoute>('key_create', async (request, reply): Promise<FastifyReply> => {
    const body = parse(createBody, request.body)
    const ring = keyring()
    try {
      const result = await db.$transaction(async (tx): Promise<{ key: KeyDto; created: boolean }> => {
        await lockKeyRequest(tx, request)
        const prior = await tx.key.findUnique({ where: { createOperationId: body.operationId }, select: keyMetadataFor(request.user.id) })
        if (prior) {
          if (prior.ownerId !== request.user.id) throw new KeyError(403, 'KEY_OWNER_REQUIRED')
          const version = await tx.keyVersion.findUniqueOrThrow({
            where: { keyId_revision: { keyId: prior.id, revision: prior.revision } },
          })
          const plaintext = decryptKeyValue(version, {
            keyId: prior.id, ownerId: prior.ownerId,
            envName: version.envName, revision: version.revision,
          }, ring)
          const sameValue = timingSafeEqual(
            createHash('sha256').update(plaintext).digest(),
            createHash('sha256').update(body.value).digest()
          )
          if (!sameValue || prior.envName !== body.envName || prior.note !== body.note) {
            throw new KeyError(409, 'KEY_OPERATION_CONFLICT')
          }
          return { key: { ...keyDto(prior, request.user.id), status: prior.status }, created: false }
        }
        const id = randomUUID()
        await checkKeyRate(tx, request.user.id, 'write')
        const encrypted = encryptKeyValue(body.value, { keyId: id, ownerId: request.user.id, envName: body.envName, revision: 1 }, ring.get(config.CREDENTIAL_KEK_VERSION)!, config.CREDENTIAL_KEK_VERSION)
        const key = await tx.key.create({ data: { id, ownerId: request.user.id, envName: body.envName, note: body.note, createOperationId: body.operationId, versions: { create: { revision: 1, envName: body.envName, ...encrypted } } }, select: keyMetadataFor(request.user.id) })
        await keyAudit(tx, request, id, 'key_create')
        return { key: keyDto(key, request.user.id), created: true }
      })
      return reply.code(result.created ? 201 : 200).send(result.key)
    } finally { destroyCredentialKekKeyring(ring) }
  }))

  fastify.patch<UpdateRoute>('/:keyId', handler<UpdateRoute>('key_update', async (request, reply): Promise<FastifyReply> => {
    const { keyId } = parse(keyParams, request.params)
    const body = parse(updateBody, request.body)
    const ring = keyring()
    try {
      const result = await db.$transaction(async (tx): Promise<KeyDto> => {
        await lockKeyRequest(tx, request, undefined, [keyId])
        const key = await requireKey(tx, keyId, request.user.id, true)
        if (key.revision !== body.expectedRevision) throw new KeyError(409, 'KEY_REVISION_CONFLICT')
        await checkKeyRate(tx, request.user.id, 'write')
        const prior = await tx.keyVersion.findUniqueOrThrow({ where: { keyId_revision: { keyId, revision: key.revision } } })
        const revision = key.revision + 1
        const envName = body.envName ?? key.envName
        const plaintext = body.value ?? decryptKeyValue(prior, { keyId, ownerId: key.ownerId, envName: prior.envName, revision: prior.revision }, ring)
        const encrypted = encryptKeyValue(plaintext, { keyId, ownerId: key.ownerId, envName, revision }, ring.get(config.CREDENTIAL_KEK_VERSION)!, config.CREDENTIAL_KEK_VERSION)
        await tx.keyVersion.create({ data: { keyId, revision, envName, ...encrypted } })
        const updated = await tx.key.update({ where: { id: keyId }, data: { envName, note: body.note, revision }, select: keyMetadataFor(request.user.id) })
        await keyAudit(tx, request, keyId, 'key_update')
        return keyDto(updated, request.user.id)
      })
      return reply.send(result)
    } finally { destroyCredentialKekKeyring(ring) }
  }))

  fastify.delete<KeyRoute>('/:keyId', handler<KeyRoute>('key_delete', async (request, reply): Promise<FastifyReply> => {
    const { keyId } = parse(keyParams, request.params)
    await db.$transaction(async (tx): Promise<void> => {
      await lockKeyRequest(tx, request, undefined, [keyId])
      await requireKey(tx, keyId, request.user.id, true)
      const before = await tx.key.findUniqueOrThrow({ where: { id: keyId }, select: keyMetadataSelect })
      await tx.key.update({ where: { id: keyId }, data: { status: 'deleted', deletedAt: new Date() } })
      await tx.keyGrant.deleteMany({ where: { keyId } })
      await notifyLostKeyAccess(tx, before, 'KEY_DELETED', String(request.id))
      await keyAudit(tx, request, keyId, 'key_delete')
    })
    return reply.code(204).send()
  }))

  fastify.get('/', handler('key_list', async (request, reply): Promise<FastifyReply> => {
    const keys = await db.$transaction(async (tx): Promise<KeyDto[]> => (await accessibleKeys(tx, request.user.id)).map(key => keyDto(key, request.user.id)), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
    return reply.send({ keys })
  }))

  fastify.get('/sync', handler('key_sync', async (request, reply): Promise<FastifyReply> => {
    const identity = getInstanceIdentity()
    if (!identity) throw new KeyError(503, 'KEY_INSTANCE_UNAVAILABLE')
    const snapshot = await db.$transaction(async (tx): Promise<KeySyncDto> => {
      const snapshotAt = new Date().toISOString()
      const keys = await accessibleKeys(tx, request.user.id)
      const notices = await tx.keyAccessNotice.findMany({ where: { recipientId: request.user.id, ackAt: null }, select: { id: true, keyId: true, envName: true, note: true, reason: true, createdAt: true }, orderBy: { id: 'asc' }, take: 501 })
      return {
        complete: true, snapshotAt, instanceId: identity.id, userId: request.user.id,
        keys: keys.map(key => keyDto(key, request.user.id)),
        notices: notices.slice(0, 500), moreNotices: notices.length > 500,
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
    return reply.send(snapshot)
  }))

  fastify.post<ValuesRoute>('/values', handler<ValuesRoute>('key_values', async (request, reply): Promise<FastifyReply> => {
    const body = parse(z.array(z.object({ keyId: uuid, revision: z.number().int().positive() }).strict()).min(1).max(100), request.body)
    const ring = keyring()
    try {
      const values = await db.$transaction(async (tx): Promise<KeyValueDto[]> => {
        await lockKeyRequest(tx, request, undefined, body.map(item => item.keyId))
        await checkKeyRate(tx, request.user.id, 'fetch')
        const ids = [...new Set(body.map(item => item.keyId))]
        // Recheck authorization after User -> Team -> Key locks. Both queries
        // are bounded by the 100 requested keys, including duplicate requests.
        const keys = await tx.key.findMany({ where: { id: { in: ids } }, select: keyMetadataFor(request.user.id) })
        const deleted = keys.filter(key => key.status === 'deleted' && key.ownerId !== request.user.id)
        const [versions, notices] = await Promise.all([
          tx.keyVersion.findMany({ where: { OR: keys.filter(key => key.status === 'active' && keySources(key, request.user.id).length
            && body.some(item => item.keyId === key.id && item.revision === key.revision))
            .map(key => ({ keyId: key.id, revision: key.revision })) } }),
          deleted.length ? tx.keyAccessNotice.findMany({ where: { keyId: { in: deleted.map(key => key.id) }, recipientId: request.user.id }, select: { keyId: true } }) : Promise.resolve([]),
        ])
        const byId = new Map(keys.map(key => [key.id, key]))
        const byVersion = new Map(versions.map(version => [`${version.keyId}:${version.revision}`, version]))
        const knownDeleted = new Set(notices.map(notice => notice.keyId))
        const results: KeyValueDto[] = []
        for (const item of body) {
          const key = byId.get(item.keyId)
          if (!key || !keySources(key, request.user.id).length) {
            const known = key?.status === 'deleted' && (key.ownerId === request.user.id || knownDeleted.has(key.id))
            results.push({ keyId: item.keyId, status: known ? 'deleted' : 'revoked' })
            continue
          }
          if (key.revision !== item.revision) { results.push({ keyId: key.id, status: 'revision_changed', revision: key.revision }); continue }
          const version = byVersion.get(`${key.id}:${key.revision}`)
          if (!version) throw new KeyError(503, 'KEY_SERVICE_UNAVAILABLE')
          results.push({ keyId: key.id, revision: key.revision, status: 'ok', value: decryptKeyValue(version, { keyId: key.id, ownerId: key.ownerId, envName: version.envName, revision: key.revision }, ring) })
        }
        await keyAudit(tx, request, body.map(item => item.keyId), 'key_values')
        return results
      })
      return reply.send({ values })
    } finally { destroyCredentialKekKeyring(ring) }
  }))

  fastify.post<GrantRoute>('/:keyId/grants', handler<GrantRoute>('key_grant', async (request, reply): Promise<FastifyReply> => {
    const { keyId } = parse(keyParams, request.params)
    const body = parse(grantBody, request.body)
    const grant = await db.$transaction(async (tx): Promise<{ id: string; keyId: string; userId: string | null; teamId: string | null }> => {
      await lockKeyRequest(tx, request, undefined, [keyId], 'teamId' in body ? [body.teamId] : [])
      await requireKey(tx, keyId, request.user.id, true)
      if ('teamId' in body) {
        const member = await tx.teamMember.findFirst({ where: { teamId: body.teamId, userId: request.user.id, team: { dissolvedAt: null } }, select: { userId: true } })
        if (!member) throw new KeyError(403, 'KEY_TEAM_MEMBERSHIP_REQUIRED')
      } else {
        if (body.userId === request.user.id) throw new KeyError(400, 'KEY_OWNER_IMPLICIT')
        if (!await tx.user.findUnique({ where: { id: body.userId }, select: { id: true } })) throw new KeyError(403, 'KEY_RECIPIENT_UNAVAILABLE')
      }
      const prior = await tx.keyGrant.findFirst({ where: { keyId, ...body } })
      if (prior) return prior
      const created = await tx.keyGrant.create({ data: { keyId, ...body } })
      await keyAudit(tx, request, keyId, 'key_grant')
      return created
    })
    return reply.send({ grant: { id: grant.id, keyId, userId: grant.userId, teamId: grant.teamId } })
  }))

  fastify.delete<UnshareRoute>('/:keyId/grants/:grantId', handler<UnshareRoute>('key_unshare', async (request, reply): Promise<FastifyReply> => {
    const params = parse(keyParams.extend({ grantId: uuid }), request.params)
    await db.$transaction(async (tx): Promise<void> => {
      await lockKeyRequest(tx, request, undefined, [params.keyId])
      await requireKey(tx, params.keyId, request.user.id, true)
      const before = await tx.key.findUniqueOrThrow({ where: { id: params.keyId }, select: keyMetadataSelect })
      await tx.keyGrant.deleteMany({ where: { keyId: params.keyId, id: params.grantId } })
      await notifyLostKeyAccess(tx, before, 'KEY_REVOKED', String(request.id))
      await keyAudit(tx, request, params.keyId, 'key_unshare')
    })
    return reply.code(204).send()
  }))

  fastify.post<RunRoute>('/:keyId/authorize-run', handler<RunRoute>('key_authorize_run', async (request, reply): Promise<FastifyReply> => {
    const { keyId } = parse(keyParams, request.params)
    const body = parse(runBody, request.body)
    const prepared = await prepareSkillDeclaration(db, request.user.id, body.skill, body.envName)
    const result = await db.$transaction(async (tx): Promise<{ ok: true; revision: number }> => {
      await lockKeyRequest(tx, request, body.skill, [keyId])
      const key = await requireKey(tx, keyId, request.user.id)
      // A source-team default cannot fall back to ownership or a different grant.
      if (body.requiredTeamId && !keySources(key, request.user.id).some(source => source.kind === 'team' && source.teamId === body.requiredTeamId)) throw new KeyError(403, 'KEY_ACCESS_DENIED')
      if (body.expectedRevision !== undefined && body.expectedRevision !== key.revision) throw new KeyError(409, 'KEY_REVISION_CHANGED')
      if (body.envName !== key.envName) throw new KeyError(409, 'DECLARATION_MISMATCH')
      const skill = await verifySkillContext(tx, request.user.id, body.skill, body.envName, prepared)
      await checkKeyRunRate(tx, request.user.id, body.runId)
      const prior = await tx.keyUsageEvent.findUnique({ where: { keyId_runId: { keyId, runId: body.runId } } })
      if (prior && (prior.actorId !== request.user.id || prior.skillKind !== skill.skillKind || prior.skillId !== skill.skillId || prior.versionId !== skill.versionId || prior.sourceTeamId !== skill.sourceTeamId)) throw new KeyError(409, 'KEY_RUN_CONFLICT')
      if (!prior) await tx.keyUsageEvent.create({ data: { keyId, revision: key.revision, actorId: request.user.id, runId: body.runId, ...skill } })
      await keyAudit(tx, request, keyId, 'key_authorize_run')
      return { ok: true, revision: key.revision }
    })
    return reply.send(result)
  }))

  fastify.get('/selections', handler('key_selections_list', async (request, reply): Promise<FastifyReply> => {
    const selections = await db.skillKeySelection.findMany({ where: { userId: request.user.id } })
    return reply.send({ selections })
  }))
  fastify.put<SelectionRoute>('/selections', handler<SelectionRoute>('key_selection_write', async (request, reply): Promise<FastifyReply> => {
    const body = parse(selectionBody, request.body)
    if ('localSkill' in body.skill) throw new KeyError(400, 'KEY_LOCAL_SELECTION_NATIVE_ONLY')
    const prepared = await prepareSkillDeclaration(db, request.user.id, body.skill, body.envName)
    const selection = await db.$transaction(async (tx): Promise<SkillKeySelection> => {
      await lockKeyRequest(tx, request, body.skill, [body.keyId])
      const key = await requireKey(tx, body.keyId, request.user.id)
      if (key.envName !== body.envName) throw new KeyError(409, 'DECLARATION_MISMATCH')
      const skill = await verifySkillContext(tx, request.user.id, body.skill, body.envName, prepared)
      const identity = { userId: request.user.id, skillKind: skill.skillKind, skillId: skill.skillId!, sourceTeamId: skill.sourceTeamId ?? '', envName: body.envName }
      return tx.skillKeySelection.upsert({ where: { userId_skillKind_skillId_sourceTeamId_envName: identity }, create: { ...identity, keyId: key.id }, update: { keyId: key.id } })
    })
    return reply.send({ selection })
  }))

  fastify.post<AckRoute>('/notices/ack', handler<AckRoute>('key_notice_ack', async (request, reply): Promise<FastifyReply> => {
    const body = parse(z.object({ noticeIds: z.array(uuid).max(100) }).strict(), request.body)
    await db.$transaction(async (tx): Promise<void> => {
      await tx.keyAccessNotice.updateMany({ where: { id: { in: body.noticeIds }, recipientId: request.user.id, ackAt: null }, data: { ackAt: new Date() } })
      await tx.notification.updateMany({ where: { id: { in: body.noticeIds }, userId: request.user.id, type: 'key_access_changed' }, data: { read: true } })
    })
    return reply.code(204).send()
  }))

  fastify.get<LeaveRoute>('/leave-impact', handler<LeaveRoute>('key_leave_impact', async (request, reply): Promise<FastifyReply> => {
    const { teamId } = parse(z.object({ teamId: uuid }).strict(), request.query)
    const keys = await db.key.findMany({ where: { ownerId: request.user.id, status: 'active', grants: { some: { teamId } } }, select: { id: true, envName: true, note: true } })
    return reply.send({ keys: keys.map(key => ({ keyId: key.id, envName: key.envName, note: key.note })) })
  }))

  fastify.get<UsageRoute>('/:keyId/usage', handler<UsageRoute>('key_usage', async (request, reply): Promise<FastifyReply> => {
    const { keyId } = parse(keyParams, request.params)
    const query = parse(usageQuery, request.query)
    const result = await db.$transaction(async (tx): Promise<KeyUsageDto> => {
      const key = await tx.key.findUnique({ where: { id: keyId }, select: { ownerId: true } })
      if (!key || key.ownerId !== request.user.id) throw new KeyError(403, 'KEY_OWNER_REQUIRED')
      let decoded = { at: new Date().toISOString(), offset: 0 }
      if (query.cursor) {
        let input: unknown
        try { input = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()) as unknown }
        catch { throw new KeyError(400, 'INVALID_KEY_CURSOR') }
        decoded = parse(z.object({
          at: z.string().datetime(), offset: z.number().int().nonnegative(),
        }).strict(), input)
      }
      const end = new Date(decoded.at)
      const rows = await tx.keyUsageEvent.groupBy({
        by: ['actorId', 'skillKind', 'skillId', 'versionId', 'sourceTeamId'],
        where: { keyId, createdAt: { gte: new Date(end.getTime() - query.days * 86400000), lte: end } },
        _count: { _all: true }, _max: { createdAt: true },
        orderBy: [
          { actorId: 'asc' }, { skillKind: 'asc' }, { skillId: 'asc' },
          { versionId: 'asc' }, { sourceTeamId: 'asc' },
        ],
        skip: decoded.offset, take: 51,
      })
      const usage: KeyUsageDto['usage'] = []
      for (const row of rows.slice(0, 50)) {
        const actor = row.actorId ? await tx.user.findUnique({ where: { id: row.actorId }, select: { id: true, displayName: true } }) : null
        let skill: KeyUsageSkillDto = row.skillKind === 'localSkill' ? { localSkill: true } : { hidden: true }
        if (row.skillId && row.skillKind !== 'legacy') {
          const context = {
            ...(row.skillKind === 'library'
              ? { librarySkillId: row.skillId, ...(row.versionId ? { versionId: row.versionId } : {}) }
              : { serverSkillId: row.skillId, versionId: row.versionId ?? '' }),
            ...(row.sourceTeamId ? { sourceTeamId: row.sourceTeamId } : {}),
          }
          try {
            await verifySkillContext(tx, request.user.id, context)
            const visible = row.skillKind === 'library' ? await tx.libraryEntry.findUnique({ where: { id: row.skillId }, select: { name: true } }) : await tx.skill.findUnique({ where: { id: row.skillId }, select: { displayName: true } })
            skill = { id: row.skillId, name: visible && 'name' in visible ? visible.name : visible && 'displayName' in visible ? visible.displayName : '', versionId: row.versionId }
          } catch (error: unknown) { if (!(error instanceof KeyError)) throw error }
        }
        usage.push({ actor, skill, count: row._count._all, lastAt: row._max.createdAt })
      }
      return { days: query.days, usage, nextCursor: rows.length > 50 ? Buffer.from(JSON.stringify({ at: decoded.at, offset: decoded.offset + 50 })).toString('base64url') : null }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
    return reply.send(result)
  }))

  fastify.get('/legacy-team-credentials', handler('legacy_key_list', async (request, reply): Promise<FastifyReply> => {
    const credentials = await db.teamCredential.findMany({
      where: {
        switchedAt: null, status: 'active', currentRevision: { gt: 0 }, keyMigration: { is: null },
        team: { dissolvedAt: null, members: { some: { userId: request.user.id } } },
      },
      select: {
        id: true, teamId: true, envKey: true, currentRevision: true,
        aliases: { select: { envKey: true } }, exclusions: { select: { skillId: true } },
        versions: { select: { revision: true, createdById: true } },
      },
    })
    return reply.send({ credentials: credentials
      .filter(row => row.versions.some(version =>
        version.revision === row.currentRevision && version.createdById === request.user.id))
      .map(row => ({
        credentialId: row.id, teamId: row.teamId, envName: row.envKey, revision: row.currentRevision,
        aliases: row.aliases.map(alias => alias.envKey),
        excludedSkillIds: row.exclusions.map(item => item.skillId),
      })),
    })
  }))

  for (const action of ['claim', 'stop'] as const) {
    fastify.post<LegacyRoute>(`/legacy-team-credentials/:credentialId/${action}`, handler<LegacyRoute>(`legacy_key_${action}`, async (request, reply): Promise<FastifyReply> => {
      const { credentialId } = parse(z.object({ credentialId: uuid }), request.params)
      const body = action === 'claim' ? parse(z.object({ acceptScopeChange: z.literal(true), operationId: uuid }).strict(), request.body) : parse(z.object({ operationId: uuid }).strict(), request.body)
      const initial = await db.teamCredential.findUnique({ where: { id: credentialId }, select: { teamId: true } })
      if (!initial) throw new KeyError(403, 'LEGACY_PROVIDER_REQUIRED')
      const ring = action === 'claim' ? keyring() : null
      try {
        const result = await db.$transaction(async (tx): Promise<LegacyTeamCredentialMigration> => {
          await lockKeyRequest(tx, request, undefined, [], [initial.teamId])
          const prior = await tx.legacyTeamCredentialMigration.findUnique({ where: { credentialId } })
          if (prior) {
            if (prior.confirmedById !== request.user.id) throw new KeyError(403, 'LEGACY_PROVIDER_REQUIRED')
            if (prior.operationId !== body.operationId || prior.status !== (action === 'claim' ? 'migrated' : 'stopped')) throw new KeyError(409, 'LEGACY_KEY_ALREADY_RESOLVED')
            return prior
          }
          const credential = await tx.teamCredential.findUnique({ where: { id: credentialId }, include: { aliases: true } })
          if (!credential) throw new KeyError(403, 'LEGACY_PROVIDER_REQUIRED')
          const membership = await tx.teamMember.findFirst({ where: { teamId: credential.teamId, userId: request.user.id, team: { dissolvedAt: null } }, select: { userId: true } })
          const version = await tx.teamCredentialVersion.findUnique({ where: { credentialId_revision: { credentialId, revision: credential.currentRevision } } })
          if (!membership || !version || version.createdById !== request.user.id) throw new KeyError(403, 'LEGACY_PROVIDER_REQUIRED')
          if (credential.status !== 'active' || credential.switchedAt) throw new KeyError(409, 'LEGACY_KEY_INACTIVE')
          let keyId: string | null = null
          const aliasKeyIds: Record<string, string> = {}
          if (ring) {
            const plaintext = decryptCredentialValue(version, { credentialId, teamId: credential.teamId, envKey: credential.envKey, revision: version.revision }, ring)
            for (const envName of [credential.envKey, ...credential.aliases.map(alias => alias.envKey)]) {
              const id = randomUUID()
              const encrypted = encryptKeyValue(plaintext, { keyId: id, ownerId: request.user.id, envName, revision: 1 }, ring.get(config.CREDENTIAL_KEK_VERSION)!, config.CREDENTIAL_KEK_VERSION)
              await tx.key.create({ data: { id, ownerId: request.user.id, envName, createOperationId: envName === credential.envKey ? body.operationId : randomUUID(), versions: { create: { revision: 1, envName, ...encrypted } }, grants: { create: { teamId: credential.teamId } } } })
              if (envName === credential.envKey) keyId = id
              else aliasKeyIds[envName] = id
            }
            // Legacy resolves identify exact credential IDs but not revisions or
            // which alias was used. viaKey marks alias use even after its removal.
            // Only unambiguous main-name events map; originals remain for recovery.
            if (keyId) {
              const events = await tx.credentialAuditEvent.findMany({
                where: {
                  // Multi-team runs were recorded without a teamId; bindingIds still pins them.
                  OR: [{ teamId: credential.teamId }, { teamId: null }],
                  action: 'runtime_env_resolve', outcome: 'success',
                  bindingIds: { array_contains: [credentialId] },
                },
                select: {
                  id: true, actorId: true, skillId: true,
                  teamId: true, createdAt: true, metadata: true,
                },
              })
              const exact = events.filter(event => {
                if (!event.metadata || typeof event.metadata !== 'object' || Array.isArray(event.metadata)) return false
                const viaKey = event.metadata.viaKey
                return viaKey === undefined || typeof viaKey === 'string' && !viaKey.split(',').includes(credential.envKey)
              })
              if (exact.length) await tx.keyUsageEvent.createMany({
                data: exact.map(event => ({
                  keyId: keyId!, revision: null, actorId: event.actorId, skillKind: 'legacy',
                  skillId: event.skillId, sourceTeamId: event.teamId,
                  runId: `legacy:${event.id}`, createdAt: event.createdAt,
                })),
                skipDuplicates: true,
              })
            }
          }
          const migration = await tx.legacyTeamCredentialMigration.create({ data: { credentialId, keyId, aliasKeyIds, confirmedById: request.user.id, operationId: body.operationId, status: ring ? 'migrated' : 'stopped' } })
          await tx.teamCredential.update({ where: { id: credentialId }, data: ring ? { switchedToKeyId: keyId, switchedAt: new Date() } : { status: 'revoked', revokedAt: new Date(), switchedAt: new Date() } })
          await keyAudit(tx, request, keyId ?? credentialId, `legacy_key_${action}`)
          return migration
        })
        return reply.send({ migration: result })
      } finally { if (ring) destroyCredentialKekKeyring(ring) }
    }))
  }
}
