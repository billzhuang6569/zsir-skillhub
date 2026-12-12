import type { LocalInferenceAgent, LocalInferenceProbe, LocalInferenceWorkerStatus, SpaceHandle } from './tauri.js'

export type LocalInferencePreference = { enabled: boolean; agent: LocalInferenceAgent; autoAnalyze: boolean }
const DEFAULT: LocalInferencePreference = { enabled: false, agent: 'claude', autoAnalyze: true }
export const LOCAL_INFERENCE_PREFERENCE_EVENT = 'skillhub-local-inference-preference'
function preferenceKey(space: SpaceHandle, userId: string): string {
  return `skillhub.local-inference.v1:${JSON.stringify([space.spaceId, userId])}`
}
export function readLocalInferencePreference(space: SpaceHandle, userId: string): LocalInferencePreference {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(preferenceKey(space, userId)) ?? 'null')
    if (value && typeof value === 'object' && 'enabled' in value && typeof value.enabled === 'boolean'
      && 'agent' in value && (value.agent === 'claude' || value.agent === 'codex')) return {
        enabled: value.enabled, agent: value.agent, autoAnalyze: !('autoAnalyze' in value) || value.autoAnalyze !== false,
      }
  } catch { /* A missing/corrupt preference leaves paid local inference disabled. */ }
  return { ...DEFAULT }
}
export function saveLocalInferencePreference(space: SpaceHandle, userId: string, value: LocalInferencePreference): void {
  localStorage.setItem(preferenceKey(space, userId), JSON.stringify(value))
  window.dispatchEvent(new Event(LOCAL_INFERENCE_PREFERENCE_EVENT))
}
export function setLocalAutoAnalyze(space: SpaceHandle, userId: string, autoAnalyze: boolean): LocalInferencePreference {
  const preference = { ...readLocalInferencePreference(space, userId), autoAnalyze }
  saveLocalInferencePreference(space, userId, preference)
  return preference
}

let worker: LocalInferenceWorkerStatus | null = null
let completionScope = ''
const completedEvents = new Set<number>()
const workerListeners = new Set<() => void>()
export function subscribeLocalWorker(listener: () => void): () => void {
  workerListeners.add(listener)
  return () => { workerListeners.delete(listener) }
}
export function isCurrentWorkerEvent(event: LocalInferenceWorkerStatus, space: SpaceHandle | null, userId: string | undefined): boolean {
  return Boolean(space && event.space.spaceId === space.spaceId && event.space.generation === space.generation && event.userId === userId)
}
export function acceptLocalWorkerStatus(event: LocalInferenceWorkerStatus, space: SpaceHandle | null, userId: string | undefined): boolean {
  if (!isCurrentWorkerEvent(event, space, userId)) return false
  if (!worker || !isCurrentWorkerEvent(worker, space, userId) || event.revision > worker.revision) {
    worker = event
    workerListeners.forEach(listener => listener())
  }
  // Status snapshots omit skillId. A completion can arrive after its snapshot
  // (or even a newer running status); refresh once without rolling status back.
  const scope = JSON.stringify([event.space.spaceId, event.space.generation, event.userId])
  if (scope !== completionScope) { completionScope = scope; completedEvents.clear() }
  if (!event.skillId || completedEvents.has(event.revision)) return false
  completedEvents.add(event.revision)
  return true
}
export function localWorkerSnapshot(space: SpaceHandle, userId: string): LocalInferenceWorkerStatus | null {
  return worker && isCurrentWorkerEvent(worker, space, userId) ? worker : null
}
export function canApplyLocalAnalysisRefresh<T extends { updatedAt?: string }>(current: T, captured: T | undefined, updatedAt: string): boolean {
  if (current !== captured) return false
  const incoming = Date.parse(updatedAt)
  const previous = current.updatedAt ? Date.parse(current.updatedAt) : 0
  return Number.isFinite(incoming) && (!Number.isFinite(previous) || incoming >= previous)
}
const WORKER_REASONS: Record<string, string> = {
  CHECKING: 'Checking Claude Code', PROBE_REQUIRED: 'Check Claude Code again', BUSY: 'A check or test is running',
  CAPABILITY_MISSING: 'This instance does not support local auto-analysis. Upgrade it and reopen the app.',
  INSTANCE_AI_CONFIGURED: 'Instance AI is configured. Checking again in 10 minutes.',
  INSTANCE_MISMATCH: 'Instance identity mismatch. Reconnect and try again.', INVALID_LEASE: 'Invalid lease format. Upgrade the instance.',
  SIGN_IN_REQUIRED: 'Sign in to this space again', NETWORK: 'Connection failed. Retrying automatically.',
  INTERRUPTED: 'Auto-analysis was interrupted repeatedly and paused. Click Continue to retry.',
  INTERRUPTION_BACKOFF: 'Auto-analysis was interrupted. Retry after at least 30 seconds.',
}
export function localWorkerText(status: LocalInferenceWorkerStatus | null, autoAnalyze: boolean): string {
  if (!autoAnalyze) return 'Paused · Auto-analysis is paused'
  if (!status) return 'Loading auto-analysis status…'
  let reason = WORKER_REASONS[status.pausedReason ?? ''] ?? (status.lastError ? localInferenceError(status.lastError) : 'Waiting for check')
  if (status.state === 'paused' && status.pausedReason === 'PROBE_REQUIRED' && status.lastError) {
    reason += ` (${localInferenceError(status.lastError).replace(/\.$/, '')})`
  }
  switch (status.state) {
    case 'off': return 'Auto-analysis is off'
    case 'idle': return 'Idle · No Skills or avatar prompts awaiting analysis'
    case 'running': return 'Running'
    case 'paused': return `Paused · ${reason}`
    case 'unavailable': return `Unavailable · ${reason}`
    case 'error': return `Temporarily failed · ${reason}`
  }
}
export function localWorkerCounts(status: LocalInferenceWorkerStatus | null): string {
  return `This session: ${status?.analyzed ?? 0} Skills analyzed, ${status?.drafted ?? 0} avatar prompts drafted, ${status?.failed ?? 0} failed`
}
export const LOCAL_INFERENCE_ERRORS: Record<string, string> = {
  LOCAL_AGENT_MANAGED_MCP: 'Your organization manages MCP, so local inference cannot run in isolation. Use instance AI or contact your administrator.',
  LOCAL_AGENT_SOCKS_PROXY: 'Claude Code does not support SOCKS proxies. Configure an HTTP proxy in your terminal and restart the app.',
  NOT_INSTALLED: 'No runnable CLI found. Installing the desktop app does not install the CLI.',
  EXECUTABLE: 'Could not verify the CLI executable or system working directory.',
  SHIM_UNSUPPORTED: 'Could not safely resolve the npm launcher. Install the native CLI or use a standard npm installation.',
  VERSION_UNSUPPORTED: 'Claude Code 2.1.300 or later within the 2.1 series is supported.',
  ISOLATION_UNSUPPORTED: 'This version of Codex cannot disable user instructions and MCP connectors, so local analysis is unavailable.',
  NOT_LOGGED_IN: 'Sign in to Claude Code in your terminal, then check again.',
  SPAWN: 'Could not start the CLI or isolate its process.', IO: 'CLI input or output failed. Check again.',
  TIMEOUT: 'The local task exceeded 60 seconds and was stopped.', CANCELLED: 'The local task was canceled.',
  TERMINATION_FAILED: 'The system could not terminate the entire CLI process tree. Check for remaining processes.',
  OUTPUT_LIMIT: 'CLI output exceeded the safety limit and was stopped.', EXIT: 'The CLI exited unexpectedly. Check your terminal sign-in.',
  INVALID_JSON: 'The CLI did not return valid JSON.', MODEL_ERROR: 'The CLI reported a failure. Try again later.',
  INVALID_RESULT: 'The result failed format or safety checks and was discarded.', INVALID_INPUT: 'The task input or format is invalid.',
  BUSY: 'A local task, check, or test is already running. Try again later.', STALE_SPACE: 'The space or account changed. The result was discarded.',
  UNAVAILABLE: 'Prerequisites were not met, so this check was skipped.', MODELS_UNSUPPORTED: 'This CLI does not provide a model list.',
}
export function localInferenceError(error: unknown): string {
  const code = typeof error === 'string' ? error : error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  return LOCAL_INFERENCE_ERRORS[code] ?? 'Local check or analysis failed. Check again.'
}
export function localInferenceStatus(probe: LocalInferenceProbe): string {
  if (probe.available) return 'Available'
  switch (probe.reason) {
    case 'NOT_INSTALLED': return 'Not installed'
    case 'NOT_LOGGED_IN': return 'Not signed in'
    case 'VERSION_UNSUPPORTED': return 'Unsupported version'
    case 'ISOLATION_UNSUPPORTED': return 'Cannot disable user settings'
    default: return 'Unavailable'
  }
}
export function canTestLocalInference(probes: LocalInferenceProbe[], agent: LocalInferenceAgent, busy: boolean): boolean {
  return !busy && probes.some(probe => probe.agent === agent && probe.available)
}
