import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import { apiUpdateProfile, apiLogoutAll, ApiError } from '../lib/api.js'
import { authState, clearNativeAuthSession, currentSpace, librarySyncStatus, openYitanAccountPortal } from '../lib/tauri.js'
import { librarySyncIndicator } from '../lib/library-sync.js'
import { userInitials } from '../lib/auth.js'
import { useMediaUrl } from '../lib/media.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { browserCacheStorage, clearTeamSharedCache } from '../lib/team-shared-cache.js'
import { useStore } from '../store/index.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import MotionPresence from './MotionPresence.js'
import Collapse from './Collapse.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import SpaceSwitchModal from './SpaceSwitchModal.js'
import './UserProfileModal.css'

const ACCENT_STORAGE_KEY = 'skillhub.profile-accent.v2'
const PROFILE_ACCENTS = [
  { id: 'obsidian', token: 'var(--color-logo-night)', get label() { return t("Obsidian") } },
  { id: 'iris', token: 'var(--color-iris)', get label() { return t("Iris") } },
  { id: 'jade', token: 'var(--color-success)', get label() { return t("Jade") } },
  { id: 'ochre', token: 'var(--color-warning)', get label() { return t("Ochre") } },
  { id: 'crimson', token: 'var(--color-danger)', get label() { return t("Crimson") } },
] as const

export function readProfileAccent(): string {
  try {
    const saved = localStorage.getItem(ACCENT_STORAGE_KEY)
    const found = PROFILE_ACCENTS.find((entry) => entry.id === saved)
    return found ? found.token : PROFILE_ACCENTS[0].token
  } catch {
    return PROFILE_ACCENTS[0].token
  }
}

function readProfileAccentId(): string {
  try {
    const saved = localStorage.getItem(ACCENT_STORAGE_KEY)
    return PROFILE_ACCENTS.some((entry) => entry.id === saved) ? saved! : PROFILE_ACCENTS[0].id
  } catch {
    return PROFILE_ACCENTS[0].id
  }
}

export default function UserProfileModal({
  onClose,
}: {
  onClose: () => void
}) {
  useI18n()
  const capabilities = useSpaceCapabilities()
  const currentUser = useStore((s) => s.currentUser)
  const updateCurrentUser = useStore((s) => s.updateCurrentUser)
  const clearAuthSession = useStore((s) => s.clearAuthSession)
  const promptForAuth = useStore((s) => s.promptForAuth)
  const skillsCount = useStore((s) => s.skills.length)
  const teamsCount = useStore((s) => s.teams.length)
  const keysCount = useStore((s) => s.unifiedKeys.context?.keys.length ?? s.keyVault.keys.length)
  const sync = useStore((s) => s.librarySync)
  const activeSpace = useStore((s) => s.activeSpace)
  const imageUrl = useMediaUrl(currentUser?.avatarUrl)

  const [displayName, setDisplayName] = useState(currentUser?.displayName ?? '')
  const [accentId, setAccentId] = useState(readProfileAccentId)
  const [avatarFailed, setAvatarFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [copiedId, setCopiedId] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [spaceExpanded, setSpaceExpanded] = useState(false)
  const [finishedAt, setFinishedAt] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now)

  useEffect(() => { setAvatarFailed(false) }, [imageUrl])
  useEffect(() => { setDisplayName(currentUser?.displayName ?? '') }, [currentUser?.displayName])
  useEffect(() => {
    let disposed = false
    setFinishedAt(null)
    if (currentUser) void librarySyncStatus().then(status => {
      if (!disposed && status.userId === currentUser.id && status.lastRun?.report && !status.lastRun.error) setFinishedAt(status.lastRun.finishedAt)
    }).catch(() => undefined)
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => { disposed = true; window.clearInterval(timer) }
  }, [currentUser?.id, activeSpace?.spaceId, activeSpace?.generation, sync.last])

  const isLocal = capabilities.profile === 'local'
  const isSelfhost = capabilities.profile === 'selfhost'
  const signedIn = Boolean(currentUser) && !isLocal
  const busy = saving || signingOut
  const indicator = librarySyncIndicator(sync)
  const syncLabel = indicator.kind === 'synced' ? t("Synced") : indicator.kind === 'syncing' ? t("Syncing…") : indicator.kind === 'offline' ? t("Offline") : indicator.kind === 'attention' ? t("Needs attention") : t("Pending sync")
  const elapsedMinutes = finishedAt ? Math.max(0, Math.floor((now - Date.parse(finishedAt)) / 60_000)) : null
  const syncTime = elapsedMinutes === null || !Number.isFinite(elapsedMinutes) ? null : elapsedMinutes < 1 ? t("Just now") : elapsedMinutes < 60 ? t("{minutes}m ago", { minutes: elapsedMinutes }) : elapsedMinutes < 1440 ? t("{hours}h ago", { hours: Math.floor(elapsedMinutes / 60) }) : t("{days}d ago", { days: Math.floor(elapsedMinutes / 1440) })
  const activeAccent = PROFILE_ACCENTS.find((entry) => entry.id === accentId) ?? PROFILE_ACCENTS[0]

  const initials = isLocal
    ? 'LO'
    : displayName.trim()
      ? displayName.trim().split(/\s+/).slice(0, 2).map((word) => word[0]?.toUpperCase() ?? '').join('')
      : currentUser
        ? userInitials(currentUser)
        : t("G")

  const spaceChip = isLocal
    ? { icon: 'laptop' as const, label: t("Offline") }
    : isSelfhost
      ? { icon: 'server' as const, label: t("Self-Hosted") }
      : { icon: 'cloud' as const, label: t("Yitan Cloud") }

  const copyAccountId = async (): Promise<void> => {
    if (!currentUser) return
    try {
      await navigator.clipboard.writeText(currentUser.id)
      setCopiedId(true)
      toast(t("Copied Account ID"), 'ok')
      window.setTimeout(() => setCopiedId(false), 1200)
    } catch {
      toast(t("Could not copy Account ID"), 'error')
    }
  }

  const saveProfile = async (): Promise<void> => {
    const trimmed = displayName.trim()
    if (!trimmed) { setError(t("Display name cannot be empty.")); return }
    if (trimmed.length > 50) { setError(t("Display name must be 50 characters or fewer.")); return }
    setSaving(true)
    setError(null)
    try {
      try { localStorage.setItem(ACCENT_STORAGE_KEY, accentId) } catch { /* ignore */ }
      window.dispatchEvent(new Event('skillhub-profile-accent-changed'))
      if (currentUser && trimmed !== currentUser.displayName) {
        const { user } = await apiUpdateProfile({ displayName: trimmed })
        updateCurrentUser(user)
      }
      toast(t("Profile updated"), 'ok')
      onClose()
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : t("Failed to update profile"))
    } finally {
      setSaving(false)
    }
  }

  const signOut = async (allDevices = false): Promise<void> => {
    const previousSpace = useStore.getState().authSpace
    const previousUserId = useStore.getState().currentUser?.id
    setSigningOut(true)
    setError(null)
    try {
      if (allDevices) await apiLogoutAll()
      const next = await clearNativeAuthSession(await currentSpace())
      if (next) useStore.getState().resetSpace(next, false)
      window.dispatchEvent(new Event('skillhub-space-refresh'))
      const state = await authState()
      if (previousSpace && previousUserId) {
        clearTeamSharedCache(browserCacheStorage(), previousSpace.spaceId, previousUserId)
      }
      if (!state.userId && !state.pending) clearAuthSession()
      toast(t("Signed out"), 'ok')
      onClose()
    } catch (reason: unknown) {
      if (reason instanceof ApiError && reason.status === 401) {
        clearAuthSession()
        onClose()
        return
      }
      setError(reason instanceof Error ? reason.message : t("Could not sign out"))
    } finally {
      setSigningOut(false)
    }
  }

  const openPortal = async (): Promise<void> => {
    try { await openYitanAccountPortal() }
    catch (reason: unknown) { setError(reason instanceof Error ? reason.message : t("Something went wrong. Try again later.")) }
  }
  const browseLocal = (): void => {
    useStore.getState().closeSheet()
    useStore.getState().setView('skills')
    useStore.getState().setSkillTab('local')
    onClose()
  }

  return (
    <FocusTrapDialog
      className="modal-layer"
      label={t("User Profile")}
      onEscape={() => !busy && onClose()}
      escapeDisabled={busy}
      closeOnBackdrop
    >
      <div className={`modal-card profile-modal-card pop-in ${signedIn ? 'profile-signed' : 'profile-guest'}`}>
        <div className="modal-head">
          <div>
            <h2>{t("Account")}</h2>
          </div>
          <button type="button" className="ico-btn" aria-label={t("Close")} disabled={busy} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </div>

        <div className="profile-hero">
          <div className="profile-av-lg" style={signedIn ? { background: activeAccent.token } : undefined}>
            {imageUrl && !avatarFailed && signedIn
              ? <img src={imageUrl} alt="" onError={() => setAvatarFailed(true)} />
              : signedIn ? <span>{initials}</span> : <Icon name="user" size={23} />}
            <span className={`profile-av-dot${!signedIn ? ' offline' : isSelfhost ? ' selfhost' : ''}`} aria-hidden="true" />
          </div>
          <div className="profile-hero-meta">
            <div className="profile-hero-name-row">
              <b>{signedIn ? currentUser?.displayName : t("Not signed in")}</b>
              {signedIn && <span className={`chip ${indicator.kind === 'synced' ? 'chip-ok' : ''}`} role="status">{syncLabel}{syncTime && indicator.kind === 'synced' ? ` · ${syncTime}` : ''}</span>}
            </div>
            {signedIn ? <div className="profile-hero-sub">{currentUser?.email}</div> : <span className="chip chip-warn profile-guest-badge"><Icon name="lock" size={11} />{t("Local only · Not synced")}</span>}
            {signedIn && <span className="chip profile-space-chip">
                <Icon name={spaceChip.icon} size={11} />{spaceChip.label}
              </span>}
          </div>
        </div>

        <div className="profile-stat-grid">
          <div className="profile-stat-tile">
            <div className="profile-stat-top">
              <b className="tabular">{skillsCount}</b>
              <Icon name="package" size={13} />
            </div>
            <span>{t("Skill")}</span>
          </div>
          <div className={`profile-stat-tile${!signedIn ? ' is-locked' : ''}`}>
            <div className="profile-stat-top">
              <b className={signedIn ? 'tabular' : 'profile-locked-value'}>{signedIn ? teamsCount : <><Icon name="lock" size={11} />{t("Sign in to unlock")}</>}</b>
              <Icon name="users" size={13} />
            </div>
            <span>{t("Teams")}</span>
          </div>
          <div className={`profile-stat-tile${!signedIn ? ' is-locked' : ''}`}>
            <div className="profile-stat-top">
              <b className={signedIn ? 'tabular' : 'profile-locked-value'}>{signedIn ? keysCount : <><Icon name="lock" size={11} />{t("Sign in to unlock")}</>}</b>
              <Icon name="key-round" size={13} />
            </div>
            <span>{t("Keys")}</span>
          </div>
        </div>

        <div className="profile-info-card">
          <div className="profile-kv-row">
            <span className="profile-kv-label"><Icon name={spaceChip.icon} size={13} />{t("Space")}</span>
            <span className="profile-kv-val"><b>{spaceChip.label}</b><button type="button" className="btn btn-white btn-sm profile-space-toggle" disabled={busy} aria-expanded={spaceExpanded} aria-controls="profile-space-drawer" onClick={() => setSpaceExpanded(value => !value)}>{t("Switch")}<Icon name="chevron-down" size={12} /></button></span>
          </div>
          <Collapse id="profile-space-drawer" className="profile-space-accordion" collapsed={!spaceExpanded}>
            <MotionPresence duration={220}>{spaceExpanded && <SpaceSwitchModal inline onClose={() => setSpaceExpanded(false)} onNavigate={onClose} />}</MotionPresence>
          </Collapse>
          <div className="profile-kv-row">
            <span className="profile-kv-label"><Icon name="shield-check" size={13} />{t("Isolation")}</span>
            <b>{signedIn ? t("Sidecars & vault scoped to this account") : isLocal ? t("Offline local vault only") : t("Guest local vault")}</b>
          </div>
          <div className="profile-kv-row">
            <span className="profile-kv-label"><Icon name="key-round" size={13} />{t("Keychain")}</span>
            <b>{t("OS Credential Store")}</b>
          </div>
          {signedIn && <>
              <div className="profile-kv-row">
                <span className="profile-kv-label"><Icon name="user" size={13} />{t("Account ID")}</span>
                <span className="profile-kv-val">
                  <code className="mono">{currentUser!.id.slice(0, 14)}…</code>
                  <button
                    type="button"
                    className="ico-btn profile-copy-btn"
                    aria-label={t("Copy Account ID")}
                    title={t("Copy Account ID")}
                    onClick={() => void copyAccountId()}
                  >
                    <Icon name={copiedId ? 'check' : 'copy'} size={12} />
                  </button>
                </span>
              </div>
          </>}
        </div>

        {!signedIn ? (
          <>
            <div className="modal-foot profile-modal-foot">
              <button type="button" className="btn btn-white btn-sm" onClick={browseLocal}>
                <Icon name="package" size={13} />{t("Browse Local Skills")}
              </button>
              <div className="profile-foot-right">
                <button type="button" className="btn btn-ghost" onClick={onClose}>{t("Close")}</button>
                  <button
                    type="button"
                    className="btn btn-obsidian"
                    onClick={() => { onClose(); if (isLocal) window.dispatchEvent(new CustomEvent('skillhub-connect-server', { detail: { target: 'official', report: null } })); else promptForAuth({ reason: t("Sign in to manage profile and teams") }) }}
                  >
                    <Icon name="log-in" size={13} />{t("Sign in")}
                  </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-ghost btn-sm profile-edit-toggle" disabled={busy} aria-expanded={editing} aria-controls="profile-editor" onClick={() => setEditing(value => !value)}><Icon name="pencil" size={12} />{t("Edit Profile")}</button>
            {editing && <div id="profile-editor" className="profile-editor">
            <label className="profile-field">
              <span>{t("Display Name")}</span>
              <input
                className="form-input"
                value={displayName}
                maxLength={50}
                disabled={busy}
                onChange={(event) => { setDisplayName(event.target.value); setError(null) }}
                onKeyDown={(event) => { if (event.key === 'Enter') void saveProfile() }}
              />
            </label>

            <div className="profile-swatch-row">
              <span>{t("Avatar Accent")}</span>
              <div className="profile-swatches" role="radiogroup" aria-label={t("Avatar Accent")}>
                {PROFILE_ACCENTS.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    role="radio"
                    aria-checked={accentId === entry.id}
                    aria-label={entry.label}
                    className={`profile-swatch${accentId === entry.id ? ' active' : ''}`}
                    style={{ background: entry.token }}
                    onClick={() => setAccentId(entry.id)}
                  />
                ))}
              </div>
            </div>
            <button type="button" className="btn btn-obsidian btn-sm" disabled={busy} onClick={() => void saveProfile()}>{saving ? t("Saving…") : t("Save")}</button>
            </div>}

            {error && <div className="banner banner-error" role="alert">{error}</div>}

            <div className="modal-foot profile-modal-foot">
              <div className="profile-foot-left">
                <button type="button" className="btn btn-ghost btn-sm profile-signout" disabled={busy} onClick={() => void signOut()}>
                  <Icon name="log-out" size={12} />{signingOut ? t("Signing out…") : t("Sign Out")}
                </button>
              </div>
              <div className="profile-foot-right">
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onClose}>{t("Close")}</button>
                <button type="button" className="btn btn-obsidian btn-sm" disabled={busy} onClick={() => { if (isSelfhost) { onClose(); useStore.getState().setView('settings') } else void openPortal() }}>
                  <Icon name="external-link" size={12} />{t("Account Center")}
                </button>
              </div>
            </div>
            {editing && !isSelfhost && <button type="button" className="btn btn-ghost btn-sm profile-signout" disabled={busy} onClick={() => void signOut(true)}>{t("Sign Out All Devices")}</button>}
          </>
        )}
      </div>
    </FocusTrapDialog>
  )
}
