import type { LibraryEntry, Prisma, SkillAvatar, SkillAvatarChoice } from '@prisma/client'
import { config } from '../config.js'
import { db } from '../db.js'
import { lockSkillMutation } from './mutation-lock.js'
import { legacyAvatarDisplay } from './avatar-model.js'
import { inheritAvatarHistory, rememberAvatar } from './avatar-history.js'

export const variantsMode = (): boolean => config.SKILL_AVATAR_MODEL_READS === 'variants'

type Tx = Prisma.TransactionClient
type ChoiceDisplay = Pick<SkillAvatarChoice, 'customUrl' | 'revision' | 'restoreJobId' | 'historyOverride'>
export type ChoiceTarget = { skillId: string; entryId?: never } | { entryId: string; skillId?: never }
type TaskDisplay = Pick<SkillAvatar, 'status' | 'source' | 'url' | 'customUrl'> & { selection?: SelectionDisplay | null }

export function avatarChoiceOverride(choice?: Pick<ChoiceDisplay, 'customUrl' | 'historyOverride'> | null):
  ReturnType<typeof selectionAvatar> | null {
  if (!choice || (!choice.historyOverride && !choice.customUrl)) return null
  return { avatarUrl: choice.customUrl, avatarStatus: choice.customUrl ? 'ready' : 'none',
    avatarSource: choice.historyOverride ? 'generated' : 'custom' }
}

export function avatarChoiceDisplay(task: TaskDisplay | null | undefined, choice?: ChoiceDisplay | null, useVariants = variantsMode()):
  ReturnType<typeof selectionAvatar> & { selectionRevision: number; restorePending: boolean } {
  const display = avatarChoiceOverride(choice) ?? (useVariants
    ? selectionAvatar(task?.selection, Boolean(choice))
    : task ? legacyAvatarDisplay(choice ? { ...task, source: 'generated' } : task)
      : { avatarUrl: null, avatarStatus: 'none', avatarSource: 'generated' as const })
  return { ...display, selectionRevision: choice?.revision ?? 0, restorePending: Boolean(choice?.restoreJobId) }
}

export async function readAvatarChoice(tx: Tx, ownerId: string, target: ChoiceTarget): Promise<SkillAvatarChoice | null> {
  return tx.skillAvatarChoice.findFirst({ where: { ownerId, ...target,
    ...(target.skillId ? { skill: { deletedAt: null } } : { entry: { deletedAt: null } }),
  } })
}

export function listingAvatar(listing: { avatarUrl: string | null; avatarStatus: string | null; avatarSource: string | null; avatarSnapshotAt?: Date | null },
  legacy: { avatarUrl?: string | null; avatarStatus?: string }): { avatarUrl: string | null; avatarStatus: string; avatarSource?: string } {
  return variantsMode()
    ? { avatarUrl: listing.avatarUrl, avatarStatus: listing.avatarStatus ?? 'none', avatarSource: listing.avatarSource ?? 'generated' }
    : listing.avatarSnapshotAt ? { avatarUrl: listing.avatarUrl, avatarStatus: listing.avatarStatus ?? 'none' }
      : { avatarUrl: legacy.avatarUrl ?? null, avatarStatus: legacy.avatarStatus ?? 'none' }
}
export const selectionDisplaySelect = {
  source: true, customUrl: true, revision: true,
  variant: { select: { url: true } }, currentJob: { select: { status: true } },
  anchor: { select: { variants: { orderBy: [{ createdAt: 'desc' }, { generationRevision: 'desc' }], take: 1, select: { url: true } } } },
} satisfies Prisma.AvatarSelectionSelect
type SelectedDisplay = Prisma.AvatarSelectionGetPayload<{ select: typeof selectionDisplaySelect }>
export type SelectionDisplay = Omit<SelectedDisplay, 'anchor'> & Partial<Pick<SelectedDisplay, 'anchor'>>
export function selectionAvatar(selection: SelectionDisplay | null | undefined, generatedOnly = false): { avatarUrl: string | null; avatarStatus: string; avatarSource: 'generated' | 'custom' } {
  if (!generatedOnly && selection?.source === 'custom' && selection.customUrl) return { avatarUrl: selection.customUrl, avatarStatus: 'ready', avatarSource: 'custom' }
  if (selection?.variant) return { avatarUrl: selection.variant.url, avatarStatus: 'ready', avatarSource: 'generated' }
  const fallback = selection?.anchor?.variants[0]
  if (fallback) return { avatarUrl: fallback.url, avatarStatus: 'ready', avatarSource: 'generated' }
  const status = selection?.currentJob?.status
  return { avatarUrl: null, avatarStatus: !status ? 'none' : ['failed', 'needs_review'].includes(status) ? status : 'pending', avatarSource: 'generated' }
}

export const avatarTaskDisplaySelect = {
  id: true, ownerId: true, skillId: true, localSkillId: true, status: true, source: true,
  url: true, customUrl: true, selection: { select: selectionDisplaySelect },
} satisfies Prisma.SkillAvatarSelect

export async function projectSkillAvatars<T extends { id: string }>(skills: T[], tx: Tx = db): Promise<Array<T & Partial<ReturnType<typeof avatarChoiceDisplay>>>> {
  if (!skills.length) return skills
  const ids = skills.map(s => s.id)
  const choices = await tx.skillAvatarChoice.findMany({ where: { skillId: { in: ids } } })
  const byChoice = new Map(choices.map(choice => [choice.skillId, choice]))
  const taskIds = variantsMode() ? ids : choices.filter(choice => !choice.customUrl).map(choice => choice.skillId!)
  const anchors = taskIds.length ? await tx.skillAvatar.findMany({
    where: { skillId: { in: taskIds }, status: { not: 'superseded' } },
    select: { ...avatarTaskDisplaySelect, skill: { select: { authorId: true } } },
  }) : []
  const bySkill = new Map(anchors.map(task => [task.skillId, task]))
  return skills.map(skill => {
    const choice = byChoice.get(skill.id)
    const task = bySkill.get(skill.id)
    if (choice || variantsMode()) return { ...skill, ...avatarChoiceDisplay(task?.ownerId === task?.skill?.authorId ? task : null, choice) }
    return { ...skill, selectionRevision: 0 }
  })
}

export async function projectSkillAvatar<T extends { id: string }>(skill: T, tx: Tx = db): Promise<T & Partial<ReturnType<typeof avatarChoiceDisplay>>> {
  return (await projectSkillAvatars([skill], tx))[0]
}

type EntryAvatarKey = Pick<LibraryEntry, 'id' | 'userId' | 'authorSkillId' | 'sourceKind' | 'deletedAt'>
export async function projectEntryAvatarChoices(tx: Tx, entries: EntryAvatarKey[]): Promise<Map<string, ReturnType<typeof avatarChoiceDisplay>>> {
  const active = entries.filter(entry => !entry.deletedAt && (entry.sourceKind === 'local'
    || (!!entry.authorSkillId && ['team', 'marketplace'].includes(entry.sourceKind))))
  if (!active.length) return new Map()
  const ownerId = active[0].userId
  const choices = await tx.skillAvatarChoice.findMany({ where: { ownerId, OR: [
    { entryId: { in: active.filter(entry => !entry.authorSkillId).map(entry => entry.id) } },
    { skillId: { in: active.flatMap(entry => entry.authorSkillId ? [entry.authorSkillId] : []) }, skill: { deletedAt: null } },
  ] } })
  const defaults = choices.filter(choice => !choice.customUrl)
  const tasks = defaults.length ? await tx.skillAvatar.findMany({
    where: { ownerId, status: { not: 'superseded' }, OR: [
      { skillId: { in: defaults.flatMap(choice => choice.skillId ? [choice.skillId] : []) } },
      { skillId: null, localSkillId: { in: defaults.flatMap(choice => choice.entryId ? [choice.entryId] : []) } },
    ] }, select: avatarTaskDisplaySelect,
  }) : []
  const byTarget = new Map(choices.map(choice => [choice.skillId ? `skill:${choice.skillId}` : `entry:${choice.entryId}`, choice]))
  const defaultTasks = new Map(tasks.map(task => [task.skillId ? `skill:${task.skillId}` : `entry:${task.localSkillId}`, task]))
  return new Map(active.flatMap(entry => {
    const key = entry.authorSkillId ? `skill:${entry.authorSkillId}` : `entry:${entry.id}`
    const choice = byTarget.get(key)
    return choice ? [[entry.id, avatarChoiceDisplay(defaultTasks.get(key), choice)]] : []
  }))
}

export async function readTaskAvatarChoice(tx: Tx, task: Pick<SkillAvatar, 'ownerId' | 'skillId' | 'localSkillId'>): Promise<SkillAvatarChoice | null> {
  if (task.skillId) return readAvatarChoice(tx, task.ownerId, { skillId: task.skillId })
  if (task.localSkillId) return readAvatarChoice(tx, task.ownerId, { entryId: task.localSkillId })
  return null
}

/** Copy verified entry history on first binding while the library write holds
 * the owner and Skill locks. A pre-existing author choice takes precedence. */
export async function inheritAvatarChoice(tx: Tx, before: Pick<LibraryEntry, 'id' | 'authorSkillId' | 'userId'>, entry: LibraryEntry): Promise<void> {
  const { authorSkillId: skillId, userId: ownerId } = entry
  if (before.authorSkillId || !skillId || entry.sourceKind !== 'local' || entry.deletedAt) return
  const choice = await readAvatarChoice(tx, ownerId, { entryId: entry.id })
  const author = await tx.skill.findFirst({ where: { id: skillId, authorId: ownerId, deletedAt: null }, select: { id: true } })
  if (!author) return
  await inheritAvatarHistory(tx, ownerId, entry.id, skillId)
  if (!choice || await readAvatarChoice(tx, ownerId, { skillId })) return
  await tx.skillAvatarChoice.create({ data: { ownerId, skillId, revision: choice.revision,
    customUrl: choice.customUrl, customAssetId: choice.customAssetId, customUpdatedAt: choice.customUpdatedAt,
    historyOverride: choice.historyOverride } })
  if (choice.customUrl || choice.historyOverride) await tx.skill.update({ where: { id: skillId },
    data: { avatarUrl: choice.customUrl, avatarStatus: choice.customUrl ? 'ready' : 'none' } })
}

/** The pending row is the restore intent. A subsequent manual write replaces
 * its job pointer, so an older completion cannot select its image. */
export async function finishAvatarChoiceRestore(tx: Tx, jobId: string,
  task: Pick<SkillAvatar, 'id' | 'skillId' | 'localSkillId' | 'ownerId'>, url: string | null, variantId?: string): Promise<void> {
  const choice = await tx.skillAvatarChoice.findFirst({ where: { restoreJobId: jobId, ownerId: task.ownerId, OR: [
    ...(task.skillId ? [{ skillId: task.skillId, skill: { deletedAt: null } }] : []),
    ...(task.localSkillId ? [{ entryId: task.localSkillId, entry: { deletedAt: null, sourceKind: 'local', authorSkillId: null } }] : []),
  ] } })
  if (!choice) return
  const changed = await tx.skillAvatarChoice.updateMany({ where: { id: choice.id, revision: choice.revision, restoreJobId: jobId },
    data: { revision: { increment: 1 }, restoreJobId: null,
      ...(url ? { customAssetId: null, customUrl: null, customUpdatedAt: null, historyOverride: false } : {}) } })
  if (changed.count && variantId) {
    await tx.avatarSelection.update({ where: { ownerId_logicalSkillId: { ownerId: task.ownerId, logicalSkillId: task.id } },
      data: { variantId } })
  }
  if (changed.count && choice.skillId && url) await tx.skill.updateMany({ where: { id: choice.skillId, authorId: task.ownerId, deletedAt: null },
    data: { avatarUrl: url, avatarStatus: 'ready' } })
  if (changed.count && url) await rememberAvatar(tx, task.ownerId,
    choice.skillId ? { skillId: choice.skillId } : { entryId: choice.entryId! },
    { url, source: 'generated', assetId: null })
}

export async function readOwnerSelection(tx: Prisma.TransactionClient, skillId: string, ownerId: string): Promise<SelectionDisplay | null> {
  const anchor = await tx.skillAvatar.findUnique({ where: { skillId, ownerId }, select: { selection: { select: selectionDisplaySelect } } })
  return anchor?.selection ?? null
}

/** Caller already holds the author's User lock; never acquire these in reverse order. */
export async function fillEmptyListingAvatar(tx: Prisma.TransactionClient, ownerId: string, skillId: string | null): Promise<void> {
  if (!skillId) return
  await lockSkillMutation(tx, skillId)
  if (!await tx.skill.findFirst({ where: { id: skillId, authorId: ownerId, deletedAt: null }, select: { id: true } })) return
  const choice = await readAvatarChoice(tx, ownerId, { skillId })
  if (choice?.historyOverride) return
  const display = selectionAvatar(await readOwnerSelection(tx, skillId, ownerId))
  if (display.avatarStatus !== 'ready' || !display.avatarUrl) return
  await tx.marketplaceListing.updateMany({ where: { skillId, avatarUrl: null, skill: { authorId: ownerId, deletedAt: null } }, data: {
    ...display, avatarSnapshotAt: new Date(), avatarUpdatedById: ownerId,
  } })
}
