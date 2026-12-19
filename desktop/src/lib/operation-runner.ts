import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { SpaceHandle } from './tauri.js'

export type OperationAvatarTarget =
  | { type: 'author'; skillId: string }
  | { type: 'libraryEntry'; entryId: string; authorSkillId?: string | null; entryRevision: number }
export type OperationLocalAvatarTarget = { type: 'local'; skillId: string; avatarLocalId: string }

export type OperationVersionTarget =
  | { type: 'libraryEntry'; entryId: string; expectedRevision: number; expectedAuthorSkillId?: string | null;
      sharePreparation?: { teamId: string; membershipId: string; previousSkillId?: string } }
  | { type: 'existingAuthor'; skillId: string }
  | { type: 'createLibraryEntry' }

export type OperationShareSource =
  | { type: 'formal'; skillId: string; versionId: string }
  | { type: 'prepared'; operationId: string; expectedSkillId?: string;
      previousShare?: { skillId: string; expectedShareRevision: number } }

export type OperationIntent =
  | { type: 'setAvatar'; target: OperationAvatarTarget | OperationLocalAvatarTarget; expectedRevision: number | null }
  | { type: 'restoreAvatar'; target: OperationAvatarTarget; expectedRevision: number | null }
  | { type: 'selectAvatarHistory'; target: OperationAvatarTarget; expectedRevision: number; historyId: string }
  | { type: 'prepareVersion'; localSkillId: string; target: OperationVersionTarget; versionLabel: string }
  | { type: 'shareVersion'; source: OperationShareSource; teamId: string; expectedShareRevision: number; membershipId: string }

export type OperationPayload =
  | { type: 'avatar'; imageBase64: string }
  | { type: 'frozen'; snapshotId: string }
  | { type: 'savedVersion'; expectedReceiptId?: string; expectedGitHash?: string }

export type OperationJob = {
  clientOperationId: string
  intent: OperationIntent
  boundAvatarTarget?: OperationAvatarTarget
  receipt: { clientOperationId: string; result: unknown } | null
  phase: 'pending' | 'verify' | 'project' | 'complete' | 'cancelled' | 'needsAttention'
  attempts: number
  createdAtMs?: number
  nextAttemptAtMs: number
  sequence: number
  firstDispatchAtMs: number | null
  dispatchRevision: number | null
  retryable: boolean
  attentionReason?: string | null
}

export type OperationShareState = {
  shared: boolean
  versionId: string | null
  version: string | null
  shareRevision: number
  membershipId: string
}

export async function enqueueOperation(space: SpaceHandle, clientOperationId: string, intent: OperationIntent, payload?: OperationPayload): Promise<OperationJob> {
  return invoke('operation_enqueue', { space, clientOperationId, intent, ...(payload ? { payload } : {}) })
}

export type ShareOperationRequest = { id: string; intent: Extract<OperationIntent, { type: 'shareVersion' }> }
export type SharePreparationRequest = { id: string; intent: Extract<OperationIntent, { type: 'prepareVersion' }>; payload: Extract<OperationPayload, { type: 'savedVersion' }> }

export async function enqueueShareOperation(space: SpaceHandle, share: ShareOperationRequest & { prepare?: SharePreparationRequest }, additionalShares: ShareOperationRequest[]): Promise<OperationJob> {
  return invoke('operation_enqueue_share', {
    space, clientOperationId: share.id, intent: share.intent, preparation: share.prepare ?? null, additionalShares,
  })
}

export async function listOperationJobs(space: SpaceHandle): Promise<OperationJob[]> {
  return invoke('operation_jobs', { space })
}

export async function retryOperation(space: SpaceHandle, clientOperationId: string): Promise<OperationJob> {
  return invoke('operation_retry', { space, clientOperationId })
}

export async function cancelOperation(space: SpaceHandle, clientOperationId: string): Promise<void> {
  return invoke('operation_cancel', { space, clientOperationId })
}

export async function wakeOperations(space: SpaceHandle): Promise<void> {
  return invoke('operation_wake', { space })
}

export async function readOperationShareState(space: SpaceHandle, skillId: string, teamId: string): Promise<OperationShareState> {
  return invoke('operation_share_state', { space, skillId, teamId })
}

export async function listenOperationChanges(space: SpaceHandle, onChange: () => void): Promise<UnlistenFn> {
  return listen<SpaceHandle>('operations-changed', ({ payload }) => {
    if (payload.spaceId === space.spaceId && payload.generation === space.generation) onChange()
  })
}
