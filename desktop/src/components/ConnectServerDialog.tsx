import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { openUrl } from '@tauri-apps/plugin-opener'
import { ApiError, sameSpace } from '../lib/api.js'
import { authErrorMessage } from '../lib/auth.js'
import { authState, cancelYitanPortalAuth, startYitanPortalAuth, migrationRun } from '../lib/tauri.js'
import { useMigrationFlow } from './MigrationDialog.js'
import { useStore } from '../store/index.js'
import {
  authenticateSelfhost, connectionChecks, CONNECTION_ITEMS, displayServerAddress,
  SELF_HOST_DOCS, SETUP_CODE_DOCS, SPACE_SWITCH_VIEW_KEY, setupErrorMessage,
  rebindOutcome, switchSpace, testSpaceConnection, verifyReboundLogin, type ConnectionReport,
} from '../lib/spaces.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import DocHelp from './DocHelp.js'
import { connectionHelpTopic } from '../lib/docs.js'
import type { SpaceHandle } from '../lib/tauri.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import './AuthDialog.css'
import './ConnectServerDialog.css'
import { cancelCatalogLogin, catalogSessionStatus, startCatalogLogin, type CatalogSessionStatus } from '../lib/tauri.js'
import { catalogSwitchChoice } from '../lib/catalog-login.js'

export function ConnectionStatus({ children, success = false }: { children: ReactNode; success?: boolean }) {
  useI18n()
  return <div className={`connection-alert connection-status${success ? ' success' : ''}`} role="status">{children}</div>
}

export function ConnectionChecklist({ report, testing = false }: { report: ConnectionReport | null; testing?: boolean }) {
  useI18n()
  if (testing) return (
    <ConnectionStatus>
      <span className="spin-icon" aria-hidden="true" />{t("Checking server connection…")}
    </ConnectionStatus>
  )
  if (!report) return null
  return (
    <ul className="connection-checklist" aria-label={t("Connection checks")} aria-live="polite">
      {connectionChecks(report).map((check, index) => (
        <li key={check.item} data-state={check.state}>
          <span className="connection-check-icon" aria-label={check.state === 'pass' ? t("Passed") : check.state === 'blocked' ? t("Blocked") : check.state === 'unavailable' ? t("Not verified") : t("Action needed")}>
            <Icon name={check.state === 'pass' ? 'check' : check.state === 'blocked' ? 'circle-x' : check.state === 'unavailable' ? 'info' : 'circle-alert'} size={16} />
          </span>
          <b>{t(CONNECTION_ITEMS[index][1])}</b>
          <span>{check.message}</span>
        </li>
      ))}
    </ul>
  )
}

export function DeploymentHelp({ setup = false }: { setup?: boolean }) {
  useI18n()
  const [error, setError] = useState<string | null>(null)
  return (
    <span className={setup ? 'connection-help connection-caption' : 'connection-help'}>
      <button
        type="button"
        className="connection-link"
        onClick={() => {
          void openUrl(setup ? SETUP_CODE_DOCS : SELF_HOST_DOCS)
            .catch(() => setError(t("Could not open the system browser. Please try again")))
        }}
      >
        {setup ? t("Can’t find the setup code? View deployment docs") : t("View self-hosting guide")}
        <Icon name="external-link" size={12} />
      </button>
      {error && <span role="alert">{error}</span>}
    </span>
  )
}

type Props = {
  target: string
  initialReport?: ConnectionReport | null
  onClose: () => void
  onConnected?: (space: SpaceHandle) => void
  lockAddress?: boolean
  teamInvite?: boolean
  migrationSource?: boolean
}

export default function ConnectServerDialog({ target, initialReport = null, onClose, onConnected, lockAddress = false, teamInvite = false, migrationSource = false }: Props) {
  useI18n()
  const migration = useMigrationFlow()
  const selfhost = target !== 'official' && target !== 'local'
  const [address, setAddress] = useState(displayServerAddress(target))
  const [report, setReport] = useState(initialReport)
  const [asNew, setAsNew] = useState(false)
  const [catalog, setCatalog] = useState<CatalogSessionStatus>({ signedIn: false })
  const [retainCatalog, setRetainCatalog] = useState(true)
  const [otherAccount, setOtherAccount] = useState(false)
  const sourceProfile = useStore(s => s.activeSpace?.spaceId === 'official' ? 'official' : s.activeSpace?.spaceId === 'local' ? 'local' : 'selfhost')
  const choice = catalogSwitchChoice(sourceProfile, target === 'official' || report?.deployment?.profile === 'official' ? 'official' : selfhost ? 'selfhost' : 'local', catalog.signedIn, migrationSource)
  useEffect(() => { let active = true; void catalogSessionStatus().then(value => { if (active) setCatalog(value) }).catch(() => {}); return () => { active = false } }, [])
  const [testing, setTesting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [email, setEmail] = useState('')
  const [rebindMessage, setRebindMessage] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [code, setCode] = useState('')
  const [inviteCode, setInviteCode] = useState('')
  const [register, setRegister] = useState(false)
  const [initialized, setInitialized] = useState(false)
  const initializedRef = useRef(false)
  const attempt = useRef(0)
  const closed = useRef(false)
  const busyRef = useRef(false)
  const retaining = useRef(false)
  const returnToSettings = useRef(useStore.getState().view === 'settings')
  const setup = selfhost && report?.checks.some(check => check.item === 'instance' && check.state === 'actionRequired') === true
  const registration = report?.info?.auth?.registration ?? 'closed'
  const allowed = !selfhost || Boolean(report?.deployment && !report.error)
  const rebind = !asNew && !migrationSource ? report?.rebind : null

  useEffect(() => {
    closed.current = false
    if (selfhost && target.trim() && !initialReport) void test()
    return () => {
      closed.current = true
      attempt.current += 1
      void cancelYitanPortalAuth().catch(() => {})
      if (retaining.current) void cancelCatalogLogin().catch(() => {})
    }
  }, [])

  const close = (): void => {
    closed.current = true
    attempt.current += 1
    void cancelYitanPortalAuth().catch(() => {})
    if (retaining.current) void cancelCatalogLogin().catch(() => {})
    if (!busyRef.current) onClose()
  }
  const test = async (): Promise<void> => {
    const id = ++attempt.current
    setTesting(true)
    setError(null)
    setRebindMessage(null)
    setReport(null)
    setAsNew(false)
    try {
      const result = await testSpaceConnection(address)
      if (id === attempt.current) {
        setReport(result)
        setRegister(false)
      }
    } catch (failure: unknown) {
      if (id === attempt.current) setError(setupErrorMessage(failure))
    } finally {
      if (id === attempt.current) setTesting(false)
    }
  }
  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busyRef.current || testing || !allowed) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    const fields = {
      email: email.trim().toLowerCase(),
      password,
      ...(setup || register ? { displayName: displayName.trim() } : {}),
      ...(setup ? { code } : {}),
      ...(register && registration === 'invite' ? { inviteCode } : {}),
    }
    setPassword('')
    setCode('')
    setInviteCode('')
    try {
      const source = await authState()
      if (source.pending || closed.current) return
      const result = await switchSpace(source, selfhost ? address : target, async candidate => {
        if (closed.current) throw new Error(t("Connection cancelled"))
        if (target === 'official' || report?.deployment?.profile === 'official') {
          const product = await startYitanPortalAuth('login', null, candidate, otherAccount)
          if (!migrationSource && catalog.user && product.user.id !== catalog.user.id) toast(t("The store account differs from your current official account"), 'warn')
        } else {
          await authenticateSelfhost(candidate, setup ? 'setup' : register ? 'register' : 'login', fields, () => {
            initializedRef.current = true
            setInitialized(true)
            setReport(current => current ? {
              ...current,
              checks: current.checks.map(check => check.item === 'instance'
                ? { ...check, state: 'pass', message: t("Initialized") }
                : check),
            } : current)
          })
        }
        if (closed.current) throw new Error(t("Connection cancelled"))
      }, async (from, candidate) => {
        if (closed.current) return '\u53d6\u6d88'
        if (rebind) return '\u53ea\u5207\u6362'
        return migration.begin(from, candidate, migrationSource)
      }, Boolean(rebind))
      if (migration.migrationId.current) {
        await migrationRun(migration.migrationId.current).catch(() => {
          toast(t("Migration has not started. Continue in Account & Data"), 'warn')
        })
        window.dispatchEvent(new Event('skillhub-migration-refresh'))
      }
      if (result) {
        if (!migrationSource && !rebind && choice === 'retain' && retainCatalog && source.userId) {
          retaining.current = true
          await startCatalogLogin(source.userId).catch((failure: unknown) => { toast(t("Switched, but store sign-in failed: {value}", { value: String(failure) }), 'warn') }).finally(() => { retaining.current = false })
        }
        if (rebind) {
          const state = await authState()
          if (state.pending || (!sameSpace(state, result) && (state.spaceId !== result.spaceId || state.userId))) {
            throw new ApiError('aborted', t("Space switched"))
          }
          const verification = rebind.active && source.userId && state.userId === source.userId
            ? await verifyReboundLogin(result, source.userId) : undefined
          const outcome = rebindOutcome({ active: rebind.active, beforeUserId: source.userId,
            afterUserId: state.userId, origin: report?.origin ?? address, verification })
          if (closed.current) return
          setReport(current => current ? { ...current, rebind: null } : current)
          if (outcome.action === 'login') {
            setRegister(false)
            setRebindMessage(outcome.message)
            useStore.getState().dismissAuthPrompt()
            window.dispatchEvent(new Event('skillhub-space-refresh'))
          } else {
            onConnected?.(result)
            toast(outcome.message)
            closed.current = true
          }
          return
        }
        if (returnToSettings.current) sessionStorage.setItem(SPACE_SWITCH_VIEW_KEY, 'settings')
        onConnected?.(result)
        window.location.reload()
      } else {
        onClose()
      }
    } catch (failure: unknown) {
      if (!closed.current) {
        setError(setup && !initializedRef.current ? setupErrorMessage(failure) : authErrorMessage(failure))
        if (failure instanceof ApiError && failure.status === 409) {
          setReport(await testSpaceConnection(address).catch(() => null))
          setRegister(false)
        }
      }
    } finally {
      fields.password = ''
      if ('code' in fields) fields.code = ''
      if ('inviteCode' in fields) fields.inviteCode = ''
      busyRef.current = false
      setBusy(false)
      if (closed.current) onClose()
    }
  }
  const title = migrationSource ? t("Connect migration source") : rebind ? t("This is your previous instance") : selfhost ? t("Connect to a self-hosted server") : target === 'local' ? t("Switch to local only?") : t("Switch to Yitan Official")
  return (
    <>
    <FocusTrapDialog className="modal-layer auth-dialog-layer" label={title} onEscape={close} closeOnBackdrop>
      <div className="modal-card connect-server-dialog" onPointerDown={event => event.stopPropagation()}>
        <div className="modal-head">
          <div><span className="eyebrow">{t("Service & account")}</span><h2>{title}</h2></div>
          <button type="button" className="ico-btn" onClick={close} aria-label={t("Close connection dialog")}><Icon name="x" size={16} /></button>
        </div>
        <form className="connection-form" onSubmit={event => void submit(event)}>
          <div className="connection-dialog-body">
            {teamInvite && <p className="connection-caption">{t("Sign in to continue joining the team.")}</p>}
            {(target === 'official' || report?.deployment?.profile === 'official') && !rebind && (
              <p className="connection-caption">{busy
                ? t("Keep this window open. If 3 minutes pass or you finish on another device, complete the email steps and sign in here again.")
                : t("In your browser, sign in with email or Google, create an account, or reset your password.")}</p>
            )}
            {!selfhost && (
              <p className="modal-copy">
                {migrationSource ? t("Read Skills from the source, then restore the current account without switching services.") : target === 'local'
                  ? t("Your current space remains on this computer, and you can switch back anytime. Local mode supports imports, versions, installation and personal keys. Sync, teams, AI analysis and avatar generation require a server.")
                  : t("Sign in with a Yitan account. Your current space will be preserved, and you can switch back anytime.")}
              </p>
            )}
            {selfhost && !rebind && <p className="connection-caption">{migrationSource ? t("Only source data will be read; your current account will be restored afterward.") : t("Your current space is preserved. You can choose to migrate Skills after signing in.")}</p>}
            {choice === 'reuse' && <div className="connection-field"><p className="connection-caption">{t("Continue with the signed-in Yitan account")} {catalog.user?.displayName}.</p><label className="connection-check"><input type="checkbox" checked={otherAccount} disabled={busy} onChange={e => setOtherAccount(e.target.checked)} />{t("Use another Yitan account")}</label></div>}
            {choice === 'retain' && <label className="connection-check"><input type="checkbox" checked={retainCatalog} disabled={busy} onChange={e => setRetainCatalog(e.target.checked)} />{t("Keep this Yitan account for publishing to the store")}</label>}
            {selfhost && (
              <>
                <div className="connection-field">
                  <div className="connection-label-row">
                    <label htmlFor="connect-server-address">{t("Server address")}</label>
                    <DeploymentHelp />
                  </div>
                  <div className="connection-address">
                    <input
                      id="connect-server-address"
                      className="form-input"
                      autoFocus
                      value={address}
                      readOnly={lockAddress}
                      disabled={busy}
                      onChange={event => {
                        attempt.current += 1
                        setAddress(event.target.value)
                        setInitialized(false)
                        initializedRef.current = false
                        setReport(null)
                        setAsNew(false)
                        setTesting(false)
                        setError(null)
                        setRebindMessage(null)
                        setPassword('')
                        setCode('')
                        setInviteCode('')
                      }}
                    />
                    <button type="button" className="btn btn-ghost" disabled={busy || testing || !address.trim()} onClick={() => void test()}>
                      {testing ? t("Testing…") : t("Test again")}
                    </button>
                  </div>
                </div>
                <ConnectionChecklist report={report} testing={testing} />
                {report?.error && <div role="alert" className="auth-dialog-alert connection-alert">{report.error.message}<DocHelp topic={connectionHelpTopic(report.error.code)} label={t("View solutions")} /></div>}
              </>
            )}
            {initialized && (
              <ConnectionStatus success>
                {t("The instance is initialized. Cancelling will not undo server setup; you can sign in with the admin account.")}
              </ConnectionStatus>
            )}
            {rebindMessage && <ConnectionStatus>{rebindMessage}</ConnectionStatus>}
            {error && <div className="auth-dialog-alert connection-alert" role="alert">{error}<DocHelp topic={setup ? 'setupError' : 'connectionError'} label={t("View solutions")} /></div>}
            {rebind && <p className="modal-copy">{report?.origin ?? address} {t("is the same instance you previously used at")} {rebind.previousOrigin}. {rebind.active ? t("Your data and sign-in remain unchanged at the new address.") : t("Your data remains unchanged at the new address, but you must sign in again.")}</p>}
            {selfhost && allowed && !rebind && report?.deployment?.profile !== 'official' && (
              <>
                {setup && (
                  <div className="connection-field">
                    <label htmlFor="connect-setup-code">{t("Setup code")}</label>
                    <input id="connect-setup-code" className="form-input" required value={code} disabled={busy} autoComplete="off" onChange={event => setCode(event.target.value)} />
                    <p className="connection-caption">{t("The setup code appears in the server terminal and expires after 30 minutes. Restarting the server generates a new code.")}</p>
                    <DeploymentHelp setup />
                  </div>
                )}
                <div className={setup || register ? 'connection-fields-pair' : 'connection-field'}>
                  <label className="connection-field">
                    {setup ? t("Admin email") : t("Email")}
                    <input className="form-input" required type="email" autoComplete="email" disabled={busy} value={email} onChange={event => setEmail(event.target.value)} />
                  </label>
                  {(setup || register) && (
                    <label className="connection-field">
                      {t("Display name")}
                      <input className="form-input" required maxLength={50} autoComplete="name" disabled={busy} value={displayName} onChange={event => setDisplayName(event.target.value)} />
                    </label>
                  )}
                </div>
                <label className="connection-field">
                  {t("Password")}
                  <input
                    className="form-input"
                    required type="password" minLength={6} maxLength={128}
                    autoComplete={setup || register ? 'new-password' : 'current-password'}
                    disabled={busy} value={password} onChange={event => setPassword(event.target.value)}
                  />
                </label>
                {!setup && register && registration === 'invite' && (
                  <label className="connection-field">
                    {t("Registration invite code")}
                    <input className="form-input" required disabled={busy} autoComplete="off" value={inviteCode} onChange={event => setInviteCode(event.target.value)} />
                  </label>
                )}
                {!setup && (
                  <div className="connection-field">
                    <p className="connection-caption">{t("Forgot your password? Ask the instance admin to reset it using the server CLI.")}</p>
                    {!migrationSource && registration !== 'closed' && (
                      <button
                        type="button"
                        className="connection-link"
                        disabled={busy}
                        onClick={() => {
                          setRegister(!register)
                          setPassword('')
                          setError(null)
                        }}
                      >{register ? t("Already have an account? Sign in") : t("Create account")}</button>
                    )}
                  </div>
                )}
              </>
            )}
            {busy && (
              <ConnectionStatus>
                <span className="spin-icon" aria-hidden="true" />
                {closed.current ? t("Cancelling and restoring the previous space…") : t("Connecting, please wait…")}
              </ConnectionStatus>
            )}
          </div>
          <div className="modal-actions">
            {rebind ? <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setAsNew(true)}>{t("Treat as a new instance")}</button> : <button type="button" className="btn btn-ghost" onClick={close}>{t("Cancel")}</button>}
            <button type="submit" className="btn btn-primary" disabled={busy || testing || !allowed}>
              {rebind ? t("Use new address") : target === 'local' ? migrationSource ? t("Read local Skills") : t("Switch")
                : target === 'official' || report?.deployment?.profile === 'official' ? t("Sign in with a Yitan account")
                : setup ? t("Create admin and connect") : register ? t("Register and connect") : t("Sign in and connect")}
            </button>
          </div>
        </form>
      </div>
    </FocusTrapDialog>
    {migration.dialog}
    </>
  )
}
