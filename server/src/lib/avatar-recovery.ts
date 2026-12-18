import { Prisma, type SkillAvatar, type AvatarGenerationJob } from '@prisma/client'
import { db } from '../db.js'
import { config } from '../config.js'
import { avatarGenerationEnabled } from './avatar-generation.js'
import { readTaskAvatarChoice, variantsMode } from './avatar-selection.js'
import { createAvatarJob, mirrorAvatarJob } from './avatar-jobs.js'
import { mirrorSkillAvatar } from './avatar-model.js'
import { AvatarError, avatarQuotaToday, ensureEnrichmentAvatar, retryTarget, reserveAvatarGeneration } from './skill-avatars.js'
import { lockUserMutation } from './mutation-lock.js'
import { falAvailable } from './fal.js'
import { aiStatus } from './ai-settings.js'
import { reconcileAvatar } from './avatar-reconciliation.js'
import { avatarDependencyEpoch, avatarDependencyReason, avatarLocalIdentityActive, avatarWorkerHeartbeat, recordAvatarHeartbeat, AVATAR_MAX_PAID_RECOVERIES,
  AVATAR_MAX_RECONCILIATIONS, AVATAR_RECOVERY_COOLDOWN_MS } from './avatar-recovery-state.js'

const BATCH = 10
const ACTIVE = ['queued', 'drafting', 'prompting', 'submitting', 'awaiting', 'transferring']
type RecoveryTask = SkillAvatar | AvatarGenerationJob

function recoveryReason(task: RecoveryTask): string | null {
  if (task.recoveryReason) return task.recoveryReason
  const code = task.errorCode ?? ''
  const dependency = avatarDependencyReason(code, task.imageData || task.imageUrl || task.assetId ? 'transferring'
    : task.requestId ? 'awaiting' : 'prompting')
  if (dependency) return dependency
  return /^(prompt|fal_poll|transfer)_(timeout|network|failed)$/.test(code) || code === 'fal_image_unavailable'
    ? 'transient_failure' : null
}

/** Independent of profile analysis. Least recently checked first, including disabled instances. */
export async function scanAvatarCoverage(now = new Date()): Promise<void> {
  const skills = await db.skill.findMany({ where: { deletedAt: null, avatarUrl: null, OR: [
    { enrichment: null }, { enrichment: { avatarCheckedAt: null } },
    { enrichment: { avatarCheckedAt: { lte: new Date(now.getTime() - 5 * 60_000) } } },
  ] }, orderBy: [{ enrichment: { avatarCheckedAt: { sort: 'asc', nulls: 'first' } } }, { id: 'asc' }], take: BATCH,
  select: { id: true, authorId: true, analysisStatus: true } })
  for (const skill of skills) {
    let reason: string | null = avatarGenerationEnabled() ? null : 'generation_disabled'
    try { await ensureEnrichmentAvatar(skill.authorId, skill.id) }
    catch (error: unknown) {
      // One malformed historical identity cannot pin the head of the coverage rotation.
      reason = error instanceof AvatarError ? error.code ?? 'registration_deferred' : 'coverage_check_failed'
    }
    // Never touch the analysis lease, attempts, phase or its manual-edit CAS.
    await db.skillEnrichment.upsert({ where: { skillId: skill.id }, create: { skillId: skill.id,
      phase: skill.analysisStatus === 'unanalysed' ? 'analysis' : 'done', avatarCheckedAt: now, avatarRecoveryReason: reason },
    update: { avatarCheckedAt: now, avatarRecoveryReason: reason } })
  }
}

/** All automatic transitions recheck the current identity, display authority and lease under the owner lock. */
async function recoverTask(snapshot: RecoveryTask, epoch: string, now: Date): Promise<boolean> {
  return db.$transaction(async tx => {
    await lockUserMutation(tx, snapshot.ownerId)
    const job = variantsMode() ? await tx.avatarGenerationJob.findUnique({ where: { id: snapshot.id } }) : null
    const anchorId = job?.logicalSkillId ?? snapshot.id
    // Legacy manual retry also serializes on this row, even without the owner advisory lock.
    await tx.$queryRaw`SELECT id FROM skill_avatars WHERE id = ${anchorId} FOR UPDATE`
    const anchor = await tx.skillAvatar.findUnique({ where: { id: anchorId },
      include: { skill: true, selection: true } })
    if (!anchor || anchor.source === 'custom' || anchor.selection?.source === 'custom'
      || (anchor.skillId && (!anchor.skill || anchor.skill.deletedAt))) return false
    if (!await avatarLocalIdentityActive(tx, anchor)) return false
    const task = job ?? anchor
    if (variantsMode() && (!job || anchor.currentJobId !== job.id || anchor.selection?.currentJobId !== job.id
      || anchor.selection.revision !== job.selectionRevision)) return false
    if (['cancelled', 'superseded', 'ready'].includes(task.status) || (task.leaseUntil && task.leaseUntil > now)) return false
    const configurationChanged = task.dependencyEpoch !== epoch && task.recoveryReason !== null
      && /:(credentials|balance|unconfigured)$/.test(task.recoveryReason)
    if (!configurationChanged && (task.recoveryAfter ?? task.nextAttemptAt) > now) return false
    if (task.status === 'needs_review') return false // Provider history is queried outside transactions below.
    const update = async (data: Prisma.SkillAvatarUpdateManyMutationInput): Promise<void> => {
      if (job) {
        await tx.avatarGenerationJob.update({ where: { id: job.id }, data })
        await mirrorAvatarJob(tx, anchor.id)
      } else {
        await tx.skillAvatar.update({ where: { id: anchor.id }, data })
        await mirrorSkillAvatar(tx, anchor.id)
      }
    }
    if (ACTIVE.includes(task.status)) {
      if (!configurationChanged) return false
      await update({ dependencyEpoch: epoch, recoveryAfter: null, nextAttemptAt: now })
      return true
    }
    if (task.status !== 'failed') return false
    // Recover only classified operational failures, never invalid input/results or deleted identities.
    const reason = recoveryReason(task)
    if (reason !== 'transient_failure' && (!reason || !/^(text_ai|fal|media):/.test(reason))) return false
    const target = retryTarget({ ...task, leaseToken: null })
    if (!target) return false
    if (target === 'queued') {
      if (!avatarGenerationEnabled() || task.submittedAt || task.requestId || anchor.recoveryCount >= AVATAR_MAX_PAID_RECOVERIES) return false
      const choice = await readTaskAvatarChoice(tx, anchor)
      if (choice?.customUrl || choice?.historyOverride) return false
      if (await tx.avatarGenerationJob.count({ where: { ownerId: anchor.ownerId, logicalSkillId: anchor.id,
        id: { not: anchor.currentJobId ?? '' }, status: { in: [...ACTIVE, 'needs_review'] } } })) return false
      await tx.skillAvatar.update({ where: { id: anchor.id }, data: { recoveryCount: { increment: 1 } } })
      if (job) await createAvatarJob(tx, { ...anchor, recoveryCount: anchor.recoveryCount + 1 }, 'retry')
      else {
        await tx.skillAvatar.update({ where: { id: anchor.id }, data: { status: 'queued', attempts: 0,
          errorCode: null, leaseToken: null, leaseUntil: null, nextAttemptAt: now, recoveryReason: null,
          recoveryAfter: null, dependencyEpoch: epoch, lastProgressAt: now } })
        await reserveAvatarGeneration(tx, anchor.id, 'retry')
      }
    } else {
      // Evidence-based, free continuation. No generation-attempt entry or quota check.
      await update({ status: target, attempts: 0, errorCode: null, leaseToken: null, leaseUntil: null,
        nextAttemptAt: now, recoveryAfter: null, recoveryReason: null, dependencyEpoch: epoch })
    }
    if (!job && anchor.skillId) await tx.skill.updateMany({ where: { id: anchor.skillId, authorId: anchor.ownerId,
      deletedAt: null }, data: { avatarStatus: 'pending' } })
    return true
  })
}

async function reconcileUnknown(snapshot: RecoveryTask, now: Date): Promise<void> {
  const reserved = await db.$transaction(async tx => {
    await lockUserMutation(tx, snapshot.ownerId)
    const job = variantsMode() ? await tx.avatarGenerationJob.findUnique({ where: { id: snapshot.id } }) : null
    const anchor = await tx.skillAvatar.findUnique({ where: { id: job?.logicalSkillId ?? snapshot.id }, include: { selection: true, skill: true } })
    if (!anchor || anchor.source === 'custom' || anchor.selection?.source === 'custom'
      || (anchor.skillId && (!anchor.skill || anchor.skill.deletedAt))) return false
    if (!await avatarLocalIdentityActive(tx, anchor)) return false
    if (variantsMode() && (!job || anchor.currentJobId !== job.id || anchor.selection?.currentJobId !== job.id
      || anchor.selection.revision !== job.selectionRevision)) return false
    const task = job ?? anchor
    if (task.status !== 'needs_review' || task.requestId || !task.submittedAt || !task.prompt
      || task.reconciliationCount >= AVATAR_MAX_RECONCILIATIONS || (task.leaseUntil && task.leaseUntil > now)
      || (task.recoveryAfter ?? task.nextAttemptAt) > now) return false
    const data = { leaseToken: null, leaseUntil: null, reconciliationCount: { increment: 1 }, recoveryAfter: new Date(now.getTime() + AVATAR_RECOVERY_COOLDOWN_MS),
      recoveryReason: task.reconciliationCount + 1 >= AVATAR_MAX_RECONCILIATIONS ? 'manual_reconciliation_required' : 'submission_unknown' }
    if (job) {
      await tx.avatarGenerationJob.update({ where: { id: job.id }, data })
      await mirrorAvatarJob(tx, anchor.id)
    } else {
      await tx.skillAvatar.update({ where: { id: anchor.id }, data })
      await mirrorSkillAvatar(tx, anchor.id)
    }
    return true
  })
  if (reserved) {
    // Missing history permissions, partial pages and ambiguous evidence all retain quarantine.
    try { await reconcileAvatar(snapshot.id, true) } catch { /* The durable count/cooldown is already reserved. */ }
  } else await deferRecovery(snapshot, now)
}

export async function sweepAvatarRecovery(now = new Date()): Promise<void> {
  const epoch = avatarDependencyEpoch()
  await parkMissingDependencies(epoch, now)
  const due = { OR: [
    { status: 'needs_review', requestId: null, prompt: { not: null }, submittedAt: { not: null }, reconciliationCount: { lt: AVATAR_MAX_RECONCILIATIONS },
      OR: [{ recoveryAfter: { lte: now } }, { recoveryAfter: null, nextAttemptAt: { lte: now } }] },
    { status: 'failed', OR: [{ recoveryAfter: { lte: now } }, { recoveryAfter: null, nextAttemptAt: { lte: now } }] },
    { status: { in: [...ACTIVE, 'failed'] }, dependencyEpoch: { not: epoch }, recoveryReason: { in: [
      'text_ai:credentials', 'text_ai:balance', 'text_ai:unconfigured', 'fal:credentials', 'fal:balance', 'fal:unconfigured',
      'media:credentials', 'media:balance', 'media:unconfigured',
    ] } },
  ], AND: [{ OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }] }
  const tasks = variantsMode()
    ? await db.avatarGenerationJob.findMany({ where: { ...due, currentFor: { is: { source: 'generated',
      OR: [{ skillId: null }, { skill: { deletedAt: null } }] } } }, orderBy: [{ recoveryAfter: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], take: BATCH })
    : await db.skillAvatar.findMany({ where: { ...due, source: 'generated',
      AND: [...due.AND, { OR: [{ skillId: null }, { skill: { deletedAt: null } }] }] },
    orderBy: [{ recoveryAfter: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], take: BATCH })
  for (const task of tasks) {
    if (task.status === 'needs_review') await reconcileUnknown(task, now)
    else {
      try {
        const recovered = await recoverTask(task, epoch, now)
        if (!recovered) await deferRecovery(task, now)
      } catch (error: unknown) {
        if (!(error instanceof AvatarError)) throw error
        await deferRecovery(task, now)
      }
    }
  }
}

/** Missing credentials are a durable wait, not repeated failed network/AI calls. */
async function parkMissingDependencies(epoch: string, now: Date): Promise<void> {
  const fal = falAvailable()
  const text = variantsMode() || aiStatus().configured
  const media = config.SKILLHUB_PROFILE === 'selfhost' || Boolean(config.PICEM_API_KEY)
  if (fal && text && media) return
  const statuses = [
    ...(!fal ? ['queued', 'drafting', 'prompting', 'awaiting'] : !text ? ['queued', 'prompting'] : []),
    ...(!media ? ['transferring'] : []),
  ]
  const where = { status: { in: statuses }, nextAttemptAt: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }
  const tasks = variantsMode() ? await db.avatarGenerationJob.findMany({ where, take: BATCH, orderBy: { nextAttemptAt: 'asc' } })
    : await db.skillAvatar.findMany({ where: { ...where, source: 'generated' }, take: BATCH, orderBy: { nextAttemptAt: 'asc' } })
  for (const task of tasks) {
    if (task.status === 'transferring' && task.assetId && task.url) continue // Ready-asset verification needs no upload key.
    const reason = task.status === 'transferring' ? 'media:unconfigured' : !fal ? 'fal:unconfigured' : 'text_ai:unconfigured'
    const data = { recoveryReason: reason, dependencyEpoch: epoch, recoveryAfter: new Date(now.getTime() + AVATAR_RECOVERY_COOLDOWN_MS),
      nextAttemptAt: new Date(now.getTime() + AVATAR_RECOVERY_COOLDOWN_MS) }
    await db.$transaction(async tx => {
      await lockUserMutation(tx, task.ownerId)
      if (variantsMode()) {
        const changed = await tx.avatarGenerationJob.updateMany({ where: { ...where, id: task.id }, data })
        if (changed.count && 'logicalSkillId' in task) await mirrorAvatarJob(tx, task.logicalSkillId)
      } else {
        const changed = await tx.skillAvatar.updateMany({ where: { ...where, id: task.id, source: 'generated' }, data })
        if (changed.count) await mirrorSkillAvatar(tx, task.id)
      }
    })
  }
}

/** Keep terminal/ineligible heads from starving the bounded batch; no state resurrection. */
async function deferRecovery(task: RecoveryTask, now: Date): Promise<void> {
  const data = { leaseToken: null, leaseUntil: null,
    recoveryAfter: new Date(now.getTime() + AVATAR_RECOVERY_COOLDOWN_MS), dependencyEpoch: avatarDependencyEpoch() }
  const where = { id: task.id, status: task.status, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }
  await db.$transaction(async tx => {
    await lockUserMutation(tx, task.ownerId)
    if (variantsMode()) {
      const job = await tx.avatarGenerationJob.updateMany({ where, data })
      if (job.count) await mirrorAvatarJob(tx, 'logicalSkillId' in task ? task.logicalSkillId : task.id)
    } else {
      const changed = await tx.skillAvatar.updateMany({ where, data })
      if (changed.count) await mirrorSkillAvatar(tx, task.id)
    }
  })
}

export async function avatarRecoveryCycle(): Promise<void> {
  await scanAvatarCoverage()
  await sweepAvatarRecovery()
  await recordAvatarHeartbeat('lastScanAt')
}

/** Counts only; no input, prompt, URL, raw provider error or user identifier leaves this API. */
export async function avatarRecoveryHealth(now = new Date()): Promise<Record<string, unknown>> {
  const table = variantsMode() ? PrismaTable.jobs : PrismaTable.legacy
  const counts = await db.$queryRaw<Array<Record<string, bigint>>>`
    SELECT
      count(*) FILTER (WHERE status IN ('queued','drafting','prompting','awaiting','transferring') AND "nextAttemptAt" > ${now}) AS "notDue",
      count(*) FILTER (WHERE status IN ('queued','drafting','prompting','submitting','awaiting','transferring') AND "leaseUntil" <= ${now}) AS "expiredLeases",
      count(*) FILTER (WHERE status IN ('submitting','needs_review') AND "submittedAt" IS NOT NULL AND "requestId" IS NULL) AS "unknownSubmissions",
      count(*) FILTER (WHERE status = 'awaiting') AS "awaiting",
      count(*) FILTER (WHERE status = 'transferring') AS "transferring",
      count(*) FILTER (WHERE status IN ('failed','queued','drafting','prompting','awaiting','transferring') AND "recoveryReason" LIKE '%:%') AS "dependencyWaiting",
      count(*) FILTER (WHERE status IN ('failed','queued','drafting','prompting','awaiting','transferring') AND "recoveryReason" LIKE 'text_ai:%') AS "textDependencyWaiting",
      count(*) FILTER (WHERE status IN ('failed','queued','drafting','prompting','awaiting','transferring') AND "recoveryReason" LIKE 'fal:%') AS "falDependencyWaiting",
      count(*) FILTER (WHERE status IN ('failed','queued','drafting','prompting','awaiting','transferring') AND "recoveryReason" LIKE 'media:%') AS "mediaDependencyWaiting",
      count(*) FILTER (WHERE status = 'failed' AND ("requestId" IS NOT NULL OR "imageUrl" IS NOT NULL OR "imageData" IS NOT NULL OR ("assetId" IS NOT NULL AND url IS NOT NULL))) AS "freeContinuations",
      count(*) FILTER (WHERE status = 'needs_review' AND "reconciliationCount" >= ${AVATAR_MAX_RECONCILIATIONS}) AS "manualReview",
      count(*) FILTER (WHERE status = 'failed' AND "recoveryCount" >= ${AVATAR_MAX_PAID_RECOVERIES} AND "submittedAt" IS NULL AND "requestId" IS NULL) AS "paidRecoveryExhausted"
    FROM ${table}`
  const [missingAnchor, pendingRegistration, recovery, quota, heartbeat] = await Promise.all([
    db.skill.count({ where: { deletedAt: null, avatarUrl: null, avatar: null } }),
    db.skillEnrichment.count({ where: { avatarRecoveryReason: { not: null }, skill: { deletedAt: null, avatarUrl: null, avatar: null } } }),
    db.skillAvatar.aggregate({ _sum: { recoveryCount: true } }), avatarQuotaToday(now), avatarWorkerHeartbeat(now),
  ])
  return { sampledAt: now.toISOString(), missingAnchor, pendingRegistration,
    ...Object.fromEntries(Object.entries(counts[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    paidRecoveries: recovery._sum.recoveryCount ?? 0, quota, workerHeartbeat: heartbeat }
}

// The table name is a fixed SQL fragment, never caller-controlled.
const PrismaTable = { jobs: Prisma.raw('avatar_generation_jobs'), legacy: Prisma.raw('skill_avatars') }
