import { t, useI18n } from '../lib/i18n.js'
import { useState } from 'react'
import FocusTrapDialog from './FocusTrapDialog.js'
import { importGuestWorkspace, keepGuestWorkspace, type GuestImportCandidates } from '../lib/tauri.js'
import { userMessage } from '../lib/user-message.js'

export default function GuestImportModal({ candidates, onClose }: { candidates: GuestImportCandidates; onClose: () => void }) {
  useI18n()
  const [selected, setSelected] = useState(() => candidates.skills.map(skill => skill.id))
  const [enablement, setEnablement] = useState(true)
  const [keys, setKeys] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const decide = async (importing: boolean): Promise<void> => {
    if (busy) return
    setBusy(true); setError(null)
    try {
      if (importing) await importGuestWorkspace({ skillIds: selected, importAgentEnablement: enablement, mergeGuestKeys: keys })
      else await keepGuestWorkspace()
      onClose()
    } catch (reason: unknown) { setError(userMessage(reason)) }
    finally { setBusy(false) }
  }
  return <FocusTrapDialog className="modal-layer" label={t("Import Local Skills")} onEscape={() => void decide(false)} escapeDisabled={busy}>
    <div className="modal-card pop-in">
      <div className="modal-head"><h2>{t("Import Local Skills")}</h2></div>
      <div className="modal-body">
        {candidates.skills.map(skill => <label key={skill.id} className="settings-row">
          <input type="checkbox" checked={selected.includes(skill.id)} disabled={busy} onChange={event => setSelected(ids => event.target.checked ? [...ids, skill.id] : ids.filter(id => id !== skill.id))} />{skill.name}
        </label>)}
        <label className="settings-row"><input type="checkbox" checked={enablement} disabled={busy} onChange={event => setEnablement(event.target.checked)} />{t("Import agent enablement")}</label>
        {candidates.keyCount > 0 && <label className="settings-row"><input type="checkbox" checked={keys} disabled={busy} onChange={event => setKeys(event.target.checked)} />{t("Merge guest keys (")}{candidates.keyCount})</label>}
        <p>{t("Existing keys and account permissions stay unchanged. Guest permissions are not imported.")}</p>
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="modal-foot">
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void decide(false)}>{t("Keep in Guest Space")}</button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void decide(true)}>{busy ? t("Importing…") : t("Import to Current Account")}</button>
      </div>
    </div>
  </FocusTrapDialog>
}
