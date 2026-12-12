import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import { useStore } from '../store/index.js'
import { refreshDeployments, setDevicePolicy, type DevicePolicy } from '../lib/deployments.js'
import { Switch } from './Switch.js'
import { SegmentedControl } from './SegmentedControl.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import { userMessage } from '../lib/user-message.js'
import type { AgentInfo } from '../lib/tauri.js'

export default function DefaultAgents() {
  useI18n()
  const policy = useStore(state => state.deployments?.devicePolicy)
  const agents = useStore(state => state.agentCapabilities)
  return <DefaultAgentsCard policy={policy} agents={agents} />
}

export function DefaultAgentsCard({ policy, agents }: { policy?: DevicePolicy; agents: AgentInfo[] }) {
  useI18n()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { void refreshDeployments().catch((e: unknown) => setError(userMessage(e))) }, [])
  const save = async (next: DevicePolicy): Promise<void> => {
    setBusy(true); setError(null)
    try { await setDevicePolicy(next) } catch (e: unknown) { setError(userMessage(e)) } finally { setBusy(false) }
  }
  return <section className="settings-group" aria-label={t("Default Agents · This Device")}>
    <div className="settings-row settings-choice-row"><div className="settings-row-info"><b>{t("Default Agents · This Device")}</b><span>{t("Applied when new skills arrive on this machine. Manually disabled skills will not be re-enabled by future sync.")}</span></div>
      <SegmentedControl aria-label={t("Automatic deployment policy")} value={policy?.autoEnableMode ?? 'library_only'} options={[{ value: 'library_only', label: t("Library only") }, { value: 'default_agents', label: t("Auto-enable") }]} onChange={autoEnableMode => { if (policy && !busy) void save({ ...policy, autoEnableMode }) }} />
    </div>
    {agents.filter(agent => agent.detected).map(agent => <div className="settings-row settings-switch-row" key={agent.key}><AgentBrandIcon agent={agent} /><div className="settings-row-info"><b>{agent.name}</b></div><Switch checked={policy?.defaultAgents.includes(agent.key) ?? false} disabled={!policy || busy || agent.skillsStatus === 'unconfirmed'} aria-label={t("Default on sync: {name}", { name: agent.name })} onChange={enabled => {
      if (policy) void save({ ...policy, defaultAgents: enabled ? [...policy.defaultAgents, agent.key] : policy.defaultAgents.filter(key => key !== agent.key) })
    }} /></div>)}
    {error && <p role="alert">{error}</p>}
  </section>
}
