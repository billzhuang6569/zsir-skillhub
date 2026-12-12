import MotionPresence from './MotionPresence.js'
import { useRef, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { batchDeployments } from '../lib/deployments.js'
import { agentToggleState } from '../lib/agent-toggle-state.js'
import { t, useI18n } from '../lib/i18n.js'
import { userMessage } from '../lib/user-message.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import AnchoredPopover from './AnchoredPopover.js'
import { Tooltip } from './Tooltip.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'

export default function BatchQuickAgents({ skills }: { skills: LocalSkill[] }) {
  useI18n()
  const agents = useStore(state => state.agentCapabilities).filter(agent => agent.detected)
  const snapshot = useStore(state => state.deployments)
  const [busy, setBusy] = useState(false)
  const [more, setMore] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const toggle = async (agent: string, enabled: boolean): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const result = await batchDeployments(skills.map(skill => skill.marketplaceLocalId ?? skill.id), [agent], enabled)
      const rows = result.rows.filter(row => row.agentKey === agent && skills.some(skill => row.skillId === (skill.marketplaceLocalId ?? skill.id) || row.assetKey === `entry:${skill.libraryEntryId}`))
      const pending = rows.filter(row => row.state !== 'active' && row.state !== 'off').length
      if (pending) toast(t("{length} updated · {length2} waiting or need attention", { length: rows.length - pending, length2: pending }), 'warn')
    } catch (error: unknown) { toast(userMessage(error), 'error') }
    finally { setBusy(false) }
  }
  const button = (agent: typeof agents[number]) => {
    const state = agentToggleState(skills, agent.key, snapshot)
    const label = state.checked ? t("Disable in {name}", { name: agent.name }) : t("Enable in {name}", { name: agent.name })
    return <Tooltip key={agent.key} content={label}><button type="button" className={`agent-quick-btn ${state.checked ? 'is-on' : state.mixed ? 'is-mixed' : 'is-off'}`} disabled={busy || state.blocked} aria-label={label} aria-pressed={state.checked} onClick={() => void toggle(agent.key, !state.checked)}>
      <AgentBrandIcon agent={agent} size={16} />{state.checked && <span className="qcheck"><Icon name="check" size={8} /></span>}
    </button></Tooltip>
  }
  return <div className="batch-quick" data-skill-context-menu><span className="batch-quick-label">{t("Quick enable")}</span><div className="agent-quick-row">{agents.slice(0, 3).map(button)}{agents.length > 3 && <button ref={anchor} type="button" className="agent-quick-more" aria-label={t("More Agents")} aria-expanded={more} onClick={() => setMore(!more)}>+{agents.length - 3}</button>}</div>
    <MotionPresence>{more && <AnchoredPopover anchor={anchor} className="agent-quick-overflow" placement="top" onClose={() => setMore(false)}>{agents.slice(3).map(button)}</AnchoredPopover>}</MotionPresence>
  </div>
}
