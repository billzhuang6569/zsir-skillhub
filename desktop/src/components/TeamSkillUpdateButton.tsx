import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { apiDownloadSkillPackage, apiGetTeamSkills, sameSpace } from '../lib/api.js'
import { importSkillPackage, getLocalSkills, getSkillPackageDiff, type SkillDiffLine } from '../lib/tauri.js'
import { teamSkillHasUpdate } from '../lib/skill-library.js'
import { teamKeyChanges } from '../lib/team-update-state.js'
import { bareVersion } from '../lib/skill-update-visual.js'
import { reconcileLocalSkillRefresh } from '../lib/ui-helpers.js'
import { Icon } from './Icon.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { toast } from './Toast.js'

const updating = new Set<string>()
export default function TeamSkillUpdateButton({ skill, compact = false, full = false }: { skill: LocalSkill; compact?: boolean; full?: boolean }) {
  useI18n()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [choice, setChoice] = useState<'preserve' | 'overwrite'>('preserve')
  const [error, setError] = useState('')
  const [diff, setDiff] = useState<SkillDiffLine[] | null>(null)
  const preview = async (): Promise<void> => {
    const space = useStore.getState().activeSpace
    if (!space || !skill.serverId) return
    try {
      const pack = await apiDownloadSkillPackage(skill.serverId, space, skill.teamSharedFrom)
      const [, lines] = await getSkillPackageDiff(skill.id, pack.base64, pack.sha256)
      setDiff(lines.map(line => ({ ...line, kind: line.kind === 'add' ? 'del' : line.kind === 'del' ? 'add' : 'ctx' })))
    } catch (reason) { setError(String(reason)) }
  }
  const update = async (): Promise<void> => {
    const { activeSpace, currentUser } = useStore.getState()
    if (!skill.serverId || !skill.serverOwnerId || !skill.teamSharedFrom) {
      setError(t("This Skill is missing its team source. Get it again."))
      return
    }
    if (!activeSpace || !currentUser || updating.has(skill.id)) return
    updating.add(skill.id)
    setBusy(true)
    setError('')
    try {
      const pack = await apiDownloadSkillPackage(skill.serverId, activeSpace, skill.teamSharedFrom)
      const currentTeam = (await apiGetTeamSkills(skill.teamSharedFrom, activeSpace)).find(item => item.id === skill.serverId)
      if (!currentTeam) throw new Error(t("Team sharing stopped · Local copy retained"))
      if (currentTeam.currentVersion !== pack.version || currentTeam.teamVersionId && pack.versionId && currentTeam.teamVersionId !== pack.versionId) throw new Error(t("The team version changed. Refresh and review again."))
      if (!sameSpace(activeSpace, useStore.getState().activeSpace) || currentUser.id !== useStore.getState().currentUser?.id) throw new Error(t("Account changed. Reopen the Skill."))
      if (skill.teamVersionId && pack.versionId && skill.teamVersionId !== pack.versionId || pack.version !== skill.latestVersion) throw new Error(t("The team version changed. Refresh and review again."))
      const imported = await importSkillPackage({
        skillId: skill.id, name: skill.name, serverId: skill.serverId, serverOwnerId: skill.serverOwnerId,
        packageBase64: pack.base64, expectedSha256: pack.sha256, version: pack.version, sourceVersionId: pack.versionId,
        displayName: skill.displayName, description: skill.description, sourceUrl: skill.sourceUrl, category: skill.category,
        labels: skill.labels, teamId: skill.teamSharedFrom, teamIds: [skill.teamSharedFrom], isOwn: false,
        acquisitionSource: 'team', acquiredByUserId: currentUser.id, replaceExistingMarketplace: true,
        teamModifications: choice, installCount: skill.installCount, triggerScenarios: skill.fitScenarios ?? [],
        compatibleAgents: skill.compatibleAgents, envDependencies: (skill.teamEnvDeps ?? skill.envDeps).map(dep => ({ ...dep, sharedTeams: dep.sharedTeams ?? [] })),
      }, activeSpace)
      if (!sameSpace(activeSpace, useStore.getState().activeSpace)) return
      const local = await getLocalSkills(activeSpace)
      if (!sameSpace(activeSpace, useStore.getState().activeSpace) || currentUser.id !== useStore.getState().currentUser?.id) return
      const state = useStore.getState()
      const known = new Map(state.skills.map(item => [item.id, item]))
      state.setSkills([...local.map(item => item.id === skill.id ? { ...skill, ...imported, latestVersion: pack.version, teamUpdateStatus: 'up_to_date' }
        : known.has(item.id) ? reconcileLocalSkillRefresh(known.get(item.id)!, item) : item), ...state.skills.filter(item => !item.localPath)])
      const updated = useStore.getState().skills.find(item => item.id === skill.id)
      if (updated) state.replaceSkill(skill.id, updated)
      window.dispatchEvent(new Event('skillhub:refresh-team-shares'))
      toast(t("Updated. Installed Agents have been refreshed."))
      setOpen(false)
    } catch (reason: unknown) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { updating.delete(skill.id); setBusy(false) }
  }
  if (skill.acquisitionSource !== 'team' || !teamSkillHasUpdate(skill)) return null
  const keys = teamKeyChanges(skill.envDeps, skill.teamEnvDeps ?? skill.envDeps)
  return <span onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
    <button type="button" className={`btn btn-iris ${compact ? 'tp-mini-btn' : 'btn-sm'}${full ? ' full' : ''}`} aria-label={t("Update to the latest team version")} title={t("Update to the latest team version")} disabled={busy}
      onClick={() => setOpen(true)}><Icon name="arrow-up" size={12} />{compact ? bareVersion(skill.latestVersion) : t("Update")}</button>
    <MotionPresence>{open && <FocusTrapDialog className="modal-layer above-sheet" label={t("Update to {latestVersion}", { latestVersion: skill.latestVersion })} onEscape={() => setOpen(false)} escapeDisabled={busy}>
      <div className="modal-card skill-dialog compact"><h2>{t("Update to")} {skill.latestVersion}</h2>
        <p>{skill.acquisitionVersion ?? skill.version} → {skill.latestVersion}</p>
        <p>{skill.authorName ?? skill.sharedBy?.displayName ?? t("Author")} · {skill.teamChangelog || t("No release notes")}</p>
        <button className="btn btn-ghost" disabled={busy} onClick={() => void preview()}>{t("View changes")}</button>
        {diff && <pre>{diff.map(line => `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}${line.content}`).join('\n')}</pre>}
        <p>{t("Required after update:")} {(skill.teamEnvDeps ?? []).map(dep => dep.key).join(', ') || t("Requirements not yet confirmed")}</p>
        {keys.added.length > 0 && <p>{t("Added:")} {keys.added.join(', ')}</p>}
        {keys.removed.length > 0 && <p>{t("No longer needed:")} {keys.removed.join(', ')}</p>}
        {keys.changed.length > 0 && <p>{t("Changed:")} {keys.changed.join(', ')}</p>}
        {(skill.teamEnvDeps ?? []).filter(dep => keys.added.includes(dep.key) || keys.changed.includes(dep.key)).map(dep => <p key={dep.key}>{dep.key} · {dep.required ? t("Required") : t("Optional")}{dep.description ? ` · ${dep.description}` : ''}{dep.obtain ? ` · ${dep.obtain}` : ''}</p>)}
        {skill.sourceLocalModified && <fieldset><legend>{t("You have modified this Skill")}</legend>
          <label><input type="radio" checked={choice === 'preserve'} onChange={() => setChoice('preserve')} disabled={busy} />{t("Keep my changes and update")}</label>
          <p>{t("Your changes will be saved as a separate local copy. The original Skill will be updated and continue to receive team updates.")}</p>
          <label><input type="radio" checked={choice === 'overwrite'} onChange={() => setChoice('overwrite')} disabled={busy} />{t("Overwrite")}</label><p>{t("A snapshot will be saved before updating, so you can restore it from history.")}</p>
        </fieldset>}
        <p>{t("Installed Agents will refresh automatically.")}</p>{error && <p role="alert" className="banner banner-error">{error}</p>}
        <div className="modal-actions"><button className="btn btn-ghost" disabled={busy} onClick={() => setOpen(false)}>{t("Cancel")}</button><button className="btn btn-iris" disabled={busy} onClick={() => void update()}>{busy ? t("Updating…") : t("Update")}</button></div>
      </div></FocusTrapDialog>}</MotionPresence>
  </span>
}
