import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import { cancelCatalogLogin, catalogLogout, catalogSessionStatus, startCatalogLogin, type CatalogSessionStatus } from '../lib/tauri.js'
import { catalogSettingsMode } from '../lib/catalog-login.js'
import { authErrorMessage } from '../lib/auth.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { useStore } from '../store/index.js'

export function useCatalogSession() {
  const [session, setSession] = useState<CatalogSessionStatus>({ signedIn: false })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    const refresh = (): void => { void catalogSessionStatus().then(value => { if (active) setSession(value) }).catch(() => { if (active) setSession({ signedIn: false }) }) }
    refresh()
    window.addEventListener('skillhub-catalog-session', refresh)
    return () => { active = false; window.removeEventListener('skillhub-catalog-session', refresh) }
  }, [])
  const login = async (): Promise<boolean> => {
    setBusy(true); setError(null)
    try { setSession(await startCatalogLogin()); window.dispatchEvent(new Event('skillhub-catalog-session')); return true }
    catch (e: unknown) { setError(authErrorMessage(e)); return false }
    finally { setBusy(false) }
  }
  const logout = async (): Promise<void> => {
    setBusy(true); setError(null)
    try { await catalogLogout(); setSession({ signedIn: false }); window.dispatchEvent(new Event('skillhub-catalog-session')) }
    catch (e: unknown) { setError(String(e)) }
    finally { setBusy(false) }
  }
  return { session, error, busy, login, logout }
}
export default function CatalogLogin() {
  useI18n()
  const caps = useSpaceCapabilities()
  const { session, error, busy, login, logout } = useCatalogSession()
  const mode = catalogSettingsMode(caps.profile, session.signedIn)
  if (caps.profile === 'official') return null
  return <>
    <div className="settings-row">
      <div className="settings-row-info">
        <b>{t("Official Skill Store")}</b>
        <span>{mode === 'official' ? t("The store uses your current Yitan account. Browsing and installing do not require sign-in.") : caps.profile === 'local' ? t("Browsing and installing do not require a Yitan account. Publishing requires a self-hosted or official server.") : t("Browsing and installing do not require a Yitan account. Sign in to publish a Skill; this sign-in is only for the store.")}</span>
        {mode === 'signedIn' && session.user && <span>{t("Signed in:")} {session.user.displayName}</span>}
      </div>
      <div className="settings-row-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => useStore.getState().setView('marketplace')}>{t("Open store")}</button>
        {(mode === 'signedIn' || mode === 'signedOut') && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void (session.signedIn ? logout() : login())}>{busy ? session.signedIn ? t("Signing out…") : t("Waiting for browser sign-in…") : session.signedIn ? t("Sign out of store") : t("Sign in to publish")}</button>}
        {busy && !session.signedIn && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void cancelCatalogLogin()}>{t("Cancel sign-in")}</button>}
      </div>
    </div>
    {error && <p className="auth-dialog-alert" role="alert">{error}</p>}
  </>
}
