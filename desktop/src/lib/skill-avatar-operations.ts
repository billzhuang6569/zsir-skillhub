import { useEffect, useSyncExternalStore } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useStore, type LocalSkill } from '../store/index.js'
import { toast } from '../components/Toast.js'
import { apiGetAvatarHistory, apiGetAvatarSelection, type ApiAvatarHistory, type ApiAvatarSelection, type CustomAvatarImage } from './api.js'
import { avatarDisplayKey, avatarReadTarget, avatarSelectionKey, avatarSelectionTarget, canDraftLocalAvatar, isPersonalAvatarSource, preferAvatarSelection, readAvatarHistoryResponse, readAvatarSelection, type AvatarSelectionTarget } from './avatar-selection.js'
import { cancelOperation, enqueueOperation, type OperationIntent, type OperationJob, type OperationLocalAvatarTarget } from './operation-runner.js'
import { refreshOperationJobs, useOperationJobs } from './use-operation-jobs.js'
import { captureSessionScope, requireSessionSpace, sessionScopeMatches, type SessionScope } from './session-scope.js'
import { cacheConfirmedAvatarSelection } from './skill-avatars.js'
import { t } from './i18n.js'
import type { SpaceHandle } from './tauri.js'
import { spaceCapabilities } from './space-capabilities.js'

type PreviewImage = { avatarUrl: string | null } | { cropUrl: string }
type Preview = { id: string; image: PreviewImage }
type ReviewDraft = { id: string; reset: boolean; history?: true; boundTarget?: AvatarSelectionTarget }
type Selection = { confirmed?: ApiAvatarSelection; preview?: Preview; review?: ReviewDraft; unsentDraftId?: string; pendingId?: string; sequence?: number }
export type AvatarReview = { draftId: string; target: AvatarSelectionTarget; selection: ApiAvatarSelection; image?: CustomAvatarImage }
export type AvatarHistory = ApiAvatarHistory & { target: AvatarSelectionTarget; session: SessionScope }

let scope: SessionScope | null = null
let selections = new Map<string, Selection>()
const submitted = new Map<string, { key: string; image?: PreviewImage }>()
const enqueueTails = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function publish(): void { listeners.forEach(listener => listener()) }

function beginSession(session: SessionScope): void {
  if (scope?.epoch === session.epoch) return
  scope = session
  selections = new Map()
  submitted.clear()
  enqueueTails.clear()
  publish()
}

function operationAvatarKey(target: AvatarSelectionTarget | OperationLocalAvatarTarget): string {
  return target.type === 'local' ? `local:${target.avatarLocalId}:${target.skillId}` : avatarSelectionKey(target)
}

function useSelection(skill: LocalSkill): Selection | undefined {
  const userId = useStore(state => state.currentUser?.id)
  const space = useStore(state => state.spacePending ? null : state.authSpace)
  const key = useStore(state => userId && space ? avatarDisplayKey(skill, userId, state.libraryEntries) : null)
  const localKey = userId && space && skill.avatarLocalId && canDraftLocalAvatar(skill, userId)
    ? operationAvatarKey({ type: 'local', skillId: skill.id, avatarLocalId: skill.avatarLocalId }) : null
  return useSyncExternalStore(subscribe,
    () => {
      if (!scope || !sessionScopeMatches(scope)) return undefined
      const remote = key ? selections.get(key) : undefined
      const local = localKey ? selections.get(localKey) : undefined
      if (local && (local.sequence ?? -1) > (remote?.sequence ?? -1)) return local
      return remote ?? local
    },
    () => undefined)
}

async function readPreview(space: SpaceHandle, id: string): Promise<CustomAvatarImage | undefined> {
  const picture = await invoke<{ mimeType: string; imageBase64: string } | null>('operation_avatar_preview', {
    space, clientOperationId: id,
  })
  if (!picture || !['image/jpeg', 'image/png', 'image/webp'].includes(picture.mimeType)
    || typeof picture.imageBase64 !== 'string' || !picture.imageBase64) return undefined
  return { mimeType: picture.mimeType as CustomAvatarImage['mimeType'], dataBase64: picture.imageBase64 }
}

export function avatarPreviewUrl(image: CustomAvatarImage): string {
  return `data:${image.mimeType};base64,${image.dataBase64}`
}

export function useSkillAvatarDisplay(skill: LocalSkill, personal: boolean): {
  avatarUrl?: string | null; previewUrl?: string; hasPreview: boolean; review?: ReviewDraft
  pendingId?: string; selectionRevision?: number; instanceMedia?: SpaceHandle
} {
  const selection = useSelection(skill)
  const accountId = useStore(state => state.authSpace && !state.spacePending
    && state.authSpace.spaceId === state.activeSpace?.spaceId && state.authSpace.generation === state.activeSpace?.generation
    ? state.currentUser?.id : undefined)
  const authSpace = useStore(state => state.authSpace)
  const confirmed = selection?.confirmed
  const preview = personal ? selection?.preview?.image : undefined
  const useConfirmed = confirmed && (confirmed.selectionRevision > (skill.avatarSelectionRevision ?? -1)
    || (confirmed.selectionRevision === skill.avatarSelectionRevision && skill.avatarRestorePending && !confirmed.restorePending))
  const historyPreview = preview && 'avatarUrl' in preview
  const storedUrl = skill.avatarAccountUserId && skill.avatarAccountUserId !== accountId ? null : skill.avatarUrl
  return {
    avatarUrl: historyPreview ? preview.avatarUrl : useConfirmed ? confirmed.avatarUrl : storedUrl,
    instanceMedia: personal && Boolean(accountId) && isPersonalAvatarSource(skill)
      && (historyPreview || useConfirmed || skill.avatarAccountUserId === accountId) ? authSpace ?? undefined : undefined,
    previewUrl: preview && 'cropUrl' in preview ? preview.cropUrl : undefined,
    hasPreview: Boolean(preview),
    pendingId: personal ? selection?.pendingId : undefined,
    selectionRevision: useConfirmed ? confirmed.selectionRevision
      : skill.avatarAccountUserId === scope?.accountId ? skill.avatarSelectionRevision : undefined,
    review: personal ? selection?.review : undefined,
  }
}

function confirm(key: string, next: ApiAvatarSelection, session: SessionScope): void {
  if (!session.space || !session.accountId || !sessionScopeMatches(session)) return
  const selection = selections.get(key)
  const confirmed = selection?.confirmed ? preferAvatarSelection(selection.confirmed, next) : next
  const previous = selection?.confirmed
  if (previous && previous.avatarUrl === confirmed.avatarUrl && previous.avatarStatus === confirmed.avatarStatus
    && previous.avatarSource === confirmed.avatarSource && previous.restorePending === confirmed.restorePending
    && previous.selectionRevision === confirmed.selectionRevision) return
  selections.set(key, { ...selection, confirmed })
  cacheConfirmedAvatarSelection(key, confirmed, session.accountId, session.space)
  publish()
}

export async function readAvatarReview(skill: LocalSkill, draft: ReviewDraft, signal: AbortSignal): Promise<AvatarReview> {
  const session = captureSessionScope()
  const space = await requireSessionSpace(session)
  const localKey = skill.avatarLocalId && operationAvatarKey({ type: 'local', skillId: skill.id, avatarLocalId: skill.avatarLocalId })
  const localReview = localKey ? selections.get(localKey)?.review : undefined
  const target = session.accountId && (avatarSelectionTarget(skill, session.accountId, useStore.getState().libraryEntries)
    ?? (localReview?.id === draft.id ? localReview.boundTarget : undefined))
  if (!target) throw new Error('Cannot identify this Skill’s avatar')
  const key = avatarSelectionKey(target)
  const [selection, image] = await Promise.all([
    apiGetAvatarSelection(...avatarReadTarget(target), space, signal).then(readAvatarSelection),
    draft.reset ? undefined : readPreview(space, draft.id),
  ])
  await requireSessionSpace(session)
  if (signal.aborted || (selections.get(key)?.review?.id !== draft.id
    && (!localKey || selections.get(localKey)?.review?.id !== draft.id)) || !selection || (!draft.reset && !image)) {
    throw new Error('Cannot identify this Skill’s avatar')
  }
  confirm(key, selection, session)
  return { draftId: draft.id, target, selection, image }
}

function historyEnabled(): boolean {
  const { activeSpace, serverInfo, spacePending } = useStore.getState()
  return spaceCapabilities(activeSpace, serverInfo, spacePending).avatarHistory
}

export async function readAvatarHistory(skill: LocalSkill, signal: AbortSignal): Promise<AvatarHistory | null> {
  const session = captureSessionScope()
  const space = await requireSessionSpace(session)
  const { accountId } = session
  if (!accountId) return null
  const target = avatarSelectionTarget(skill, accountId, useStore.getState().libraryEntries)
  if (signal.aborted || !target || !historyEnabled()) return null
  const response = readAvatarHistoryResponse(await apiGetAvatarHistory(...avatarReadTarget(target), space, signal))
  await requireSessionSpace(session)
  const latest = avatarSelectionTarget(skill, accountId, useStore.getState().libraryEntries)
  if (signal.aborted || !sessionScopeMatches(session) || !response || !historyEnabled()
    || JSON.stringify(target) !== JSON.stringify(latest)) return null
  return { ...response, target, session }
}

export async function saveAvatarSelection(
  skill: LocalSkill, image: CustomAvatarImage | undefined, review?: AvatarReview,
  historyChoice?: { history: AvatarHistory; historyId: string },
): Promise<void> {
  const session = historyChoice?.history.session ?? captureSessionScope()
  const { space, accountId: userId } = session
  if (!userId || !space || !sessionScopeMatches(session)) throw new Error('Cannot identify this Skill’s avatar')
  beginSession(session)
  const localKey = skill.avatarLocalId && operationAvatarKey({ type: 'local', skillId: skill.id, avatarLocalId: skill.avatarLocalId })
  const localReview = localKey ? selections.get(localKey)?.review : undefined
  const target = avatarSelectionTarget(skill, userId, useStore.getState().libraryEntries)
    ?? (review && localReview?.id === review.draftId ? localReview.boundTarget : undefined)
  let localTarget: OperationLocalAvatarTarget | undefined
  const firstEntryWithoutRevision = target?.type === 'libraryEntry' && target.entryRevision === 1
    && !target.authorSkillId && (skill.avatarAccountUserId !== userId || skill.avatarSelectionRevision === undefined)
  if ((!target || firstEntryWithoutRevision) && !review && !historyChoice && image && canDraftLocalAvatar(skill, userId)) {
    const avatarLocalId = await invoke<string>('operation_avatar_identity', {
      space, skillId: skill.id, expectedAvatarLocalId: skill.avatarLocalId ?? null,
    })
    if (!sessionScopeMatches(session)) throw new Error('Cannot identify this Skill’s avatar')
    const latest = useStore.getState()
    const current = latest.skills.find(item => item.id === skill.id)
    if (!current || current.localPath !== skill.localPath || current.avatarLocalId !== skill.avatarLocalId
      || !canDraftLocalAvatar(current, userId)) {
      throw new Error('Cannot identify this Skill’s avatar')
    }
    latest.setSkills(latest.skills.map(item => item === current ? { ...item, avatarLocalId } : item))
    localTarget = { type: 'local', skillId: skill.id, avatarLocalId }
  }
  const operationTarget = localTarget ?? target
  if (!operationTarget) throw new Error('Cannot identify this Skill’s avatar')
  const key = operationAvatarKey(operationTarget)
  const previous = selections.get(key)
  if (review && ((previous?.review?.id !== review.draftId && localReview?.id !== review.draftId)
    || JSON.stringify(target) !== JSON.stringify(review.target))) {
    throw new Error('Cannot identify this Skill’s avatar')
  }
  if (review && localReview?.id === review.draftId) {
    const retained = await readPreview(space, review.draftId)
    if (!retained || !sessionScopeMatches(session)
      || (localKey && selections.get(localKey)?.review?.id !== review.draftId)) {
      throw new Error('Cannot identify this Skill’s avatar')
    }
  }
  const historyItem = historyChoice?.history.items.find(item => item.id === historyChoice.historyId)
  const known = Math.max(previous?.confirmed?.selectionRevision ?? -1,
    skill.avatarAccountUserId === userId ? skill.avatarSelectionRevision ?? -1 : -1)
  if (historyChoice && (!historyItem || previous?.pendingId || !historyEnabled()
    || historyChoice.history.selectionRevision < known
    || JSON.stringify(target) !== JSON.stringify(historyChoice.history.target))) {
    throw new Error('Cannot identify this Skill’s avatar')
  }
  if (historyItem?.current) return
  const expectedRevision = review ? review.selection.selectionRevision : known < 0 ? null : known
  const id = crypto.randomUUID()
  const draft = review ? review.image : image
  let intent: Extract<OperationIntent, { type: 'setAvatar' | 'restoreAvatar' | 'selectAvatarHistory' }>
  if (historyChoice && target) {
    intent = { type: 'selectAvatarHistory', target, expectedRevision: historyChoice.history.selectionRevision, historyId: historyChoice.historyId }
  } else if (draft && localTarget) {
    intent = { type: 'setAvatar', target: localTarget, expectedRevision: null }
  } else if (target) {
    intent = { type: draft ? 'setAvatar' : 'restoreAvatar', target, expectedRevision }
  } else {
    throw new Error('Cannot identify this Skill’s avatar')
  }
  const previewImage = historyItem ? { avatarUrl: historyItem.url } : draft ? { cropUrl: avatarPreviewUrl(draft) } : undefined
  submitted.set(id, { key, image: previewImage })
  // Publication happens in the confirmation call stack, without a network
  // read. The native queue preserves a missing-revision draft without dispatch.
  selections.set(key, {
    ...previous, preview: previewImage ? { id, image: previewImage } : undefined, review: undefined, pendingId: id,
    unsentDraftId: intent.expectedRevision === null ? id : undefined, sequence: Number.POSITIVE_INFINITY,
  })
  publish()
  const enqueue = (enqueueTails.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    await requireSessionSpace(session)
    if (intent.type === 'selectAvatarHistory') {
      const latestTarget = avatarSelectionTarget(skill, userId, useStore.getState().libraryEntries)
      if (!historyEnabled() || JSON.stringify(latestTarget) !== JSON.stringify(target)) throw new Error('Avatar history unavailable')
    }
    await enqueueOperation(space, id, intent, intent.type === 'setAvatar' && draft
      ? { type: 'avatar', imageBase64: draft.dataBase64 } : undefined)
    if (!sessionScopeMatches(session)) return
    const previousId = previous?.unsentDraftId ?? (review?.draftId === localReview?.id ? localReview?.id : undefined)
    if (previousId) {
      await cancelOperation(space, previousId).then(() => {
        if (sessionScopeMatches(session)) submitted.delete(previousId)
      }).catch(() => undefined)
    }
    if (sessionScopeMatches(session)) refreshOperationJobs()
  })
  enqueueTails.set(key, enqueue)
  try { await enqueue } catch (error) {
    if (sessionScopeMatches(session)) {
      submitted.delete(id)
      if (enqueueTails.get(key) === enqueue) {
        selections.set(key, { ...previous, confirmed: selections.get(key)?.confirmed ?? previous?.confirmed })
        publish()
        refreshOperationJobs()
      }
    }
    throw error
  } finally {
    if (enqueueTails.get(key) === enqueue) enqueueTails.delete(key)
  }
}

function isAvatarIntent(intent: OperationIntent): intent is Extract<OperationIntent, { type: 'setAvatar' | 'restoreAvatar' | 'selectAvatarHistory' }> {
  return intent.type === 'setAvatar' || intent.type === 'restoreAvatar' || intent.type === 'selectAvatarHistory'
}

export function usePendingAvatarJob(target: AvatarSelectionTarget | null): string | undefined {
  const jobs = useOperationJobs()
  if (!target) return undefined
  const key = avatarSelectionKey(target)
  return jobs.find(job => (job.phase === 'pending' || job.phase === 'verify' || job.phase === 'project')
    && isAvatarIntent(job.intent) && operationAvatarKey(job.boundAvatarTarget ?? job.intent.target) === key)?.clientOperationId
}

function applyJobs(jobs: readonly OperationJob[], session: SessionScope, current: () => boolean): void {
  const latest = new Map<string, OperationJob>()
  const results = new Map<string, ApiAvatarSelection>()
  const retained = new Set(jobs.map(job => job.clientOperationId))
  const saving = new Set([...submitted].filter(([id]) => !retained.has(id)).map(([, draft]) => draft.key))
  for (const job of jobs) {
    if (!isAvatarIntent(job.intent)) continue
    const key = operationAvatarKey(job.intent.target)
    if (job.phase !== 'cancelled' && job.sequence >= (latest.get(key)?.sequence ?? -1)) latest.set(key, job)
    const result = job.receipt?.result
    if (job.receipt?.clientOperationId !== job.clientOperationId || !result || typeof result !== 'object' || !('current' in result)) continue
    const confirmed = readAvatarSelection(result.current)
    const confirmedKey = operationAvatarKey(job.boundAvatarTarget ?? job.intent.target)
    const previous = results.get(confirmedKey)
    if (confirmed) results.set(confirmedKey, previous ? preferAvatarSelection(previous, confirmed) : confirmed)
    if (confirmed && key !== confirmedKey) {
      const prior = results.get(key)
      results.set(key, prior ? preferAvatarSelection(prior, confirmed) : confirmed)
    }
  }
  for (const [key, confirmed] of results) confirm(key, confirmed, session)
  let changed = false
  for (const [key, selection] of selections) {
    if ((selection.preview || selection.review || selection.pendingId) && !latest.has(key) && !saving.has(key)) {
      selections.set(key, { confirmed: selection.confirmed })
      changed = true
    }
  }
  for (const [key, job] of latest) {
    const intent = job.intent
    if (saving.has(key) || !isAvatarIntent(intent)) continue
    const id = job.clientOperationId
    const selection = selections.get(key)
    const previewId = selection?.preview?.id
    const draft = submitted.get(id)
    const needsAttention = job.phase === 'needsAttention'
    const pendingId = !needsAttention && job.phase !== 'complete' ? id : undefined
    const unsent = needsAttention && job.attentionReason === 'selectionRevisionRequired'
    const review: ReviewDraft | undefined = unsent || (needsAttention && job.attentionReason === 'conflict')
      ? { id, reset: intent.type === 'restoreAvatar', history: intent.type === 'selectAvatarHistory' ? true : undefined, boundTarget: job.boundAvatarTarget }
      : undefined
    const waitingForBinding = job.attentionReason === 'avatarBindingRequired'
    const pendingImage = intent.type === 'setAvatar' && (unsent || waitingForBinding || (!needsAttention && job.phase !== 'complete'))
    const pendingHistory = intent.type === 'selectAvatarHistory' && !needsAttention && job.phase !== 'complete'
    const image = draft?.image ?? (previewId === id ? selection?.preview?.image : undefined)
    const preview = (pendingImage || pendingHistory) && image ? { id, image } : undefined
    if (preview?.id !== previewId || review?.id !== selection?.review?.id || pendingId !== selection?.pendingId
      || job.sequence !== selection?.sequence) {
      selections.set(key, { ...selection, preview, review, pendingId, sequence: job.sequence,
        unsentDraftId: unsent || waitingForBinding ? id : undefined })
      changed = true
    }
    if (pendingImage && !preview && session.space) {
      void readPreview(session.space, id).then(image => {
        if (!current() || !image || [...submitted].some(([other, draft]) => other !== id && draft.key === key && !retained.has(other))) return
        selections.set(key, { ...selections.get(key), preview: { id, image: { cropUrl: avatarPreviewUrl(image) } } })
        publish()
      }).catch(() => undefined)
    }
    if (job.phase === 'complete' && draft && !results.get(operationAvatarKey(job.boundAvatarTarget ?? intent.target))?.restorePending) {
      const message = intent.type === 'restoreAvatar' ? t('Restored default avatar') : t('Avatar updated')
      toast(message, 'default', undefined, undefined, session)
    }
  }
  for (const job of jobs) if (job.phase === 'complete' || (job.phase === 'needsAttention' && job.attentionReason !== 'avatarBindingRequired') || job.phase === 'cancelled') {
    submitted.delete(job.clientOperationId)
  }
  if (changed) publish()
}

/** Runs beside the existing avatar sync; its lifetime is the authenticated app session. */
export function useSkillAvatarOperations(enabled: boolean): void {
  const userId = useStore(state => state.currentUser?.id)
  const authSpace = useStore(state => state.authSpace)
  const jobs = useOperationJobs()
  useEffect(() => {
    const session = captureSessionScope()
    beginSession(session)
    let active = true
    const current = (): boolean => active && sessionScopeMatches(session)
    if (enabled && userId && authSpace && current()) applyJobs(jobs, session, current)
    return () => { active = false }
  }, [authSpace, enabled, jobs, userId])
}
