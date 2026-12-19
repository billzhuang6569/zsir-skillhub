import type { LocalSkill } from '../store/index.js'
import type { LibraryEntryList } from './library-sync.js'
import type { OperationIntent, OperationJob, OperationPayload, OperationShareState, OperationVersionTarget, ShareOperationRequest, SharePreparationRequest } from './operation-runner.js'

export const PINNED_SHARE_CAPABILITY = 'teams.skill-share-pinned.v1'
export const PERSONAL_SHARE_PREPARATION = 'library.prepare-personal-share.v1'
export function supportsPinnedShare(capabilities?: readonly string[]): boolean {
  return capabilities?.includes(PINNED_SHARE_CAPABILITY) === true && capabilities.includes('operations.receipts.v1')
}

type SavedPayload = Extract<OperationPayload, { type: 'savedVersion' }>
export type ShareVersionChoice = { label: string; localSkillId: string; skillId?: string; previousSkillId?: string; personalPreparation?: boolean } & (
  | { versionId: string }
  | { versionId?: undefined; payload: SavedPayload; target: OperationVersionTarget }
)

export type ShareSubmission = ShareOperationRequest & { prepare?: SharePreparationRequest }

export function createShareSubmission(version: ShareVersionChoice, teamId: string, membershipId: string,
  baseline: OperationShareState | undefined, newId: () => string = () => crypto.randomUUID()): ShareSubmission | null {
  if ((version.skillId || version.previousSkillId) && (!baseline || baseline.shared || baseline.membershipId !== membershipId)) return null
  if (version.versionId !== undefined && !version.skillId) return null
  const prepare = version.versionId === undefined ? {
    id: newId(), payload: version.payload, intent: {
      type: 'prepareVersion' as const, localSkillId: version.localSkillId, versionLabel: version.label,
      target: version.personalPreparation && version.target.type === 'libraryEntry'
        ? { ...version.target, sharePreparation: { teamId, membershipId, previousSkillId: version.previousSkillId } }
        : version.target,
    },
  } : undefined
  const source = prepare
    ? { type: 'prepared' as const, operationId: prepare.id, expectedSkillId: version.skillId,
        ...(version.previousSkillId && baseline ? { previousShare: { skillId: version.previousSkillId, expectedShareRevision: baseline.shareRevision } } : {}) }
    : version.versionId !== undefined && version.skillId ? { type: 'formal' as const, skillId: version.skillId, versionId: version.versionId } : null
  if (!source) return null
  return {
    id: newId(), prepare,
    intent: { type: 'shareVersion', source, teamId, expectedShareRevision: version.skillId ? baseline?.shareRevision ?? 0 : 0, membershipId },
  }
}

export async function submitShare(submission: ShareSubmission, additionalShares: ShareOperationRequest[], sessionMatches: () => boolean,
  enqueue: (share: ShareSubmission, additional: ShareOperationRequest[]) => Promise<unknown>,
  readJobs: () => Promise<readonly OperationJob[]>): Promise<void> {
  if (!sessionMatches()) throw new Error('Account changed')
  try { await enqueue(submission, additionalShares) }
  catch (error: unknown) {
    if (!sessionMatches()) throw error
    // A lost IPC reply can follow durable enqueue. Check every confirmed destination.
    const jobs = await readJobs().catch(() => [])
    if (!sessionMatches() || ![submission, ...additionalShares].every(share => jobs.some(job =>
      job.clientOperationId === share.id && job.intent.type === 'shareVersion'
      && job.intent.teamId === share.intent.teamId && job.intent.membershipId === share.intent.membershipId))) throw error
  }
}

export function shareBatch(submissions: ShareSubmission[]): [ShareSubmission, ShareOperationRequest[]] | undefined {
  const [primary, ...additional] = submissions
  if (!primary) return undefined
  const operationId = primary.intent.source.type === 'prepared' ? primary.intent.source.operationId : undefined
  return [primary, additional.map(({ id, intent }) => ({ id, intent: operationId && intent.source.type === 'prepared'
    ? { ...intent, source: { ...intent.source, operationId } } : intent }))]
}

export function orphanedSharePreparations(skill: LocalSkill, jobs: readonly OperationJob[]): OperationJob[] {
  const referenced = new Set(jobs.flatMap(job => job.intent.type === 'shareVersion' && job.intent.source.type === 'prepared'
    ? [job.intent.source.operationId] : []))
  return jobs.filter(job => job.intent.type === 'prepareVersion' && job.phase === 'complete'
    && job.intent.localSkillId === (skill.marketplaceLocalId ?? skill.id)
    && job.receipt?.clientOperationId === job.clientOperationId && !referenced.has(job.clientOperationId))
    .sort((left, right) => right.sequence - left.sequence)
}

export function resumeSharePreparation(job: OperationJob, version: ShareVersionChoice, teamId: string,
  membershipId: string, baseline: OperationShareState | undefined, previousBaseline?: OperationShareState, newId?: () => string): ShareSubmission | null {
  if (job.intent.type !== 'prepareVersion' || job.phase !== 'complete' || job.intent.versionLabel !== version.label) return null
  const target = job.intent.target
  const scope = target.type === 'libraryEntry' ? target.sharePreparation : undefined
  if (scope && (scope.teamId !== teamId || scope.membershipId !== membershipId)) return null
  const result = record(job.receipt?.result)
  if (typeof result?.skillId !== 'string' || typeof result.versionId !== 'string'
    || (version.skillId && result.skillId !== version.skillId)
    || (version.versionId !== undefined ? result.versionId !== version.versionId
      : !version.payload.expectedReceiptId || result.versionReceiptId !== version.payload.expectedReceiptId)) return null
  const submission = createShareSubmission(version, teamId, membershipId, baseline, newId)
  if (!submission) return null
  if (scope?.previousSkillId && (!previousBaseline || previousBaseline.shared || previousBaseline.membershipId !== membershipId)) return null
  const previousShare = scope?.previousSkillId && previousBaseline ? {
    skillId: scope.previousSkillId, expectedShareRevision: previousBaseline.shareRevision,
  } : undefined
  return { id: submission.id, intent: { ...submission.intent, source: {
    type: 'prepared', operationId: job.clientOperationId, expectedSkillId: version.skillId, previousShare,
  } } }
}

function ownEntry(skill: LocalSkill, userId: string, inventory: LibraryEntryList | null) {
  if (inventory?.userId !== userId || skill.libraryAccountId !== userId) return undefined
  const matches = inventory.entries.filter(entry => entry.entryId === skill.libraryEntryId)
  return matches.length === 1 && !matches[0].deleted ? matches[0] : undefined
}

export function shareAuthorSkillId(skill: LocalSkill, userId: string, inventory: LibraryEntryList | null): string | undefined {
  const binding = ownEntry(skill, userId, inventory)?.authorSkillId
  if (skill.libraryEntryId || skill.libraryAccountId) return binding ?? undefined
  if (skill.serverOwnerId === userId && !skill.accountSyncRequired && !skill.teamSharedFrom && !skill.catalogOrigin) return skill.serverId
  return undefined
}

export function canShareSkill(skill: LocalSkill, userId: string, inventory: LibraryEntryList | null): boolean {
  if (skill.isSystem || skill.catalogOrigin || (skill.libraryAccountId && skill.libraryAccountId !== userId)
    || (skill.serverOwnerId && skill.serverOwnerId !== userId)) return false
  const entry = ownEntry(skill, userId, inventory)
  const derived = skill.acquisitionSource === 'team' || skill.acquisitionSource === 'marketplace'
    || Boolean(skill.teamSharedFrom) || entry?.sourceKind === 'team' || entry?.sourceKind === 'marketplace'
  if (derived) return Boolean(entry?.authorSkillId && (!skill.serverId || skill.serverId === entry.authorSkillId))
  return skill.isOwn && !skill.accountSyncRequired
}

export function shareVersionChoice(skill: LocalSkill, userId: string, inventory: LibraryEntryList | null,
  personalPreparation = false): ShareVersionChoice | null {
  if (!canShareSkill(skill, userId, inventory) || skill.hasWorkingCopy || !skill.localPath || skill.cloudDownload) return null
  const localSkillId = skill.marketplaceLocalId ?? skill.id
  const skillId = shareAuthorSkillId(skill, userId, inventory)
  const entry = ownEntry(skill, userId, inventory)
  if (skill.libraryEntryId || skill.libraryAccountId) {
    if (!entry || entry.authorSkillId === undefined) return null
    if (entry.authorSkillId && skill.serverId && skill.serverId !== entry.authorSkillId) return null
  }
  const previousSkillId = entry?.authorSkillId === null ? skill.serverId ?? undefined : undefined
  if (entry?.authorSkillId === null && (!personalPreparation || entry.sourceKind !== 'local')) return null
  if (previousSkillId && skill.serverOwnerId !== userId) return null
  if (!entry && skill.serverId && !skillId) return null
  const matching = skill.versions.filter(version => version.isCurrent && version.version === skill.version)
  const current = matching.length === 1 ? matching[0] : undefined
  const currentReceipt = current?.receiptId && current.receiptId === skill.versionReceiptId
  if (entry && skillId && currentReceipt && skill.versionStatus === 'confirmed' && current?.formalVersionId
    && current.formalVersionId === skill.formalVersionId && current.formalLabel && current.formalLabel === skill.formalLabel) {
    return { label: current.formalLabel, localSkillId, skillId, versionId: current.formalVersionId }
  }
  const expectedReceiptId = current?.receiptId
  const expectedGitHash = current?.gitHash
  if (!skill.version || (!expectedReceiptId && !expectedGitHash)) return null
  return {
    label: skill.version, localSkillId, skillId, previousSkillId, personalPreparation: entry?.authorSkillId === null,
    target: entry ? { type: 'libraryEntry', entryId: entry.entryId, expectedRevision: entry.revision, expectedAuthorSkillId: entry.authorSkillId ?? null }
      : skillId ? { type: 'existingAuthor', skillId } : { type: 'createLibraryEntry' },
    payload: { type: 'savedVersion', expectedReceiptId, expectedGitHash },
  }
}

export function preparationFor(job: OperationJob, jobs: readonly OperationJob[]): OperationJob | undefined {
  const intent = job.intent
  if (intent.type !== 'shareVersion' || intent.source.type !== 'prepared') return undefined
  const operationId = intent.source.operationId
  return jobs.find(item => item.clientOperationId === operationId && item.intent.type === 'prepareVersion')
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

export function shareJobSkillId(job: OperationJob, preparation?: OperationJob): string | undefined {
  const intent = job.intent
  if (intent.type !== 'shareVersion') return undefined
  if (intent.source.type === 'formal') return intent.source.skillId
  const preparedId = record(preparation?.receipt?.result)?.skillId
  return intent.source.expectedSkillId ?? (typeof preparedId === 'string' ? preparedId : undefined)
}

export function isShareJobForSkill(job: OperationJob, skill: LocalSkill, preparation?: OperationJob): boolean {
  if (job.intent.type !== 'shareVersion') return false
  if (skill.serverId && shareJobSkillId(job, preparation) === skill.serverId) return true
  return preparation?.intent.type === 'prepareVersion' && preparation.intent.localSkillId === (skill.marketplaceLocalId ?? skill.id)
}

export function confirmedShare(job: OperationJob): OperationShareState | null {
  if (job.intent.type !== 'shareVersion' || job.phase !== 'complete' || job.receipt?.clientOperationId !== job.clientOperationId) return null
  const result = record(job.receipt.result)
  const current = record(result?.current)
  const historical = record(result?.resultRef)
  if (current?.shared !== true || typeof current.versionId !== 'string' || typeof current.version !== 'string'
    || !Number.isSafeInteger(current.shareRevision) || current.membershipId !== job.intent.membershipId
    || current.versionId !== historical?.versionId || current.shareRevision !== historical.revision
    || (job.intent.source.type === 'formal' && current.versionId !== job.intent.source.versionId)) return null
  return {
    shared: true, versionId: current.versionId, version: current.version,
    shareRevision: Number(current.shareRevision), membershipId: job.intent.membershipId,
  }
}

export function retryableOperation(job: OperationJob, preparation?: OperationJob): OperationJob | undefined {
  if (job.phase === 'needsAttention' && job.retryable) return job
  if (job.phase === 'pending' && preparation?.phase === 'needsAttention' && preparation.retryable) return preparation
  return undefined
}

export function shareAttentionMessage(job: OperationJob, preparation?: OperationJob) {
  switch (preparation?.phase === 'needsAttention' ? preparation.attentionReason : job.attentionReason) {
    case 'formalVersionRequired': return 'This server needs an update to publish the selected version.'
    case 'conflict': return 'Team sharing or the saved version changed. Review before sharing again.'
    case 'inputUnavailable':
    case 'dependencyUnavailable': return 'The originally selected version is unavailable. Review the saved version.'
    case 'retryLimit': return 'Connection interrupted. Retry this share.'
    default: return 'Share needs attention. Review the version and team.'
  }
}

export function shareAdmissionFailure(error: unknown, online: boolean) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/确认不一致|操作编号已用于|保存的版本.*(变化|不一致|不存在)|stale/i.test(message)) return {
    message: 'The saved version or team access changed. Review the current version before sharing.' as const, retry: false,
  }
  if (/磁盘空间|缓存|写入|disk|storage/i.test(message)) return { message: 'Could not save the share to this device. Try again.' as const, retry: true }
  if (/队列正忙|queue busy/i.test(message)) return { message: 'The local sharing queue is busy. Try again.' as const, retry: true }
  return {
    message: online ? 'Could not queue this share. Try again or reopen sharing.' as const : 'Connection interrupted. Retry this share.' as const,
    retry: true,
  }
}

export function operationDisplayState(job: OperationJob, preparation: OperationJob | undefined, online: boolean):
  'working' | 'waiting' | 'offline' | 'verify' | 'failed' | 'complete' | 'changed' {
  if (job.phase === 'complete') return job.intent.type !== 'shareVersion' || confirmedShare(job) ? 'complete' : 'changed'
  if (job.phase === 'needsAttention' || preparation?.phase === 'needsAttention') return 'failed'
  if (!online) return 'offline'
  if (job.phase === 'verify') return 'verify'
  if (job.phase === 'pending' && preparation && !preparation.receipt) return 'waiting'
  return 'working'
}
