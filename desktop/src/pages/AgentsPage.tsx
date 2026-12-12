import MotionPresence from '../components/MotionPresence.js'
import MotionPanel from '../components/MotionPanel.js'
import MotionList from '../components/MotionList.js'
import { t, useI18n } from '../lib/i18n.js'
import { memo, useEffect, useMemo, useState } from 'react'
import { useStore } from '../store/index.js'
import { attention, batchDeployments, deploymentBatchScope, filteredDeployments, refreshDeployments, type DeploymentFilter, type DeploymentRow } from '../lib/deployments.js'
import { deploymentBadge } from '../lib/deployment-badge.js'
import { refreshAgentCapabilities, refreshAgentCapabilitiesIfStale } from '../lib/agent-detection.js'
import { openAgentSkillConflict } from '../lib/tauri.js'
import { agentStateLabel, agentStateTitle } from '../lib/agents.js'
import AgentBrandIcon from '../components/AgentBrandIcon.js'
import { Icon } from '../components/Icon.js'
import { SegmentedControl } from '../components/SegmentedControl.js'
import { Switch } from '../components/Switch.js'
import { PageHeading } from '../components/PageHeading.js'
import { toast } from '../components/Toast.js'
import { userMessage } from '../lib/user-message.js'
import ProjectionRebuildModal from '../components/ProjectionRebuildModal.js'
import FocusTrapDialog from '../components/FocusTrapDialog.js'
import './AgentsPage.css'

function AgentsPage() {
  useI18n()
  const agents = useStore(state => state.agentCapabilities)
  const deployments = useStore(state => state.deployments)
  const [agentKey, setAgentKey] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<DeploymentFilter>('All')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [rebuild, setRebuild] = useState<string | null>(null)
  const [conflict, setConflict] = useState<DeploymentRow | null>(null)
  useEffect(() => {
    let live = true
    const space = useStore.getState().activeSpace
    setLoading(true); setError(null)
    void Promise.all([reload ? refreshAgentCapabilities() : refreshAgentCapabilitiesIfStale(), refreshDeployments()]).then(([detection]) => {
      if (live && useStore.getState().activeSpace === space) {
        if (detection.status === 'error') setError(userMessage(detection.error))
      }
    }).catch((e: unknown) => { if (live) setError(userMessage(e)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [reload])
  const agent = agents.find(item => item.key === agentKey) ?? agents[0]
  const rows = useMemo(() => filteredDeployments(deployments?.rows ?? [], agent?.key ?? '', filter, query), [deployments, agent?.key, filter, query])
  const selectedCount = rows.filter(row => selected.has(row.assetKey)).length
  const scope = deploymentBatchScope(rows, selected)
  const agentRows = useMemo(() => (deployments?.rows ?? []).filter(row => row.agentKey === agent?.key), [deployments, agent?.key])
  const managedCount = agentRows.length
  const counts = {
    active: agentRows.filter(row => row.state === 'active').length,
    desired: agentRows.filter(row => row.intent === 'enabled').length,
    missing: agentRows.filter(row => row.state === 'missing_link').length,
    conflicts: agentRows.filter(row => row.state === 'unmanaged_conflict').length,
    broken: agentRows.filter(row => row.state === 'projection_broken').length,
    waiting: agentRows.filter(row => row.state === 'waiting_for_agent').length,
    pendingDl: agentRows.filter(row => row.state === 'pending_download').length,
  }
  const policy = deployments?.devicePolicy
  const isDefaultAgent = Boolean(agent && policy?.autoEnableMode === 'default_agents' && policy.defaultAgents.includes(agent.key))
  const scopeNoun = selectedCount ? t("Selected ({selectedCount})", { selectedCount: selectedCount }) : t("Filtered ({length})", { length: rows.length })
  const allSelected = rows.length > 0 && selectedCount === rows.length
  const pending = loading && !deployments
  const browseUnmanaged = (): void => {
    useStore.getState().setSkillTab('local')
    useStore.getState().setView('skills')
  }
  const change = async (ids: string[], enabled: boolean): Promise<void> => {
    if (!agent || busy) return
    setBusy(true); setError(null)
    try {
      const result = await batchDeployments(ids, [agent.key], enabled)
      const affected = result.rows.filter(row => ids.includes(row.skillId) && row.agentKey === agent.key)
      const failed = affected.filter(row => attention(row))
      toast(t("{value} updated{value2}", { value: affected.length - failed.length, value2: failed.length ? t(" · {length} need attention", { length: failed.length }) : '' }))
      setSelected(new Set())
    } catch (e: unknown) { setError(userMessage(e)) }
    finally { setBusy(false) }
  }
  return <div className="agents-page">
    <PageHeading title={t("My Agents")} actions={<div className="head-actions"><button type="button" className="btn btn-white btn-sm" onClick={() => useStore.getState().setView('settings')}><Icon name="sliders" size={12} /> {t("Default Agents")}</button></div>} />
    <div className="agents-layout">
      <aside className="agent-rail" aria-label={t("Agents")}>
        {[true, false].map(installed => <div key={String(installed)}><h2>{installed ? t("Installed") : t("Not Installed")}</h2>
          {agents.filter(item => item.detected === installed).map(item => {
            const items = deployments?.rows.filter(row => row.agentKey === item.key) ?? []
            const defaults = deployments?.devicePolicy
            return <button type="button" key={item.key} className={`agent-rail-button${agent?.key === item.key ? ' active' : ''}`} onClick={() => { setAgentKey(item.key); setSelected(new Set()) }}>
              <AgentBrandIcon agent={item} /><span><b>{item.name}</b><small title={agentStateTitle(item)}>{defaults?.autoEnableMode === 'default_agents' && defaults.defaultAgents.includes(item.key) ? t("Default on sync") : agentStateLabel(item)}</small></span>
              <span className="agent-count" title={t("Enabled / requested in this workspace; unmanaged skills excluded")}>{items.filter(row => row.state === 'active').length}/{items.filter(row => row.intent === 'enabled').length}</span>
              {items.some(attention) && <span className="agent-attention" aria-label={t("Needs attention")} />}
            </button>
          })}</div>)}
      </aside>
      <section className="agent-workbench" aria-label={agent?.name ?? t("Deployment matrix")} aria-busy={busy || pending}>
        <div className="agent-matrix-head">
          <div className="agent-matrix-id">
            {agent && <AgentBrandIcon agent={agent} size={32} />}
            <div>
              <h2>{agent?.name ?? t("Agents")}{agent && !agent.detected ? <span className="chip">{t("Not installed")}</span> : isDefaultAgent ? <span className="chip chip-iris">{t("Default Agent")}</span> : null}</h2>
              <small className="mono" title={t("Enabled / requested managed skills. Unmanaged skills are not included.")}>{[agent?.dir, t("{active} active / {desired} desired", { active: counts.active, desired: counts.desired }), counts.missing ? t("{missing} missing link", { missing: counts.missing }) : '', counts.conflicts ? t("{conflicts} conflict", { conflicts: counts.conflicts }) : '', counts.broken ? t("{broken} broken", { broken: counts.broken }) : '', counts.waiting ? t("{waiting} queued", { waiting: counts.waiting }) : '', counts.pendingDl ? t("{pendingDl} waiting download", { pendingDl: counts.pendingDl }) : ''].filter(Boolean).join(' · ')}</small>
            </div>
          </div>
          <div className="agent-batch">
            {counts.missing > 0 && <button type="button" className="btn btn-white btn-sm" disabled={busy || loading} onClick={() => void refreshDeployments(true).catch((e: unknown) => setError(userMessage(e)))}><Icon name="refresh-cw" size={12} /> {t("Repair")} {counts.missing}</button>}
            <button type="button" className="btn btn-white btn-sm" disabled={busy || loading || !scope.length} onClick={() => void change(scope, false)}>{t("Disable")} {scopeNoun}</button>
            <button type="button" className="btn btn-obsidian btn-sm" disabled={busy || loading || !scope.length} onClick={() => void change(scope, true)}><Icon name="check" size={12} /> {t("Enable")} {scopeNoun}</button>
          </div>
        </div>
        <div className="agent-matrix-toolbar">
          <div className="agent-toolbar-left">
            <label className="agent-select-all"><input type="checkbox" checked={allSelected} disabled={!rows.length} onChange={event => setSelected(event.target.checked ? new Set(rows.map(row => row.assetKey)) : new Set())} /><span>{t("Select")}</span></label>
            <SegmentedControl<DeploymentFilter> aria-label={t("Deployment filter")} mode="radiogroup" size="sm" value={filter} onChange={value => { setFilter(value); setSelected(new Set()) }}
              options={[{ value: 'All', label: t("All"), count: agentRows.length }, { value: 'Enabled', label: t("Enabled"), count: counts.desired }, { value: 'Attention', label: t("Attention"), count: agentRows.filter(attention).length }, { value: 'Off', label: t("Off") }]} />
          </div>
          <label className="agent-matrix-search"><Icon name="search" size={12} /><input type="search" aria-label={t("Search skills")} placeholder={t("Filter {value} skills…", { value: agent?.name ?? 'Agent' })} value={query} onChange={event => setQuery(event.target.value)} /></label>
        </div>
        <MotionPanel className="agent-matrix-body" index={['All', 'Enabled', 'Attention', 'Off'].indexOf(filter)}>
        {error && <div role="alert"><p>{error}</p><button type="button" className="btn btn-white" disabled={loading} onClick={() => setReload(value => value + 1)}>{t("Retry")}</button></div>}
        {pending && <p role="status" className="agent-empty">{t("Loading skills…")}</p>}
        <MotionList className="agent-matrix-rows" resetKey={JSON.stringify([agentKey, filter, query])}>{rows.map(row => <div className="agent-matrix-row" key={row.assetKey}>
          <input type="checkbox" aria-label={t("Select {skillId}", { skillId: row.skillId })} checked={selected.has(row.assetKey)} onChange={event => setSelected(previous => { const next = new Set(previous); if (event.target.checked) next.add(row.assetKey); else next.delete(row.assetKey); return next })} />
          <b>{row.skillId}</b>
          {['missing_link', 'disabled_residual', 'unmanaged_conflict', 'projection_broken'].includes(row.state) ? <button type="button" disabled={busy} className={`agent-state state-${row.state}`} onClick={() => {
            if (row.state === 'missing_link' || row.state === 'disabled_residual') void refreshDeployments(true).catch((e: unknown) => setError(userMessage(e)))
            if (row.state === 'unmanaged_conflict') setConflict(row)
            if (row.state === 'projection_broken') setRebuild(row.skillId)
          }}>{deploymentBadge(row)}</button> : deploymentBadge(row) && <span className={`agent-state state-${row.state}`}>{deploymentBadge(row)}</span>}
          <Switch aria-label={t("Enable {skillId} on {name}", { skillId: row.skillId, name: agent?.name })} checked={row.intent === 'enabled'} busy={busy} onChange={enabled => void change([row.skillId], enabled)} />
        </div>)}</MotionList>
        {!pending && !error && !rows.length && <div className="agent-empty">
          <p>{managedCount ? t("No matching skills") : t("No skills in this workspace")}</p>
          {managedCount ? <button type="button" className="btn btn-white" onClick={() => { setQuery(''); setFilter('All'); setSelected(new Set()) }}>{t("Reset Filters")}</button>
            : <><p>{t("Add local skills to My Skills, then enable them here.")}</p><button type="button" className="btn btn-white" onClick={browseUnmanaged}>{t("Browse Unmanaged Skills")}</button></>}
        </div>}
        </MotionPanel>
      </section>
    </div>
    <MotionPresence>{rebuild && <ProjectionRebuildModal skillId={rebuild} onClose={() => setRebuild(null)} onRebuilt={async () => { await refreshDeployments(true); setRebuild(null) }} />}</MotionPresence>
    <MotionPresence>{conflict && <FocusTrapDialog className="modal-layer" label={t("Unmanaged conflict")} onEscape={() => setConflict(null)}>
      <div className="modal-card"><div className="modal-head"><h2>{t("Unmanaged conflict")}</h2></div><div className="modal-body"><b>{conflict.slot}</b><p>{t("The existing slot is preserved. Move it from the Agent folder before retrying.")}</p></div><div className="modal-foot">
        <button type="button" className="btn btn-ghost" onClick={() => setConflict(null)}>{t("Close")}</button>
        <button type="button" className="btn btn-white" onClick={() => { void openAgentSkillConflict(conflict.agentKey, conflict.slot).catch((e: unknown) => setError(userMessage(e))) }}>{t("Inspect Folder")}</button>
        <button type="button" className="btn btn-obsidian" disabled={busy} onClick={() => { void change([conflict.skillId], true); setConflict(null) }}>{t("Retry Enable")}</button>
      </div></div>
    </FocusTrapDialog>}</MotionPresence>
  </div>
}

export default memo(AgentsPage)
