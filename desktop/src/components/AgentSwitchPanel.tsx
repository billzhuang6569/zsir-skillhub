import { useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { batchDeployments } from '../lib/deployments.js'
import { agentToggleState } from '../lib/agent-toggle-state.js'
import { t, useI18n } from '../lib/i18n.js'
import { userMessage } from '../lib/user-message.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Switch } from './Switch.js'

export default function AgentSwitchPanel({ skills, onClose }: { skills: LocalSkill[]; onClose: () => void }) {
  useI18n()
  const agents = useStore(state => state.agentCapabilities)
  const snapshot = useStore(state => state.deployments)
  const space = useStore(state => state.activeSpace)
  const [initialSpace] = useState(space)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const toggle = async (agent: string, enabled: boolean): Promise<void> => {
    if (busy || space !== initialSpace) return
    setBusy(agent); setMessage('')
    try {
      const result = await batchDeployments(skills.map(skill => skill.marketplaceLocalId ?? skill.id), [agent], enabled)
      const rows = result.rows.filter(row => row.agentKey === agent && skills.some(skill => row.skillId === (skill.marketplaceLocalId ?? skill.id) || row.assetKey === `entry:${skill.libraryEntryId}`))
      setMessage(t("{length} updated · {length2} waiting or need attention", { length: rows.filter(row => row.state === 'active' || row.state === 'off').length, length2: rows.filter(row => row.state !== 'active' && row.state !== 'off').length }))
    } catch (error: unknown) { setMessage(userMessage(error)) }
    finally { setBusy(null) }
  }
  return <FocusTrapDialog className="modal-layer" label={t("Switch in Agents…")} onEscape={onClose} escapeDisabled={Boolean(busy)}>
    <div className="modal-card"><div className="modal-head"><h2>{t("Switch in Agents…")}</h2></div>
      <div className="modal-body agent-switch-list">{agents.map(agent => {
        const state = agentToggleState(skills, agent.key, snapshot)
        const blocked = state.blocked || !agent.detected || space !== initialSpace
        return <div key={agent.key} className={`agent-switch-row${state.checked ? ' is-on' : ''}${blocked ? ' is-blocked' : ''}`}>
          <AgentBrandIcon agent={agent} size={28} /><div className="agent-meta"><b>{agent.name}</b><small>{blocked ? t("Unavailable or conflicting") : state.checked ? t("Enabled") : state.mixed ? t("Partly enabled") : t("Disabled")}</small></div>
          <Switch checked={state.checked} disabled={blocked || Boolean(busy)} busy={busy === agent.key} aria-label={agent.name} onChange={enabled => void toggle(agent.key, enabled)} />
        </div>
      })}<p role="status">{message}</p></div>
      <div className="modal-foot"><button type="button" className="btn btn-ghost" disabled={Boolean(busy)} onClick={onClose}>{t("Close")}</button></div>
    </div>
  </FocusTrapDialog>
}
