import MotionPresence, { MotionSurface } from './MotionPresence.js'
import MotionList from './MotionList.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { useSkillAvatarDisplay } from '../lib/skill-avatar-operations.js'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { orderedAgentEntries, agentDisplayName } from '../lib/agents.js'
import { nextRovingIndex } from '../lib/ui-helpers.js'
import { sourceModificationLabel } from '../lib/skill-library.js'
import { useStore, type LocalSkill, type SkillDetailTab } from '../store/index.js'
import { useShallow } from 'zustand/react/shallow'
import { selectSkillLibraryListState } from '../lib/store-selectors.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import { Icon } from './Icon.js'
import { useMediaUrl } from '../lib/media.js'
import { skillListText } from '../lib/skill-title.js'
import { skillVersionDisplay } from '../lib/versioning.js'
import { skillUpdateVersions } from '../lib/skill-update-visual.js'
import VersionChip from './VersionChip.js'
import { envKeyIssue, isRowIssueIcon, isTeamSharedSkill, issueForSkill, skillIssueTagClass, teamSkillHasUpdate, type EnvKeySummary } from '../lib/skill-library.js'
import IssuePopover from './IssuePopover.js'
import { openSkillDir, currentMediaSpace, type LastRunRecord } from '../lib/tauri.js'
import { apiGetTeamSkillLink, sameSpace } from '../lib/api.js'
import { acquireTeamSkill, refreshTeamSkillKeys } from '../lib/team-skill-acquisition.js'
import { teamSkillAppLink } from '../lib/team-skill-link.js'
import { teamSkillMenuState } from '../lib/team-skill-menu.js'
import { requestLibrarySync } from '../lib/library-sync.js'
import UnshareSkillDialog from './UnshareSkillDialog.js'
import TeamSkillUpdateButton from './TeamSkillUpdateButton.js'
import { userMessage } from '../lib/user-message.js'
import { toast } from './Toast.js'
import { enableSkill, disableSkill } from '../lib/tauri.js'
import { captureSessionScope, getSessionLocalSkill as getLocalSkill, requireSessionSpace, sessionSpaceMatches, type SessionScope } from '../lib/session-scope.js'
import { projectionErrorCode } from '../lib/projection-errors.js'
import ProjectionRebuildModal from './ProjectionRebuildModal.js'
import AgentEnablementModal from './AgentEnablementModal.js'
import AgentDeploymentDialog from './AgentDeploymentDialog.js'
import AgentSwitchPanel from './AgentSwitchPanel.js'
import BatchQuickAgents from './BatchQuickAgents.js'
import { libraryTransferFraction } from '../lib/library-sync.js'
import { cloudSelectionId, emptyCloudSelection, focusCloudRow, retainCloudSelection, selectCloudRow } from '../lib/cloud-selection.js'
import { isInQuickAccess, skillOrganizerKey, tagsForSkill } from '../lib/skill-organizer.js'
import { toggleSkillQuickAccess } from './SkillTagPopover.js'
import SkillTagPopover from './SkillTagPopover.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { taxonomyLabel } from '../lib/taxonomy.js'
import './SkillLibraryList.css'

type Props = {
  skills: LocalSkill[]
  envKeysBySkill?: Record<string, EnvKeySummary>
  envPolicyErrorBySkill?: Record<string, true>
  context?: 'personal' | 'team'
  selectionResetKey?: string
  motionResetKey?: string
  batchBarTarget?: HTMLDivElement | null
  onSelectionChange?: (count: number) => void
  onBatch?: (skills: LocalSkill[], action: 'share' | 'delete') => void
}

function monogramFor(skill: LocalSkill): string {
  const clean = (skill.name || skill.displayName || 'SK').replace(/[^a-zA-Z0-9]/g, '')
  return (clean.slice(0, 2) || 'SK').toUpperCase()
}

function SkillRowAvatar({ skill, shared, downloading, personal }: { skill: LocalSkill; shared: boolean; downloading: boolean; personal: boolean }) {
  useI18n()
  const { avatarUrl, previewUrl, instanceMedia } = useSkillAvatarDisplay(skill, personal)
  const mediaUrl = useMediaUrl(avatarUrl, previewUrl, instanceMedia)
  const [failed, setFailed] = useState(false)
  useEffect(() => { setFailed(false) }, [mediaUrl])
  return (
    <span className={`skill-av${shared ? ' shared' : ''}`} title={shared ? t("Shared with team") : undefined}>
      {downloading && !previewUrl && !mediaUrl
        ? <Icon name="cloud" size={15} />
        : mediaUrl && !failed
          ? <img src={mediaUrl} alt="" onError={() => setFailed(true)} />
          : monogramFor(skill)}
      {skillUpdateVersions(skill) && <span className="avatar-update-dot" aria-hidden="true" />}
    </span>
  )
}

const NO_TAGS: readonly string[] = []

type RowHandlers = {
  onClick: (event: ReactMouseEvent<HTMLDivElement>, skill: LocalSkill, deleteState: string) => void
  onContextMenu: (skill: LocalSkill, x: number, y: number) => void
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>, index: number) => void
  registerRef: (skillId: string, element: HTMLDivElement | null) => void
}

type RowProps = {
  skill: LocalSkill
  index: number
  context: 'personal' | 'team'
  titlePreference: Parameters<typeof skillListText>[1]
  selected: boolean
  tabbable: boolean
  deleteState: string
  teamShared: boolean
  envSummary: EnvKeySummary | undefined
  policyError: boolean
  signedIn: boolean
  lastRun: LastRunRecord | null | undefined
  tags: readonly string[]
  pinned: boolean
  organizerReady: boolean
  copied: boolean
  agentBusy: boolean
  supportedAgentKeys: ReadonlySet<string>
  handlers: RowHandlers
}

/**
 * One list row. Memoized so a selection change, a copied-slug flash or an
 * unrelated store update re-renders only the rows whose own props changed,
 * instead of every row of a 200+ item library.
 */
const SkillLibraryRow = memo(function SkillLibraryRow({
  skill, index, context, titlePreference: skillTitlePreference, selected: isSelectedRow, tabbable, deleteState, teamShared,
  envSummary, policyError, signedIn, lastRun, tags, pinned, organizerReady, copied, agentBusy, supportedAgentKeys, handlers,
}: RowProps) {
  useI18n()
  const title = skillListText(skill, skillTitlePreference)
  const versionDisplay = skillVersionDisplay(skill)
  const update = skillUpdateVersions(skill)
  const transfer = skill.cloudDownload
  const fraction = libraryTransferFraction(transfer)
  const missingKeyCount = envSummary ? envSummary.needsValue + envSummary.needsChoice : 0
  const keyIssue = envKeyIssue(envSummary)
  const issue = issueForSkill(skill, envSummary, policyError, signedIn, versionDisplay.problem, context === 'personal' ? lastRun : null)
  const issueIcon = isRowIssueIcon(issue)
  const sourceLabel = sourceModificationLabel(skill)
  const sharerName = skill.sharedBy?.displayName?.trim() || skill.authorName?.trim() || ''
  const agentEntries = orderedAgentEntries(skill.agents)
    .filter(([agentKey, status]) => supportedAgentKeys.has(agentKey) && status === 'on')
  const pct = fraction !== null ? Math.round(fraction * 100) : null
  const setOptionRef = useCallback((element: HTMLDivElement | null) => handlers.registerRef(skill.id, element), [handlers, skill.id])
  return (
    <div
      ref={setOptionRef}
      role="option"
      data-skill-id={skill.id}
      aria-selected={isSelectedRow}
      className={`skill-library-row${isSelectedRow ? ' selected' : ''}${skill.isOrphan ? ' orphan' : ''}${deleteState}`}
      aria-busy={deleteState !== '' || undefined}
      aria-label={t("Inspect {primary}{value2}", { primary: title.primary, value2: teamShared ? t(", shared with team") : '' })}
      tabIndex={tabbable ? 0 : -1}
      onClick={(event) => handlers.onClick(event, skill, deleteState)}
      onContextMenu={(event) => { event.preventDefault(); handlers.onContextMenu(skill, event.clientX, event.clientY) }}
      onKeyDown={(event) => handlers.onKeyDown(event, index)}
    >
      <SkillRowAvatar skill={skill} shared={teamShared} downloading={Boolean(transfer)} personal={context === 'personal'} />

      <span className="skill-main">
        <span className="skill-top">
          <span className={`skill-top-name${skillTitlePreference === 'skill-name' ? ' mono' : ''}`}>{title.primary}</span>
          <VersionChip current={update?.current ?? (context === 'team' ? (skill.latestVersion || skill.version) : versionDisplay.label)} next={update?.next} />
          {context === 'team' && <span className="chip team-skill-category">{skill.teamClassification !== undefined ? (skill.teamClassification?.category ? taxonomyLabel(skill.teamClassification.category, currentLanguage()) : t('Unclassified')) : skill.category}</span>}
          {context === 'team' && (skill.teamClassification?.status === 'pending' || skill.teamClassification?.status === 'processing') && <span className="taxonomy-status-dot" title={t('Reclassifying')} aria-label={t('Reclassifying')} />}
          {skill.hasWorkingCopy && <span className="mod-dot" title={t("Unpublished local edits")} />}
          {skill.isSystem && <span className="chip chip-iris">{t("System")}</span>}
          {skill.versionStatus === 'pending' && <span className="chip">{t("Pending")}</span>}
          {sourceLabel && <span className="chip chip-warn" title={t("Modified after sync")}>{t("Edited")}</span>}
          {skill.teamUnshared && <span className="chip chip-warn">{t("Unshared")}</span>}
          <MotionPresence>{missingKeyCount > 0 && keyIssue && (
            <IssuePopover skill={skill} issue={keyIssue} className="chip chip-warn">
              <Icon name="key-round" size={11} />
              <span>{missingKeyCount}</span>
            </IssuePopover>
          )}</MotionPresence>
          <MotionPresence>{issue && issue.kind !== 'keys' && issueIcon && !(issue.kind === 'version' && !skill.version) && <IssuePopover skill={skill} issue={issue} className={skillIssueTagClass(issue)} />}</MotionPresence>
          {pct !== null && <span className="chip chip-iris">{pct}%</span>}
        </span>
        {context === 'team' && skill.description && <span className="tp-skill-desc">{skill.description}</span>}
        <span className="skill-sub">
          {title.secondary && (
            <span className={`skill-sub-primary${skillTitlePreference === 'ai-title' ? ' mono' : ''}`}>{title.secondary}</span>
          )}
          {context === 'team' && sharerName && <span className="skill-sub-sharer">· {sharerName}</span>}
        </span>
      </span>

      {!transfer && (
        <span className="row-quick-acts" aria-hidden="true">
          <span
            role="button"
            tabIndex={-1}
            className={`row-quick-btn${copied ? ' copied' : ''}`}
            data-row-action="copy-slug"
            title={copied ? t("Copied") : t("Copy slug: {name}", { name: skill.name })}
          >
            <Icon name={copied ? 'check' : 'copy'} size={11} />
          </span>
          {skill.localPath && (
            <span role="button" tabIndex={-1} className="row-quick-btn" data-row-action="open-folder" title={t("Open folder")}>
              <Icon name="folder" size={11} />
            </span>
          )}
          {context === 'personal' && organizerReady && (
            <span role="button" tabIndex={-1} className="row-quick-btn" data-row-action="pin" title={pinned ? t("Unpin") : t("Pin to Quick Access")}>
              <Icon name="star" size={11} />
            </span>
          )}
        </span>
      )}

      <span className="skill-row-right">
        <TeamSkillUpdateButton skill={skill} />
        {transfer ? (
          <span className="skill-prog-wrap">
            <span className="prog-track"><span className="prog-fill" style={{ width: `${pct ?? 35}%` }} /></span>
          </span>
        ) : context === 'team' && !skill.localPath ? (
          <span role="button" tabIndex={-1} className="btn btn-obsidian btn-sm" data-row-action="get">
            <Icon name="download" size={12} />{t("Install")}
          </span>
        ) : context === 'team' && !update ? <span className="btn btn-installed btn-sm"><Icon name="check" size={12} />{t("Installed")}</span> : agentEntries.length > 0 ? (
          <span className="agent-stack" aria-label={t("Installed agents")}>
            {agentEntries.map(([agentKey, status]) => (
              <span
                key={agentKey}
                data-row-agent={agentKey}
                aria-disabled={agentBusy || skill.isSystem}
                className={`agent-stack-item${status === 'broken' ? ' broken' : ''}`}
                title={`${agentDisplayName(agentKey)}: ${status === 'on' ? t("Active") : status === 'broken' ? t("Needs repair") : t("Off")}`}
              >
                <AgentBrandIcon agent={{ key: agentKey, name: agentDisplayName(agentKey) }} size={17} />
              </span>
            ))}
          </span>
        ) : null}
      </span>
    </div>

  )
})

function SkillLibraryList({
  skills,
  envKeysBySkill = {},
  envPolicyErrorBySkill = {},
  context = 'personal',
  selectionResetKey,
  motionResetKey = selectionResetKey,
  batchBarTarget,
  onSelectionChange,
  onBatch,
}: Props) {
  useI18n()
  const { sheet, openSkillSheet, currentUser, teams, agentCapabilities, skillTitlePreference } = useStore(useShallow(selectSkillLibraryListState))
  const lastRunFailures = useStore((state) => state.lastRunFailures)
  const organizer = useStore((state) => state.organizer)
  const organizerReady = useStore((state) => Boolean(state.organizerAccount))
  const accountDeletes = useStore((state) => state.accountDeletes)
  const skillInQuickAccess = (skill: LocalSkill): boolean => isInQuickAccess(organizer, { kind: 'skill', ref: skillOrganizerKey(skill, currentUser?.id ?? null) })
  const [tagPopover, setTagPopover] = useState<{ skills: LocalSkill[]; x: number; y: number; skillId: string } | null>(null)
  const [deploymentBatch, setDeploymentBatch] = useState<{ skills: LocalSkill[]; enabled: boolean } | null>(null)
  const [switchSkills, setSwitchSkills] = useState<LocalSkill[] | null>(null)
  const supportedAgentKeys = useMemo(() => new Set(agentCapabilities.map((agent) => agent.key)), [agentCapabilities, currentLanguage()])
  const capabilities = useSpaceCapabilities()
  const teamIds = useMemo(() => new Set(teams.map((team) => team.id)), [teams, currentLanguage()])
  const optionRefs = useRef(new Map<string, HTMLDivElement>())
  const selectedSkillId = sheet?.kind === 'skill' ? sheet.skillId : null
  const [selection, setSelection] = useState(emptyCloudSelection)
  useLayoutEffect(() => { onSelectionChange?.(selection.ids.length) }, [onSelectionChange, selection.ids.length])
  useLayoutEffect(() => () => onSelectionChange?.(0), [onSelectionChange])
  const visibleIds = skills.map(cloudSelectionId)
  const visibleSignature = JSON.stringify(visibleIds)
  const selectedSkills = useMemo(() => skills.filter(skill => selection.ids.includes(cloudSelectionId(skill))), [skills, selection.ids])
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform)
  const menuRef = useRef<HTMLDivElement>(null)
  const [contextMenu, setContextMenu] = useState<{ skillId: string; x: number; y: number } | null>(null)
  const contextSkill = contextMenu ? skills.find((skill) => skill.id === contextMenu.skillId) : undefined
  const activeTeamId = useStore(state => state.activeTeamId)
  const activeTeam = teams.find(team => team.id === activeTeamId)
  const [unshareSkill, setUnshareSkill] = useState<LocalSkill | null>(null)
  const [teamBusy, setTeamBusy] = useState(false)
  const [copiedSlugId, setCopiedSlugId] = useState<string | null>(null)
  const [busyAgent, setBusyAgent] = useState<string | null>(null)
  const [rebuildSkill, setRebuildSkill] = useState<LocalSkill | null>(null)
  const [confirmAgent, setConfirmAgent] = useState<{ skill: LocalSkill; agent: string } | null>(null)
  const refreshSkill = async (skill: LocalSkill, scope: SessionScope = captureSessionScope()): Promise<void> => {
    const refreshed = await getLocalSkill(skill.marketplaceLocalId ?? skill.id, scope)
    if (refreshed) useStore.getState().replaceSkill(skill.id, refreshed)
  }
  const toggleAgent = async (skill: LocalSkill, agent: string): Promise<void> => {
    const scope = captureSessionScope()
    if (busyAgent || skill.isSystem || !skill.localPath) return
    setBusyAgent(`${skill.id}:${agent}`)
    try {
      await (skill.agents[agent] === 'on' ? disableSkill(skill.marketplaceLocalId ?? skill.id, agent, scope) : enableSkill(skill.marketplaceLocalId ?? skill.id, agent, scope))
      await requireSessionSpace(scope)
      if (skill.agents[agent] !== 'on') refreshTeamSkillKeys(skill, useStore.getState().activeSpace, useStore.getState().currentUser?.id)
      await refreshSkill(skill, scope)
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope)) return
      const code = projectionErrorCode(error)
      if (code === 'PROJECTION_BROKEN' || code === 'PROJECTION_THREE_WAY_CONFLICT') setRebuildSkill(skill)
      else if (code === 'UNMANAGED_CONFLICT') setConfirmAgent({ skill, agent })
      else if (code === 'NEEDS_CONSENT') openSkillSheet(skill.id, 'environment', 'env')
      else toast(userMessage(error), 'error')
    } finally { if (await sessionSpaceMatches(scope)) setBusyAgent(null) }
  }
  const copyTimerRef = useRef<number | null>(null)
  useEffect(() => () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current) }, [])

  const copyRowSlug = (skill: LocalSkill): void => {
    void navigator.clipboard.writeText(skill.name).then(() => {
      setCopiedSlugId(skill.id)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedSlugId(null), 1200)
      toast(t("Copied · {name}", { name: skill.name }))
    }).catch((error: unknown) => toast(userMessage(error), 'error'))
  }

  const [online, setOnline] = useState(navigator.onLine)
  const teamMenu = contextSkill ? teamSkillMenuState(contextSkill, currentUser?.id ?? null, online, teamBusy) : null
  useEffect(() => {
    const update = (): void => setOnline(navigator.onLine)
    window.addEventListener('online', update); window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])
  useEffect(() => { setContextMenu(null); setUnshareSkill(null) }, [activeTeamId, currentUser?.id])

  const teamAction = async (skill: LocalSkill, action: 'acquire' | 'share'): Promise<void> => {
    const state = useStore.getState()
    const space = state.activeSpace
    if (!space || !currentUser || !activeTeamId || !skill.serverId || teamBusy) return
    setContextMenu(null); setTeamBusy(true)
    const current = (): boolean => sameSpace(space, useStore.getState().activeSpace)
      && currentUser.id === useStore.getState().currentUser?.id
    try {
      if (action === 'acquire') {
        const local = await acquireTeamSkill(skill, currentUser.id, activeTeamId, space)
        if (!current()) return
        useStore.getState().replaceSkill(skill.id, local, true)
        requestLibrarySync()
        toast(t("Added to My Skills · {name}", { name: skill.name }))
      } else {
        let link: string
        if (state.serverInfo?.capabilities?.includes('teams.skill-links.v1')) {
          link = (await apiGetTeamSkillLink(activeTeamId, skill.serverId, space)).landingPageUrl
        } else {
          const media = await currentMediaSpace()
          if (!sameSpace(space, media.space)) return
          link = teamSkillAppLink(activeTeamId, skill.serverId, media.serverBase.replace(/\/+$/, ''))
        }
        if (!current()) return
        await navigator.clipboard.writeText(link)
        toast(t("Team share link copied"))
      }
    } catch (error: unknown) { if (current()) toast(userMessage(error), 'error') }
    finally { setTeamBusy(false) }
  }

  useEffect(() => {
    setSelection(emptyCloudSelection); setContextMenu(null); setTagPopover(null)
  }, [currentUser?.id, selectionResetKey, context])
  useEffect(() => { setSelection(state => retainCloudSelection(state, visibleIds)) }, [visibleSignature])
  useEffect(() => {
    const clear = (event: globalThis.MouseEvent): void => {
      if (context !== 'personal' || (event.target instanceof Element && event.target.closest('.skill-library-row, .batch-bar, [data-overlay-root], [data-skill-context-menu], [role="dialog"], .detail-sheet'))) return
      setSelection(emptyCloudSelection)
    }
    const escape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || contextMenu || document.querySelector('[role="dialog"][aria-modal="true"]')) return
      setSelection(emptyCloudSelection)
    }
    document.addEventListener('click', clear); document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('click', clear); document.removeEventListener('keydown', escape) }
  }, [context, contextMenu])

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu || !contextMenu) return
    const rect = menu.getBoundingClientRect()
    menu.style.left = `${Math.max(8, Math.min(contextMenu.x, window.innerWidth - rect.width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(contextMenu.y, window.innerHeight - rect.height - 8))}px`
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  }, [contextMenu])

  useEffect(() => {
    if (!contextMenu) return
    const close = (): void => setContextMenu(null)
    const closeOnEscape = (event: globalThis.KeyboardEvent): void => { if (event.key === 'Escape') { event.stopImmediatePropagation(); close(); optionRefs.current.get(contextMenu.skillId)?.focus() } }
    window.addEventListener('blur', close)
    window.addEventListener('scroll', close, true)
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('blur', close)
      window.removeEventListener('scroll', close, true)
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [contextMenu])

  const openSkill = (skillId: string, tab?: SkillDetailTab): void => {
    const currentTab = sheet?.kind === 'skill' ? sheet.tab : 'profile'
    openSkillSheet(skillId, tab ?? currentTab)
  }

  const rowInert = (skill: LocalSkill | undefined): boolean => Boolean(skill && (accountDeletes.pending[cloudSelectionId(skill)] || accountDeletes.leaving[cloudSelectionId(skill)]))

  const showContextMenu = (skill: LocalSkill, x: number, y: number): void => {
    if (rowInert(skill)) return
    if (context === 'personal') setSelection(state => selectCloudRow(state, visibleIds, cloudSelectionId(skill), { context: true }))
    setContextMenu({ skillId: skill.id, x, y })
  }

  const openTagPopover = (): void => {
    if (!contextMenu || !contextSkill) return
    const selected = skills.filter(skill => selection.ids.includes(cloudSelectionId(skill)))
    const rect = menuRef.current?.getBoundingClientRect()
    setTagPopover({ skills: selected.length > 0 ? selected : [contextSkill], x: rect?.left ?? contextMenu.x, y: rect?.top ?? contextMenu.y, skillId: contextSkill.id })
    setContextMenu(null)
  }

  const beginBatch = (action: 'share' | 'delete'): void => {
    onBatch?.(skills.filter(skill => selection.ids.includes(cloudSelectionId(skill))), action)
    setContextMenu(null)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, index: number): void => {
    if (event.target !== event.currentTarget) return
    const skill = skills[index]
    if (skill && (event.key === 'Enter' || context === 'team' && event.key === ' ')) {
      event.preventDefault()
      if (rowInert(skill)) return
      if (context === 'personal') setSelection(state => selectCloudRow(state, visibleIds, cloudSelectionId(skill), { range: event.shiftKey, additive: isMac ? event.metaKey : event.ctrlKey }))
      openSkill(skill.id)
      return
    }
    if (rowInert(skill) && (event.key === ' ' || event.key === 'Enter' || event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) { event.preventDefault(); return }
    if (skill && context === 'personal' && event.key === ' ') {
      event.preventDefault()
      setSelection(state => selectCloudRow(state, visibleIds, cloudSelectionId(skill), { additive: true, range: event.shiftKey }))
      return
    }
    if (skill && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      showContextMenu(skill, rect.left + 24, rect.bottom)
      return
    }
    let nextIndex = nextRovingIndex(index, skills.length, event.key, 'vertical')
    if (nextIndex === null) return
    const step = nextIndex > index || (nextIndex === 0 && index !== 0 && event.key !== 'Home') ? 1 : -1
    for (let hops = 0; hops < skills.length && rowInert(skills[nextIndex]); hops += 1) nextIndex = (nextIndex + step + skills.length) % skills.length
    const nextSkill = skills[nextIndex]
    if (!nextSkill || rowInert(nextSkill)) return
    event.preventDefault()
    const focusOnly = context === 'personal' && (isMac ? event.metaKey : event.ctrlKey)
    if (context === 'personal') setSelection(state => focusOnly
      ? focusCloudRow(state, visibleIds, cloudSelectionId(nextSkill))
      : selectCloudRow(state, visibleIds, cloudSelectionId(nextSkill), { range: event.shiftKey }))
    if (!focusOnly) openSkill(nextSkill.id)
    optionRefs.current.get(nextSkill.id)?.focus()
  }

  const onRowClick = (event: ReactMouseEvent<HTMLDivElement>, skill: LocalSkill, deleteState: string): void => {
          if (deleteState) return
          const agentAction = (event.target as Element).closest?.('[data-row-agent]')?.getAttribute('data-row-agent')
          if (agentAction) { void toggleAgent(skill, agentAction); return }
          if (isMac && event.ctrlKey) { const rect = event.currentTarget.getBoundingClientRect(); showContextMenu(skill, event.clientX || rect.left, event.clientY || rect.bottom); return }
          if (context === 'personal') setSelection(state => selectCloudRow(state, visibleIds, cloudSelectionId(skill), { range: event.shiftKey, additive: isMac ? event.metaKey : event.ctrlKey }))
          const rowQuickAction = (event.target as Element).closest?.('[data-row-action]')?.getAttribute('data-row-action')
          if (rowQuickAction === 'copy-slug') { copyRowSlug(skill); return }
          if (rowQuickAction === 'open-folder' && skill.localPath && !skill.cloudDownload) {
            void openSkillDir(skill.marketplaceLocalId ?? skill.id).catch((error: unknown) => toast(userMessage(error), 'error'))
            return
          }
          if (rowQuickAction === 'pin') {
            toggleSkillQuickAccess(skill)
            return
          }
          if (context === 'team' && rowQuickAction === 'get') openSkillSheet(skill.id, 'profile', 'install')
          else openSkill(skill.id)
  }
  const handlersRef = useRef<RowHandlers | null>(null)
  handlersRef.current = {
    onClick: onRowClick,
    onContextMenu: showContextMenu,
    onKeyDown,
    registerRef: (skillId, element) => { if (element) optionRefs.current.set(skillId, element); else optionRefs.current.delete(skillId) },
  }
  // Stable facade: rows keep one props identity while the latest closures run through the ref.
  const rowHandlers = useMemo<RowHandlers>(() => ({
    onClick: (...args) => handlersRef.current?.onClick(...args),
    onContextMenu: (...args) => handlersRef.current?.onContextMenu(...args),
    onKeyDown: (...args) => handlersRef.current?.onKeyDown(...args),
    registerRef: (...args) => handlersRef.current?.registerRef(...args),
  }), [])
  const selectedIdSet = useMemo(() => new Set(selection.ids), [selection.ids, currentLanguage()])
  const tagsBySkill = useMemo(() => new Map(context === 'team' ? [] : skills.map(skill => [skill.id, tagsForSkill(organizer, skillOrganizerKey(skill, currentUser?.id ?? null)).slice(0, 2)] as const)), [context, skills, organizer, currentUser?.id])
  const pinnedIds = useMemo(() => new Set(skills.filter(skillInQuickAccess).map(skill => skill.id)), [skills, organizer, currentUser?.id, currentLanguage()])

  return <>
    <MotionPresence>{confirmAgent && <AgentEnablementModal skillId={confirmAgent.skill.marketplaceLocalId ?? confirmAgent.skill.id} agent={confirmAgent.agent} onClose={() => setConfirmAgent(null)} onEnabled={() => refreshSkill(confirmAgent.skill)} />}</MotionPresence>
    <MotionPresence>{rebuildSkill && <ProjectionRebuildModal skillId={rebuildSkill.marketplaceLocalId ?? rebuildSkill.id} onClose={() => setRebuildSkill(null)} onRebuilt={() => refreshSkill(rebuildSkill)} />}</MotionPresence>
    {context === 'personal' && selection.ids.length > 0 && <p className="sr-only" role="status">{selection.ids.length} {t("selected")}</p>}
    <MotionPresence>{context === 'personal' && selection.ids.length >= 2 && batchBarTarget && createPortal(<MotionSurface><div className="batch-bar" role="toolbar" aria-label={t("Selected skills")}>
      <div className="batch-count"><span className="batch-dot" /><b>{selection.ids.length} <span className="batch-count-word">{t("selected")}</span></b></div>
      <BatchQuickAgents skills={selectedSkills} />
      <div className="batch-bar-acts">
        <button type="button" className="batch-btn" aria-label={t("Enable")} onClick={() => setDeploymentBatch({ skills: selectedSkills.filter(skill => !skill.isSystem), enabled: true })}><Icon name="power" size={12} /><span className="batch-btn-label">{t("Enable")}</span></button>
        <button type="button" className="batch-btn" aria-label={t("Disable")} onClick={() => setDeploymentBatch({ skills: selectedSkills.filter(skill => !skill.isSystem), enabled: false })}><Icon name="power-off" size={12} /><span className="batch-btn-label">{t("Disable")}</span></button>
        {organizerReady && <button type="button" className="batch-btn" aria-label={t("Tag")} onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setTagPopover({ skills: selectedSkills, x: rect.left, y: rect.bottom + 6, skillId: selectedSkills[0]?.id ?? '' }) }}><Icon name="tag" size={12} /><span className="batch-btn-label">{t("Tag")}</span></button>}
        {capabilities.teams && onBatch && <button type="button" className="batch-btn" aria-label={t("Share")} onClick={() => beginBatch('share')}><Icon name="share-2" size={12} /><span className="batch-btn-label">{t("Share")}</span></button>}
        {onBatch && <button type="button" className="batch-btn" aria-label={t("Delete")} onClick={() => beginBatch('delete')}><Icon name="trash-2" size={12} /><span className="batch-btn-label">{t("Delete")}</span></button>}
        <button type="button" className="batch-btn" aria-label={t("Clear selection")} onClick={() => setSelection(emptyCloudSelection)}><Icon name="x" size={12} /></button>
      </div>
    </div></MotionSurface>, batchBarTarget)}</MotionPresence>
    <MotionList className="skill-library-list" role="listbox" aria-multiselectable={context === 'personal'} aria-label={context === 'team' ? t("Team skills") : t("My skills")} resetKey={motionResetKey}>
      {skills.map((skill, index) => {
        const id = cloudSelectionId(skill)
        const selectedRow = skill.id === selectedSkillId || (context === 'personal' && selectedIdSet.has(id))
        const focused = context === 'personal' ? selection.focus === id : skill.id === selectedSkillId
        return <SkillLibraryRow
          key={context === 'team' ? skill.serverId ?? skill.id : id}
          skill={skill}
          index={index}
          context={context}
          titlePreference={skillTitlePreference}
          selected={selectedRow}
          tabbable={focused || (!(context === 'personal' ? selection.focus : selectedSkillId) && index === 0)}
          deleteState={accountDeletes.leaving[id] ? ' leaving' : accountDeletes.pending[id] ? ' deleting' : ''}
          teamShared={context === 'personal' && isTeamSharedSkill(skill, currentUser?.id ?? null, teamIds)}
          envSummary={envKeysBySkill[skill.id]}
          policyError={Boolean(envPolicyErrorBySkill[skill.id])}
          signedIn={Boolean(currentUser)}
          lastRun={lastRunFailures[skill.id]}
          tags={context !== 'team' ? (tagsBySkill.get(skill.id) ?? NO_TAGS) : NO_TAGS}
          pinned={pinnedIds.has(skill.id)}
          organizerReady={organizerReady}
          copied={copiedSlugId === skill.id}
          agentBusy={busyAgent !== null}
          supportedAgentKeys={supportedAgentKeys}
          handlers={rowHandlers}
        />
      })}

      <MotionPresence>{contextMenu && contextSkill && createPortal(
        <MotionSurface><div
          className="skill-context-menu"
          ref={menuRef}
          data-skill-context-menu
          role="menu"
          aria-label={t("{name} actions", { name: contextSkill.name })}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === 'Tab') { event.preventDefault(); setContextMenu(null); optionRefs.current.get(contextMenu.skillId)?.focus(); return }
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
            const next = nextRovingIndex(index, buttons.length, event.key, 'vertical')
            if (next !== null) { event.preventDefault(); buttons[next]?.focus() }
          }}
        >
          {context === 'team' && teamMenu ? <>
            <button type="button" role="menuitem" disabled={!teamMenu.openFolder} onClick={() => {
              setContextMenu(null)
              void openSkillDir(contextSkill.marketplaceLocalId ?? contextSkill.id).catch((error: unknown) => toast(userMessage(error), 'error'))
            }}><Icon name="folder" size={13} /><span>{t("Open Folder")}</span></button>
            <button type="button" role="menuitem" disabled={!organizerReady || !teamMenu.quickAccess} onClick={() => { setContextMenu(null); toggleSkillQuickAccess(contextSkill) }}>
              <Icon name="star" size={13} /><span>{skillInQuickAccess(contextSkill) ? t("Unpin") : t("Quick Access")}</span>
            </button>
            <button type="button" role="menuitem" disabled={!teamMenu.acquire} onClick={() => void teamAction(contextSkill, 'acquire')}>
              <Icon name="download" size={13} /><span>{teamMenu.joined ? t("In My Skills") : t("Add to My Skills")}</span>
            </button>
            <button type="button" role="menuitem" onClick={() => { setContextMenu(null); copyRowSlug(contextSkill) }}>
              <Icon name="copy" size={13} /><span>{t("Copy Slug")}</span>
            </button>
            <button type="button" role="menuitem" disabled={!online || teamBusy} onClick={() => void teamAction(contextSkill, 'share')}>
              <Icon name="share-2" size={13} /><span>{t("Copy Share Link")}</span>
            </button>
            {teamMenu.unshareVisible && <><hr role="separator" /><button type="button" role="menuitem" className="danger team-unshare" disabled={!teamMenu.unshareEnabled} onClick={() => { setUnshareSkill(contextSkill); setContextMenu(null) }}><Icon name="trash-2" size={13} /><span>{t("Unshare")}</span></button></>}
          </> : <>
            {selection.ids.length <= 1 && (
              <button type="button" role="menuitem" disabled={!contextSkill.localPath || Boolean(contextSkill.cloudDownload)} onClick={() => {
                setContextMenu(null)
                void openSkillDir(contextSkill.marketplaceLocalId ?? contextSkill.id).catch((error: unknown) => toast(userMessage(error), 'error'))
              }}><Icon name="folder" size={13} /><span>{t("Open Folder")}</span></button>
            )}
            {selection.ids.length <= 1 && (
              <button type="button" role="menuitem" onClick={() => { setContextMenu(null); copyRowSlug(contextSkill) }}>
                <Icon name="copy" size={13} /><span>{t("Copy Slug")}</span>
              </button>
            )}
            {selection.ids.length <= 1 && organizerReady && (
              <button type="button" role="menuitem" onClick={() => { setContextMenu(null); toggleSkillQuickAccess(contextSkill) }}>
                <Icon name="star" size={13} /><span>{skillInQuickAccess(contextSkill) ? t("Unpin") : t("Quick Access")}</span>
              </button>
            )}
            {organizerReady && (
              <button type="button" role="menuitem" onClick={openTagPopover}>
                <Icon name="tag" size={13} /><span>{t("Collections…")}</span>
              </button>
            )}
            <hr role="separator" />
            <button type="button" role="menuitem" onClick={() => { setSwitchSkills(selectedSkills.length ? selectedSkills : [contextSkill]); setContextMenu(null) }}><Icon name="cpu" size={13} /><span>{t("Switch in Agents…")}</span></button>
            {capabilities.teams && onBatch && (
              <button type="button" role="menuitem" onClick={() => beginBatch('share')}>
                <Icon name="share-2" size={13} /><span>{selection.ids.length > 1 ? t("Share {length} to Team…", { length: selection.ids.length }) : t("Share to Team…")}</span>
              </button>
            )}
            {onBatch && (
              <button type="button" role="menuitem" className="danger" onClick={() => beginBatch('delete')}>
                <Icon name="trash-2" size={13} /><span>{selection.ids.length > 1 ? t("Delete {length}…", { length: selection.ids.length }) : t("Delete / Unmanage…")}</span>
              </button>
            )}
          </>}
        </div></MotionSurface>,
        document.body,
      )}</MotionPresence>

      <MotionPresence>{deploymentBatch && <AgentDeploymentDialog {...deploymentBatch} onClose={() => setDeploymentBatch(null)} />}</MotionPresence>
      <MotionPresence>{switchSkills && <AgentSwitchPanel skills={switchSkills} onClose={() => setSwitchSkills(null)} />}</MotionPresence>
      <MotionPresence>{tagPopover && (
        <SkillTagPopover
          skills={tagPopover.skills}
          anchor={{ x: tagPopover.x, y: tagPopover.y }}
          onClose={() => { setTagPopover(null); optionRefs.current.get(tagPopover.skillId)?.focus() }}
        />
      )}</MotionPresence>

      <MotionPresence>{unshareSkill && activeTeam && (
        <UnshareSkillDialog
          skill={unshareSkill}
          team={activeTeam}
          onClose={() => setUnshareSkill(null)}
        />
      )}</MotionPresence>
    </MotionList>
  </>
}

export default memo(SkillLibraryList)
