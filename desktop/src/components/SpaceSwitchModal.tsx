import { t, useI18n } from '../lib/i18n.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { useEffect, useRef, useState } from 'react'
import { clearNativeAuthSession, currentSpace, listRememberedAccounts, rememberedAccountSpaces, switchRememberedAccount, cancelRememberedAccountSwitch, forgetRememberedAccount, type RememberedAccount } from '../lib/tauri.js'
import { userMessage } from '../lib/user-message.js'
import { loadRememberedAccountsForSpace } from '../lib/remembered-accounts.js'
import { Icon, type IconName } from './Icon.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { useStore } from '../store/index.js'
import './SpaceSwitchModal.css'

const SPACES: ReadonlyArray<{
  profile: 'official' | 'local' | 'selfhost'
  title: string
  meta: string
  icon: IconName
  badge?: string
}> = [
  { profile: 'official', get title() { return t("Yitan Cloud") }, meta: 'Synced skills, teams, store & managed AI', icon: 'cloud', get badge() { return t("Default") } },
  { profile: 'local', get title() { return t("Local Only") }, meta: 'Offline local vault without server connection', icon: 'laptop' },
  { profile: 'selfhost', get title() { return t("Self-Hosted Server") }, meta: 'Connect to your own SkillHub Server instance', icon: 'server' },
]

export default function SpaceSwitchModal({ onClose, inline = false, onNavigate }: { onClose: () => void; inline?: boolean; onNavigate?: () => void }) {
  useI18n()
  const capabilities = useSpaceCapabilities()
  const setView = useStore((s) => s.setView)
  const closeSheet = useStore((s) => s.closeSheet)
  const activeSpace = useStore((s) => s.activeSpace)
  const [accounts, setAccounts] = useState<RememberedAccount[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedSpaceId, setSelectedSpaceId] = useState(activeSpace?.spaceId ?? 'official')
  const [knownAccounts, setKnownAccounts] = useState<RememberedAccount[]>([])
  const requestRef = useRef<string | null>(null)
  const closed = useRef(false)
  useEffect(() => {
    let disposed = false
    void rememberedAccountSpaces().then(items => { if (!disposed) setKnownAccounts(items) }).catch(reason => { if (!disposed) setError(userMessage(reason)) })
    return () => { disposed = true; closed.current = true; if (requestRef.current) void cancelRememberedAccountSwitch(requestRef.current).catch(() => {}) }
  }, [])
  useEffect(() => {
    let cancelled = false
    setAccounts([])
    void loadRememberedAccountsForSpace(selectedSpaceId, listRememberedAccounts, () => !cancelled).then(items => { if (items) setAccounts(items) }).catch(reason => { if (!cancelled) setError(userMessage(reason)) })
    return () => { cancelled = true }
  }, [selectedSpaceId, activeSpace?.generation])
  const close = async (): Promise<void> => {
    closed.current = true
    if (requestRef.current) await cancelRememberedAccountSwitch(requestRef.current).catch(() => {})
    onClose()
  }
  const switchAccount = async (account?: RememberedAccount): Promise<void> => {
    if (busy) return
    setBusy(true); setError(null)
    try {
      if (!account && selectedSpaceId !== activeSpace?.spaceId) { openSelectedSpace(); return }
      const requestId = crypto.randomUUID()
      requestRef.current = account ? requestId : null
      const next = account ? await switchRememberedAccount(account.id, requestId) : await clearNativeAuthSession(await currentSpace())
      requestRef.current = null
      if (!next) throw new Error(t("Workspace changed. Try again."))
      useStore.getState().resetSpace(next, false)
      window.dispatchEvent(new Event('skillhub-space-refresh'))
      if (!closed.current) { onClose(); onNavigate?.() }
    } catch (reason: unknown) {
      if (closed.current) return
      if (String(reason).includes('REAUTH_REQUIRED')) {
        useStore.getState().promptForAuth({ reason: t("Sign in again to use this account."), intent: { kind: 'account' } })
        onClose()
        onNavigate?.()
      } else setError(userMessage(reason))
    } finally { if (!closed.current) setBusy(false) }
  }

  const openSelectedSpace = (): void => {
    const profile = selectedSpaceId === 'official' || selectedSpaceId === 'local' ? selectedSpaceId : 'selfhost'
    onClose()
    onNavigate?.()
    const remembered = knownAccounts.find(account => account.spaceId === selectedSpaceId)
    if (profile === 'selfhost' && !remembered?.serverBase) {
      closeSheet()
      setView('settings')
      return
    }
    if (profile === capabilities.profile) return
    window.dispatchEvent(new CustomEvent('skillhub-connect-server', { detail: { target: remembered?.serverBase ?? profile, report: null } }))
  }

  const choices = [
    ...SPACES.filter(space => space.profile !== 'selfhost').map(space => ({ ...space, id: space.profile })),
    ...knownAccounts.filter((account, index, all) => account.profile === 'selfhost' && all.findIndex(other => other.spaceId === account.spaceId) === index).map(account => ({ id: account.spaceId, profile: 'selfhost' as const, title: account.serverBase ?? t("Self-Hosted Server"), meta: 'Remembered server', icon: 'server' as IconName, badge: undefined })),
    { ...SPACES[2]!, id: 'selfhost' },
  ]

  const content = (
      <div className={inline ? 'profile-space-content' : 'modal-card space-modal-card pop-in'}>
        {!inline && <div className="modal-head">
          <div>
            <span className="eyebrow">{t("Workspace")}</span>
            <h2>{t("Switch Space & Account")}</h2>
          </div>
          <button type="button" className="ico-btn" aria-label={t("Close")} onClick={() => void close()}>
            <Icon name="x" size={15} />
          </button>
        </div>}

        <div className="space-choice-list" aria-label={t("Accounts in current space")}>
          {accounts.map(account => <div key={account.id} className="space-choice-card">
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void switchAccount(account)}>{account.displayName} {account.email}</button>
            <button type="button" className="ico-btn" aria-label={t("Forget {displayName}", { displayName: account.displayName })} disabled={busy} onClick={() => { setBusy(true); void forgetRememberedAccount(account.id).then(() => setAccounts(items => items.filter(item => item.id !== account.id))).catch(reason => setError(userMessage(reason))).finally(() => setBusy(false)) }}><Icon name="x" size={13} /></button>
          </div>)}
          <button type="button" className="space-choice-card" disabled={busy} onClick={() => void switchAccount()}>{t("Guest Space")}</button>
        </div>
        {error && <p role="alert">{error}</p>}

        <div className="space-choice-list">
          {choices.map((space) => {
            const active = selectedSpaceId === space.id
            return (
              <button
                key={space.id}
                type="button"
                className={`space-choice-card${active ? ' active' : ''}`}
                aria-pressed={active}
                disabled={busy}
                onClick={() => setSelectedSpaceId(space.id)}
              >
                <span className="space-choice-ico"><Icon name={space.icon} size={17} /></span>
                <span className="space-choice-copy">
                  <span className="space-choice-title">
                    <b>{space.title}</b>
                    {space.badge && <span className="chip">{space.badge}</span>}
                    {activeSpace?.spaceId === space.id && <span className="chip chip-ok">{t("Active")}</span>}
                  </span>
                  <small>{t(space.meta as 'Remembered server' | 'Synced skills, teams, store & managed AI' | 'Offline local vault without server connection' | 'Connect to your own SkillHub Server instance')}</small>
                </span>
                <Icon name="chevron-right" size={14} />
              </button>
            )
          })}
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={() => void close()}>{t("Cancel")}</button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={openSelectedSpace}>{t("Open Space")}</button>
        </div>
      </div>
  )
  return inline ? content : <FocusTrapDialog className="modal-layer" label={t("Switch Space & Account")} onEscape={() => void close()} closeOnBackdrop>{content}</FocusTrapDialog>
}
