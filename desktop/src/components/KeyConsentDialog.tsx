import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../store/index.js'
import { useUnifiedKeys } from '../lib/use-unified-keys.js'
import { KeyDialog } from './UnifiedKeys.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import MotionPresence from './MotionPresence.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import {
  dismissKeyConsentRequest,
  grantKeyAccess,
  listKeyConsentRequests,
  setKeyAutoAllow,
} from '../lib/tauri.js'
import {
  applyConsentChoice,
  consentDialogTitle,
  consentKeysText,
  consentRequestId,
  nextConsentRequest,
  type ConsentChoice,
} from '../lib/keys.js'
import { KEY_CONSENT_OPEN_EVENT } from '../lib/skill-keys.js'
import type { KeyConsentRequest } from '../lib/tauri.js'

/** How often the APP looks for runs refused with `NEEDS_CONSENT`. */
const CONSENT_POLL_MS = 4_000

/**
 * First-use consent (#253): a Marketplace or team Skill asked `skillhub run`
 * for an account key it was never allowed to use. The CLI only leaves a
 * value-free request; the user answers here, then the Agent retries.
 */
export default function KeyConsentDialog() {
  useI18n()
  const unified = useUnifiedKeys()
  const space = useStore(state => state.activeSpace)
  const authStatus = useStore((state) => state.authStatus)
  const accountUserId = useStore((state) => state.currentUser?.id ?? null)
  const requests = useStore((state) => state.keyConsentRequests)
  const setRequests = useStore((state) => state.setKeyConsentRequests)
  // #306: a labelled variant arrives as `FAL_KEY__V1`; the vault rows give it a human label.
  const vaultKeys = useStore((state) => state.keyVault.keys)
  const [answered, setAnswered] = useState<Set<string>>(() => new Set())
  const [dontAskAgain, setDontAskAgain] = useState(false)
  const [busy, setBusy] = useState(false)
  // Opened on purpose from a 「等待授权」 row: shown even if answered earlier this session.
  const [requested, setRequested] = useState<KeyConsentRequest | null>(null)

  useEffect(() => {
    const open = (event: Event): void => {
      const detail = (event as CustomEvent<KeyConsentRequest | undefined>).detail
      if (!detail?.skillId || detail.keys.length === 0) return
      const pending = useStore.getState().keyConsentRequests.find((item) => item.skillId === detail.skillId)
      setRequested(pending ? { ...pending, keys: [...new Set([...pending.keys, ...detail.keys])] } : detail)
    }
    window.addEventListener(KEY_CONSENT_OPEN_EVENT, open)
    return () => window.removeEventListener(KEY_CONSENT_OPEN_EVENT, open)
  }, [])
  useEffect(() => { setRequested(null) }, [accountUserId])

  useEffect(() => {
    if (authStatus === 'restoring') return
    let active = true
    const refresh = (): void => {
      void listKeyConsentRequests(accountUserId).then((items) => {
        if (active && useStore.getState().activeSpace === space && (useStore.getState().currentUser?.id ?? null) === accountUserId) setRequests(items)
      }).catch(() => { /* Mid-switch or unreadable vault: try again on the next tick. */ })
    }
    refresh()
    const timer = window.setInterval(refresh, CONSENT_POLL_MS)
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [accountUserId, authStatus, space, setRequests])

  const queued = useMemo(() => nextConsentRequest(requests, answered), [answered, requests, currentLanguage()])
  const request = requested ?? queued
  const renderDialog = () => {
  if (!request) return null
  if (!unified.context || unified.context.enabled) return unified.context ? <KeyDialog title={t("Allow {skillName} to use keys", { skillName: request.skillName })} description={t("Review the key and its access scope on the Skill’s keys page. Other keys will not be allowed globally, and the run will not retry automatically.")} busy={false} onClose={() => { setAnswered(previous => new Set(previous).add(consentRequestId(request))); setRequested(null) }} actions={<><button type="button" className="btn btn-ghost" onClick={() => { setAnswered(previous => new Set(previous).add(consentRequestId(request))); setRequested(null) }}>{t("Not now")}</button><button type="button" className="btn btn-primary" autoFocus onClick={() => { const state = useStore.getState(); const skill = state.skills.find(s => s.id === request.skillId || s.marketplaceLocalId === request.skillId); setAnswered(previous => new Set(previous).add(consentRequestId(request))); setRequested(null); if (!skill) { toast(t("This Skill is unavailable. Refresh the list."), 'error'); return }; state.setView('skills'); state.openSkillSheet(skill.id, 'environment', 'env') }}>{t("Review and allow")}</button></>}><div className="banner banner-info">{t("Selection and permission are saved for each key and Skill. Persistent permission is remembered only on this device.")}</div></KeyDialog> : null

  const answer = async (choice: ConsentChoice): Promise<void> => {
    if (!space || useStore.getState().spacePending || useStore.getState().activeSpace !== space) return
    setBusy(true)
    try {
      await applyConsentChoice(request, choice, dontAskAgain, accountUserId, {
        grantKeyAccess: (skillId, key, once, account, variant) => grantKeyAccess(skillId, key, once, account, variant, space),
        dismissKeyConsentRequest: (skillId, account) => dismissKeyConsentRequest(skillId, account, space),
        setKeyAutoAllow: (enabled) => setKeyAutoAllow(enabled, null, accountUserId, null, space),
      }, vaultKeys)
      if (useStore.getState().activeSpace !== space) return
      setAnswered((previous) => new Set(previous).add(consentRequestId(request)))
      setRequested(null)
      setRequests(useStore.getState().keyConsentRequests.filter((item) => item.skillId !== request.skillId))
      setDontAskAgain(false)
      if (choice !== 'deny') toast(`${choice === 'once' ? t("Allowed once") : 'Allowed'}. Ask the Agent to retry`)
    } catch (error: unknown) {
      toast(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusy(false)
    }
  }

  const title = consentDialogTitle(request, vaultKeys)
  return <FocusTrapDialog className="modal-layer above-sheet" label={title} onEscape={() => void answer('deny')} escapeDisabled={busy}>
    <div className="modal-card compact">
      <div className="modal-head"><div><span className="eyebrow">{t("Key permission")}</span><h2>{title}</h2></div><button className="ico-btn" onClick={() => void answer('deny')} disabled={busy} aria-label={t("Deny and close key permission")}><Icon name="x" size={16} /></button></div>
      <p className="modal-copy">{request.skillName} {t("comes from the store or a team. If allowed, it can use")} {consentKeysText(request, vaultKeys)} {t("from your key vault when it runs. Values are not shown to the Agent or uploaded.")}</p>
      <label className="secret-input-label"><span><input type="checkbox" checked={dontAskAgain} disabled={busy} onChange={(event) => setDontAskAgain(event.target.checked)} /> {t("Don’t ask again; use available keys")}</span></label>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={() => void answer('deny')} disabled={busy}>{t("Deny")}</button>
        <button className="btn btn-ghost" onClick={() => void answer('once')} disabled={busy}>{t("Just once")}</button>
        <button className="btn btn-primary" onClick={() => void answer('allow')} disabled={busy}>{busy ? t("Processing…") : t("Allow")}</button>
      </div>
    </div>
  </FocusTrapDialog>
  }
  return <MotionPresence>{renderDialog()}</MotionPresence>
}
