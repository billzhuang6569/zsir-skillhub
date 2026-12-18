import MotionPresence from './MotionPresence.js'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t, useI18n } from '../lib/i18n.js'
import { useStore, type LocalSkill } from '../store/index.js'
import { agentDisplayName, orderedAgentEntries } from '../lib/agents.js'
import { issueTooltipParts, type SkillRowIssue } from '../lib/skill-library.js'
import { openSkillDir } from '../lib/tauri.js'
import { getSessionLocalSkill as getLocalSkill } from '../lib/session-scope.js'
import { userMessage } from '../lib/user-message.js'
import AnchoredPopover from './AnchoredPopover.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import { Icon } from './Icon.js'
import ProjectionRebuildModal from './ProjectionRebuildModal.js'
import { toast } from './Toast.js'
import './IssuePopover.css'

export type IssueAction = 'keys' | 'versions' | 'relink' | 'repair' | 'folder' | 'install' | 'profile'

export function issueAction(issue: SkillRowIssue, skill: Pick<LocalSkill, 'localPath'>): IssueAction {
  switch (issue.kind) {
    case 'keys': case 'key-check': return 'keys'
    case 'projection': return 'repair'
    case 'version': case 'modified': return 'versions'
    case 'relink': return 'relink'
    case 'details': return skill.localPath ? 'folder' : 'install'
    case 'run': return issue.target === 'env' ? 'keys' : 'profile'
  }
}

export function issueExplanation(issue: SkillRowIssue): string {
  switch (issue.kind) {
    case 'keys': return t("Required keys need a value or a selection. Open this Skill’s keys to resolve them.")
    case 'key-check': return t("SkillHub could not check this Skill’s keys. Open its keys to check again and review what is needed.")
    case 'projection': return t("An Agent installation is broken. Back up its current files and rebuild it from the saved Skill.")
    case 'version': return issueTooltipParts(issue).body ?? t("Review this Skill’s version history to resolve the version notice.")
    case 'modified': return t("This Skill has unpublished local edits. Review its version history before publishing.")
    case 'relink': return t("This Skill is no longer linked to your account. Review and confirm re-sync to restore the link.")
    case 'details': return t("SkillHub could not read this Skill’s details. Check its local folder, or install it again if no local copy exists.")
    case 'run': return issueTooltipParts(issue).body ?? t("The last run did not complete. Open the Skill to review the failure.")
  }
}

export function dispatchIssueAction(action: IssueAction, handlers: Record<IssueAction, () => void>): void {
  handlers[action]()
}

export function IssuePopoverContent({ skill, issue, onDetails, onFix }: { skill: LocalSkill; issue: SkillRowIssue; onDetails: () => void; onFix: () => void }) {
  useI18n()
  const action = issueAction(issue, skill)
  const labels: Record<IssueAction, string> = { keys: t("Configure keys"), versions: t("Review versions"), relink: t("Relink"), repair: t("Repair installation"), folder: t("Open Folder"), install: t("Install"), profile: t("Inspect Skill") }
  const agents = orderedAgentEntries(skill.agents).filter(([, state]) => issue.kind !== 'projection' || state === 'broken')
  const keys = issue.target === 'env' ? skill.envDeps.filter(dep => dep.required).map(dep => dep.key) : []
  return <>
    <div className="issue-pop-head"><span className="badge"><Icon name="warn" size={14} /></span><b>{issue.label}</b></div>
    <div className="issue-pop-body">
      <p>{issueExplanation(issue)}</p>
      <div className="issue-pop-meta">
        {agents.map(([key]) => <span key={key}><AgentBrandIcon agent={{ key, name: agentDisplayName(key) }} size={13} />{agentDisplayName(key)}</span>)}
        {keys.length > 0 && <span><Icon name="key-round" size={12} /><code className="mono">{keys.join(', ')}</code></span>}
        <span><Icon name="folder" size={12} /><code className="mono">{skill.localPath || skill.name}</code></span>
      </div>
    </div>
    <div className="issue-pop-foot"><button type="button" className="btn btn-white btn-sm" onClick={onDetails}>{t("View details")}</button><button type="button" className="btn btn-obsidian btn-sm" onClick={onFix}>{labels[action]}</button></div>
  </>
}

export default function IssuePopover({ skill, issue, className, children }: { skill: LocalSkill; issue: SkillRowIssue; className: string; children?: ReactNode }) {
  useI18n()
  const anchor = useRef<HTMLSpanElement>(null)
  const [open, setOpen] = useState(false)
  const [rebuild, setRebuild] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => { if (open) panel.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [open])
  const close = (): void => { setOpen(false) }
  const inspect = (): void => { close(); useStore.getState().openSkillSheet(skill.id, 'profile') }
  const fix = (): void => {
    close()
    const show = useStore.getState().openSkillSheet
    dispatchIssueAction(issueAction(issue, skill), {
      keys: () => show(skill.id, 'environment', 'env'),
      versions: () => show(skill.id, 'versions'),
      relink: () => show(skill.id, 'profile', 'sync'),
      repair: () => setRebuild(true),
      folder: () => { void openSkillDir(skill.marketplaceLocalId ?? skill.id).catch((error: unknown) => toast(userMessage(error), 'error')) },
      install: () => show(skill.id, 'profile', 'install'),
      profile: inspect,
    })
  }
  return <>
    <span ref={anchor} className={className} role="button" tabIndex={0} aria-label={issue.label} aria-haspopup="dialog" aria-expanded={open} onClick={event => { event.stopPropagation(); setOpen(value => !value) }} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); setOpen(value => !value) } }}>
      {children ?? <Icon name={issue.icon} size={13} />}
    </span>
    <MotionPresence>{open && <AnchoredPopover anchor={anchor} className={`issue-popover tone-${issue.tone}`} onClose={close}><div ref={panel} role="dialog" aria-modal="false" aria-label={issue.label} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) close() }}><IssuePopoverContent skill={skill} issue={issue} onDetails={inspect} onFix={fix} /></div></AnchoredPopover>}</MotionPresence>
    <MotionPresence>{rebuild && <ProjectionRebuildModal skillId={skill.marketplaceLocalId ?? skill.id} onClose={() => setRebuild(false)} onRebuilt={async () => { const refreshed = await getLocalSkill(skill.marketplaceLocalId ?? skill.id); if (refreshed) useStore.getState().replaceSkill(skill.id, refreshed) }} />}</MotionPresence>
  </>
}
