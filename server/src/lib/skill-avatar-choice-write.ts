import { randomUUID } from 'node:crypto'
import { Prisma, type SkillAvatar, type SkillAvatarChoice } from '@prisma/client'
import { db } from '../db.js'
import { lockSkillMutation, lockUserMutation } from './mutation-lock.js'
import { publicImageUrl, uploadMedia } from './media.js'
import {
  assertAvatarCanonicalIdentity, AvatarError, cancelQueuedChoiceAvatar, choiceAvatarTask, CUSTOM_AVATAR_EXTENSIONS,
  prepareChoiceAvatarDefault, prepareCustomAvatar, resolveAvatarKey, type CustomAvatarImage,
} from './skill-avatars.js'
import { avatarChoiceDisplay, avatarTaskDisplaySelect, readAvatarChoice, variantsMode, type ChoiceTarget } from './avatar-selection.js'
import { resolveSkillOperationTarget, type SkillOperationTarget } from './skill-operation-target.js'
import { claimOperation, completeOperation, operationDigest, type OperationResultRef } from './operation-receipts.js'
import { rememberAvatar, reusableCustomAvatar, usableAvatarHistoryImage } from './avatar-history.js'

type Tx = Prisma.TransactionClient
type TargetKey = { kind: 'author' | 'entry'; id: string }
type Intent = { clientOperationId: string; expectedRevision: number; target: SkillOperationTarget }
  & ({ image?: CustomAvatarImage; historyId?: never } | { image?: never; historyId: string })
type Display = ReturnType<typeof avatarChoiceDisplay>
type ChoiceState = { task: SkillAvatar | null; displayTask: Prisma.SkillAvatarGetPayload<{ select: typeof avatarTaskDisplaySelect }> | null;
  selection: SkillAvatarChoice | null; display: Display }

async function liveTarget(tx: Tx, ownerId: string, key: TargetKey): Promise<SkillOperationTarget> {
  if (key.kind === 'author') return { kind: 'author', skillId: key.id }
  const entry = await tx.libraryEntry.findFirst({ where: { id: key.id, userId: ownerId },
    select: { authorSkillId: true, revision: true } })
  if (!entry) throw new AvatarError(404, 'Skill 不存在', 'ENTRY_NOT_FOUND')
  return { kind: 'entry', entryId: key.id, expectedAuthorSkillId: entry.authorSkillId, expectedRevision: entry.revision }
}

async function resolveChoiceTarget(tx: Tx, ownerId: string, target: SkillOperationTarget): Promise<ChoiceTarget> {
  const resolved = await resolveSkillOperationTarget(tx, ownerId, target)
  if (resolved.kind === 'author') return { skillId: resolved.skillId }
  return resolved.skillId ? { skillId: resolved.skillId } : { entryId: resolved.entryId }
}

async function readState(tx: Tx, ownerId: string, target: ChoiceTarget, choice?: SkillAvatarChoice | null): Promise<ChoiceState> {
  const task = await choiceAvatarTask(tx, ownerId, target)
  const displayTask = task && await tx.skillAvatar.findUnique({ where: { id: task.id }, select: avatarTaskDisplaySelect })
  const selection = choice === undefined ? await readAvatarChoice(tx, ownerId, target) : choice
  return { task, displayTask, selection, display: avatarChoiceDisplay(displayTask, selection) }
}

async function readDisplay(tx: Tx, ownerId: string, target: ChoiceTarget, choice?: SkillAvatarChoice | null): Promise<Display> {
  return (await readState(tx, ownerId, target, choice)).display
}

export async function readSkillAvatarChoice(ownerId: string, key: TargetKey,
  expectedBinding?: string | null): Promise<Display> {
  return db.$transaction(async tx => {
    const target = await liveTarget(tx, ownerId, key)
    if (expectedBinding !== undefined && target.kind === 'entry' && target.expectedAuthorSkillId !== expectedBinding) {
      throw new AvatarError(409, 'Skill 绑定已变化', 'ENTRY_CHANGED')
    }
    return readDisplay(tx, ownerId, await resolveChoiceTarget(tx, ownerId, target))
  }, { isolationLevel: 'RepeatableRead' })
}

type HistoryResponse = { selectionRevision: number; items: Array<{ id: string; url: string | null; current: boolean }> }

export async function readSkillAvatarHistory(ownerId: string, key: TargetKey): Promise<HistoryResponse> {
  return db.$transaction(async tx => {
    const target = await resolveChoiceTarget(tx, ownerId, await liveTarget(tx, ownerId, key))
    const { avatarUrl, selectionRevision } = await readDisplay(tx, ownerId, target)
    const scope = target.skillId ? Prisma.sql`h."skillId" = ${target.skillId}` : Prisma.sql`h."entryId" = ${target.entryId}`
    const items = await tx.$queryRaw<HistoryResponse['items']>`
      SELECT h.id, h.url, h.url IS NOT DISTINCT FROM ${avatarUrl}::text AS current
      FROM skill_avatar_history h
      WHERE h."ownerId" = ${ownerId} AND ${scope}
        AND NOT EXISTS (SELECT 1 FROM media_assets m WHERE (m."assetId" = h."assetId" OR m.url = h.url)
          AND (m.status <> 'ready' OR m.visibility <> 'public'))
      ORDER BY current DESC, h."usedAt" DESC, h.id
    `
    return { selectionRevision, items: items.length > 1 && items[0].current ? items : [] }
  }, { isolationLevel: 'RepeatableRead' })
}

async function rememberDisplay(tx: Tx, ownerId: string, target: ChoiceTarget,
  state: ChoiceState): Promise<void> {
  const { task, displayTask, selection, display } = state
  const { avatarUrl: url, avatarSource: source } = display
  // R15 can still display its current legacy custom URL. Historical use
  // additionally requires agreement from both of the old read models.
  if (source === 'custom' && !selection && (task?.source !== 'custom'
    || displayTask?.selection?.source !== 'custom' || task.customUrl !== displayTask.selection.customUrl)) return
  const variant = source === 'generated' && url && task && !selection?.historyOverride
    ? await tx.avatarVariant.findFirst({ where: { ownerId, logicalSkillId: task.id, url }, select: { assetId: true } })
    : null
  const assetId = selection?.customUrl ? selection.customAssetId
    : source === 'custom' ? task?.customAssetId ?? null
      : variant?.assetId ?? (url && task?.url === url ? task.assetId : null)
  await rememberAvatar(tx, ownerId, target, { url, source, assetId })
}

/** A ready automatic display may become historical later. Never admit the
 * output of a superseded job, a device-only task, or an image behind a choice. */
export async function rememberReadyTaskAvatar(tx: Tx, task: { ownerId: string; skillId: string | null; localSkillId: string | null }): Promise<void> {
  const key = task.skillId ? { kind: 'author' as const, id: task.skillId }
    : task.localSkillId ? { kind: 'entry' as const, id: task.localSkillId } : null
  if (!key) return
  let target: ChoiceTarget
  try {
    target = await resolveChoiceTarget(tx, task.ownerId, await liveTarget(tx, task.ownerId, key))
  } catch (error: unknown) {
    if (error instanceof Error && 'statusCode' in error && [403, 404, 409].includes(Number(error.statusCode))) return
    throw error
  }
  if (key.kind === 'entry' && target.skillId) return
  const state = await readState(tx, task.ownerId, target)
  if (state.display.avatarSource === 'generated' && state.display.avatarUrl && !state.selection?.historyOverride) {
    await rememberDisplay(tx, task.ownerId, target, state)
  }
}

type UploadedImage = { customUrl: string; customAssetId: string | null; customUpdatedAt: Date | null }

async function uploadChoiceImage(ownerId: string, operationId: string, image: CustomAvatarImage,
  prepared: ReturnType<typeof prepareCustomAvatar>): Promise<UploadedImage> {
  const ownerRef = `skill-avatar-operation:${ownerId}:${operationId}`
  const asset = await uploadMedia(prepared.bytes, image.mimeType, `${operationId}.${CUSTOM_AVATAR_EXTENSIONS[image.mimeType]}`,
    { purpose: 'avatar', visibility: 'public', ownerRef, userId: ownerId, stageAvatarChoice: true })
  if (!asset.url) throw new AvatarError(503, '头像服务暂时不可用，请稍后重试', 'AVATAR_UPLOAD_UNAVAILABLE')
  return { customUrl: publicImageUrl(asset.url), customAssetId: asset.assetId, customUpdatedAt: new Date() }
}

async function saveChoice(tx: Tx, ownerId: string, target: ChoiceTarget, current: SkillAvatarChoice | null,
  image: UploadedImage | null, restoreJobId: string | null, defaultUrl: string | null,
  historyOverride = false): Promise<SkillAvatarChoice> {
  const fields = { customUrl: image?.customUrl ?? null, customAssetId: image?.customAssetId ?? null,
    customUpdatedAt: image?.customUpdatedAt ?? null, restoreJobId, historyOverride }
  const saved = current
    ? await tx.skillAvatarChoice.update({ where: { id: current.id }, data: { ...fields, revision: { increment: 1 } } })
    : await tx.skillAvatarChoice.create({ data: { ...fields, ...target, ownerId, revision: 1 } })
  if (target.skillId) await tx.skill.update({ where: { id: target.skillId },
    data: { avatarUrl: saved.customUrl ?? defaultUrl, avatarStatus: saved.customUrl || defaultUrl ? 'ready' : 'none' } })
  return saved
}

async function applyChoice(tx: Tx, ownerId: string, target: ChoiceTarget, current: SkillAvatarChoice | null,
  image: UploadedImage | null): Promise<{ revision: number; outcome: 'applied' | 'unchanged' }> {
  const task = await choiceAvatarTask(tx, ownerId, target)
  if (image) {
    const saved = await saveChoice(tx, ownerId, target, current, image, null, null)
    if (task) await cancelQueuedChoiceAvatar(tx, task)
    return { revision: saved.revision, outcome: 'applied' }
  }
  const display = await readDisplay(tx, ownerId, target, current)
  if (display.avatarSource !== 'custom' && !current?.historyOverride) return { revision: display.selectionRevision, outcome: 'unchanged' }
  const defaultDisplay = avatarChoiceDisplay(task && await tx.skillAvatar.findUnique({
    where: { id: task.id }, select: avatarTaskDisplaySelect,
  }), { customUrl: null, revision: display.selectionRevision, restoreJobId: null, historyOverride: false })
  const defaultUrl = defaultDisplay.avatarUrl
  if (current?.historyOverride && !current.customUrl && !defaultUrl) {
    // The explicit reset endpoint still opts back into automatic selection.
    await prepareChoiceAvatarDefault(tx, ownerId, target, task)
    const saved = await saveChoice(tx, ownerId, target, current, null, null, null)
    return { revision: saved.revision, outcome: 'applied' }
  }
  if (current?.restoreJobId && !defaultUrl) {
    const job = await tx.avatarGenerationJob.findUnique({ where: { id: current.restoreJobId }, select: { status: true } })
    if (job && !['failed', 'cancelled', 'superseded', 'ready'].includes(job.status)) {
      return { revision: current.revision, outcome: 'unchanged' }
    }
  }
  if (defaultUrl && task && variantsMode()) {
    const variant = await tx.avatarVariant.findFirst({ where: { ownerId, logicalSkillId: task.id, url: defaultUrl },
      orderBy: [{ createdAt: 'desc' }, { generationRevision: 'desc' }], select: { id: true } })
    if (variant) await tx.avatarSelection.updateMany({
      where: { ownerId, logicalSkillId: task.id, variantId: null }, data: { variantId: variant.id },
    })
  }
  const jobId = defaultUrl ? null : await prepareChoiceAvatarDefault(tx, ownerId, target, task)
  const saved = await saveChoice(tx, ownerId, target, current, jobId ? {
    customUrl: display.avatarUrl!, customAssetId: current?.customAssetId ?? task?.customAssetId ?? null,
    customUpdatedAt: current?.customUpdatedAt ?? task?.customUpdatedAt ?? null,
  } : null, jobId, defaultUrl, Boolean(jobId && current?.historyOverride))
  return { revision: saved.revision, outcome: 'applied' }
}

type WriteResult = ({ status: 'completed'; resultRef: OperationResultRef; current: Display }
  | { status: 'pending'; leaseUntil: string } | { status: 'expired' }) & { clientOperationId: string }

export async function writeSkillAvatarChoice(ownerId: string, intent: Intent, takeAttempt: () => void,
  verifyLegacyTarget?: (tx: Tx) => Promise<boolean>): Promise<WriteResult> {
  const { clientOperationId, image, historyId, target } = intent
  const key: TargetKey = target.kind === 'author' ? { kind: 'author', id: target.skillId } : { kind: 'entry', id: target.entryId }
  const expectedBinding = historyId && target.kind === 'entry' ? target.expectedAuthorSkillId : undefined
  // Authenticate current access before claiming or replaying the historical operation.
  if (historyId) await readSkillAvatarChoice(ownerId, key, expectedBinding)
  else await resolveChoiceTarget(db, ownerId, await liveTarget(db, ownerId, key))
  const prepared = image ? prepareCustomAvatar(image) : null
  const kind = historyId ? 'avatar.history' : image ? 'avatar.upload' : 'avatar.reset'
  const digest = historyId
    ? operationDigest('skills.avatar-history.v1', { target, expectedRevision: intent.expectedRevision, historyId })
    : operationDigest('skills.avatar-selection.v1', {
      target, expectedRevision: intent.expectedRevision, imageSha256: prepared?.sha256 ?? null, mimeType: image?.mimeType ?? null,
    })
  const claim = await claimOperation({ ownerId, kind, clientOperationId, digest })
  if (claim.status === 'pending') return { clientOperationId, status: 'pending', leaseUntil: claim.receipt.leaseUntil }
  if (claim.status === 'expired') return { clientOperationId, status: 'expired' }
  if (claim.status === 'completed') return { clientOperationId, status: 'completed', resultRef: claim.receipt.resultRef,
    current: await readSkillAvatarChoice(ownerId, key, expectedBinding) }
  const planned = await resolveChoiceTarget(db, ownerId, target)
  const prior = await readAvatarChoice(db, ownerId, planned)
  let uploaded: UploadedImage | null = null
  // A stale operation is receipted without spending upload or generation capacity.
  const stale = (prior?.revision ?? 0) !== intent.expectedRevision
  const reusable = !stale && image && prepared
    ? await reusableCustomAvatar(db, ownerId, planned, prepared.bytes, prepared.sha256, image.mimeType) : null
  if (!stale && !historyId) {
    takeAttempt()
    if (image && prepared && !reusable) uploaded = await uploadChoiceImage(ownerId, clientOperationId, image, prepared)
  }
  const receipt = await db.$transaction(async tx => {
    await lockUserMutation(tx, ownerId)
    if (planned.skillId) await lockSkillMutation(tx, planned.skillId)
    return completeOperation(tx, claim.lease, async transaction => {
      const confirmed = await resolveChoiceTarget(transaction, ownerId, target)
      const current = await readAvatarChoice(transaction, ownerId, confirmed)
      const revision = current?.revision ?? 0
      if (stale || revision !== intent.expectedRevision || (verifyLegacyTarget && !await verifyLegacyTarget(transaction))) {
        return { targetId: key.id, outcome: 'conflict', revision }
      }
      const before = await readState(transaction, ownerId, confirmed, current)
      if (historyId || reusable) {
        const item = await transaction.skillAvatarHistory.findFirst({
          where: { ownerId, ...confirmed, id: historyId ?? reusable?.id },
        })
        if (!item || !await usableAvatarHistoryImage(transaction, item)) {
          return { targetId: key.id, outcome: 'conflict', revision,
            rejection: { status: 404, code: 'AVATAR_HISTORY_NOT_FOUND' } }
        }
        if (reusable && !item.imageSha256 && prepared) {
          await transaction.skillAvatarHistory.update({ where: { id: item.id }, data: { imageSha256: prepared.sha256 } })
        }
        if (item.url === before.display.avatarUrl && !before.display.restorePending) {
          return { targetId: key.id, outcome: 'unchanged', revision }
        }
        await rememberDisplay(transaction, ownerId, confirmed, before)
        const saved = await saveChoice(transaction, ownerId, confirmed, current, item.url ? {
          customUrl: item.url, customAssetId: item.assetId, customUpdatedAt: new Date(),
        } : null, null, null, item.source === 'generated')
        if (before.task) await cancelQueuedChoiceAvatar(transaction, before.task)
        await transaction.skillAvatarHistory.update({ where: { id: item.id }, data: { usedAt: new Date() } })
        return { targetId: key.id, outcome: 'applied', revision: saved.revision }
      }
      if (uploaded) {
        const promoted = await transaction.mediaAsset.updateMany({
          where: { assetId: uploaded.customAssetId, url: uploaded.customUrl, uploadedById: ownerId,
            ownerRef: `skill-avatar-operation:${ownerId}:${clientOperationId}`, status: 'staged' },
          data: { status: 'ready' },
        })
        if (promoted.count !== 1) throw new AvatarError(503, '头像图片尚未就绪', 'AVATAR_UPLOAD_UNAVAILABLE')
      }
      const result = await applyChoice(transaction, ownerId, confirmed, current, uploaded)
      if (result.outcome === 'applied') {
        await rememberDisplay(transaction, ownerId, confirmed, before)
        if (uploaded && prepared) await rememberAvatar(transaction, ownerId, confirmed,
          { url: uploaded.customUrl, assetId: uploaded.customAssetId, source: 'custom', imageSha256: prepared.sha256 })
        else await rememberDisplay(transaction, ownerId, confirmed, await readState(transaction, ownerId, confirmed))
      }
      return { targetId: key.id, ...result }
    })
  })
  return { clientOperationId, status: 'completed', resultRef: receipt.resultRef, current: await readSkillAvatarChoice(ownerId, key, expectedBinding) }
}

type LegacyKey = { localSkillId?: string; skillId?: string }

async function legacyTarget(tx: Tx, ownerId: string, key: LegacyKey): Promise<SkillOperationTarget | null> {
  if (key.localSkillId) {
    const entry = await tx.libraryEntry.findUnique({ where: { id: key.localSkillId }, select: { userId: true, revision: true, authorSkillId: true } })
    if (entry) {
      if (entry.userId !== ownerId) throw new AvatarError(404, 'Skill 不存在', 'ENTRY_NOT_FOUND')
      if (key.skillId && entry.authorSkillId !== key.skillId) throw new AvatarError(409, 'Skill 绑定已变化', 'ENTRY_CHANGED')
      return { kind: 'entry', entryId: key.localSkillId, expectedRevision: entry.revision, expectedAuthorSkillId: entry.authorSkillId }
    }
    // An already-bound legacy alias may write through to its owned author
    // asset. An unbound alias remains in the existing device-only workflow.
    const task = await resolveAvatarKey(tx, ownerId, key.localSkillId)
    if (!task && key.skillId) return { kind: 'author', skillId: key.skillId }
    if (key.skillId && key.skillId !== task?.skillId) throw new AvatarError(409, 'Skill 绑定已变化', 'ENTRY_CHANGED')
    if (task) await assertAvatarCanonicalIdentity(tx, task, task.skillId ?? undefined)
    return task?.skillId ? { kind: 'author', skillId: task.skillId } : null
  }
  return key.skillId ? { kind: 'author', skillId: key.skillId } : null
}

export async function readLegacyAvatarChoice(ownerId: string, key: LegacyKey): Promise<(Display & { skillId: string | null }) | null> {
  return db.$transaction(async tx => {
    const target = await legacyTarget(tx, ownerId, key)
    if (!target) return null
    const resolved = await resolveChoiceTarget(tx, ownerId, target)
    const choice = await readAvatarChoice(tx, ownerId, resolved)
    return choice ? { ...await readDisplay(tx, ownerId, resolved, choice), skillId: resolved.skillId ?? null } : null
  }, { isolationLevel: 'RepeatableRead' })
}

/** Old clients use the same authority and CAS, capturing their baseline
 * when the request arrives. Only device-only keys use the old task writer. */
export async function writeLegacyAvatarChoice(ownerId: string, key: LegacyKey, image?: CustomAvatarImage): Promise<(Display & { skillId: string | null }) | null> {
  const target = await legacyTarget(db, ownerId, key)
  if (!target) return null
  const planned = await resolveChoiceTarget(db, ownerId, target)
  const prior = await readAvatarChoice(db, ownerId, planned)
  if (!image && !prior && !await choiceAvatarTask(db, ownerId, planned)) return null
  const result = await writeSkillAvatarChoice(ownerId, {
    clientOperationId: randomUUID(), expectedRevision: prior?.revision ?? 0, target, image,
  }, () => {}, async tx => {
    try { return JSON.stringify(await legacyTarget(tx, ownerId, key)) === JSON.stringify(target) }
    catch (error: unknown) {
      if (error instanceof AvatarError && error.statusCode === 409) return false
      throw error
    }
  })
  if (result.status !== 'completed' || result.resultRef.outcome === 'conflict') {
    throw new AvatarError(409, '头像已变化，请刷新', 'AVATAR_SELECTION_CONFLICT')
  }
  return { ...result.current, skillId: planned.skillId ?? null }
}
