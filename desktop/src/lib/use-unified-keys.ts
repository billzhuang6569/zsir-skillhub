import { useEffect } from 'react'
import { useStore } from '../store/index.js'
import { unifiedKeyContext, type UnifiedKeyContext } from './tauri.js'
import { ENV_READINESS_CHANGED_EVENT, UNIFIED_KEY_CONTEXT_CHANGED_EVENT, refreshUnifiedKeyContext, notifyEnvReadinessChanged } from './env-readiness.js'
import { EMPTY_UNIFIED_KEYS_STATE, keyError, keyRelationsRevision } from './unified-keys.js'
import { UNIFIED_KEY_SYNC_EVENT, type UnifiedKeySyncChange } from './env-readiness.js'

export function useUnifiedKeys(): import('./unified-keys.js').UnifiedKeysState & { reload: () => void } {
  const state = useStore(s => s.unifiedKeys)
  const owner = useStore(s => JSON.stringify([s.activeSpace?.spaceId, s.activeSpace?.generation, s.currentUser?.id, s.spacePending, s.authStatus]))
  return { ...(state.identity === owner ? state : EMPTY_UNIFIED_KEYS_STATE), reload: refreshUnifiedKeyContext }
}

/** One App subscription owns native metadata reads; consumers never poll independently. */
export function useUnifiedKeySubscription(): void {
  const owner = useStore(s => JSON.stringify([s.activeSpace?.spaceId, s.activeSpace?.generation, s.currentUser?.id, s.spacePending, s.authStatus]))
  useEffect(subscribeUnifiedKeys, [owner])
}

export function subscribeUnifiedKeys(): () => void {
  const owner = currentIdentity()
  const { activeSpace: space, spacePending } = useStore.getState()
  useStore.setState({ unifiedKeys: { ...EMPTY_UNIFIED_KEYS_STATE, identity: owner } })
  // Native key metadata is readable before the cloud session is restored; gating on
  // authStatus made Keys skeleton forever whenever the restore never settled.
  if (!space || spacePending) return () => {}
  let active = true
  let running = false
  let queued = false
  let notifying = false
  const read = async (afterWrite = false): Promise<void> => {
    if (!active) return
    if (running) { queued ||= afterWrite; return }
    running = true
    useStore.setState(s => ({ unifiedKeys: { ...s.unifiedKeys, loading: true } }))
    try {
      const value = await unifiedKeyContext(space)
      if (!active || currentIdentity() !== owner) return
      const previous = useStore.getState().unifiedKeys.context
      const changed = previous && keyRelationsRevision(previous) !== keyRelationsRevision(value)
      useStore.setState(s => ({ unifiedKeys: { ...s.unifiedKeys, identity: owner, context: previous && JSON.stringify(previous) === JSON.stringify(value) ? previous : value, loading: false, error: null } }))
      if (changed) { notifying = true; notifyEnvReadinessChanged(); notifying = false }
    } catch (e: unknown) {
      if (active && currentIdentity() === owner) useStore.setState(s => ({ unifiedKeys: { ...s.unifiedKeys, loading: false, error: keyError(e) } }))
    } finally {
      running = false
      if (queued && active) { queued = false; void read() }
    }
  }
  const refresh = (): void => { if (!notifying) void read(true) }
  const focus = (): void => { void read() }
  const syncStatus = (event: Event): void => {
    const { space: target, accountUserId, ...status } = (event as CustomEvent<UnifiedKeySyncChange>).detail
    if (!active || currentIdentity() !== owner || target.spaceId !== space.spaceId || target.generation !== space.generation || accountUserId !== useStore.getState().currentUser?.id) return
    useStore.setState(s => ({ unifiedKeys: { ...s.unifiedKeys, ...status } }))
  }
  void read()
  window.addEventListener(ENV_READINESS_CHANGED_EVENT, refresh)
  window.addEventListener(UNIFIED_KEY_CONTEXT_CHANGED_EVENT, refresh)
  window.addEventListener('focus', focus)
  window.addEventListener(UNIFIED_KEY_SYNC_EVENT, syncStatus)
  return () => { active = false; window.removeEventListener(ENV_READINESS_CHANGED_EVENT, refresh); window.removeEventListener(UNIFIED_KEY_CONTEXT_CHANGED_EVENT, refresh); window.removeEventListener('focus', focus); window.removeEventListener(UNIFIED_KEY_SYNC_EVENT, syncStatus) }
}
function currentIdentity(): string {
  const s = useStore.getState()
  return JSON.stringify([s.activeSpace?.spaceId, s.activeSpace?.generation, s.currentUser?.id, s.spacePending, s.authStatus])
}
