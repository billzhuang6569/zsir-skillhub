import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { apiLogout, apiLogoutAll, apiUpdateProfile, sameSpace, ApiError } from '../lib/api.js'
import { browserCacheStorage, clearTeamSharedCache } from '../lib/team-shared-cache.js'
import {
  cancelYitanPortalAuth,
  authState,
  openYitanAccountPortal,
  startYitanPortalAuth,
} from '../lib/tauri.js'
import { useStore } from '../store/index.js'
import AvatarUploader from './AvatarUploader.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import './AccountSettings.css'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { authErrorMessage } from '../lib/auth.js'

type Editor = 'profile' | null

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'Invalid profile data') return t("Invalid profile data. Check your details and try again.")
  if (message === 'Too many attempts. Try again later.') return t("Too many attempts. Try again later.")
  if (message === 'Unauthorized') return t("Your session has expired. Sign in again.")
  return message || t("Something went wrong. Try again later.")
}

export default function AccountSettings() {
  useI18n()
  const capabilities = useSpaceCapabilities()
  const currentUser = useStore((state) => state.currentUser)
  const updateCurrentUser = useStore((state) => state.updateCurrentUser)
  const setAuthSession = useStore((state) => state.setAuthSession)
  const clearAuthSession = useStore((state) => state.clearAuthSession)
  const authStatus = useStore((state) => state.authStatus)
  const promptForAuth = useStore((state) => state.promptForAuth)
  const [editor, setEditor] = useState<Editor>(null)
  const [displayName, setDisplayName] = useState(currentUser?.displayName ?? '')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [linking, setLinking] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const linkCommandActive = useRef(false)

  useEffect(() => {
    setDisplayName(currentUser?.displayName ?? '')
  }, [currentUser])

  useEffect(() => () => {
    if (linkCommandActive.current) void cancelYitanPortalAuth().catch(() => undefined)
  }, [])

  if (!currentUser) return <div className="account-settings">
    <div className="settings-row account-summary account-summary-guest">
      <span className="account-guest-avatar" aria-hidden="true">{t("G")}</span>
      <div className="settings-row-info">
        <b>{authStatus === 'restoring' ? t("Restoring Session…") : t("Not Signed In")}</b>
        <span>{t("Local skills work offline. Sign in to sync across devices and collaborate with teams.")}</span>
      </div>
      <button
        type="button"
        className="btn btn-obsidian btn-sm"
        disabled={authStatus === 'restoring'}
        onClick={() => promptForAuth({ reason: t("Sign in to manage your account and teams"), intent: { kind: 'account' } })}
      >{authStatus === 'restoring' ? t("Restoring…") : t("Sign In")}</button>
    </div>
  </div>

  const busy = saving || linking || signingOut

  const switchEditor = (next: Editor): void => {
    setEditor(next)
    setError(null)
    setDisplayName(currentUser.displayName)
  }

  const saveProfile = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const name = displayName.trim()
    if (!name) { setError(t("Display name is required")); return }
    if (name.length > 50) { setError(t("Display name must be 50 characters or fewer")); return }
    setSaving(true)
    setError(null)
    try {
      const { user } = await apiUpdateProfile({ displayName: name })
      updateCurrentUser(user)
      setEditor(null)
      toast(t("Profile updated"))
    } catch (requestError: unknown) {
      setError(messageOf(requestError))
    } finally {
      setSaving(false)
    }
  }

  const persistAvatar = async (avatarUrl: string | null): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      const { user } = await apiUpdateProfile({ avatarUrl })
      updateCurrentUser(user)
      toast(avatarUrl ? t("Avatar updated") : t("Avatar removed"))
    } finally {
      setSaving(false)
    }
  }

  const openAccountPortal = async (): Promise<void> => {
    setError(null)
    try {
      await openYitanAccountPortal()
    } catch (requestError: unknown) {
      const message = messageOf(requestError)
      setError(message)
      toast(t("Could not open the Yitan account portal: {message}", { message: message }), 'error')
    }
  }

  const linkYitanAccount = async (): Promise<void> => {
    const previousSpace = useStore.getState().authSpace
    setLinking(true)
    linkCommandActive.current = true
    setError(null)
    try {
      const session = await startYitanPortalAuth('link', currentUser.id)
      const state = await authState()
      if (!sameSpace(state, session.space) || state.userId !== session.user.id) {
        throw new Error(t("The SkillHub account changed during linking. Try again."))
      }
      setAuthSession(session.user, session.space)
      toast(t("Yitan account linked"))
    } catch (requestError: unknown) {
      const message = authErrorMessage(requestError)
      if (message.startsWith('\u65e0\u6cd5\u4fdd\u5b58\u672c\u673a\u767b\u5f55\u72b6\u6001\uff1a') && sameSpace(useStore.getState().authSpace, previousSpace)) {
        clearAuthSession()
        promptForAuth({ reason: t("Account linked, but local account sync failed. Sign in again."), intent: { kind: 'account' } })
        toast(t("Account linked, but local account sync failed. Signed out."), 'warn')
      }
      setError(message)
    } finally {
      linkCommandActive.current = false
      setLinking(false)
    }
  }

  const signOut = async (): Promise<void> => {
    const previousSpace = useStore.getState().authSpace
    const previousUserId = useStore.getState().currentUser?.id
    // Signing out forgets this account's cached team lists (#629).
    const forgetCaches = (): void => {
      if (previousSpace && previousUserId) clearTeamSharedCache(browserCacheStorage(), previousSpace.spaceId, previousUserId)
    }
    setSigningOut(true)
    try {
      if (capabilities.profile === 'official') await apiLogoutAll()
      else await apiLogout()
      const state = await authState()
      forgetCaches()
      if (!state.userId && !state.pending) clearAuthSession()
      toast(t("Signed out of all devices. All previous server sessions were revoked."))
    } catch (requestError: unknown) {
      if (requestError instanceof ApiError && requestError.status === 401) {
        const state = await authState()
        forgetCaches()
        if (!state.userId && !state.pending) clearAuthSession()
        toast(t("Session expired. Local account cleared."), 'warn')
      } else if (messageOf(requestError).startsWith('\u65e0\u6cd5\u4fdd\u5b58\u672c\u673a\u767b\u5f55\u72b6\u6001\uff1a') && sameSpace(useStore.getState().authSpace, previousSpace)) {
        forgetCaches()
        clearAuthSession()
        promptForAuth({ reason: t("Signed out on the server, but local account sync failed. Sign in again."), intent: { kind: 'account' } })
        toast(t("Signed out on the server, but local account sync failed."), 'warn')
      } else {
        toast(t("Sign-out failed: {value}", { value: messageOf(requestError) }), 'error')
      }
    } finally {
      setSigningOut(false)
    }
  }

  return (
    <div className={`account-settings${capabilities.profile === 'selfhost' ? ' account-settings-selfhost' : ''}`}>
      <div className="settings-row account-summary">
        <AvatarUploader
          avatarUrl={currentUser.avatarUrl}
          fallbackText={currentUser.displayName || currentUser.email}
          label={t("Profile avatar")}
          className="account-avatar-uploader"
          disabled={busy || !capabilities.avatarUpload}
          onPersist={persistAvatar}
          onError={(message) => { setError(message); toast(t("Avatar update failed: {message}", { message: message }), 'error') }}
        />
        <div className="settings-row-info">
          <b><span className="account-name">{capabilities.profile === 'selfhost' ? t("Current Account") : currentUser.displayName}</span><span className="inline-status online">{t("Signed In")}</span></b>
          <span>{currentUser.email} · {capabilities.profile === 'selfhost' ? currentUser.marketplaceRole === 'admin' ? t("Admin") : t("Member") : currentUser.yitanAccountLinked ? t("Yitan OIDC") : t("SkillHub Account")}</span>
        </div>
        <div className="account-actions">
          {capabilities.profile === 'official' && currentUser.yitanAccountLinked !== true && <button type="button" className="btn btn-obsidian btn-sm" disabled={saving || signingOut} onClick={() => linking ? void cancelYitanPortalAuth().catch(() => undefined) : void linkYitanAccount()}>{linking ? t("Cancel Link") : t("Link Yitan ID")}</button>}
          <button type="button" className="btn btn-white btn-sm" disabled={busy} aria-expanded={editor === 'profile'} aria-controls="account-profile-editor" onClick={() => switchEditor(editor === 'profile' ? null : 'profile')}><Icon name="pencil" size={12} />{t("Edit Profile")}</button>
          {capabilities.profile === 'official' && <button type="button" className="btn btn-white btn-sm" disabled={busy} onClick={() => void openAccountPortal()}><Icon name="external-link" size={12} />{t("Account Portal")}</button>}
          <button type="button" className="btn btn-danger-soft btn-sm" title={t("Revoke business sessions on this server across all devices")} disabled={busy} onClick={() => void signOut()}><Icon name="log-out" size={12} />{signingOut ? t("Signing out…") : t("Sign Out All Devices")}</button>
        </div>
      </div>

      {error && editor === null && <p className="account-error account-error-standalone" role="alert">{error}</p>}
      {editor === 'profile' && (
        <form id="account-profile-editor" className="account-editor account-editor-profile" onSubmit={(event) => void saveProfile(event)}>
          <label><span>{t("Display name")}</span><input value={displayName} onChange={(event) => { setDisplayName(event.target.value); setError(null) }} maxLength={50} autoComplete="name" /></label>
          {error && <p className="account-error" role="alert">{error}</p>}
          <div className="account-editor-actions"><button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => switchEditor(null)}>{t("Cancel")}</button><button type="submit" className="btn btn-primary btn-sm" disabled={saving}>{saving ? t("Saving…") : t("Save profile")}</button></div>
        </form>
      )}
    </div>
  )
}
