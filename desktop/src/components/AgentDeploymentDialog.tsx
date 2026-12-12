import { t, useI18n } from '../lib/i18n.js'
import { useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { batchDeployments } from '../lib/deployments.js'
import { userMessage } from '../lib/user-message.js'
import FocusTrapDialog from './FocusTrapDialog.js'

export default function AgentDeploymentDialog({ skills, enabled, onClose }: { skills: LocalSkill[]; enabled: boolean; onClose: () => void }) {
  useI18n()
  const agents = useStore(state => state.agentCapabilities)
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const space = useStore(state => state.activeSpace)
  const [initialSpace] = useState(space)
  const submit = async (): Promise<void> => {
    if (space !== initialSpace || busy) return
    setBusy(true)
    try {
      const result = await batchDeployments(skills.filter(skill => !skill.isSystem && !skill.cloudDownload).map(skill => skill.marketplaceLocalId ?? skill.id), selected, enabled)
      const rows = result.rows.filter(row => selected.includes(row.agentKey) && skills.some(skill => (skill.marketplaceLocalId ?? skill.id) === row.skillId))
      setMessage(t("{length} updated · {length2} waiting or need attention", { length: rows.filter(row => row.state === 'active' || row.state === 'off').length, length2: rows.filter(row => row.state !== 'active' && row.state !== 'off').length }))
    } catch (e: unknown) { setMessage(userMessage(e)) } finally { setBusy(false) }
  }
  return <FocusTrapDialog className="modal-layer" label={enabled ? t("Enable on Agents") : t("Disable on Agents")} onEscape={onClose} escapeDisabled={busy}>
    <div className="modal-card"><div className="modal-head"><h2>{enabled ? t("Enable") : t("Disable")} {t("on Agents")}</h2></div>
      <div className="modal-body">{agents.map(agent => <label className="setting-row" key={agent.key}><input type="checkbox" checked={selected.includes(agent.key)} onChange={event => setSelected(keys => event.target.checked ? [...keys, agent.key] : keys.filter(key => key !== agent.key))} />{agent.name}</label>)}<p role="status">{message}</p></div>
      <div className="modal-foot"><button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>{t("Close")}</button><button type="button" className="btn btn-obsidian" disabled={busy || !selected.length || space !== initialSpace} onClick={() => void submit()}>{enabled ? t("Enable") : t("Disable")} {skills.length} {t("Skills")}</button></div>
    </div>
  </FocusTrapDialog>
}
