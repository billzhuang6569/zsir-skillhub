import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useCatalogOffline } from '../lib/use-catalog-offline.js'
import { CATALOG_INSTALL_OFFLINE } from '../lib/catalog-cache.js'
import { marketplaceAction } from '../lib/marketplace-state.js'
import { isServerUnanalysed } from '../lib/instance-settings.js'
import { spaceProfile } from '../lib/space-capabilities.js'
import { userMessage } from '../lib/user-message.js'
import { useState } from 'react'
import { projectionErrorCode } from '../lib/projection-errors.js'
import ProjectionRebuildModal from './ProjectionRebuildModal.js'
import IssuePopover from './IssuePopover.js'
import AgentEnablementModal from './AgentEnablementModal.js'
import type { LocalSkill } from '../store/index.js'
import { useStore } from '../store/index.js'
import { cardAgentOptions, orderedAgentEntries } from '../lib/agents.js'
import { enableSkill, disableSkill } from '../lib/tauri.js'
import { captureSessionScope, getSessionLocalSkill as getLocalSkill, requireSessionSpace, sessionScopeMatches, sessionSpaceMatches } from '../lib/session-scope.js'
import { useShallow } from 'zustand/react/shallow'
import { selectSkillCardState } from '../lib/store-selectors.js'
import type { AgentInfo } from '../lib/tauri.js'
import { Icon } from './Icon.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import { useSkillAvatarDisplay } from '../lib/skill-avatar-operations.js'
import { toast } from './Toast.js'
import { canManageSkillAsset, reconcileLocalSkillRefresh, visibleAgentKeys } from '../lib/ui-helpers.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import { disableAgentLabel, disabledToastMessage, sharedProjectionAgents } from '../lib/skill-lifecycle-ui.js'
import { EditorialLabels } from './EditorialLabels.js'
import { StoreBadges } from './store/StoreUI.js'
import { editorialLabelsBesideBadges } from '../lib/store-home.js'
import './store/StoreUI.css'
import './SkillCard.css'
import { skillListText } from '../lib/skill-title.js'
import { skillVersionDisplay } from '../lib/versioning.js'
import { issueForSkill, type EnvKeySummary } from '../lib/skill-library.js'

function messageOf(error: unknown): string {
  return userMessage(error)
}

/** SkillAvatar with the design-system hairline ring; corners follow size (store `.tsh-avatar`). */
function CategoryIcon({ skill, personal, size = 48 }: { skill: LocalSkill; personal: boolean; size?: number }) {
  useI18n()
  const { avatarUrl, previewUrl, instanceMedia } = useSkillAvatarDisplay(skill, personal)
  const radius = size >= 72 ? 'lg' : size > 36 ? 'md' : 'sm'
  return <SkillAvatarIcon className={`skill-cat-icon tsh-avatar tsh-avatar-${radius}`} avatarUrl={personal ? avatarUrl : skill.avatarUrl}
    previewUrl={previewUrl} instanceMedia={instanceMedia} size={size} />
}

/** Store badges (精选 / 原创 / 热门 / 新上架) with icon and word, in the server's normalised order. */
function MarketplaceBadges({ badges = [] }: { badges?: LocalSkill['marketplaceBadges'] }) {
  useI18n()
  return <StoreBadges badges={badges} />
}

type Props = {
  skill: LocalSkill
  dimmed?: boolean
  /** Resolved key readiness (needs_value / needs_choice counts) from the native policy. */
  envKeys?: EnvKeySummary
  envPolicyFailed?: boolean
  context?: 'library' | 'marketplace'
  publisherName?: string
  onOpen?: () => void
  onInstall?: (agentKey?: string) => void
  onShare?: () => void
}

export default function SkillCard({
  skill,
  dimmed,
  envKeys,
  envPolicyFailed = false,
  context = 'library',
  publisherName,
  onOpen,
  onInstall,
  onShare,
}: Props) {
  useI18n()
  // Field selector + shallow compare: an unrelated store update (search text,
  // another Skill's env readiness, a toast) does not re-render every card.
  const { openSkillSheet, teams, setSkills, replaceSkill, activeTeamId, currentUser, promptForAuth, skillTitlePreference } = useStore(useShallow(selectSkillCardState))
  // Detection is refreshed once by App on launch and window focus; every card
  // reads that shared result instead of issuing its own native call.
  const installedAgents = useStore((state) => state.agentCapabilities)
  const hiddenCardAgents = useStore((state) => state.hiddenCardAgents)
  const unanalysed = useStore(state => isServerUnanalysed(spaceProfile(state.activeSpace), skill.serverAnalysisStatus))
  const [busyAgent, setBusyAgent] = useState<string | null>(null)
  const [rebuildOpen, setRebuildOpen] = useState(false)
  const [confirmAgent, setConfirmAgent] = useState<string | null>(null)
  const offlineAt = useCatalogOffline()
  const isMarketplace = context === 'marketplace'
  const title = skillListText(skill, skillTitlePreference)
  const versionDisplay = skillVersionDisplay(skill)
  const marketAction = marketplaceAction(skill)
  const managedSkillId = skill.marketplaceLocalId ?? skill.id
  const visibleAgents = new Set(visibleAgentKeys(installedAgents, skill.agents))
  const visibleAgentEntries = orderedAgentEntries(skill.agents)
    .filter(([key]) => visibleAgents.has(key))
  const issueSkill = { ...skill, agents: Object.fromEntries(visibleAgentEntries) }
  const cardAgents = cardAgentOptions(installedAgents, skill.agents, hiddenCardAgents)
  // Personal `configured` state cannot account for a selected team value.
  // Only the resolved runtime policy is allowed to raise this issue badge.
  const issue = issueForSkill(issueSkill, envKeys, envPolicyFailed, Boolean(currentUser), versionDisplay.problem)
  const hasIssues = Boolean(issue)
  const sharedTeamIds = Object.keys(skill.sharedTo ?? {})
  const isTeamDistributed = Boolean(skill.teamSharedFrom) || sharedTeamIds.length > 0
  const activeTeamName = activeTeamId
    && (skill.teamSharedFrom === activeTeamId || sharedTeamIds.includes(activeTeamId))
    ? teams.find((team) => team.id === activeTeamId)?.name
    : undefined
  const teamName = activeTeamName
    ?? teams.find((team) => team.id === skill.teamSharedFrom)?.name
    ?? teams.find((team) => sharedTeamIds.includes(team.id))?.name
    ?? (skill.teamSharedFrom || sharedTeamIds.length > 0 ? t("Team Skill") : t("Personal Skill"))
  const factName = isMarketplace
    ? skill.authorName ?? publisherName ?? t("Skill author")
    : teamName
  const openDetails = (): void => {
    if (onOpen) onOpen()
    else openSkillSheet(skill.id)
  }
  const openAgentInstall = (agentKey: string): void => {
    if (onInstall) onInstall(agentKey)
    else openSkillSheet(skill.id, 'profile', `install:${agentKey}`)
  }

  const toggleAgent = async (agent: AgentInfo): Promise<void> => {
    const scope = captureSessionScope()
    if (busyAgent) return
    const status = skill.agents[agent.key]
    if (!skill.localPath) {
      openAgentInstall(agent.key)
      return
    }
    setBusyAgent(agent.key)
    try {
      await (status === 'on' ? disableSkill(managedSkillId, agent.key, scope) : enableSkill(managedSkillId, agent.key, scope))
      // Only the affected Skill is read back; the library watch reconciles the
      // whole list in the background without blocking this feedback.
      const refreshed = await getLocalSkill(managedSkillId, scope)
      await requireSessionSpace(scope)
      if (!sessionScopeMatches(scope)) return
      if (!refreshed) throw new Error(t("Local Skill not found after disabling. Please refresh the list"))
      if (isMarketplace) {
        replaceSkill(skill.id, {
          ...skill,
          ...reconcileLocalSkillRefresh(skill, refreshed),
          id: skill.id,
          marketplaceLocalId: managedSkillId,
        })
      } else {
        setSkills(useStore.getState().skills.map((item) => item.id === managedSkillId
          ? reconcileLocalSkillRefresh(item, refreshed)
          : item))
      }
      toast(status === 'on' ? disabledToastMessage(agent.name, sharedProjectionAgents(agent.key, installedAgents)) : t("{name} · On", { name: agent.name }), 'default', status === 'on' ? async () => { await requireSessionSpace(scope); await enableSkill(managedSkillId, agent.key, scope); const restored = await getLocalSkill(managedSkillId, scope); if (restored) setSkills(useStore.getState().skills.map((item) => item.id === managedSkillId ? reconcileLocalSkillRefresh(item, restored) : item)) } : undefined)
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope)) return
      const code = projectionErrorCode(error)
      if (code === 'UNMANAGED_CONFLICT') setConfirmAgent(agent.key)
      else if (code === 'NEEDS_CONSENT') openSkillSheet(skill.id, 'environment', 'env')
      else if (code === 'PROJECTION_BROKEN' || code === 'PROJECTION_THREE_WAY_CONFLICT') setRebuildOpen(true)
      else toast(t("Could not update {name}: {value2}", { name: agent.name, value2: messageOf(error) }), 'error')
    } finally {
      if (await sessionSpaceMatches(scope)) setBusyAgent(null)
    }
  }

  const share = (): void => {
    if (!currentUser) {
      promptForAuth({
        reason: t("Sign in to share this Skill with your team"),
        intent: { kind: 'share-skill', skillId: skill.id },
      })
      return
    }
    openSkillSheet(skill.id, 'profile', 'share')
  }

  return <>
    <MotionPresence>{confirmAgent && <AgentEnablementModal skillId={managedSkillId} agent={confirmAgent} onClose={() => setConfirmAgent(null)} onEnabled={async () => { const refreshed = await getLocalSkill(managedSkillId); if (refreshed) setSkills(useStore.getState().skills.map(item => item.id === managedSkillId ? refreshed : item)) }} />}</MotionPresence>
    <MotionPresence>{rebuildOpen && <ProjectionRebuildModal skillId={managedSkillId} onClose={() => setRebuildOpen(false)} onRebuilt={async () => { const refreshed = await getLocalSkill(managedSkillId); if (refreshed) setSkills(useStore.getState().skills.map(item => item.id === managedSkillId ? refreshed : item)) }} />}</MotionPresence>
    <article
      className={`skill-card skill-card-rich${isMarketplace ? ' marketplace' : ''}${skill.hasWorkingCopy ? ' wc' : ''}${dimmed ? ' dimmed' : ''}${skill.isOrphan ? ' orphan' : ''}`}
      title={title.primary}
    >
      <button
        className="card-open-control"
        aria-label={t("View {primary} details", { primary: title.primary })}
        disabled={dimmed}
        onClick={openDetails}
        type="button"
      />
      <div className={`card-top${hasIssues ? ' has-issue' : ''}`}>
        <div className="card-identity">
          <CategoryIcon skill={skill} personal={!isMarketplace} />
          <div className="card-head">
            <div className="card-eyebrow">{skill.category ?? t("Other")}</div>
            <div className="card-title-row"><h3 className={`card-title${skillTitlePreference === 'skill-name' ? ' skill-primary-name' : ''}`}>{title.primary}</h3>{skill.isSystem && <span className="card-system">{t("System")}</span>}{isMarketplace && <MarketplaceBadges badges={skill.marketplaceBadges} />}<span className="card-version mono">{versionDisplay.label}</span>{skill.versionStatus === 'pending' && <span className="card-version">{t("Pending review")}</span>}{skill.hasWorkingCopy && <span className="card-version">{t("Modified")}</span>}</div>
            {title.secondary && <span className={`card-slug${skillTitlePreference === 'ai-title' ? ' mono' : ''}`}>{title.secondary}</span>}
            {versionDisplay.problem && <span className="card-problem" title={versionDisplay.problem} role="status">{versionDisplay.problem}</span>}
          </div>
        </div>
        <div className={`card-side${hasIssues ? ' has-issue' : ''}`}>
          <div className="card-icon-actions">
            {isMarketplace && onShare && <button type="button" aria-label={t("Share {displayName}", { displayName: skill.displayName })} title={t("Copy share link")} disabled={dimmed} onClick={onShare}><Icon name="share" size={14} /></button>}
            {!isMarketplace && skill.localPath && canManageSkillAsset(skill) && <button type="button" aria-label={t("Move {displayName} to Trash", { displayName: skill.displayName })} title={t("Move to Trash")} onClick={(event) => { event.stopPropagation(); openSkillSheet(skill.id, 'profile', 'delete') }}><Icon name="trash" size={14} /></button>}
            {!isMarketplace && canManageSkillAsset(skill) && <button type="button" aria-label={t("Share {displayName}", { displayName: skill.displayName })} title={t("Share")} onClick={(event) => { event.stopPropagation(); share() }}><Icon name="share" size={14} /></button>}
          </div>
          {issue && (
            <div className="card-issue-stack" aria-label={t("Skill issues")}>
              <IssuePopover skill={issueSkill} issue={issue} className={`card-issue ${issue.tone}`}><Icon name={issue.icon} size={13} />{issue.label}</IssuePopover>
            </div>
          )}
        </div>
      </div>



      {unanalysed && <span className="inline-status checking">{t("Not analyzed")}</span>}
      {skill.description && <p className="card-desc">{skill.description}</p>}
      {skill.labels.length > 0 && <div className="card-labels compact">{skill.labels.slice(0, 3).map((label) => <i key={label}>{label}</i>)}</div>}
      {isMarketplace && <EditorialLabels labels={editorialLabelsBesideBadges(skill.marketplaceEditorialLabels, skill.marketplaceBadges)}/>}

      <div className="card-agent-line" aria-label={t("Agent installation status")}>
        {cardAgents.length > 0
          ? <div className="card-agent-buttons" data-tour="install">{cardAgents.map((agent) => {
              const status = skill.agents[agent.key] ?? null
              const state = status === 'on' ? 'installed' : status === 'broken' ? 'broken' : 'available'
              const label = skill.isSystem
                ? t("{name} is maintained by SkillHub", { name: agent.name })
                : state === 'installed'
                ? disableAgentLabel(agent.name, sharedProjectionAgents(agent.key, installedAgents))
                : state === 'broken'
                  ? t("{name} has an installation issue. Click to fix", { name: agent.name })
                  : t("Install in {name}", { name: agent.name })
              return <button
                type="button"
                key={agent.key}
                className={`card-agent-button ${state}`}
                aria-label={label}
                title={offlineAt && isMarketplace && !skill.localPath ? CATALOG_INSTALL_OFFLINE : label}
                disabled={busyAgent !== null || skill.isSystem || Boolean(offlineAt && isMarketplace && !skill.localPath)}
                onClick={(event) => { event.stopPropagation(); void toggleAgent(agent) }}
              >
                <AgentBrandIcon agent={agent} size={28} />
                <span className="card-agent-state"><Icon name={state === 'broken' ? 'warn' : state === 'installed' ? 'check' : 'plus'} size={8} /></span>
                {busyAgent === agent.key && <span className="card-agent-busy spin-icon" aria-hidden="true" />}
              </button>
            })}</div>
          : <span className="card-agent-empty"><Icon name="clock" size={13} />{t("No AI tools detected")}</span>}
        {isMarketplace && onInstall && <button type="button" className={`btn btn-ghost btn-sm card-marketplace-actions${marketAction.update ? ' marketplace-update' : ''}`} title={offlineAt ? CATALOG_INSTALL_OFFLINE : undefined} disabled={Boolean(offlineAt) || dimmed || (marketAction.joined && !marketAction.update)} onClick={() => onInstall()}><Icon name={marketAction.update ? 'import' : marketAction.joined ? 'check' : 'plus'} size={12} />{marketAction.label}</button>}
      </div>

      <div className="card-facts">
        {isMarketplace
          ? <span title={t("Author")}><Icon name="user" size={13} />{factName}</span>
          : <span title={isTeamDistributed ? t("Team") : t("Owner")}><Icon name={isTeamDistributed ? 'team' : 'user'} size={13} />{factName}</span>}
        {isMarketplace
          ? <><span className="card-downloads" title={t("Installs")}><Icon name="import" size={13} />{skill.installCount.toLocaleString()}</span><span className="card-downloads" title={t("Active users")}><Icon name="user" size={13} />{(skill.marketplaceUserCount ?? 0).toLocaleString()}</span></>
          : isTeamDistributed && <span className="card-downloads" title={t("Team package downloads")}><Icon name="import" size={13} />{skill.installCount.toLocaleString()}</span>}
      </div>
    </article>
  </>
}

export { CategoryIcon, MarketplaceBadges }
