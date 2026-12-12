import { t, useI18n } from '../lib/i18n.js'
import { useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { UNCONFIRMED_SKILL_ROOT_HINT, agentAcceptsSkillWrites } from '../lib/agents.js'
import { preflightUnmanageSkill, unmanageSkill, type AgentInfo, type UnmanagePlan } from '../lib/tauri.js'
import { syncedToAccount } from '../lib/library-sync.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import './SkillControls.css'

/**
 * "取消 SkillHub 托管": the selected Agents get their own copy in place of the
 * SkillHub link. A Skill in the signed-in account's library stays managed
 * and keeps syncing (#91); any other Skill leaves SkillHub on this computer.
 */
export default function UnmanageSkillDialog({ skill, agents, onClose, onDone }: {
  skill: LocalSkill; agents: AgentInfo[]; onClose: () => void; onDone: (keptInSkillHub: boolean) => void
}) {
  useI18n()
  const currentUserId = useStore((state) => state.currentUser?.id)
  const synced = syncedToAccount(skill, currentUserId)
  const [selected, setSelected] = useState<string[]>(agents.filter((a) => skill.agents[a.key] === 'on' && a.detected && agentAcceptsSkillWrites(a)).map((a) => a.key))
  const [plan, setPlan] = useState<UnmanagePlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (): Promise<void> => {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const id = skill.marketplaceLocalId ?? skill.id
      if (!plan) setPlan(await preflightUnmanageSkill(id, selected))
      else { await unmanageSkill(id, selected, plan.planDigest); onDone(synced); window.dispatchEvent(new Event('skillhub-local-changed')) }
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason)); setPlan(null)
    } finally { setBusy(false) }
  }
  return <FocusTrapDialog className="modal-layer above-sheet" label={t("Stop managing with SkillHub")} onEscape={onClose} escapeDisabled={busy}>
    <div className="modal-card skill-dialog compact">
      <div className="modal-head"><h2>{t("Stop managing “")}{skill.displayName}{t("” with SkillHub")}</h2></div>
      <p className="modal-copy">{synced
        ? t("Give the selected Agents independent copies to manage. The original stays in your account and syncs across devices without creating a new account entry. The copies will no longer receive SkillHub updates.")
        : t("Give independent files back to the selected Agents. SkillHub will no longer manage them on this computer. This Skill is not in the current account; other devices are unaffected.")}</p>
      {!plan ? <div className="agent-picker">{agents.filter((agent) => agent.detected).map((agent) => <label key={agent.key} title={agentAcceptsSkillWrites(agent) ? undefined : UNCONFIRMED_SKILL_ROOT_HINT}>
        <input type="checkbox" checked={selected.includes(agent.key)} disabled={busy || !agentAcceptsSkillWrites(agent)} onChange={(event) => setSelected((keys) => event.target.checked ? [...keys, agent.key] : keys.filter((key) => key !== agent.key))} />
        <span><b>{agent.name}</b><small>{agentAcceptsSkillWrites(agent) ? agent.dir : t("Skill directory unconfirmed · {dir}", { dir: agent.dir })}</small></span>
      </label>)}</div> : <div className="selection-box"><b>{t("Files will remain in")}</b><span>{plan.destinations.map((path) => <div key={path}>{path}</div>)}</span><b>{t("Agents that can discover this Skill")}</b><span>{plan.affectedAgents.join(', ')} {t("(Agents sharing a directory will all see it)")}</span></div>}
      <p className="modal-copy">{synced
        ? t("Unselected Agents will keep using the original through SkillHub. Existing independent files with the same name will not be overwritten. Keys are not included; reconfigure SkillHub-dependent features in each Agent.")
        : t("Unselected managed installations will be removed. History and original settings remain in the local trash. Keys are not included; reconfigure SkillHub-dependent features in each Agent.")}</p>
      {error && <div className="banner banner-error" role="alert">{error}</div>}
      <div className="modal-actions"><button className="btn btn-ghost" disabled={busy} onClick={onClose}>{t("Cancel")}</button>{plan && <button className="btn btn-ghost" disabled={busy} onClick={() => setPlan(null)}>{t("Back to selection")}</button>}<button className="btn btn-primary" disabled={busy || selected.length === 0} onClick={() => void submit()}>{busy ? t("Processing…") : plan ? (synced ? t("Give to selected Agents") : t("Return files and stop managing")) : t("Review files")}</button></div>
    </div>
  </FocusTrapDialog>
}
