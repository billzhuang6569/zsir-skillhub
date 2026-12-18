import { createHash, randomUUID } from 'node:crypto'
import type { Key, Prisma, PrismaClient } from '@prisma/client'
import type { FastifyRequest } from 'fastify'
import { lockKeyMutation, lockSkillMutation, lockTeamMutation, lockUserMutation } from './mutation-lock.js'
import { EnvDeclarationError, parseEnvDeclarations } from './skill-env-declaration.js'
import { validateSkillPackage } from './skill-package.js'
import { readCardBytes } from './card-store.js'
import { config } from '../config.js'

export class KeyError extends Error {
  constructor(readonly statusCode: number, readonly code: string) {
    super(code)
    this.name = 'KeyError'
  }
}

export type SkillContext = { librarySkillId?: string; serverSkillId?: string; versionId?: string; sourceTeamId?: string; localSkill?: true }
export type VerifiedSkill = { skillKind: string; skillId: string | null; versionId: string | null; sourceTeamId: string | null }
export type KeySource = { kind: 'owner' | 'user' | 'team'; teamId?: string; teamName?: string; sharedBy?: { id: string; displayName: string } }

export const keyMetadataSelect = {
  id: true, ownerId: true, envName: true, note: true, revision: true, status: true,
  createdAt: true, updatedAt: true, deletedAt: true,
  owner: { select: { id: true, displayName: true } },
  grants: { select: { id: true, userId: true, teamId: true,
    user: { select: { id: true, displayName: true } },
    team: { select: { id: true, name: true, dissolvedAt: true, members: { select: { userId: true } } } },
  } },
} satisfies Prisma.KeySelect
export type KeyMetadata = Prisma.KeyGetPayload<{ select: typeof keyMetadataSelect }>

export type KeyUserDto = { id: string; displayName: string }
export type KeyDto = {
  keyId: string
  envName: string
  note: string
  revision: number
  owner: KeyUserDto
  isOwner: boolean
  sources: KeySource[]
  status?: string
  grants?: {
    id: string
    user: KeyUserDto | null
    team: { id: string; name: string } | null
  }[]
}

export function keyMetadataFor(userId: string) {
  return {
    ...keyMetadataSelect,
    grants: { select: {
      ...keyMetadataSelect.grants.select,
      team: { select: {
        ...keyMetadataSelect.grants.select.team.select,
        members: { where: { userId }, select: { userId: true } },
      } },
    } },
  } satisfies Prisma.KeySelect
}

export function keySources(key: KeyMetadata, userId: string, leavingTeam?: string): KeySource[] {
  if (key.status !== 'active') return []
  const sources: KeySource[] = key.ownerId === userId ? [{ kind: 'owner' }] : []
  for (const grant of key.grants) {
    if (grant.userId === userId) sources.push({ kind: 'user', sharedBy: key.owner })
    if (grant.team && grant.team.id !== leavingTeam && !grant.team.dissolvedAt && grant.team.members.some(member => member.userId === userId)) {
      sources.push({ kind: 'team', teamId: grant.team.id, teamName: grant.team.name, sharedBy: key.owner })
    }
  }
  return sources
}

export function keyDto(key: KeyMetadata, userId: string): KeyDto {
  return {
    keyId: key.id, envName: key.envName, note: key.note, revision: key.revision,
    owner: key.owner, isOwner: key.ownerId === userId, sources: keySources(key, userId),
    ...(key.ownerId === userId ? { grants: key.grants.map(grant => ({ id: grant.id, user: grant.user, team: grant.team ? { id: grant.team.id, name: grant.team.name } : null })) } : {}),
  }
}

export async function accessibleKeys(tx: Prisma.TransactionClient, userId: string): Promise<KeyMetadata[]> {
  const rows = await tx.key.findMany({
    where: { status: 'active', OR: [
      { ownerId: userId }, { grants: { some: { userId } } },
      { grants: { some: { team: { dissolvedAt: null, members: { some: { userId } } } } } },
    ] }, select: keyMetadataFor(userId), orderBy: { id: 'asc' }, take: 5001,
  })
  if (rows.length > 5000) throw new KeyError(413, 'KEY_SNAPSHOT_TOO_LARGE')
  return rows
}

export async function requireKey(tx: Prisma.TransactionClient, keyId: string, userId: string, ownerOnly = false): Promise<KeyMetadata> {
  const key = await tx.key.findUnique({ where: { id: keyId }, select: keyMetadataFor(userId) })
  if (!key) throw new KeyError(403, ownerOnly ? 'KEY_OWNER_REQUIRED' : 'KEY_REVOKED')
  // Deleted status is only disclosed to the owner or a previously authorized user.
  if (ownerOnly && key.ownerId !== userId) throw new KeyError(403, 'KEY_OWNER_REQUIRED')
  if (key.status === 'deleted') {
    const known = key.ownerId === userId || await tx.keyAccessNotice.findFirst({ where: { keyId, recipientId: userId }, select: { id: true } })
    throw new KeyError(known ? 409 : 403, known ? 'KEY_DELETED' : 'KEY_REVOKED')
  }
  if (!keySources(key, userId).length) throw new KeyError(403, 'KEY_REVOKED')
  return key
}

/** Recheck bearer revocation under the same User lock as logout, before secrets or mutations. */
export async function lockKeyRequest(tx: Prisma.TransactionClient, request: FastifyRequest, context?: SkillContext, keyIds: string[] = [], extraTeams: string[] = []): Promise<void> {
  await lockUserMutation(tx, request.user.id)
  const user = await tx.user.findUnique({ where: { id: request.user.id }, select: { tokenVersion: true } })
  if (!request.verifiedAuthToken || request.verifiedAuthToken.sub !== request.user.id || !user || user.tokenVersion !== request.verifiedAuthToken.ver) throw new KeyError(401, 'UNAUTHORIZED')
  let skillId = context?.serverSkillId
  if (context?.librarySkillId) {
    const entry = await tx.libraryEntry.findFirst({ where: { id: context.librarySkillId, userId: request.user.id, deletedAt: null }, select: { authorSkillId: true, sourceSkillId: true, sourceKind: true } })
    skillId = entry?.authorSkillId ?? (entry?.sourceKind === 'team' ? entry.sourceSkillId ?? undefined : undefined)
  }
  if (skillId) await lockSkillMutation(tx, skillId)
  const memberships = await tx.teamMember.findMany({ where: { userId: request.user.id }, select: { teamId: true } })
  const teams = [...new Set([...memberships.map(member => member.teamId), ...extraTeams, ...(context?.sourceTeamId ? [context.sourceTeamId] : [])])].sort()
  for (const id of teams) await lockTeamMutation(tx, id)
  for (const id of [...new Set(keyIds)].sort()) await lockKeyMutation(tx, id)
}

type ResolvedSkill = {
  skill: VerifiedSkill
  identity: string
  cardSha256: string | null
  packageSha256: string | null
}

export type PreparedKeyDeclaration = {
  identity: string
  envName: string
}

async function resolveSkillContext(
  tx: Prisma.TransactionClient,
  userId: string,
  context: SkillContext
): Promise<ResolvedSkill> {
  const versionSelect = {
    id: true, skillId: true, cardSha256: true, packageSha256: true,
    skill: { select: { authorId: true, deletedAt: true } },
  } satisfies Prisma.SkillVersionSelect
  let skill: VerifiedSkill
  let cardSha256: string | null
  let packageSha256: string | null = null
  let entryIdentity: string | null = null
  if (context.librarySkillId) {
    const entry = await tx.libraryEntry.findFirst({
      where: { id: context.librarySkillId, userId, deletedAt: null },
      select: {
        id: true, revision: true, sourceKind: true, sourceSkillId: true,
        sourceVersionId: true, cardSha256: true,
        currentVersionReceipt: {
          select: { id: true, formalVersionId: true, cardSha256: true },
        },
      },
    })
    if (!entry) throw new KeyError(403, 'SKILL_ACCESS_DENIED')
    const formalVersionId = entry.currentVersionReceipt?.formalVersionId ?? null
    const versionId = formalVersionId
      ?? (entry.sourceKind === 'team' ? entry.sourceVersionId : null)
    if (context.versionId && context.versionId !== versionId) {
      throw new KeyError(409, 'DECLARATION_MISMATCH')
    }
    const version = versionId ? await tx.skillVersion.findFirst({
      where: { id: versionId },
      select: versionSelect,
    }) : null
    if (versionId && (!version || version.skill.deletedAt)) {
      throw new KeyError(403, 'SKILL_ACCESS_DENIED')
    }
    if (formalVersionId && version
      && (version.cardSha256 !== entry.cardSha256
        || version.cardSha256 !== entry.currentVersionReceipt?.cardSha256)) {
      // Edited/unpublished library content must use native localSkill checks.
      throw new KeyError(409, 'DECLARATION_MISMATCH')
    }
    if (entry.sourceKind === 'team') {
      const share = await tx.skillTeamShare.findFirst({
        where: {
          skillId: entry.sourceSkillId ?? '',
          teamId: context.sourceTeamId ?? '',
          team: { dissolvedAt: null, members: { some: { userId } } },
        },
        select: { versionId: true },
      })
      const acquired = share && version ? await tx.teamSkillAcquisition.findFirst({
        where: {
          userId, skillId: entry.sourceSkillId ?? '',
          teamId: context.sourceTeamId, versionId: version.id,
        },
        select: { userId: true },
      }) : null
      if (!share || !version || version.skillId !== entry.sourceSkillId
        || version.cardSha256 !== entry.cardSha256
        || (share.versionId !== version.id && !acquired)) {
        throw new KeyError(403, 'SKILL_ACCESS_DENIED')
      }
    } else if (context.sourceTeamId) {
      throw new KeyError(403, 'SKILL_ACCESS_DENIED')
    }
    // A published receipt pins the same actual card for declarations and usage.
    cardSha256 = version ? version.cardSha256 : entry.cardSha256
    packageSha256 = version?.packageSha256 ?? null
    entryIdentity = JSON.stringify([
      entry.id, entry.revision, entry.cardSha256,
      entry.currentVersionReceipt?.id ?? null,
      entry.currentVersionReceipt?.cardSha256 ?? null,
    ])
    skill = {
      skillKind: 'library', skillId: entry.id, versionId,
      sourceTeamId: context.sourceTeamId ?? null,
    }
  } else {
    const version = await tx.skillVersion.findFirst({
      where: { id: context.versionId, skillId: context.serverSkillId },
      select: versionSelect,
    })
    if (!version || version.skill.deletedAt) {
      throw new KeyError(403, 'SKILL_ACCESS_DENIED')
    }
    if (version.skill.authorId === userId && context.sourceTeamId) {
      const source = await tx.skillTeamShare.findFirst({
        where: {
          skillId: version.skillId, versionId: version.id,
          teamId: context.sourceTeamId,
          team: { dissolvedAt: null, members: { some: { userId } } },
        },
        select: { skillId: true },
      })
      if (!source) throw new KeyError(403, 'SKILL_ACCESS_DENIED')
    }
    if (version.skill.authorId !== userId) {
      const shares = await tx.skillTeamShare.findMany({
        where: {
          skillId: version.skillId,
          ...(context.sourceTeamId ? { teamId: context.sourceTeamId } : {}),
          team: { dissolvedAt: null, members: { some: { userId } } },
        },
        select: { teamId: true, versionId: true },
      })
      const acquired = await tx.teamSkillAcquisition.findFirst({
        where: {
          userId, skillId: version.skillId, versionId: version.id,
          teamId: { in: shares.map(share => share.teamId) },
        },
        select: { userId: true },
      })
      const grant = version.cardSha256 ? await tx.cardGrant.findUnique({
        where: { userId_cardSha256: { userId, cardSha256: version.cardSha256 } },
        select: { reason: true },
      }) : null
      const sharedVersion = shares.some(share => share.versionId === version.id)
      const independent = grant && grant.reason !== 'team'
      const allowed = context.sourceTeamId
        ? shares.length > 0 && (sharedVersion || acquired)
        : independent || shares.length === 1 && (sharedVersion || acquired)
      if (!allowed) throw new KeyError(403, 'SKILL_ACCESS_DENIED')
    }
    cardSha256 = version.cardSha256
    packageSha256 = version.packageSha256
    skill = {
      skillKind: 'server', skillId: version.skillId,
      versionId: version.id, sourceTeamId: context.sourceTeamId ?? null,
    }
  }
  return {
    skill, cardSha256, packageSha256,
    identity: JSON.stringify([skill, cardSha256, packageSha256, entryIdentity]),
  }
}

/** Storage I/O and ZIP parsing run before acquiring any mutation locks. */
export async function prepareSkillDeclaration(
  client: Prisma.TransactionClient,
  userId: string,
  context: SkillContext,
  envName: string
): Promise<PreparedKeyDeclaration | undefined> {
  if (context.localSkill) return undefined
  const resolved = await resolveSkillContext(client, userId, context)
  let sourceContent: string | null = null
  if (resolved.cardSha256) {
    const card = await client.skillCard.findUnique({
      where: { sha256: resolved.cardSha256 },
      select: {
        sha256: true, storageKey: true,
        storageProvider: true, storageNamespace: true,
      },
    })
    if (!card) throw new KeyError(409, 'DECLARATION_MISMATCH')
    const bytes = await readCardBytes(card.storageKey, card.sha256, card)
    sourceContent = validateSkillPackage(bytes).skillMd
  } else if (resolved.skill.versionId) {
    const content = await client.skillVersion.findFirst({
      where: { id: resolved.skill.versionId },
      select: { packageData: true, sourceContent: true },
    })
    if (content?.packageData) {
      if (resolved.packageSha256
        && createHash('sha256').update(content.packageData).digest('hex') !== resolved.packageSha256) {
        throw new KeyError(409, 'DECLARATION_MISMATCH')
      }
      sourceContent = validateSkillPackage(content.packageData).skillMd
    } else {
      sourceContent = content?.sourceContent ?? null
    }
  }
  try {
    if (!sourceContent || !parseEnvDeclarations(sourceContent).some(item => item.key === envName)) {
      throw new KeyError(409, 'DECLARATION_MISMATCH')
    }
  } catch (error: unknown) {
    if (error instanceof EnvDeclarationError) throw new KeyError(409, 'DECLARATION_MISMATCH')
    throw error
  }
  return { identity: resolved.identity, envName }
}

/** Recheck access and immutable content identity; never fetch or parse under locks. */
export async function verifySkillContext(
  tx: Prisma.TransactionClient,
  userId: string,
  context: SkillContext,
  envName?: string,
  prepared?: PreparedKeyDeclaration
): Promise<VerifiedSkill> {
  if (context.localSkill) {
    return { skillKind: 'localSkill', skillId: null, versionId: null, sourceTeamId: null }
  }
  const resolved = await resolveSkillContext(tx, userId, context)
  if (envName && (!prepared || prepared.envName !== envName || prepared.identity !== resolved.identity)) {
    throw new KeyError(409, 'DECLARATION_MISMATCH')
  }
  return resolved.skill
}

function recipients(key: KeyMetadata): string[] {
  return [...new Set([key.ownerId, ...key.grants.flatMap(grant => grant.userId ? [grant.userId] : grant.team && !grant.team.dissolvedAt ? grant.team.members.map(member => member.userId) : [])])]
}

export async function persistKeyNotice(tx: Prisma.TransactionClient, key: Pick<Key, 'id' | 'envName' | 'note'>, recipientId: string, reason: string, eventId: string): Promise<void> {
  const dedupeKey = `${key.id}:${recipientId}:${reason}:${eventId}`
  // The durable notice is the outbox and sync fallback. The existing notification
  // channel reads committed rows; duplicate retries cannot create another notice.
  await tx.keyAccessNotice.createMany({ data: [{ keyId: key.id, recipientId, envName: key.envName, note: key.note, reason, dedupeKey }], skipDuplicates: true })
}

/** Post-commit best effort delivery. A failed channel never rolls back revocation. */
type NoticeClient = Pick<PrismaClient, 'keyAccessNotice' | 'notification'>
const noticeDeliveries = new WeakMap<NoticeClient, Promise<void>>()
export function deliverKeyNotices(client: NoticeClient): Promise<void> {
  const pending = noticeDeliveries.get(client)
  if (pending) return pending
  const delivery = (async (): Promise<void> => {
    try {
      const notices = await client.keyAccessNotice.findMany({ where: { notifiedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100 })
      if (!notices.length) return
      await client.notification.createMany({ data: notices.map(notice => ({ id: notice.id, userId: notice.recipientId, type: 'key_access_changed', read: Boolean(notice.ackAt), payload: { keyId: notice.keyId, envName: notice.envName, note: notice.note, reason: notice.reason } })), skipDuplicates: true })
      await client.keyAccessNotice.updateMany({ where: { id: { in: notices.map(notice => notice.id) }, notifiedAt: null }, data: { notifiedAt: new Date() } })
    } catch { /* The durable outbox retries on the next request; sync also reads it directly. */ }
  })().finally(() => { noticeDeliveries.delete(client) })
  noticeDeliveries.set(client, delivery)
  return delivery
}

export async function notifyLostKeyAccess(tx: Prisma.TransactionClient, before: KeyMetadata, reason: string, eventId: string, leaving?: { teamId: string; userId: string }): Promise<void> {
  const after = await tx.key.findUniqueOrThrow({ where: { id: before.id }, select: keyMetadataSelect })
  for (const recipient of recipients(before)) {
    if (reason === 'KEY_DELETED' && recipient === before.ownerId) continue
    if (!keySources(after, recipient, leaving?.userId === recipient ? leaving.teamId : undefined).length) await persistKeyNotice(tx, before, recipient, reason, eventId)
  }
}

/** Caller holds Team; membership removal and this helper share that transaction. */
export async function revokeUnifiedTeamAccess(tx: Prisma.TransactionClient, teamId: string, eventId: string, departingUserId?: string): Promise<void> {
  const keys = await tx.key.findMany({ where: { status: 'active', grants: { some: { teamId } } }, select: { id: true }, orderBy: { id: 'asc' } })
  for (const key of keys) await lockKeyMutation(tx, key.id)
  for (const { id } of keys) {
    const before = await tx.key.findUniqueOrThrow({ where: { id }, select: keyMetadataSelect })
    // Membership was just removed, but the departing recipient had this path
    // before the event. Include it in the notification's prior audience.
    if (departingUserId) for (const grant of before.grants) {
      if (grant.team?.id === teamId && !grant.team.members.some(member => member.userId === departingUserId)) grant.team.members.push({ userId: departingUserId })
    }
    const remove = !departingUserId || before.ownerId === departingUserId
    if (remove) await tx.keyGrant.deleteMany({ where: { keyId: id, teamId } })
    await notifyLostKeyAccess(tx, before, departingUserId ? 'TEAM_MEMBER_LEFT' : 'TEAM_DISSOLVED', eventId, departingUserId ? { teamId, userId: departingUserId } : undefined)
    if (remove && departingUserId) await persistKeyNotice(tx, before, departingUserId, 'OWNER_TEAM_SHARE_REMOVED', eventId)
  }
}

export async function keyAudit(tx: Prisma.TransactionClient, request: FastifyRequest, keyIds: string | string[], action: string): Promise<void> {
  await tx.credentialAuditEvent.create({ data: {
    id: randomUUID(), requestId: String(request.id), actorId: request.user.id,
    action, outcome: 'success', bindingIds: typeof keyIds === 'string' ? [keyIds] : keyIds,
    metadata: {},
  } })
}

export async function checkKeyRate(tx: Prisma.TransactionClient, userId: string, kind: 'write' | 'fetch'): Promise<void> {
  const actions = kind === 'write' ? ['key_create', 'key_update', 'team_credential_write'] : ['key_values', 'runtime_env_resolve']
  const count = await tx.credentialAuditEvent.count({ where: { actorId: userId, action: { in: actions }, outcome: 'success', createdAt: { gte: new Date(Date.now() - (kind === 'write' ? 3600000 : 60000)) } } })
  if (count >= (kind === 'write' ? config.CREDENTIAL_WRITES_PER_HOUR : config.RUNTIME_ENV_FETCHES_PER_MINUTE)) throw new KeyError(429, 'KEY_RATE_LIMITED')
}

/** One run may authorize up to 100 declared keys; rate-limit runs, not keys. */
export async function checkKeyRunRate(tx: Prisma.TransactionClient, actorId: string, runId: string): Promise<void> {
  const existing = await tx.keyUsageEvent.findFirst({ where: { actorId, runId }, select: { id: true } })
  if (existing) return
  const runs = await tx.keyUsageEvent.groupBy({ by: ['runId'], where: { actorId, skillKind: { not: 'legacy' }, createdAt: { gte: new Date(Date.now() - 60000) } }, orderBy: { runId: 'asc' }, take: config.RUNTIME_ENV_FETCHES_PER_MINUTE })
  if (runs.length >= config.RUNTIME_ENV_FETCHES_PER_MINUTE) throw new KeyError(429, 'KEY_RATE_LIMITED')
}
