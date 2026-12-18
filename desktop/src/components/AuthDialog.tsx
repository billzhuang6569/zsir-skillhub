import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { apiLogin, type ApiAuthSession } from '../lib/api.js'
import {
  authErrorMessage,
  normalizeEmail,
  validateLoginFields,
  type AuthFieldErrors,
} from '../lib/auth.js'
import {
  cancelYitanPortalAuth,
  startYitanPortalAuth,
} from '../lib/tauri.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import './AuthDialog.css'

type AuthView = 'portal' | 'legacy-migration'

type AuthDialogProps = {
  reason?: string
  restoreError?: string | null
  restoring?: boolean
  onRetryRestore?: () => void
  onUseAnotherAccount?: () => void | Promise<void>
  onAuthenticated: (session: ApiAuthSession) => Promise<void>
  onClose: () => void
}

export default function AuthDialog({
  restoreError = null,
  restoring = false,
  onRetryRestore,
  onUseAnotherAccount,
  onAuthenticated,
  onClose,
}: AuthDialogProps) {
  useI18n()
  const [view, setView] = useState<AuthView>('portal')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [errors, setErrors] = useState<AuthFieldErrors>({})
  const [serverError, setServerError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [linkingLegacy, setLinkingLegacy] = useState(false)
  const attemptRef = useRef(0)
  const portalCommandActive = useRef(false)

  useEffect(() => () => {
    attemptRef.current += 1
    if (portalCommandActive.current) void cancelYitanPortalAuth().catch(() => undefined)
  }, [])

  const close = (): void => {
    attemptRef.current += 1
    if (portalCommandActive.current) void cancelYitanPortalAuth().catch(() => undefined)
    onClose()
  }

  const switchView = (next: AuthView): void => {
    if (submitting) return
    setView(next)
    setErrors({})
    setServerError(null)
    setPassword('')
  }

  const authenticate = async (): Promise<void> => {
    const attempt = ++attemptRef.current
    portalCommandActive.current = true
    setSubmitting(true)
    setServerError(null)
    try {
      const session = await startYitanPortalAuth('login')
      if (attempt !== attemptRef.current) return
      await onAuthenticated(session)
      if (attempt === attemptRef.current) window.setTimeout(() => toast(t("Welcome back")), 0)
    } catch (error: unknown) {
      if (attempt === attemptRef.current) setServerError(authErrorMessage(error))
    } finally {
      if (attempt === attemptRef.current) {
        portalCommandActive.current = false
        setSubmitting(false)
      }
    }
  }

  const migrateLegacyAccount = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const fieldErrors = validateLoginFields({ email, password })
    setErrors(fieldErrors)
    setServerError(null)
    if (Object.keys(fieldErrors).length > 0) return

    const attempt = ++attemptRef.current
    setSubmitting(true)
    setLinkingLegacy(false)
    portalCommandActive.current = true
    try {
      // Rust holds the migration credential in memory until a successful link.
      const legacySession = await apiLogin({ email: normalizeEmail(email), password })
      // The legacy password is no longer needed once the short-lived migration
      // session has been issued. Do not retain it in React state while the
      // system-browser portal flow is waiting for the user.
      setPassword('')
      if (attempt !== attemptRef.current) return
      setLinkingLegacy(true)
      portalCommandActive.current = true
      const linkedSession = await startYitanPortalAuth(
        'link',
        legacySession.user.id,
      )
      if (attempt !== attemptRef.current) return
      await onAuthenticated(linkedSession)
      if (attempt === attemptRef.current) {
        window.setTimeout(() => toast(t("Your legacy SkillHub account has been migrated to your YiTan account")), 0)
      }
    } catch (error: unknown) {
      if (attempt === attemptRef.current) setServerError(authErrorMessage(error))
    } finally {
      if (attempt === attemptRef.current) {
        portalCommandActive.current = false
        setLinkingLegacy(false)
        setSubmitting(false)
        setPassword('')
      }
    }
  }

  return <FocusTrapDialog
    className="modal-layer auth-dialog-layer"
    label={t("Sign in to SkillHub")}
    onEscape={close}
    closeOnBackdrop
  >
    <div className="modal-card auth-oidc-card" onPointerDown={(event) => event.stopPropagation()}>
      <div className="modal-head">
        <div>
          <span className="eyebrow">{t("Yitan OIDC")}</span>
          <h2>{view === 'legacy-migration' ? t("Migrate Legacy Account") : t("Sign in to SkillHub")}</h2>
        </div>
        <button className="ico-btn sm" type="button" onClick={close} aria-label={t("Close sign-in window")}><Icon name="x" size={13} /></button>
      </div>

      {restoring ? <div className="auth-oidc-restore" aria-busy={!restoreError}>
        {restoreError ? <>
          <div className="auth-oidc-alert" role="alert">{restoreError}</div>
          <p>{t("Your original credentials are still saved on this device. Retry the connection or use another account.")}</p>
          <div className="modal-actions">
            {onUseAnotherAccount && <button type="button" className="btn btn-ghost" onClick={() => void onUseAnotherAccount()}>{t("Use another account")}</button>}
            <button type="button" className="btn btn-primary" onClick={onRetryRestore}>{t("Retry connection")}</button>
          </div>
        </> : <><div className="spin-icon" /><p>{t("Restoring your account. Please wait.")}</p></>}
      </div> : view === 'portal' ? <>
        {submitting
          ? <div className="banner banner-iris" role="status" aria-live="polite">
            <span className="spin-icon" aria-hidden="true" />
            <span>{t("Waiting for browser sign-in…")} {t("Keep this window open. If 3 minutes pass or you finish on another device, complete the email steps and sign in here again.")}</span>
          </div>
          : <div className="banner banner-iris">
            <Icon name="globe" size={15} />
            <span>{t("In your browser, sign in with email or Google, create an account, or reset your password.")}</span>
          </div>}
        {serverError && <div className="auth-oidc-alert" role="alert">{serverError}</div>}
        <button className="btn btn-primary auth-oidc-submit" type="button" disabled={submitting} autoFocus onClick={() => void authenticate()}>
          <Icon name="external-link" size={13} /> {t("Continue in Browser")}
        </button>
        <div className="auth-oidc-portal-actions">
          {submitting
            ? <button type="button" className="btn btn-ghost btn-sm" onClick={close}>{t("Cancel")}</button>
            : <button type="button" className="btn btn-ghost btn-sm auth-oidc-legacy-entry" onClick={() => switchView('legacy-migration')}>{t("Migrate legacy account →")}</button>}
        </div>
      </> : <form className="auth-oidc-form auth-oidc-legacy" onSubmit={(event) => void migrateLegacyAccount(event)} noValidate>
        <label className={`field${errors.email ? ' has-error' : ''}`}>
          <span>{t("Legacy Email")}</span>
          <input type="email" autoFocus value={email} onChange={(event) => { setEmail(event.target.value); setErrors((current) => ({ ...current, email: undefined })); setServerError(null) }} autoComplete="email" inputMode="email" placeholder={t("name@example.com")} aria-invalid={Boolean(errors.email)} />
          {errors.email && <small role="alert">{errors.email}</small>}
        </label>
        <label className={`field${errors.password ? ' has-error' : ''}`}>
          <span>{t("Legacy Password")}</span>
          <input type="password" value={password} onChange={(event) => { setPassword(event.target.value); setErrors((current) => ({ ...current, password: undefined })); setServerError(null) }} autoComplete="current-password" minLength={6} maxLength={128} aria-invalid={Boolean(errors.password)} />
          {errors.password && <small role="alert">{errors.password}</small>}
        </label>
        {linkingLegacy && <div className="banner banner-iris" role="status" aria-live="polite">
          <span className="spin-icon" aria-hidden="true" />
          <span>{t("Waiting for browser linking…")}</span>
        </div>}
        {serverError && <div className="auth-oidc-alert" role="alert">{serverError}</div>}
        <div className="modal-foot">
          {linkingLegacy
            ? <button type="button" className="btn btn-ghost" onClick={close}>{t("Cancel")}</button>
            : <button type="button" className="btn btn-ghost" disabled={submitting} onClick={() => switchView('portal')}>{t("Back")}</button>}
          <button className="btn btn-primary" type="submit" disabled={submitting}>
            {linkingLegacy ? t("Linking…") : submitting ? t("Verifying…") : t("Verify & Link")}
          </button>
        </div>
      </form>}
    </div>
  </FocusTrapDialog>
}
