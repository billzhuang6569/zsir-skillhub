import { invoke } from '@tauri-apps/api/core'
import { isWorkspaceBusy, userMessage } from './user-message.ts'
import { t } from './i18n.ts'
export const AUTH_TOKEN_STORAGE_KEY = 'yitan-skillhub.auth-token.v1'

export type AuthUser = {
  id: string
  email: string
  displayName: string
  avatarUrl?: string | null
  yitanAccountLinked?: boolean
}

export type LoginFields = {
  email: string
  password: string
}

export type RegisterFields = LoginFields & {
  displayName: string
}

export type AuthFieldErrors = Partial<Record<keyof RegisterFields, string>>

type TokenStorage = Pick<Storage, 'getItem' | 'removeItem'>
let legacySessionObserved = false
export function hadLegacySession(): boolean { return legacySessionObserved }
function defaultStorage(): TokenStorage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

/** The sole upgrade bridge: a rejected legacy token is deleted; transport failure retries next launch. */
export async function importLegacyAuth(
  importToken: (token: string) => Promise<boolean> = token => invoke<boolean>('import_legacy_auth', { token }),
  storage: TokenStorage | null = defaultStorage(),
): Promise<void> {
  const token = storage?.getItem(AUTH_TOKEN_STORAGE_KEY)?.trim()
  if (!token) return
  legacySessionObserved = true
  await importToken(token)
  storage?.removeItem(AUTH_TOKEN_STORAGE_KEY)
}

export function deleteLegacyAuth(storage: TokenStorage | null = defaultStorage()): void {
  storage?.removeItem(AUTH_TOKEN_STORAGE_KEY)
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function validEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

export function validateLoginFields(fields: LoginFields): AuthFieldErrors {
  const errors: AuthFieldErrors = {}
  const email = normalizeEmail(fields.email)
  if (!email) errors.email = 'Enter your email address'
  else if (!validEmail(email)) errors.email = 'Enter a valid email address'

  if (!fields.password) errors.password = 'Enter your password'
  else if (fields.password.length < 6) errors.password = 'Password must be at least 6 characters'
  else if (fields.password.length > 128) errors.password = 'Password must be at most 128 characters'
  return errors
}

export function validateRegisterFields(fields: RegisterFields): AuthFieldErrors {
  const errors = validateLoginFields(fields)
  const displayName = fields.displayName.trim()
  if (!displayName) errors.displayName = 'Enter a display name'
  else if (displayName.length > 50) errors.displayName = 'Display name must be at most 50 characters'
  return errors
}

export function authErrorMessage(error: unknown): string {
  if (isWorkspaceBusy(error)) return userMessage(error)
  const message = error instanceof Error ? error.message : String(error)
  if (message === '一探账号登录已取消') return t("Sign-in canceled. You can try again.")
  if (message === '请先在一探账号门户验证邮箱') return t("Verify your email in the Yitan portal, then sign in again on this device.")
  if (message === '此邮箱已有 SkillHub 账号，请先用原账号登录后完成一次绑定') return t("This email already has a SkillHub account. Choose Migrate legacy account in the SkillHub sign-in window to link it.")
  if (message === '一探账号授权未完成，请重新登录') return t("Authorization failed. Sign in again.")
  if (message.startsWith('等待登录已超时')) return t("Sign-in timed out. Finish any email verification or password reset, then sign in again on this device.")
  if (message === 'Invalid invitation code') return 'Invalid invitation code. Check with your inviter.'
  if (message === 'Invalid email or password') return 'Incorrect email or password'
  if (message === 'Email already registered') return 'This email is already registered. Sign in instead.'
  if (message === 'Unauthorized') return 'Your session has expired. Sign in again.'
  if (message === 'Too many attempts. Try again later.') return 'Too many attempts. Try again later.'
  if (message === 'Invalid registration data') return 'Check your registration details and try again'
  if (message === 'Invalid login data') return 'Check your login details and try again'
  if (message === 'LEGACY_LOGIN_MIGRATION_ONLY' || message === 'Legacy login is limited to approved account migration') return 'Migration is not yet available for this account. Try again later.'
  if (message === 'LOCAL_REGISTRATION_DISABLED' || message === 'Local registration is disabled') return 'Create a new account in the Yitan account portal'
  return message || 'Request failed. Try again later.'
}

export function userInitials(user: Pick<AuthUser, 'displayName' | 'email'>): string {
  const name = user.displayName.replace(/\s+/g, '')
  if (name) return Array.from(name).slice(0, 2).join('').toUpperCase()
  return user.email.slice(0, 1).toUpperCase()
}
