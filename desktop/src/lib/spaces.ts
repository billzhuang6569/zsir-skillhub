import { t } from './i18n.ts'
import { invoke } from '@tauri-apps/api/core'
import { flushOrganizerSave, useStore } from '../store/index.js'
import { authState, type SpaceHandle } from './tauri.js'
import { apiCandidate, apiGetMe, ApiError, notifyApiUnauthorized, type ApiAuthUser, type ApiHealth } from './api.js'
import { spaceProfile } from './space-capabilities.js'
import { DOC_LINKS } from './docs.js'

export const SPACE_SWITCH_VIEW_KEY = 'skillhub-space-switch-view'

export function selectedServiceProfile(space: SpaceHandle | null, requested?: ReturnType<typeof spaceProfile>): ReturnType<typeof spaceProfile> {
  return requested ?? spaceProfile(space)
}

export function displayServerAddress(address: string): string {
  return address.trim().replace(/\/+$/, '')
}

export type ConnectionReport = {
  origin: string | null
  checks: Array<{ item: string; state: 'pass' | 'actionRequired' | 'blocked' | 'unavailable'; message: string }>
  error: { code: string; message: string } | null
  info: ApiHealth | null
  deployment: { profile: 'official' | 'local' | 'selfhost'; origin?: string } | null
  rebind?: { previousOrigin: string; active: boolean } | null
}

type RebindLoginStatus = 'verified' | 'invalid' | 'unavailable'

export function rebindOutcome(input: {
  active: boolean
  beforeUserId: string | null
  afterUserId: string | null
  origin: string
  verification?: RebindLoginStatus
}): { action: 'close' | 'login'; message: string } {
  if (!input.active) return { action: 'login', message: t("Switched to the new address. Your data is preserved. Sign in to this instance.") }
  const message = t("Switched to {origin}. Your data is preserved", { origin: input.origin })
  if (!input.beforeUserId) return { action: 'close', message }
  if (input.afterUserId !== input.beforeUserId || input.verification === 'invalid') {
    return { action: 'login', message: t("Switched to the new address. Your data is preserved, but your session expired. Sign in again.") }
  }
  return { action: 'close', message: input.verification === 'verified'
    ? t("Switched to {origin}. Your data and session are preserved.", { origin: input.origin })
    : `${message}. Unable to verify your session. We will retry automatically.` }
}

export async function verifyReboundLogin(space: SpaceHandle, userId: string): Promise<RebindLoginStatus> {
  try {
    const { user } = await apiGetMe({ space, timeoutMs: 10_000 })
    if (user.id === userId) return 'verified'
    await notifyApiUnauthorized(space)
    return 'invalid'
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      if (error.status === 401) return 'invalid'
      if (error.kind === 'aborted') {
        const current = await authState()
        // The concurrent session restore may have already handled a 401.
        if (current.spaceId === space.spaceId && !current.pending && !current.userId) return 'invalid'
      }
      if (error.kind === 'network' || error.kind === 'timeout' || (error.status !== null && error.status >= 500)) return 'unavailable'
    }
    throw error
  }
}

export const SELF_HOST_DOCS = DOC_LINKS.connect
export const SETUP_CODE_DOCS = DOC_LINKS.setup
export const CONNECTION_ITEMS = [
  ['security', 'Connection security'], ['version', 'Version compatibility'], ['instance', 'Instance status'],
  ['auth', 'Sign-in methods'], ['ai', 'AI service'], ['avatars', 'Skill avatars'],
] as const

export function connectionChecks(report: ConnectionReport | null): ConnectionReport['checks'] {
  return CONNECTION_ITEMS.map(([item]) => {
    const check = report?.checks.find(check => check.item === item)
      ?? { item, state: 'unavailable' as const, message: t("Not checked") }
    if (check.message === '\u975e\u672c\u673a\u56de\u73af\u5730\u5740\u5fc5\u987b\u4f7f\u7528 HTTPS，\u8bf7\u68c0\u67e5\u670d\u52a1\u5668\u5730\u5740') return { ...check, message: t("HTTPS required. HTTP is allowed only for loopback addresses such as localhost, 127/8, and ::1. Configure HTTPS for other addresses.") }
    if ((item === 'ai' || item === 'avatars') && check.state === 'pass' && (report?.info?.features?.[item] === false || check.message === '\u672a\u914d\u7f6e')) {
      return { ...check, state: 'actionRequired', message: t("Not configured") }
    }
    if (item === 'avatars' && check.state === 'pass' && report?.info?.features?.avatars) return { ...check, message: t("Enabled") }
    return check
  })
}

export function setupErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return t("Incorrect setup code. Check it and try again.")
    if (error.status === 410) return t("Setup code expired or is invalid. Restart the service in the server terminal to get a new code.")
    if (error.status === 429) return error.retryAfterSeconds ? t("Too many requests. Try again in {retryAfterSeconds} seconds.", { retryAfterSeconds: error.retryAfterSeconds }) : t("Too many requests. Try again later.")
  }
  return error instanceof Error ? error.message : String(error)
}

export type SelfhostCredentials = { email: string; password: string; displayName?: string; code?: string; inviteCode?: string }
export async function authenticateSelfhost(space: SpaceHandle, mode: 'setup' | 'login' | 'register', fields: SelfhostCredentials, onInitialized: () => void = () => {}): Promise<{ user: ApiAuthUser; initialized: boolean }> {
  let initialized = false
  try {
    await apiCandidate(space, mode === 'setup' ? '/setup/admin' : mode === 'register' ? '/auth/register' : '/auth/login', fields)
    initialized = mode === 'setup'
    if (initialized) onInitialized()
  } catch (error: unknown) {
    if (mode !== 'setup' || (error instanceof ApiError && error.status !== 409 && error.kind === 'http')) throw error
    const status = await apiCandidate<{ initialized: boolean }>(space, '/setup/status')
    if (!status.initialized) throw error
    onInitialized()
    if (error instanceof ApiError && error.status === 409) throw new ApiError('http', t("This instance is already initialized. Sign in with an administrator account."), { status: 409 })
    // A lost create response is reconciled once; never repeat setup.admin.
    await apiCandidate(space, '/auth/login', { email: fields.email, password: fields.password })
    initialized = true
  }
  if (mode === 'setup' && !(await apiCandidate<{ initialized: boolean }>(space, '/setup/status')).initialized) throw new Error(t("Instance initialization status is unconfirmed. Test again."))
  const { user } = await apiCandidate<{ user: ApiAuthUser }>(space, '/auth/me')
  return { user, initialized }
}

export async function testSpaceConnection(target: string): Promise<ConnectionReport> {
  return invoke('test_space_connection', { target })
}

export type SpaceCommitChoice = '\u8fc1\u79fb\u5e76\u5207\u6362' | '\u53ea\u5207\u6362' | '\u53d6\u6d88'
export type BeforeSpaceCommit = (source: SpaceHandle, target: SpaceHandle) => Promise<SpaceCommitChoice>

export async function switchSpace(
  source: SpaceHandle,
  target: string,
  authenticate: (candidate: SpaceHandle) => Promise<void>,
  beforeCommit: BeforeSpaceCommit,
  rebind = false,
): Promise<SpaceHandle | null> {
  useStore.setState({ spacePending: true })
  let candidate: SpaceHandle | null = null
  let committed = false
  try {
    await flushOrganizerSave(true)
    candidate = await invoke<SpaceHandle>('begin_space_switch', { space: { spaceId: source.spaceId, generation: source.generation }, target, rebind })
    if (target !== 'local' && !rebind) await authenticate(candidate)
    if (await beforeCommit(source, candidate) === '\u53d6\u6d88') return null
    const result = await invoke<SpaceHandle>('commit_space_switch', { space: candidate })
    committed = true
    return result
  } finally {
    try {
      if (!committed && candidate) await invoke('cancel_space_switch', { space: candidate })
    } finally {
      window.dispatchEvent(new Event('skillhub-space-refresh'))
    }
  }
}
