import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { sameSpace } from '../lib/api.js'
import { cloudOperationReason, cloudSelectionId } from '../lib/cloud-selection.js'
import { startAccountDeleteBatch } from '../lib/account-delete-flow.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import TeamShareDialog from './TeamShareDialog.js'
import './SkillControls.css'

export default function SkillBatchDialog({ skills, action, onClose, onShared }: {
  skills: LocalSkill[]; action: 'share' | 'delete'; onClose: () => void; onShared?: () => void
}) {
  return action === 'share'
    ? <TeamShareDialog skills={skills} onClose={onClose} onShared={onShared} />
    : <AccountDeleteDialog skills={skills} onClose={onClose} />
}

function AccountDeleteDialog({ skills, onClose }: { skills: LocalSkill[]; onClose: () => void }) {
  useI18n()
  const [frozen] = useState(() => skills.map(skill => ({ ...skill })))
  const [scope] = useState(() => ({ userId: useStore.getState().currentUser?.id ?? null, space: useStore.getState().authSpace }))
  const activeUserId = useStore(state => state.currentUser?.id ?? null)
  const activeSpace = useStore(state => state.authSpace)
  const syncEnabled = useStore(state => state.librarySyncEnabled)
  const [online, setOnline] = useState(navigator.onLine)
  const sessionMatches = Boolean(scope.userId && activeUserId === scope.userId && sameSpace(activeSpace, scope.space))
  useEffect(() => {
    const update = (): void => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])
  useEffect(() => { if (!sessionMatches) onClose() }, [sessionMatches, onClose])
  const rows = frozen.map(original => {
    const id = cloudSelectionId(original)
    const skill = useStore.getState().skills.find(item => cloudSelectionId(item) === id) ?? original
    const reason = cloudOperationReason(skill, scope.userId, 'delete', syncEnabled, online)
    return { id, skill, reason }
  })
  const available = rows.filter(row => !row.reason).map(row => row.skill)
  const title = t("Delete {length} Skills from account", { length: frozen.length })
  return <FocusTrapDialog className="modal-layer above-sheet" label={title} onEscape={onClose}>
    <div className="modal-card skill-dialog compact"><div className="modal-head"><h2>{title}</h2></div>
      <p className="modal-copy">{t("Only your account copy is deleted. Other devices move it to the trash when online. Restore it from the account trash in Settings. Published or shared versions are not revoked.")}</p>
      <div className="skill-batch-items" aria-label={t("Skills to delete")}>{rows.map(({ id, skill, reason }) =>
        <div key={id} className={reason ? 'blocked' : undefined}><strong>{skill.displayName}</strong>{reason && <span>{reason}</span>}</div>
      )}</div>
      <div className="modal-actions"><button className="btn btn-ghost" onClick={onClose}>{t("Cancel")}</button>
        <button className="btn btn-danger" disabled={!available.length || !sessionMatches} onClick={() => { startAccountDeleteBatch(available); onClose() }}>
          {available.length < frozen.length ? t("Delete {length}", { length: available.length }) : t("Delete")}
        </button></div>
    </div>
  </FocusTrapDialog>
}
