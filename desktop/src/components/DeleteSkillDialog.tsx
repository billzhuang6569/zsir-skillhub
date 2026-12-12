import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { deleteScopeFor } from '../lib/library-sync.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import './SkillControls.css'
import { Icon } from './Icon.js'

export type DeleteScope = 'device' | 'account'

/**
 * The single delete entry for a managed Skill (menu, Profile tab, card).
 * A Skill in the signed-in account's library is deleted from the account
 * (every device, account recycle bin); there is no "this computer only" for
 * it, since every device keeps the whole library. Any other Skill moves to
 * this computer's recycle bin.
 */
export default function DeleteSkillDialog({ skill, busy, error, onCancel, onConfirm }: {
  skill: LocalSkill
  busy: boolean
  error: string | null
  onCancel: () => void
  onConfirm: (scope: DeleteScope) => void
}) {
  useI18n()
  const currentUserId = useStore((state) => state.currentUser?.id)
  const syncEnabled = useStore((state) => state.librarySyncEnabled)
  const [online, setOnline] = useState(() => navigator.onLine)
  useEffect(() => {
    const update = (): void => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])
  const decision = deleteScopeFor({ signedInUserId: currentUserId, syncEnabled, online, skill })
  const unavailable = decision.kind === 'account' && !decision.available ? decision.reason : null
  const title = t("Delete “{displayName}”", { displayName: skill.displayName })
  return <FocusTrapDialog className="modal-layer above-sheet" label={title} onEscape={onCancel} escapeDisabled={busy}>
    <div className="modal-card skill-dialog compact">
      <div className="modal-head"><div><span className="eyebrow">{t("Delete Skill")}</span><h2>{title}</h2></div><button className="ico-btn" onClick={onCancel} disabled={busy} aria-label={t("Close delete dialog")}><Icon name="x" size={16} /></button></div>
      {decision.kind === 'account'
        ? <div className="selection-box delete-scope-summary"><b>{t("Delete from my account")}</b><span>{t("All devices signed in to this account will move it to the trash. You can restore it from the account trash. Versions published to the store or teams are unaffected.")}</span>{unavailable && <small className="delete-scope-reason">{unavailable}</small>}</div>
        : <div className="selection-box delete-scope-summary"><b>{t("Move to local trash")}</b><span>{decision.note}</span></div>}
      {error && <div className="banner banner-error" role="alert"><Icon name="warn" size={14} />{error}</div>}
      {currentUserId && skill.serverOwnerId === currentUserId && Object.keys(skill.sharedTo).length > 0 && <p className="modal-copy">{t("This Skill is still shared with")} {Object.keys(skill.sharedTo).length} {t("teams. Deleting it will not remove it from them; unshare it first if needed.")}</p>}
      <div className="modal-actions"><button className="btn btn-ghost" onClick={onCancel} disabled={busy}>{t("Cancel")}</button><button className="btn btn-danger" onClick={() => onConfirm(decision.kind)} disabled={busy || unavailable !== null}>{busy ? t("Deleting…") : decision.kind === 'account' ? t("Delete from account") : t("Move to local trash")}</button></div>
    </div>
  </FocusTrapDialog>
}
