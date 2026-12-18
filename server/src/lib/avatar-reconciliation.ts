import { Prisma } from '@prisma/client'
import { db } from '../db.js'
import { findSubmittedFalAvatar } from './fal.js'
import { mirrorSkillAvatar } from './avatar-model.js'
import { mirrorAvatarJob } from './avatar-jobs.js'
import { variantsMode } from './avatar-selection.js'
import { lockUserMutation } from './mutation-lock.js'
import { avatarLocalIdentityActive } from './avatar-recovery-state.js'

/** Read-only provider history. No submission API is reachable from this module. */
export async function reconcileAvatar(taskId: string, apply: boolean): Promise<string> {
  if (variantsMode()) return reconcileJob(taskId, apply)
  const task = await db.skillAvatar.findUnique({ where: { id: taskId } })
  if (!task || task.status !== 'needs_review' || task.requestId || !task.prompt || !task.submittedAt) return 'not_reconcilable'
  const submittedAt = task.submittedAt
  const requestId = await findSubmittedFalAvatar(task.prompt, submittedAt)
  if (!requestId) return 'unresolved'
  return db.$transaction(async tx => {
    if (apply) {
      await lockUserMutation(tx, task.ownerId)
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(71382655)::text`
    }
    const overlap = await tx.skillAvatar.count({ where: { id: { not: taskId }, prompt: task.prompt,
      submittedAt: { gte: new Date(submittedAt.getTime() - 150_000), lte: new Date(submittedAt.getTime() + 150_000) } } })
    if (overlap || await tx.skillAvatar.findUnique({ where: { requestId } })) return 'ambiguous_or_claimed'
    if (!apply) return 'unique_provider_request'
    const current = await tx.skillAvatar.findUniqueOrThrow({ where: { id: taskId }, include: { skill: true } })
    if (current.source === 'custom' || (current.skillId && (!current.skill || current.skill.deletedAt))) return 'state_changed'
    if (!await avatarLocalIdentityActive(tx, current)) return 'state_changed'
    const changed = await tx.skillAvatar.updateMany({ where: { id: taskId, status: 'needs_review', requestId: null,
      leaseToken: null, prompt: task.prompt, submittedAt }, data: { requestId, status: 'awaiting', errorCode: null,
      attempts: 0, nextAttemptAt: new Date(), lastProgressAt: new Date(), recoveryReason: null, recoveryAfter: null } })
    if (!changed.count) return 'state_changed'
    await mirrorSkillAvatar(tx, taskId)
    if (task.skillId) await tx.skill.updateMany({ where: { id: task.skillId, authorId: task.ownerId, deletedAt: null }, data: { avatarStatus: 'pending' } })
    return 'reconciled'
  })
}

export async function reconcileJob(taskId: string, apply: boolean): Promise<string> {
  const task = await db.avatarGenerationJob.findUnique({ where: { id: taskId } })
  if (!task || task.status !== 'needs_review' || task.requestId || !task.prompt || !task.submittedAt) return 'not_reconcilable'
  const submittedAt = task.submittedAt
  const requestId = await findSubmittedFalAvatar(task.prompt, submittedAt, {
    model: task.falModel, parameters: task.falParameters as Record<string, Prisma.JsonValue>,
  })
  if (!requestId) return 'unresolved'
  return db.$transaction(async tx => {
    if (apply) {
      await lockUserMutation(tx, task.ownerId)
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(71382655)::text`
    }
    const overlap = await tx.avatarGenerationJob.count({ where: { id: { not: taskId }, prompt: task.prompt,
      falModel: task.falModel, submittedAt: { gte: new Date(submittedAt.getTime() - 150_000), lte: new Date(submittedAt.getTime() + 150_000) } } })
    if (overlap || await tx.avatarGenerationJob.findUnique({ where: { requestId } })) return 'ambiguous_or_claimed'
    if (!apply) return 'unique_provider_request'
    const anchor = await tx.skillAvatar.findUniqueOrThrow({ where: { id: task.logicalSkillId }, include: { selection: true, skill: true } })
    if (anchor.currentJobId !== taskId || anchor.selection?.currentJobId !== taskId
      || anchor.selection.source === 'custom' || anchor.selection.revision !== task.selectionRevision
      || (anchor.skillId && (!anchor.skill || anchor.skill.deletedAt))) return 'state_changed'
    if (!await avatarLocalIdentityActive(tx, anchor)) return 'state_changed'
    const changed = await tx.avatarGenerationJob.updateMany({ where: { id: taskId, status: 'needs_review', requestId: null,
      leaseToken: null, prompt: task.prompt, submittedAt }, data: { requestId, status: 'awaiting', attempts: 0,
      errorCode: null, nextAttemptAt: new Date(), lastProgressAt: new Date(), recoveryReason: null, recoveryAfter: null } })
    if (!changed.count) return 'state_changed'
    await mirrorAvatarJob(tx, task.logicalSkillId)
    return 'reconciled'
  })
}
