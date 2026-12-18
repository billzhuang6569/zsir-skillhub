import { useStore } from '../store/index.js'
import { currentSpace, getLocalSkill, type SpaceHandle } from './tauri.js'

// Invalidate A -> B -> A too, even if a caller reused the same space handle.
let epoch = 0
useStore.subscribe((state, previous) => {
  if (state.activeSpace?.spaceId !== previous.activeSpace?.spaceId
    || state.activeSpace?.generation !== previous.activeSpace?.generation
    || state.currentUser?.id !== previous.currentUser?.id
    || state.spacePending !== previous.spacePending) epoch++
})

export type SessionScope = { space: SpaceHandle | null; accountId: string | null; epoch: number }

export function captureSessionScope(): SessionScope {
  const state = useStore.getState()
  return { space: state.activeSpace, accountId: state.currentUser?.id ?? null, epoch }
}

export function useSessionEpoch(): number {
  return useStore(() => epoch)
}

export function sessionScopeMatches(scope: SessionScope): boolean {
  const state = useStore.getState()
  return scope.epoch === epoch && !state.spacePending && scope.space?.spaceId === state.activeSpace?.spaceId
    && scope.space?.generation === state.activeSpace?.generation
    && scope.accountId === (state.currentUser?.id ?? null)
}

export class StaleSessionError extends Error {
  static readonly message = 'Space or account switched; previous request discarded.'
  constructor() { super(StaleSessionError.message) }

  static matches(error: unknown): boolean {
    const message = error instanceof Error ? error.message : error
    return error instanceof StaleSessionError || message === StaleSessionError.message
      || message === '账号或空间已切换，请通过同步核对已提交的版本'
  }
}

/** The native session can advance before its change event reaches the store. */
export async function requireSessionSpace(scope: SessionScope): Promise<SpaceHandle> {
  const space = await currentSpace()
  if (!sessionScopeMatches(scope) || !scope.space
    || space.spaceId !== scope.space.spaceId || space.generation !== scope.space.generation) {
    throw new StaleSessionError()
  }
  return scope.space
}

/** Bind both sides of a refresh to the operation's original native generation. */
export async function getSessionLocalSkill(skillId: string, scope: SessionScope = captureSessionScope()): ReturnType<typeof getLocalSkill> {
  const local = await getLocalSkill(skillId, await requireSessionSpace(scope))
  await requireSessionSpace(scope)
  return sessionScopeMatches(scope) ? local : null
}

export async function sessionSpaceMatches(scope: SessionScope): Promise<boolean> {
  try { await requireSessionSpace(scope); return sessionScopeMatches(scope) }
  catch { return false }
}
