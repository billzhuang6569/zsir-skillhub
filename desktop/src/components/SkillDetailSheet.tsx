import MotionPresence, { MotionSurface, useMotionPresence } from './MotionPresence.js'
import { captureSessionScope, sessionScopeMatches, sessionSpaceMatches, requireSessionSpace, useSessionEpoch, type SessionScope } from '../lib/session-scope.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { useCatalogOffline } from '../lib/use-catalog-offline.js'
import { projectionErrorCode } from '../lib/projection-errors.js'
import ProjectionRebuildModal from './ProjectionRebuildModal.js'
import AgentEnablementModal from './AgentEnablementModal.js'
import CatalogPublish from './CatalogPublish.js'
import StoreSubmissionDialog from './StoreSubmissionDialog.js'
import TeamSkillUpdateButton from './TeamSkillUpdateButton.js'
import TeamSkillPushButton, { useTeamPushDestinations } from './TeamSkillPushButton.js'
import FileDiffReview from './FileDiffReview.js'
import InfoRows from './InfoRows.js'
import VersionChange from './VersionChange.js'
import VersionTimeline from './VersionTimeline.js'
import { notificationTimeLabel } from '../lib/notification-center.js'
import { versionCreateTasks, versionIdentity, useVersionCreateTask } from '../lib/version-create-runtime.js'
import { versionTaskBlocks, versionTaskKey } from '../lib/version-create-task.js'
import UnshareSkillDialog from './UnshareSkillDialog.js'
import TeamShareAction, { PendingTeamShares } from './TeamShareAction.js'
import { TeamAvatar } from './TeamSwitcher.js'
import { canShareSkill } from '../lib/team-share-operation.js'
import { catalogPublishMode } from '../lib/catalog-login.js'
import { catalogOfflineAt, catalogOfflineMessage, CATALOG_INSTALL_OFFLINE } from '../lib/catalog-cache.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { currentSpace, getSkillSourceDiff, saveSkillAsPersonal, discardSkillSourceChanges, librarySyncRun, type SpaceHandle } from '../lib/tauri.js'
import { sourceModificationLabel, sourceUpdateBlockReason } from '../lib/skill-library.js'
import { marketplaceAction } from '../lib/marketplace-state.js'
import { acquireMarketplaceSkill } from '../lib/marketplace-acquisition.js'
import { acquireTeamSkill, refreshTeamSkillKeys } from '../lib/team-skill-acquisition.js'
import { OFFICIAL_ENDPOINTS } from '../lib/official-endpoints.js'
import { userMessage } from '../lib/user-message.js'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { computePopoverPosition } from '../lib/popover-position.js'
import { openUrl } from '@tauri-apps/plugin-opener'
import { classifyMarkdownLink, isMarkdownPath, renderSkillMarkdown } from '../lib/markdown.js'
import { resolveSkillFromSources, useStore } from '../store/index.js'
import { Icon, type IconName } from './Icon.js'
import { UserChip } from './UserChip.js'
import { SourceUrlLink } from './SourceUrlLink.js'
import { validateSourceUrl, SOURCE_URL_MAX_LENGTH } from '../lib/source-url.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import VersionChip from './VersionChip.js'
import { skillUpdateVersions } from '../lib/skill-update-visual.js'
import { EditorialLabels } from './EditorialLabels.js'
import { MarketplaceBadges } from './SkillCard.js'
import { editorialLabelsBesideBadges, storeDetailStats } from '../lib/store-home.js'
import { envDepsNeedingAttention, skillDiagnosticsText, skillOriginLine } from '../lib/skill-library.js'
import { skillListText, UNANALYSED_SKILL_NAME } from '../lib/skill-title.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import type { EnvDep, LocalSkill, SkillDetailFocus, SkillDetailTab } from '../store/index.js'
import { UNCONFIRMED_SKILL_ROOT_HINT, agentAcceptsSkillWrites, agentDisplayName, orderedAgentEntries } from '../lib/agents.js'
import {
  createSkillPackage, deleteManagedSkill, libraryDeleteFromAccount, deleteSkillEnv, detectEnvVarSuggestions, disableSkill, enableSkill,
  getInstalledAgents, getLocalSkill, getLocalSkills, getSkillDiff, getSkillVersionState, getSkillWorkingFileDiffs,
  getSkillTree, importSkillPackage, inspectSkillMarkdown, installSkill, openSkillDir, preflightInstallSkill, readSkillFile, readSkillMd, restoreSkillVersion,
  rollbackMarketplaceReplacement, syncEnvDependencies, uninstallSkill, updateSkillProfile,
  ensureSkillAvatarIdentity,
  type EnvSuggestion,
  type EnvDeclaration,
  type EnvDeclarationSnapshot,
  readSkillEnvDeclaration,
  declareSkillEnv,
  libraryAuthorAsset,
} from '../lib/tauri.js'
import { buildEnvReview, declarationsWithConfirmedKey, envDeclarationsChanged, envDeclarationsFromDependencies, envDeclarationsFromReview, envDependenciesForSnapshot, type EnvReview, type EnvReviewRow } from '../lib/env-declaration.js'
import { accountDeleteResult, LIBRARY_ENTRIES_CHANGED_EVENT, requestLibrarySync } from '../lib/library-sync.js'
import {
  ApiError, apiDeleteComment,
  apiCreateMarketplaceInstallIntent, apiFinishMarketplaceInstallIntent,
  apiDeleteMarketplaceComment, apiGetMarketplaceComments, apiPostMarketplaceComment,
  apiAnalyzeSkill, apiDownloadMarketplacePackage, apiDownloadSkillPackage, apiGetComments,
  apiGetMarketplaceSkill, apiGetMarketplaceState, apiGetSkill, apiGetSkillSource, apiPostComment, apiGetSkillVersions, apiImportSkill,
  apiUpdateComment, apiUpdateSkill, sameSpace,
  apiSubmitMarketplaceSkill, apiUnpublishMarketplaceSkill, apiWithdrawMarketplaceSubmission,
} from '../lib/api.js'
import type {
  AgentInfo,
  ImportSkillPreflight,
  SkillDiffLine,
  SkillFileDiff,
  SkillFilePreview,
  SkillMarkdownInspection,
  SkillVersionState,
  SkillTreeEntry,
} from '../lib/tauri.js'
import type {
  ApiComment, ApiMarketplaceComment, ApiSkillVersion, ApiUser,
  MarketplaceCommentVisibility, MarketplaceState, MarketplaceSubmissionStatus,
} from '../lib/api.js'
import { readAuthSpace } from '../store/index.js'
import { toast } from './Toast.js'
import ConfirmModal from './ConfirmModal.js'
import { aiAnalysisJobKey, importAnalysisMessage, runSkillAiAnalysis, type AiAnalysisEnvironment } from '../lib/ai-analysis-job.js'
import { avatarIdentityFor } from '../lib/avatar-identity.js'
import {
  canChangeSkillAvatar, customAvatarErrorMessage, restoreGeneratedSkillAvatar,
  uploadCustomSkillAvatar,
} from '../lib/skill-avatars.js'
import AvatarCropDialog from './AvatarCropDialog.js'
import AvatarHistoryRail from './AvatarHistoryRail.js'
import { pickAvatarSource, type AvatarSource } from '../lib/tauri.js'
import type { AvatarHistoryItem, CustomAvatarImage } from '../lib/api.js'
import { avatarSelectionTarget, canDraftLocalAvatar } from '../lib/avatar-selection.js'
import { avatarPreviewUrl, readAvatarHistory, readAvatarReview, saveAvatarSelection, usePendingAvatarJob, useSkillAvatarDisplay, type AvatarHistory, type AvatarReview } from '../lib/skill-avatar-operations.js'
import { useOperationJobsReady } from '../lib/use-operation-jobs.js'
import { useShallow } from 'zustand/react/shallow'
import { selectSkillDetailSheetState } from '../lib/store-selectors.js'
import UnmanageSkillDialog from './UnmanageSkillDialog.js'
import DeleteSkillDialog, { type DeleteScope } from './DeleteSkillDialog.js'
import { disableAgentLabel, disabledToastMessage, sharedProjectionAgents, sharedProjectionNote } from '../lib/skill-lifecycle-ui.js'
import { blankDragRegion } from './WindowDragRegion.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { useInspectorDismiss } from './InspectorPresence.js'
import { EmptyState, LoadError, Skeleton, SkeletonBlock } from './StateViews.js'
import { EMPTY_COPY, LOADING_COPY, RETRY_LABEL, loadFailedMessage } from '../lib/state-copy.js'
import { SkillKeyGraph } from './SkillKeyGraph.js'
import { useUnifiedKeys } from '../lib/use-unified-keys.js'
import { DetectedKeyRow, KeyRequirementList, KeysExplainer, useSkillKeyPolicy } from './SkillKeys.js'
import MentionComposer, { activeMentionIds } from './MentionComposer.js'
import { KEY_COPY, KEYS_SECTION_TITLE, keySectionElements, keyViewerRole, offerKeyInstallGuide } from '../lib/skill-keys.js'
import {
  canManageSkillAsset, commentScopeTeamId, containedScrollTop, detectedAgentOptions,
  currentAccountServerId, nextRovingIndex, reconcileLocalSkillRefresh, visibleAgentKeys,
} from '../lib/ui-helpers.js'
import {
  currentOwnedServerSkillId, ensureCurrentAccountServerSkill, moveLocalSkillToRecycle,
} from '../lib/team-share-flow.js'
import { findLocalSkillByManagedId, hydrateDownloadedSkill, remoteManagedSkillId } from '../lib/skills.js'
import {
  skillVersionInputError, skillSnapshotSuggestedVersion, skillSnapshotAllocation, skillSnapshotInputError, skillVersionDisplay, mergeSkillVersionHistory,
} from '../lib/versioning.js'
import { SkillProfileCatalog, SkillProfileLabels, SkillQuickAccessButton, toggleSkillQuickAccess } from './SkillTagPopover.js'
import { isInQuickAccess, skillOrganizerKey, tagsForSkill } from '../lib/skill-organizer.js'
import { Switch } from './Switch.js'
import './store/StoreUI.css'
import './SkillControls.css'
import './SkillDetailSheet.css'
import SkillClassification from './SkillClassification.js'
import RunLogTab from './RunLogTab.js'
import { listRunHistory } from '../lib/tauri.js'

const TABS: { key: SkillDetailTab; label: string; icon: IconName }[] = [
  { key: 'profile', get label() { return t("Overview") }, icon: 'info' },
  { key: 'details', get label() { return t("Files") }, icon: 'doc' },
  { key: 'environment', get label() { return t("Keys") }, icon: 'key-round' },
  { key: 'versions', get label() { return t("Versions") }, icon: 'hist' },
  { key: 'logs', get label() { return t("Runs") }, icon: 'activity' },
]
type InstallStep = 'agents' | 'confirm' | 'running' | 'done'
type SkillConfirmation = 'uninstall' | 'sync' | 'delete' | null
const PROFILE_CATEGORIES = [
  '\u534f\u4f5c\u4e0e\u529e\u516c',
  '\u81ea\u52a8\u5316\u4e0e\u96c6\u6210',
  '\u641c\u7d22\u4e0e\u7814\u7a76',
  '\u5185\u5bb9\u4e0e\u521b\u4f5c',
  '\u5f00\u53d1\u4e0e\u5de5\u7a0b',
  '\u6570\u636e\u4e0e\u5206\u6790',
  '\u5176\u4ed6',
]
const PROFILE_CATEGORY_LABELS: Record<string, string> = {
  get '\u534f\u4f5c\u4e0e\u529e\u516c'() { return t("Office & Productivity") },
  get '\u81ea\u52a8\u5316\u4e0e\u96c6\u6210'() { return t("Automation & Integrations") },
  get '\u641c\u7d22\u4e0e\u7814\u7a76'() { return t("Search & Research") },
  get '\u5185\u5bb9\u4e0e\u521b\u4f5c'() { return t("Content & Creative") },
  get '\u5f00\u53d1\u4e0e\u5de5\u7a0b'() { return t("Engineering & Code") },
  get '\u6570\u636e\u4e0e\u5206\u6790'() { return t("Data & Analytics") },
  get '\u5176\u4ed6'() { return t("Other") },
}
const activeSyncJobs = new Set<string>()
function messageOf(error: unknown): string { return userMessage(error) }

type EnvReviewOutcome = { ok: boolean; skill?: LocalSkill }
type EnvReviewState = { skillId: string; review: EnvReview; before: EnvDeclarationSnapshot; checked: Set<string>; resolve: (outcome: EnvReviewOutcome) => void }

/**
 * Key declaration review before publish/snapshot (#251).
 */
function useEnvDeclarationReview(): { reviewEnvDeclarations: (skillId: string, envDeps: EnvDep[]) => Promise<EnvReviewOutcome>; envReviewElement: ReactNode } {
  const [state, setState] = useState<EnvReviewState | null>(null)
  const [busy, setBusy] = useState(false)
  const reviewEnvDeclarations = async (skillId: string, envDeps: EnvDep[]): Promise<EnvReviewOutcome> => {
    let snapshot: EnvDeclarationSnapshot
    let suggestions: EnvSuggestion[]
    try {
      [snapshot, suggestions] = await Promise.all([readSkillEnvDeclaration(skillId), detectEnvVarSuggestions(skillId)])
      if (snapshot.state === 'invalid') throw new Error(snapshot.reason ?? t("Invalid key declarations; fix and try again"))
    } catch (error: unknown) {
      toast(t("Key declaration check failed: {value}", { value: messageOf(error) }), 'error')
      return { ok: false }
    }
    const review = buildEnvReview(snapshot.entries, suggestions, envDeps)
    if (snapshot.state !== 'undeclared' && review.detectedUndeclared.length === 0) return { ok: true }
    const checked = new Set([...review.declared, ...review.declaredUndetected, ...review.detectedUndeclared].filter((row) => row.checked).map((row) => row.key))
    return new Promise((resolve) => setState({ skillId, review, before: snapshot, checked, resolve }))
  }
  const finish = async (confirmed: boolean): Promise<void> => {
    if (!state || busy) return
    if (!confirmed) {
      state.resolve({ ok: false })
      setState(null)
      return
    }
    const deps = envDeclarationsFromReview(state.review, state.checked)
    let written: LocalSkill | undefined
    if (state.before.state === 'undeclared' || envDeclarationsChanged(state.before.entries, deps)) {
      setBusy(true)
      try { written = await declareSkillEnv(state.skillId, deps, state.before.contentSha256) }
      catch (error: unknown) { toast(t("Failed to write declarations to SKILL.md: {value}", { value: messageOf(error) }), 'error'); return }
      finally { setBusy(false) }
    }
    state.resolve({ ok: true, skill: written })
    setState(null)
  }
  const toggle = (key: string): void => setState((current) => {
    if (!current) return current
    const checked = new Set(current.checked)
    if (checked.has(key)) checked.delete(key)
    else checked.add(key)
    return { ...current, checked }
  })
  const column = (title: string, hint: string, rows: EnvReviewRow[]): ReactNode => <section className="env-review-column" aria-label={title}>
    <h3>{title}<span className="env-review-count">{rows.length}</span></h3>
    <p className="env-review-hint">{hint}</p>
    {rows.length === 0 ? <p className="env-review-empty">{t("None")}</p> : <ul className="env-review-list">{rows.map((row) => <li key={row.key}>
      <label className="env-review-row">
        <input type="checkbox" checked={state?.checked.has(row.key) ?? false} disabled={busy} onChange={() => toggle(row.key)} />
        <span className="env-review-main">
          <b className="mono">{row.key}</b>
          <span className="env-review-meta">{row.confidence ? t(" · confidence {confidence}", { confidence: row.confidence }) : ''}{row.description ? ` · ${row.description}` : ''}</span>
          {row.obtain && <span className="env-review-meta mono">{t("Source:")} {row.obtain}</span>}
          {row.evidence.length > 0 && <span className="env-review-meta">{t("Evidence:")} {row.evidence.slice(0, 2).join('; ')}</span>}
        </span>
      </label>
    </li>)}</ul>}
  </section>
  const envReviewElement = state && <FocusTrapDialog className="modal-layer above-sheet" label={t("Confirm required keys")} onEscape={() => void finish(false)} escapeDisabled={busy}>
    <div className="modal-card env-review-modal">
      <div className="modal-head"><div><span className="eyebrow">{t("Pre-publish check")}</span><h2>{t("Which keys does this skill require?")}</h2></div><button className="ico-btn" onClick={() => void finish(false)} disabled={busy} aria-label={t("Close key confirmation")}><Icon name="x" size={16} /></button></div>
      <p className="modal-copy">{t("Select the keys this skill actually requires. Only variable names and purposes are saved — never secret values. Leave everything unchecked if no keys are needed.")}</p>
      <div className="env-review-columns">
        {column(t("Declared"), t("Present in SKILL.md and confirmed by scan"), state.review.declared)}
        {column(t("Detected, not declared"), t("Referenced in code or dependencies; consider declaring"), state.review.detectedUndeclared)}
        {column(t("Declared, not detected"), t("May be read implicitly by an SDK; keep if still needed"), state.review.declaredUndetected)}
      </div>
      <div className="modal-actions"><button className="btn btn-ghost" onClick={() => void finish(false)} disabled={busy}>{t("Cancel")}</button><button className="btn btn-primary" onClick={() => void finish(true)} disabled={busy}>{busy ? t("Saving…") : t("Confirm & Continue")}</button></div>
    </div>
  </FocusTrapDialog>
  return { reviewEnvDeclarations, envReviewElement: <MotionPresence>{envReviewElement}</MotionPresence> }
}

function localManagedSkillId(skill: LocalSkill): string { return skill.marketplaceLocalId ?? skill.id }
let aiAnalysisJobSequence = 0
// 「AI 分析」 runs from module scope (#181): it keeps going after the detail
// sheet unmounts and writes only through the store and the native bridge.
const aiAnalysisEnvironment: AiAnalysisEnvironment = {
  currentUserId: () => useStore.getState().currentUser?.id ?? null,
  readSpace: readAuthSpace,
  findSkill: (serverId, accountUserId) => useStore.getState().skills.find((item) => (
    item.serverId === serverId && item.serverOwnerId === accountUserId && !item.accountSyncRequired
  )),
  beginJob: (job) => {
    useStore.getState().startAiAnalysisJob(job)
    return useStore.getState().aiAnalysisJobs[job.key]?.id === job.id
  },
  endJob: (key, jobId) => useStore.getState().finishAiAnalysisJob(key, jobId),
  readLocalSkillMd: (skill) => readSkillMd(localManagedSkillId(skill)),
  fetchSource: async (serverId, space) => (await apiGetSkillSource(serverId, space)).skillMd,
  fetchServerProfile: async (serverId, space) => {
    const remote = await apiGetSkill(serverId, space)
    return {
      displayName: remote.displayName,
      description: remote.description ?? null,
      category: remote.category ?? null,
      labels: remote.labels ?? [],
      triggerScenarios: remote.triggerScenarios ?? [],
    }
  },
  analyze: (serverId, skillMd, expectedProfile, space) => apiAnalyzeSkill(serverId, skillMd, { expectedProfile, space: space }),
  writeLocalProfile: async (skill, profile, space) => {
    await updateSkillProfile(localManagedSkillId(skill), {
      serverId: skill.serverId,
      serverOwnerId: skill.serverOwnerId,
      displayName: profile.displayName,
      description: profile.description,
      category: profile.category,
      labels: profile.labels,
      triggerScenarios: profile.fitScenarios,
      compatibleAgents: skill.compatibleAgents,
      version: skill.version,
    }, space)
  },
  replaceSkill: (currentId, updated) => useStore.getState().replaceSkill(currentId, updated),
  notify: (message, kind) => toast(message, kind),
  requestReadback: requestLibrarySync,
  isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
  newJobId: () => `ai-analysis-${Date.now()}-${++aiAnalysisJobSequence}`,
  now: () => Date.now(),
}
function isMarketplaceCatalogSource(skill: LocalSkill): boolean {
  return skill.visibility === 'public'
    && skill.marketplaceStatus === 'approved'
    && skill.marketplaceSkillMd !== undefined
}

/**
 * Detail header title (design-system SkillDetailPage), for store and local Skills alike:
 * the original `name` is the title with the store badges, the friendly `displayName` the
 * subtitle — swapped when the user prefers AI titles, exactly as rows and cards do.
 */
function isTeamDetailSkill(skill: LocalSkill): boolean {
  return Boolean(skill.teamSharedFrom) && !isMarketplaceCatalogSource(skill)
}

function SkillDetailTitle({ skill, onCopyName, problem: problemButton }: { skill: LocalSkill; onCopyName: () => void; problem?: ReactNode }) {
  useI18n()
  const preference = useStore((state) => state.skillTitlePreference)
  const title = skillListText(skill, preference)
  // Team Skills show the version as a brand mono tag right after the name (#295 board 9).
  const version = isTeamDetailSkill(skill) ? skillVersionDisplay(skill).label : null
  // Quick access (#325) pins Skills of 「我的 Skills」, not store or team previews.
  const pinnable = useStore((state) => state.skills.some((item) => item.id === skill.id)) && !isMarketplaceCatalogSource(skill) && !isTeamDetailSkill(skill)
  return <>
    <div className="sh-title-row">
      <h2 className="sh-store-title"><span className={preference === 'skill-name' ? 'skill-primary-name' : undefined} title={title.primary}>{title.primary}</span><MarketplaceBadges badges={skill.marketplaceBadges} />{version && <span className="sh-title-version mono">{version}</span>}</h2>
      <div className="sh-title-actions">
        <TeamSkillUpdateButton skill={skill} />
        <button type="button" className="rawname sh-store-copy" title={t("Copy skill name: {name}", { name: skill.name })} aria-label={t("Copy skill name {name}", { name: skill.name })} onClick={onCopyName}><Icon name="doc" size={16} /></button>
        {pinnable && <SkillQuickAccessButton skill={skill} />}
        {problemButton}
      </div>
    </div>
    <p className={`sh-store-subtitle${title.secondary ? preference === 'ai-title' ? ' mono' : '' : ' placeholder'}`} title={title.secondary || undefined}>{title.secondary || UNANALYSED_SKILL_NAME}</p>
    {skill.teamUnshared && <p>{t("Team stopped sharing · local copy kept")}</p>}
    {skill.teamUpdateStatus === 'account_mismatch' && <p>{t("Signed-in account does not match the account that acquired this skill; cannot update.")}</p>}
  </>
}

const STORE_STAT_LABEL_EN: Record<string, string> = {
  installs: 'Installs',
  users: 'Active Users',
  downloads: 'Downloads',
  listed: 'Published',
}

/** Four-up stats strip; a value the Server did not report is not shown. */
function StoreDetailFacts({ skill }: { skill: LocalSkill }) {
  useI18n()
  const stats = storeDetailStats(skill)
  return <>
    {stats.length > 0 && <dl className="sh-store-stats" aria-label={t("Skill metrics")}>
      {stats.map((stat) => <div key={stat.key} className="sh-store-stat">
        <dt><span className="sh-store-stat-icon" aria-hidden="true"><Icon name={stat.icon} size={13} strokeWidth={1.75} /></span>{STORE_STAT_LABEL_EN[stat.key] ?? stat.label}</dt>
        <dd>{stat.value}</dd>
      </div>)}
    </dl>}
  </>
}

/** `来源 · 作者 <UserChip> · 更新于 <time> · 来源 <link>` under the description, for every Skill (#289 board 1, #330). */
function SkillOriginLineView({ skill }: { skill: LocalSkill }) {
  useI18n()
  const currentUserId = useStore((state) => state.currentUser?.id ?? null)
  const teams = useStore((state) => state.teams)
  const teamName = skill.teamSharedFrom ? teams.find((team) => team.id === skill.teamSharedFrom)?.name : undefined
  const line = skillOriginLine(skill, { currentUserId, teamName, storeListing: isMarketplaceCatalogSource(skill) })
  return <p className="sh-origin">
    <span className="sh-origin-source">{line.source}</span>
    {line.author && <><span className="sh-origin-dot" aria-hidden="true">·</span><span className="sh-origin-author">{t(line.author.label)}<UserChip name={line.author.name} me={line.author.me} /></span></>}
    {line.updated && <><span className="sh-origin-dot" aria-hidden="true">·</span><span className="sh-origin-updated">{t("Updated")} {line.updated}</span></>}
    <SourceUrlLink url={skill.sourceUrl} leadingDot onOpen={(href) => void openUrl(href).catch((reason: unknown) => toast(messageOf(reason), 'error'))} />
  </p>
}

/**
 * Red 28px icon next to the title when an Agent projection is broken or the Skill's
 * data is unavailable (#289 board 1). Opens a small non-modal dialog with the
 * explanation, 「重新修复」 (the guarded install repair, for every broken Agent) and
 * 「复制诊断信息」. Escape / outside click close it and return focus to the icon.
 */
function SkillProblemButton({ skill, onRepair }: { skill: LocalSkill; onRepair: (agents: string[]) => void }) {
  useI18n()
  const lastRun = useStore((state) => state.lastRunFailures[skill.id] ?? null)
  const [open, setOpen] = useState(false)
  const inspectorActive = useInspectorDismiss(() => setOpen(false))
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null)
  const rootRef = useRef<HTMLSpanElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const broken = orderedAgentEntries(skill.agents).filter(([, status]) => status === 'broken').map(([agent]) => agent)
  const count = broken.length + (skill.isOrphan ? 1 : 0)
  useEffect(() => { setOpen(false) }, [skill.id])
  useLayoutEffect(() => {
    if (!open) { setCoords(null); return }
    const position = (): void => {
      const trigger = buttonRef.current
      const panel = panelRef.current
      if (!trigger || !panel) return
      setCoords(computePopoverPosition(trigger.getBoundingClientRect(), panel.getBoundingClientRect(), {
        preferredSide: 'bottom',
        align: 'end',
        gap: 6,
        margin: 12,
      }))
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open])
  useEffect(() => {
    if (!open) return
    panelRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    const closeOutside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !panelRef.current?.contains(target)) setOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [open])
  if (count === 0 || skill.isSystem) return null
  const projection = broken.length > 0
  const copyDiagnostics = (): void => {
    void listRunHistory(localManagedSkillId(skill), useStore.getState().currentUser?.id ?? null)
      .catch(() => [])
      .then((runs) => navigator.clipboard.writeText(`${skillDiagnosticsText(skill, lastRun)}${runs.length ? `\nRecent runs:\n${runs.slice(0, 5).map((run) => `  ${new Date(run.at).toLocaleString()} · ${run.outcome === 'ok' ? 'Succeeded' : t("Failed ({value})", { value: run.message ?? 'unknown reason' })}`).join('\n')}` : ''}`))
      .then(() => toast(t("Diagnostics copied")))
      .catch((error: unknown) => toast(t("Copy failed: {value}", { value: messageOf(error) }), 'error'))
  }
  return <span className="sh-problem" ref={rootRef}>
    <button ref={buttonRef} type="button" className="sh-problem-button" aria-label={t("{count} {value2}, view details", { count: count, value2: count === 1 ? 'issue' : 'issues' })} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((value) => !value)}><Icon name="circle-alert" size={16} /></button>
    <MotionPresence>{open && inspectorActive && createPortal(
      <MotionSurface><div
        ref={panelRef}
        className="sh-problem-popover"
        role="dialog"
        aria-modal="false"
        aria-label={t("Issue details")}
        data-nested-popover
        style={coords ? { left: coords.left, top: coords.top } : { left: -9999, top: -9999, visibility: 'hidden' }}
      >
        <b className="sh-problem-title"><Icon name="circle-alert" size={14} />{projection ? t("Projection not refreshed") : t("Skill metadata unavailable")}</b>
        <p>{projection
          ? t("Projection identity, permissions, or link is invalid. SkillHub preserved the existing folder without overwriting.")
          : t("SkillHub cannot read this skill’s metadata right now. Local files and agent links remain untouched.")}</p>
        {projection && <p className="sh-problem-agents">{broken.map((agent) => agentDisplayName(agent)).join(', ')}</p>}
        <div className="sh-problem-actions">
          {projection && skill.localPath && <button type="button" className="btn btn-obsidian btn-sm" onClick={() => { setOpen(false); onRepair(broken) }}><Icon name="wrench" size={12} />{t("Retry Repair")}</button>}
          <button type="button" className="btn btn-white btn-sm" onClick={copyDiagnostics}><Icon name="copy" size={12} />{t("Copy Diagnostics")}</button>
        </div>
      </div></MotionSurface>,
      document.body,
    )}</MotionPresence>
  </span>
}

function isPublicMarketplaceSource(skill: LocalSkill): boolean {
  return isMarketplaceCatalogSource(skill)
    && !canManageSkillAsset(skill)
    && !skill.teamSharedFrom
}
function sameAgentPreflightState(left: ImportSkillPreflight, right: ImportSkillPreflight): boolean {
  const targetState = (plan: ImportSkillPreflight) => plan.sources.map((source) => ({
    agentKey: source.agentKey,
    path: source.path,
    canonicalPath: source.canonicalPath,
    fingerprint: source.fingerprint,
    matchesSelected: source.matchesSelected,
  }))
  return left.hasConflicts === right.hasConflicts
    && JSON.stringify(targetState(left)) === JSON.stringify(targetState(right))
}

type SkillDetailMode = 'overlay' | 'workspace'

function SkillDetailSheet({ skillId, tab, focus, mode = 'overlay' }: { skillId: string; tab: SkillDetailTab; focus?: SkillDetailFocus; mode?: SkillDetailMode }) {
  useI18n()
  const profile = useSpaceCapabilities().profile
  const {
    skills, teamSkills, marketplaceSkills, setSkills, setMarketplaceSkills, replaceSkill: replaceSkillInStore,
    closeSheet, setSheetTab, currentUser, promptForAuth, teams, activeTeamId, view,
  } = useStore(useShallow(selectSkillDetailSheetState))
  const skill = resolveSkillFromSources(skillId, view === 'team-skills' ? teamSkills ?? [] : skills, marketplaceSkills)
  const sourceSpace = useStore(state => state.authSpace)
  const libraryEntries = useStore(state => state.libraryEntries)
  const versionSpace = useStore(state => state.authSpace ?? state.activeSpace)
  const [expandedDescriptions, setExpandedDescriptions] = useState<Set<string>>(new Set())
  const descriptionExpanded = expandedDescriptions.has(skillId)
  const [descriptionOpen, setDescriptionOpen] = useState(false)
  useLayoutEffect(() => {
    setDescriptionOpen(false)
  }, [skillId])
  const unanalysed = profile === 'selfhost' && skill?.serverAnalysisStatus === 'unanalysed'
  const detailTabs = TABS.filter((item) => item.key === 'logs'
    ? Boolean(skill && (skill.localPath || skill.isSystem) && currentUser)
    : !skill?.isSystem || item.key === 'profile' || item.key === 'details')
  const [installOpen, setInstallOpen] = useState(false)
  const [marketUpdateOpen, setMarketUpdateOpen] = useState(false)
  const [marketBusy, setMarketBusy] = useState(false)
  const [teamKeyFocus, setTeamKeyFocus] = useState<{ skillId: string; teamId: string } | null>(null)
  const [storeSubmitRequest, setStoreSubmitRequest] = useState<string | null>(null)
  const [selfhostStoreSkill, setSelfhostStoreSkill] = useState<string | null>(null)
  const consumeStoreRequest = useCallback(() => setStoreSubmitRequest(null), [])
  const [sourceCheck, setSourceCheck] = useState<{ id: string; space: SpaceHandle | null; pending: boolean; error: string | null } | null>(null)
  const [installStep, setInstallStep] = useState<InstallStep>('agents')
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentsLoading, setAgentsLoading] = useState(true)
  const [selectedAgents, setSelectedAgents] = useState<string[]>([])
  const [installPreflight, setInstallPreflight] = useState<ImportSkillPreflight | null>(null)
  const [installPreflightLoading, setInstallPreflightLoading] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<SkillConfirmation>(null)
  const [unmanageOpen, setUnmanageOpen] = useState(false)
  const [lifecycleBusy, setLifecycleBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [syncBusy, setSyncBusy] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [manageMenuOpen, setManageMenuOpen] = useState(false)
  const inspectorActive = useInspectorDismiss(() => setManageMenuOpen(false))
  const [manageMenuCoords, setManageMenuCoords] = useState<{ left: number; top: number } | null>(null)
  const manageBtnRef = useRef<HTMLButtonElement>(null)
  const managePanelRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const tabListRef = useRef<HTMLDivElement>(null)
  const [tabGlider, setTabGlider] = useState<{ x: number; w: number; ready: boolean }>({ x: 0, w: 0, ready: false })
  const snapshotIntent = useRef<string | null>(null)
  const [snapshotRequest, setSnapshotRequest] = useState(0)
  const [versionDialogBusy, setVersionBusy] = useState(false)
  const headerVersionTask = useVersionCreateTask(skill ? localManagedSkillId(skill) : '')
  const versionBusy = versionDialogBusy || versionTaskBlocks(headerVersionTask)
  const hasVersionChanges = Boolean(skill && canManageSkillAsset(skill) && skill.hasWorkingCopy)
  useLayoutEffect(() => {
    snapshotIntent.current = null
    setVersionBusy(false)
  }, [skillId, sourceSpace, currentUser?.id])
  const requestSnapshot = (): void => {
    if (headerVersionTask?.phase === 'failed') { setSheetTab('versions'); return }
    if (!skill || !canManageSkillAsset(skill) || versionBusy) return
    snapshotIntent.current = skillId
    setSnapshotRequest((value) => value + 1)
    setSheetTab('versions')
    tabRefs.current[detailTabs.findIndex((item) => item.key === 'versions')]?.focus()
  }
  const consumeSnapshotIntent = (): boolean => {
    const requested = snapshotIntent.current === skillId
    snapshotIntent.current = null
    return requested
  }
  const agentLoadGenerationRef = useRef(0)
  const installIntentRef = useRef<{ scope: SessionScope; promise: Promise<string | undefined> } | null>(null)
  const ensureMarketplaceInstallIntent = async (scope: SessionScope = captureSessionScope()): Promise<string | undefined> => {
    const expectedSpace = await requireSessionSpace(scope)
    if (!skill || !isMarketplaceCatalogSource(skill) || !skill.serverId) return undefined
    if (!installIntentRef.current || !sessionScopeMatches(installIntentRef.current.scope)) {
      installIntentRef.current = { scope, promise: apiCreateMarketplaceInstallIntent(
        skill.serverId,
        `app:${crypto.randomUUID()}`,
        'app', 'agent', expectedSpace,
      ).then((intent) => intent?.id).catch(() => undefined) }
    }
    return installIntentRef.current.promise
  }
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    const nextIndex = nextRovingIndex(index, detailTabs.length, event.key, 'horizontal')
    if (nextIndex === null) return
    event.preventDefault()
    const nextTab = detailTabs[nextIndex]
    if (!nextTab) return
    setSheetTab(nextTab.key)
    tabRefs.current[nextIndex]?.focus()
  }
  async function openInstall(preferredAgents?: string[]): Promise<void> {
    setActionError(null); setInstallPreflight(null); setInstallOpen(true); setInstallStep('agents')
    void ensureMarketplaceInstallIntent().catch(() => undefined)
    const generation = ++agentLoadGenerationRef.current
    setAgentsLoading(true)
    try {
      const detected = await getInstalledAgents()
      if (generation !== agentLoadGenerationRef.current) return
      setAgents(detected)
      const availableAgentKeys = detectedAgentOptions(detected).filter(agentAcceptsSkillWrites).map((agent) => agent.key)
      setSelectedAgents(preferredAgents
        ? availableAgentKeys.filter((key) => preferredAgents.includes(key))
        : availableAgentKeys)
    } catch (error: unknown) {
      if (generation !== agentLoadGenerationRef.current) return
      setAgents([])
      setSelectedAgents([])
      setActionError(messageOf(error))
    } finally {
      if (generation === agentLoadGenerationRef.current) setAgentsLoading(false)
    }
  }
  useEffect(() => {
    setManageMenuOpen(false)
    setStoreSubmitRequest(null)
    setSelfhostStoreSkill(null)
  }, [skillId, view, sourceSpace, currentUser?.id])
  useLayoutEffect(() => {
    if (!manageMenuOpen) { setManageMenuCoords(null); return }
    const position = (): void => {
      const trigger = manageBtnRef.current
      const panel = managePanelRef.current
      if (!trigger || !panel) return
      setManageMenuCoords(computePopoverPosition(trigger.getBoundingClientRect(), panel.getBoundingClientRect(), {
        preferredSide: trigger.closest('.insp-actions') ? 'bottom' : 'top',
        align: 'end',
        gap: 6,
        margin: 10,
      }))
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [manageMenuOpen])
  useEffect(() => {
    if (!manageMenuOpen) return
    const closeManageMenuOutside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!manageBtnRef.current?.contains(target) && !managePanelRef.current?.contains(target)) setManageMenuOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setManageMenuOpen(false)
      manageBtnRef.current?.focus()
    }
    document.addEventListener('pointerdown', closeManageMenuOutside)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', closeManageMenuOutside)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [manageMenuOpen])
  useEffect(() => {
    if (skill?.isSystem && tab !== 'profile' && tab !== 'details') {
      setSheetTab('profile')
    }
  }, [setSheetTab, skill?.isSystem, tab])
  useEffect(() => {
    const generation = ++agentLoadGenerationRef.current
    let active = true
    setAgentsLoading(true)
    void getInstalledAgents()
      .then((detected) => { if (active && generation === agentLoadGenerationRef.current) setAgents(detected) })
      .catch(() => { if (active && generation === agentLoadGenerationRef.current) setAgents([]) })
      .finally(() => { if (active && generation === agentLoadGenerationRef.current) setAgentsLoading(false) })
    return () => {
      active = false
      if (generation === agentLoadGenerationRef.current) agentLoadGenerationRef.current += 1
    }
  }, [skillId])
  useEffect(() => {
    if (!focus) return
    if (focus.startsWith('run:')) return
    if (focus === 'sync') { setConfirmation('sync'); setSheetTab('profile'); return }
    if (focus === 'install' || focus.startsWith('install:')) {
      const preferredAgent = focus.startsWith('install:') ? focus.slice('install:'.length) : null
      void openInstall(preferredAgent ? [preferredAgent] : undefined)
      return
    }
    if (focus === 'delete') {
      setDeleteError(null)
      setConfirmation('delete')
      return
    }
    const targetTab: SkillDetailTab = focus === 'env' || focus.startsWith('env:') ? 'environment' : 'profile'
    if (tab !== targetTab) {
      setSheetTab(targetTab)
      return
    }
    if (focus.startsWith('env:')) return
    const frame = window.requestAnimationFrame(() => {
      const body = bodyRef.current
      const section = focus.startsWith('comment:') ? 'discuss' : focus.startsWith('share:') ? 'share' : focus
      const target = body?.querySelector<HTMLElement>(`#skill-detail-${section}`)
      if (!body || !target) return
      body.scrollTo({
        top: containedScrollTop(body.scrollTop, body.getBoundingClientRect().top, target.getBoundingClientRect().top),
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [focus, setSheetTab, skillId, tab])
  const { reviewEnvDeclarations, envReviewElement } = useEnvDeclarationReview()
  const capabilities = useSpaceCapabilities()
  const offlineAt = useCatalogOffline()
  const sourceCheckId = skill ? localManagedSkillId(skill) : ''
  const sourceUnknown = Boolean(skill?.localPath && (skill.acquisitionSource === 'team' || skill.acquisitionSource === 'marketplace' || skill.catalogOrigin) && (skill.sourceModifiedFiles == null || skill.sourcePackageReady === false))
  const sourceChecking = sourceUnknown && (sourceCheck?.id !== sourceCheckId || sourceCheck.space !== sourceSpace || sourceCheck.pending)
  // The retained Inspector can outlive its source when navigation changes.
  // Every hook must still run on that render, even if the Skill is missing.
  const organizer = useStore((state) => state.organizer)
  const organizerReady = useStore((state) => Boolean(state.organizerAccount))
  const skillInLibrary = useStore((state) => state.skills.some((item) => item.id === skillId))
  const activeTabIndex = Math.max(0, detailTabs.findIndex((item) => item.key === tab))
  const keyAttention = skill && !skill.isSystem ? envDepsNeedingAttention(skill.envDeps.filter(dependency => !dependency.pending)) : 0
  useLayoutEffect(() => {
    if (!skill) return
    const updateGlider = (): void => {
      const btn = tabRefs.current[activeTabIndex]
      if (!btn) { setTabGlider((current) => (current.ready ? { ...current, ready: false } : current)); return }
      setTabGlider({ x: btn.offsetLeft, w: btn.offsetWidth, ready: true })
    }
    updateGlider()
    const list = tabListRef.current
    if (!list || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateGlider)
    observer.observe(list)
    return () => observer.disconnect()
  }, [activeTabIndex, detailTabs.length, skill?.id, hasVersionChanges, keyAttention])
  useEffect(() => {
    if (!sourceUnknown) return
    const scope = captureSessionScope()
    let active = true
    const userId = currentUser?.id
    const current = (): boolean => active && sessionScopeMatches(scope) && readAuthSpace() === sourceSpace && useStore.getState().currentUser?.id === userId
    setSourceCheck({ id: sourceCheckId, space: sourceSpace, pending: true, error: null })
    void requireSessionSpace(scope).then(() => getSkillSourceDiff(sourceCheckId)).then(async () => getLocalSkill(sourceCheckId, await requireSessionSpace(scope))).then(async updated => {
      await requireSessionSpace(scope)
      if (current()) {
        if (updated) replaceSkill(updated)
        setSourceCheck({ id: sourceCheckId, space: sourceSpace, pending: false, error: null })
      }
    }).catch(async (e: unknown) => {
      if (!current()) return
      const updated = await getLocalSkill(sourceCheckId, await requireSessionSpace(scope)).catch(() => null)
      await requireSessionSpace(scope)
      if (current()) {
        if (updated) replaceSkill(updated)
        setSourceCheck({ id: sourceCheckId, space: sourceSpace, pending: false, error: userMessage(e) })
      }
    }).catch(() => undefined)
    return () => { active = false }
  }, [sourceCheckId, sourceUnknown, currentUser?.id, sourceSpace])
  if (!skill) return null
  const sourceUpdateReason = sourceUpdateBlockReason(skill, sourceChecking)
  const versionDisplay = skillVersionDisplay(skill)
  const updateVisual = skillUpdateVersions(skill)
  const managedSkillId = localManagedSkillId(skill)
  const marketAction = marketplaceAction(skill)
  const acquireFromStore = async (update = false): Promise<void> => {
    const scope = captureSessionScope()
    if (update && sourceUpdateReason) { toast(sourceUpdateReason, 'error'); return }
    if (catalogOfflineAt()) { toast(CATALOG_INSTALL_OFFLINE, 'error'); return }
    if (marketBusy || !skill.serverId) return
    setMarketBusy(true)
    let receipt: string | undefined
    try {
      const acquisitionSpace = await requireSessionSpace(scope)
      const detail = await apiGetMarketplaceSkill(skill.serverId, acquisitionSpace)
      if (!sessionScopeMatches(scope)) return
      if (!update) receipt = await apiCreateMarketplaceInstallIntent(skill.serverId, `app:${crypto.randomUUID()}`, 'app', 'join', acquisitionSpace).then(value => value?.id).catch(() => undefined)
      await requireSessionSpace(scope)
      const local = await acquireMarketplaceSkill({ ...skill, version: detail.version.version, marketplacePackageSha256: detail.version.packageSha256 ?? undefined }, {
        spaceId: acquisitionSpace.spaceId,
        currentUserId: scope.accountId ?? undefined, localSkills: () => getLocalSkills(acquisitionSpace), download: (id) => apiDownloadMarketplacePackage(id, acquisitionSpace), importPackage: (data) => importSkillPackage(data, acquisitionSpace),
        isCurrent: () => sessionScopeMatches(scope),
      }, update)
      await requireSessionSpace(scope)
      if (!sessionScopeMatches(scope)) return
      replaceSkillInStore(local.id, local, true)
      setMarketUpdateOpen(false)
      if (receipt) void apiFinishMarketplaceInstallIntent(receipt, 'completed', skill.serverId, acquisitionSpace).catch(() => undefined)
      toast(update ? t("Skill updated") : t("Added to My Skills"))
      if (!update) offerKeyInstallGuide(local)
    } catch (error: unknown) { if (await sessionSpaceMatches(scope)) { if (receipt) void apiFinishMarketplaceInstallIntent(receipt, 'failed', skill.serverId, scope.space ?? undefined).catch(() => undefined); toast(messageOf(error), 'error') } }
    finally { if (await sessionSpaceMatches(scope)) setMarketBusy(false) }
  }

  const replaceSkill = (updated: LocalSkill): void => {
    // Atomically retarget the open sheet when a remote-only asset receives its
    // real local id, preserving the mounted install modal and completion state.
    replaceSkillInStore(skill.id, updated)
  }
  // Managed folder identity can differ from the Agent-facing Skill name for
  // downloaded/team assets. Always refresh by the immutable local id so an
  // uninstall or projection repair cannot leave the card in a stale state.
  const localSkill = async (localId = managedSkillId): Promise<LocalSkill | undefined> => {
    const scope = captureSessionScope()
    const refreshed = await getLocalSkill(localId, await requireSessionSpace(scope))
    await requireSessionSpace(scope)
    if (!sessionScopeMatches(scope)) return undefined
    if (!refreshed) return undefined
    const current = useStore.getState().skills.find((item) => item.id === localId)
    return current ? reconcileLocalSkillRefresh(current, refreshed) : refreshed
  }
  const refreshLocal = async (localId = managedSkillId): Promise<void> => {
    const scope = captureSessionScope()
    const updated = await localSkill(localId)
    await requireSessionSpace(scope)
    if (sessionScopeMatches(scope) && updated) replaceSkill(updated)
  }
  const restoreMarketplaceStateAfterRollback = async (scope: SessionScope): Promise<void> => {
    const restored = await localSkill(skill.marketplaceReplacementLocalId)
    await requireSessionSpace(scope)
    if (!sessionScopeMatches(scope)) return
    if (restored) {
      const currentSkills = useStore.getState().skills
      setSkills(currentSkills.map((item) => item.id === restored.id ? restored : item))
    }
    const currentMarketplace = useStore.getState().marketplaceSkills
    setMarketplaceSkills(currentMarketplace.map((item) => item.id === skill.id
      ? { ...skill, installCount: Math.max(skill.installCount, item.installCount) }
      : item))
  }
  const reviewInstall = async (): Promise<void> => {
    const scope = captureSessionScope()
    if (selectedAgents.length === 0) return
    setActionError(null)
    setInstallPreflight(null)
    const preflightLocalId = skill.marketplaceReplacementLocalId
      ?? (skill.localPath ? managedSkillId : null)
    if (!preflightLocalId) {
      setInstallStep('confirm')
      return
    }
    setInstallPreflightLoading(true)
    try {
      await requireSessionSpace(scope)
      const plan = await preflightInstallSkill(preflightLocalId, selectedAgents, await requireSessionSpace(scope))
      await requireSessionSpace(scope)
      if (!sessionScopeMatches(scope)) return
      setInstallPreflight(plan)
      setInstallStep('confirm')
    } catch (error: unknown) {
      if (await sessionSpaceMatches(scope)) setActionError(messageOf(error))
    } finally {
      if (await sessionSpaceMatches(scope)) setInstallPreflightLoading(false)
    }
  }
  const executeInstall = async (): Promise<void> => {
    const scope = captureSessionScope()
    if (!skill.localPath && isMarketplaceCatalogSource(skill) && catalogOfflineAt()) {
      setActionError(CATALOG_INSTALL_OFFLINE)
      return
    }
    if (selectedAgents.length === 0) return
    setInstallStep('running'); setActionError(null)
    let replacementRecoveryId: string | undefined
    let marketplaceIntentId: string | undefined
    // Set only when this run downloaded the package (a store or team acquisition).
    let acquired: { id: string; acquisitionSource: string; envDeps: LocalSkill['envDeps'] } | null = null
    try {
      const installSpace = await requireSessionSpace(scope)
      marketplaceIntentId = await ensureMarketplaceInstallIntent(scope)
      await requireSessionSpace(scope)
      let localId = managedSkillId
      let currentAsset = skill
      if (!skill.localPath && skill.teamSharedFrom && !isMarketplaceCatalogSource(skill)) {
        currentAsset = await acquireTeamSkill(skill, currentUser?.id ?? '', skill.teamSharedFrom, installSpace)
        await requireSessionSpace(scope)
        localId = currentAsset.id
        acquired = { id: localId, acquisitionSource: 'team', envDeps: currentAsset.envDeps }
        replaceSkillInStore(skill.id, currentAsset, true)
      } else if (!skill.localPath) {
        if (!skill.serverId) throw new Error(t("This skill is missing a server ID and cannot be downloaded"))
        const serverOwnerId = skill.serverOwnerId ?? currentUser?.id
        if (!serverOwnerId) throw new Error(t("This skill is missing server ownership info and cannot be safely downloaded"))
        const marketplaceInstall = isMarketplaceCatalogSource(skill)
        const acquisitionSource = marketplaceInstall ? 'marketplace' : skill.teamSharedFrom ? 'team' : 'local'
        if (acquisitionSource === 'team' && !currentUser?.id) {
          throw new Error(t("Sign in before installing team skills"))
        }
        const packageData = marketplaceInstall
          ? await apiDownloadMarketplacePackage(skill.serverId, installSpace)
          : await apiDownloadSkillPackage(skill.serverId, installSpace, skill.teamSharedFrom)
        await requireSessionSpace(scope)
        if (marketplaceInstall) {
          if (!skill.marketplacePackageSha256) {
            throw new Error(t("Store release is missing a package checksum. Refresh and try again."))
          }
          if (packageData.sha256.toLowerCase() !== skill.marketplacePackageSha256.toLowerCase()
            || packageData.version !== skill.version) {
            throw new Error(t("Store version changed; nothing was installed. Refresh and confirm again."))
          }
        }
        const downloadedSkill = { ...skill, installCount: skill.installCount + 1 }
        const imported = await importSkillPackage({
          skillId: skill.marketplaceReplacementLocalId
            ?? remoteManagedSkillId(skill.name, skill.serverId, marketplaceInstall ? installSpace.spaceId : undefined),
          name: skill.name,
          packageBase64: packageData.base64, expectedSha256: packageData.sha256,
          sourceVersionId: 'versionId' in packageData ? packageData.versionId as string | undefined : undefined,
          serverId: skill.serverId, serverOwnerId, displayName: skill.displayName, description: skill.description,
          sourceUrl: skill.sourceUrl, category: skill.category, labels: skill.labels, version: packageData.version,
          teamId: skill.teamSharedFrom, teamIds: Object.keys(skill.sharedTo), isOwn: skill.isOwn,
          acquisitionSource,
          catalogOrigin: marketplaceInstall ? OFFICIAL_ENDPOINTS.catalogOrigin.replace(/\/+$/, '') : undefined,
          acquiredByUserId: acquisitionSource === 'team' ? currentUser?.id : undefined,
          replaceExistingMarketplace: marketplaceInstall
            && Boolean(skill.marketplaceReplacementLocalId),
          installCount: downloadedSkill.installCount, createdAt: skill.createdAt, updatedAt: skill.updatedAt,
          triggerScenarios: skill.fitScenarios ?? [], compatibleAgents: skill.compatibleAgents,
          envDependencies: skill.envDeps.map(({ key, description, required, sharePolicy, sharedTeams }) => ({
            key, description, required, sharePolicy, sharedTeams: sharedTeams ?? [],
          })),
        }, installSpace)
        await requireSessionSpace(scope)
        replacementRecoveryId = imported.marketplaceReplacementRecoveryId
        localId = imported.id
        acquired = { id: imported.id, acquisitionSource: imported.acquisitionSource ?? acquisitionSource, envDeps: imported.envDeps }
        currentAsset = hydrateDownloadedSkill(downloadedSkill, imported)
        replaceSkillInStore(skill.id, currentAsset, true)
      }

      const plan = await preflightInstallSkill(localId, selectedAgents, await requireSessionSpace(scope))
      await requireSessionSpace(scope)
      if (replacementRecoveryId
        && plan.sources.length > 0
        && (!installPreflight || !sameAgentPreflightState(installPreflight, plan))) {
        await rollbackMarketplaceReplacement(replacementRecoveryId, await requireSessionSpace(scope))
        await requireSessionSpace(scope)
        if (!sessionScopeMatches(scope)) return
        replacementRecoveryId = undefined
        await restoreMarketplaceStateAfterRollback(scope)
        if (!sessionScopeMatches(scope)) return
        setInstallPreflight(plan)
        setActionError(t("Store release differs from an existing skill with the same name in your agent. Confirm to back up and install."))
        setInstallStep('confirm')
        return
      }
      if (!replacementRecoveryId && plan.sources.length > 0 && installPreflight?.planDigest !== plan.planDigest) {
        setInstallPreflight(plan)
        setInstallStep('confirm')
        return
      }
      await installSkill(localId, selectedAgents, {
        replaceConflicts: plan.hasConflicts,
        planDigest: plan.planDigest,
      }, await requireSessionSpace(scope))
      if (!sessionScopeMatches(scope)) return
      const refreshed = await localSkill(localId)
      await requireSessionSpace(scope)
      refreshTeamSkillKeys(currentAsset, installSpace, currentUser?.id)
      if (refreshed) replaceSkillInStore(localId, reconcileLocalSkillRefresh(currentAsset, refreshed), true)
      setInstallStep('done')
      if (marketplaceIntentId) void apiFinishMarketplaceInstallIntent(marketplaceIntentId, 'completed', skill.serverId, installSpace).catch(() => undefined)
      toast(t("\"{displayName}\" installed", { displayName: skill.displayName }))
      // Store and team installs join the account library right away.
      requestLibrarySync()
      if (acquired) offerKeyInstallGuide(acquired)
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope)) return
      if (marketplaceIntentId) void apiFinishMarketplaceInstallIntent(marketplaceIntentId, 'failed', skill.serverId, scope.space ?? undefined).catch(() => undefined)
      let message = messageOf(error)
      if (replacementRecoveryId) {
        try {
          await rollbackMarketplaceReplacement(replacementRecoveryId, await requireSessionSpace(scope))
          await requireSessionSpace(scope)
          if (!sessionScopeMatches(scope)) return
          await restoreMarketplaceStateAfterRollback(scope)
          if (!sessionScopeMatches(scope)) return
          message = `${message}. Previous version restored automatically`
        } catch (rollbackError: unknown) {
          if (!await sessionSpaceMatches(scope)) return
          message = `${message}. Automatic restore failed: ${messageOf(rollbackError)}`
        }
        setInstallPreflight(null)
        setInstallStep('agents')
      } else {
        setInstallStep('confirm')
      }
      setActionError(message)
    }
  }
  const remove = async (): Promise<void> => {
    const scope = captureSessionScope()
    if (lifecycleBusy) return
    setLifecycleBusy(true)
    try { await uninstallSkill(managedSkillId, await requireSessionSpace(scope)); await requireSessionSpace(scope); if (!sessionScopeMatches(scope)) return; await refreshLocal(); await requireSessionSpace(scope); if (!sessionScopeMatches(scope)) return; setConfirmation(null); toast(t("Disabled in all agents; kept in SkillHub")) }
    catch (error: unknown) { if (await sessionSpaceMatches(scope)) toast(t("Disable failed: {value}", { value: messageOf(error) }), 'error') }
    finally { if (await sessionSpaceMatches(scope)) setLifecycleBusy(false) }
  }
  const syncToServer = async (announce = true): Promise<LocalSkill | null> => {
    if (!capabilities.uploads || !skill.localPath) return null
    if (!currentUser) {
      setConfirmation(null)
      promptForAuth({ reason: t("Sign in to enrich with AI and sync to cloud or teams") })
      return null
    }
    const accountUserId = currentUser.id
    const accountSpace = readAuthSpace()
    if (!accountSpace) {
      toast(t("Session expired. Sign in again."), 'error')
      return null
    }
    const jobKey = `${accountSpace.spaceId}:${accountSpace.generation}:${accountUserId}:${managedSkillId}`
    if (activeSyncJobs.has(jobKey)) {
      if (announce) toast(t("This skill is already syncing"))
      return null
    }
    activeSyncJobs.add(jobKey)
    setSyncBusy(true)
    const sessionStillMatches = (): boolean => (
      useStore.getState().currentUser?.id === accountUserId
      && readAuthSpace() === accountSpace
    )
    try {
      if (useStore.getState().librarySyncEnabled) {
        // Synced Skills become author assets from their account card, so the
        // GUI, the CLI and other devices all map to one server Skill.
        if (skill.libraryAccountId !== accountUserId || !skill.libraryEntryId) {
          requestLibrarySync()
          throw new Error(t("This skill is still syncing to your account. Try again shortly."))
        }
        const asset = await libraryAuthorAsset(managedSkillId)
        if (!sessionStillMatches()) throw new Error(t("Account switched. Try again."))
        const published = {
          ...skill,
          serverId: asset.serverId,
          serverOwnerId: asset.serverOwnerId,
          accountSyncRequired: undefined,
          teamSharedFrom: undefined,
          sharedTo: {},
          isOwn: true,
        }
        replaceSkill(published)
        if (announce) toast(t("\"{displayName}\" published to My Skills", { displayName: skill.displayName }))
        return published
      }
      if (!capabilities.ai) throw new Error(t("This server does not support legacy upload without AI; use account library sync"))
      const reviewed = await reviewEnvDeclarations(managedSkillId, skill.envDeps)
      if (!reviewed.ok) return null
      if (reviewed.skill) replaceSkill(reconcileLocalSkillRefresh(skill, reviewed.skill))
      if (!sessionStillMatches()) throw new Error(t("Account switched. Try again."))
      const [skillMd, packageData, deviceAvatarId] = await Promise.all([
        readSkillMd(managedSkillId), createSkillPackage(managedSkillId), ensureSkillAvatarIdentity(managedSkillId),
      ])
      const declaration = (await inspectSkillMarkdown(skillMd)).envDeclaration
      if (declaration.state === 'invalid') throw new Error(declaration.reason ?? t("Invalid key declarations; fix and try again"))
      if (!sessionStillMatches()) throw new Error(t("Account switched. Try again."))
      // The avatar is registered under the account's stable identity from the
      // first server-side registration on; the device id travels as an alias.
      const avatarIdentity = avatarIdentityFor(skill, currentUser.id, deviceAvatarId)
      const localSource = validateSourceUrl(skill.sourceUrl)
      const result = await apiImportSkill({
        ...(localSource.ok && localSource.value ? { sourceUrl: localSource.value } : {}),
        name: skill.name, localSkillId: avatarIdentity?.stableId ?? deviceAvatarId, aliasLocalIds: avatarIdentity?.aliasLocalIds, skillMd, compatibleAgents: skill.compatibleAgents, currentVersion: skill.version,
        envDependencies: declaration.entries,
        aiAnalysisConsent: true, packageBase64: packageData.base64, packageSha256: packageData.sha256,
      }, accountSpace)
      if (!sessionStillMatches()) throw new Error(t("Account switched; cloud link was not saved locally"))
      const updated = await updateSkillProfile(managedSkillId, {
        serverId: result.skill.id, serverOwnerId: result.skill.authorId,
        displayName: result.skill.displayName, description: result.skill.description,
        category: result.skill.category, labels: result.skill.labels,
        triggerScenarios: result.skill.triggerScenarios, compatibleAgents: result.skill.compatibleAgents,
        version: result.skill.currentVersion,
      }, accountSpace)
      if (!sessionStillMatches()) throw new Error(t("Account switched; re-sync in the active account"))
      const normalized = {
        ...updated,
        accountSyncRequired: undefined,
        teamSharedFrom: undefined,
        sharedTo: {},
        isOwn: true,
      }
      replaceSkill(normalized)
      const analysisMessage = importAnalysisMessage(result.analysis)
      if (announce) toast(t("\"{displayName}\" synced; {analysisMessage}", { displayName: result.skill.displayName, analysisMessage: analysisMessage }))
      return normalized
    } catch (error: unknown) {
      toast(t("Sync failed: {value}", { value: messageOf(error) }), 'error')
      return null
    } finally {
      activeSyncJobs.delete(jobKey)
      setSyncBusy(false)
    }
  }
  const deleteAsset = async (scope: DeleteScope): Promise<void> => {
    if (lifecycleBusy) return
    setLifecycleBusy(true)
    setDeleteError(null)
    if (scope === 'account') {
      try {
        // Online only. A rejection happens before the account is contacted.
        const outcome = await libraryDeleteFromAccount(managedSkillId)
        const result = accountDeleteResult(skill.displayName, outcome)
        if (result.kind === 'kept') {
          // Read back as still in the account: keep the dialog open to retry.
          setDeleteError(result.message)
          return
        }
        setConfirmation(null)
        if (result.kind === 'done') {
          setSkills(useStore.getState().skills.filter((item) => item.id !== managedSkillId))
          closeSheet()
          toast(result.message)
        } else {
          // Account done but this copy pending, or the account result unknown:
          // the copy stays visible until a retry or the next sync pass settles it.
          toast(result.message, 'warn')
          window.dispatchEvent(new Event('skillhub-local-changed'))
        }
        window.dispatchEvent(new Event(LIBRARY_ENTRIES_CHANGED_EVENT))
        requestLibrarySync()
      } catch (error: unknown) {
        // Nothing was sent this time; an earlier attempt's result is not known here.
        setDeleteError(t("Delete request was not sent: {value}", { value: messageOf(error) }))
      } finally { setLifecycleBusy(false) }
      return
    }
    try {
      await moveLocalSkillToRecycle({
        skill,
        currentUserId: currentUser?.id,
        deleteLocal: async () => {
          if (skill.localPath) await deleteManagedSkill(managedSkillId)
        },
      })
      setSkills(useStore.getState().skills.filter((item) => item.id !== managedSkillId))
      setConfirmation(null)
      closeSheet()
      toast(t("\"{displayName}\" moved to local Trash", { displayName: skill.displayName }))
    } catch (error: unknown) {
      toast(t("Failed to move to Trash: {value}", { value: messageOf(error) }), 'error')
    } finally { setLifecycleBusy(false) }
  }

  const installAgents = detectedAgentOptions(agents)
  const adoptionAgentNames = installPreflight
    ? Array.from(new Set(installPreflight.sources.map((source) => source.agentName)))
    : []
  const detailTeamId = skill.teamSharedFrom
    ?? (activeTeamId && skill.sharedTo?.[activeTeamId] ? activeTeamId : undefined)
  const detailTeamName = detailTeamId
    ? teams.find((team) => team.id === detailTeamId)?.name
    : undefined
  const teamDetail = isTeamDetailSkill(skill)
  const copySkillName = (): void => {
    void navigator.clipboard.writeText(skill.name).then(() => toast(t("Copied · {name}", { name: skill.name }))).catch((error: unknown) => toast(t("Copy failed: {value}", { value: messageOf(error) }), 'error'))
  }
  const isPinned = isInQuickAccess(organizer, { kind: 'skill', ref: skillOrganizerKey(skill, currentUser?.id ?? null) })
  const pinnable = skillInLibrary && !isMarketplaceCatalogSource(skill) && !isTeamDetailSkill(skill)
  const isStoreDrawer = isMarketplaceCatalogSource(skill)
  // A team projection deliberately lacks author rights and holds the pinned
  // team version. Use the matching personal copy for author actions.
  const shareSource = view === 'skills' ? skill
    : view === 'team-skills' && currentUser && skill.serverId
      && skill.serverOwnerId === currentUser.id && skill.serverAccessValidatedForUserId === currentUser.id
      ? skills.find(item => item.id === skill.id && currentOwnedServerSkillId(item, currentUser.id) === skill.serverId)
      : undefined
  const ownerActionSkill = !isStoreDrawer && skill.localPath && capabilities.teams && currentUser
    && shareSource?.localPath && canShareSkill(shareSource, currentUser.id, libraryEntries) ? shareSource : undefined
  const officialStoreFooter = Boolean(ownerActionSkill) && catalogPublishMode(profile) === 'official' && capabilities.marketplace
  const heroTitle = skill.displayName || skill.name
  const heroOrigin = detailTeamName ?? (isStoreDrawer ? (skill.authorName ?? t("Store")) : skill.acquisitionSource === 'team' ? t("Team") : t("Personal"))
  const heroLongDesc = Boolean(skill.description && skill.description.length > 78)
  const manageTrigger = (inHeader: boolean) => <button
    ref={manageBtnRef}
    type="button"
    className={inHeader ? 'ico-btn sm' : 'btn btn-white btn-sm full'}
    aria-haspopup="menu"
    aria-label={t("Manage skill")}
    title={t("Manage skill")}
    aria-expanded={manageMenuOpen}
    onClick={() => setManageMenuOpen(value => !value)}
  >
    <Icon name="more-horizontal" size={inHeader ? 14 : 12} />{!inHeader && t("Manage")}
  </button>

  const detailContent = <>
    {offlineAt && isStoreDrawer && <div className="banner banner-warn" role="status">{catalogOfflineMessage(offlineAt)} · {CATALOG_INSTALL_OFFLINE}</div>}
    <MotionPresence>{marketUpdateOpen && <ConfirmModal title={t("Update \"{displayName}\"?", { displayName: skill.displayName })} description={t("Updating from {marketplaceLocalVersion} to {version}. Current files will be backed up to Trash while keeping existing agent installs and keys.", { marketplaceLocalVersion: skill.marketplaceLocalVersion ?? "?", version: skill.version })} confirmLabel={t("Backup & Update")} busy={marketBusy} onCancel={() => setMarketUpdateOpen(false)} onConfirm={() => void acquireFromStore(true)} />}</MotionPresence>

    <div className="sh-head" {...blankDragRegion()}>
      <div className="insp-head" {...blankDragRegion()}>
        {isStoreDrawer
          ? <SkillAvatarIcon avatarUrl={skill.avatarUrl} size={32} className="skill-av sm" hasUpdate={Boolean(updateVisual)} />
          : <SkillAvatarControl key={`${skill.id}:${currentUser?.id ?? ''}`} skill={skill} hasUpdate={Boolean(updateVisual)} />}
        <h2 title={heroTitle}>{heroTitle}</h2>
        <div className="insp-actions">
          <TeamSkillUpdateButton skill={skill} />
          <SkillProblemButton skill={skill} onRepair={(brokenAgents) => void openInstall(brokenAgents)} />
          <button type="button" className="ico-btn sm" title={t("Copy slug: {name}", { name: skill.name })} aria-label={t("Copy slug {name}", { name: skill.name })} onClick={copySkillName}>
            <Icon name="copy" size={12} />
          </button>
          {pinnable && organizerReady && (
            <button type="button" className="ico-btn sm" title={isPinned ? t("Unpin") : t("Pin to Quick Access")} aria-label={isPinned ? t("Unpin from Quick Access") : t("Pin to Quick Access")} onClick={() => toggleSkillQuickAccess(skill)}>
              <Icon name="star" size={12} />
            </button>
          )}
          {skill.localPath && !skill.isSystem && (
            <button type="button" className="ico-btn sm" title={t("Delete or unmanage")} aria-label={t("Delete skill")} onClick={() => { setDeleteError(null); setConfirmation('delete') }}>
              <Icon name="trash-2" size={12} />
            </button>
          )}
          {ownerActionSkill && manageTrigger(true)}
          {(
            <button type="button" className="ico-btn sm" onClick={closeSheet} title={t("Close")} aria-label={t("Close inspector")}>
              <Icon name="x" size={13} />
            </button>
          )}
        </div>
      </div>

      {!isStoreDrawer && (
        <div ref={tabListRef} className="sh-tabs" role="tablist" aria-label={t("Skill inspector tabs")} {...blankDragRegion()}>
          {tabGlider.ready && <span className="sh-tab-glider" aria-hidden="true" style={{ width: tabGlider.w, transform: `translateX(${tabGlider.x}px)` }} />}
          {detailTabs.map((item, index) => (
            <button
              key={item.key}
              ref={(element) => { tabRefs.current[index] = element }}
              id={`skill-detail-tab-${item.key}`}
              role="tab"
              aria-selected={tab === item.key}
              aria-controls={`skill-detail-panel-${item.key}`}
              tabIndex={tab === item.key ? 0 : -1}
              className={`sh-tab${tab === item.key ? ' on' : ''}`}
              onClick={() => setSheetTab(item.key)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              <span>{item.label}</span>
              {item.key === 'versions' && hasVersionChanges && <span className="sh-tab-change-dot" role="img" aria-label={t("Unsaved changes")} title={t("Unsaved changes")} />}
              {item.key === 'environment' && keyAttention > 0 && <span className="sh-tab-count" aria-label={t("{keyAttention} keys need attention", { keyAttention: keyAttention })}>{keyAttention}</span>}
            </button>
          ))}
        </div>
      )}
    </div>

    <div className="sh-body" ref={bodyRef} id={`skill-detail-panel-${tab}`} role="tabpanel" aria-labelledby={`skill-detail-tab-${tab}`} tabIndex={0}>
      <div key={`${skill.id}:${tab}`} className="sh-body-panel">
        {(tab === 'profile' || isStoreDrawer) && (
          <div className="insp-hero">
            <div className="kicker">
              <VersionChip current={updateVisual?.current ?? versionDisplay.label} next={updateVisual?.next} />
              <span>· {heroOrigin}</span>
              {skill.hasWorkingCopy && <span>{t("· Modified")}</span>}
            </div>
            <h3 className="mono" title={skill.name}>{skill.name}</h3>
            {!isStoreDrawer && <SkillAvatarControl key={`${skill.id}:${currentUser?.id ?? ''}`} skill={skill} statusOnly />}
            {skill.description && (
              <>
                <p className={`insp-hero-desc${!heroLongDesc || descriptionExpanded ? ' expanded' : ''}`}>{skill.description}</p>
                {heroLongDesc && (
                  <button type="button" className="insp-more-btn" aria-expanded={descriptionExpanded} onClick={() => setExpandedDescriptions((previous) => { const next = new Set(previous); if (next.has(skillId)) next.delete(skillId); else next.add(skillId); return next })}>
                    <span>{descriptionExpanded ? t("Less") : t("More")}</span>
                    <Icon name={descriptionExpanded ? 'chevron-up' : 'chevron-down'} size={10} />
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {isStoreDrawer && <StoreDetailFacts skill={skill} />}
        {versionDisplay.problem && <p className="banner banner-warn" role="status"><Icon name="info" size={13} /><span>{versionDisplay.problem}</span></p>}
        {skill.localPath && tab === 'profile' && <SourceEdits key={managedSkillId} skill={skill} replaceSkill={replaceSkill} checking={sourceChecking} baselineError={sourceCheck?.id === managedSkillId ? sourceCheck.error : null} />}

        {tab === 'profile' && (
          <ProfileTab
            skill={skill}
            installedAgents={agents}
            agentsLoading={agentsLoading}
            keyAttention={keyAttention}
            onOpenKeys={() => { setTeamKeyFocus(null); setSheetTab('environment') }}
            onOpenTeamKeys={teamId => { setTeamKeyFocus({ skillId, teamId }); setSheetTab('environment') }}
            ownerActionSkill={ownerActionSkill}
            officialStoreFooter={officialStoreFooter}
            storeSubmitRequested={storeSubmitRequest === skillId}
            showSelfhostStore={selfhostStoreSkill === skillId}
            consumeStoreRequest={consumeStoreRequest}
            replaceSkill={replaceSkill}
            onRefresh={() => refreshLocal()}
            onRepairAgent={(agent) => void openInstall([agent])}
            onSync={(announce) => syncToServer(announce)}
            onRequestSync={() => currentUser ? activeSyncJobs.has(`${currentUser.id}:${managedSkillId}`) ? toast(t("Already syncing")) : setConfirmation('sync') : promptForAuth({ reason: t("Sign in to sync to cloud or teams") })}
            syncBusy={syncBusy}
            onDelete={() => { setDeleteError(null); setConfirmation('delete') }}
            showDiscussion={view !== 'skills'}
            discussionTargetId={focus?.startsWith('comment:') ? focus.slice('comment:'.length) : undefined}
          />
        )}
        {tab === 'details' && <DetailsTab skill={skill} />}
        {tab === 'environment' && <EnvironmentTab key={JSON.stringify([versionSpace?.spaceId, currentUser?.id, managedSkillId])} skill={skill} replaceSkill={replaceSkill} focusEnvName={focus?.startsWith('env:') ? focus.slice(4) : undefined}
          focusTeamId={teamKeyFocus?.skillId === skillId ? teamKeyFocus.teamId : undefined} />}
        {tab === 'versions' && <VersionsTab key={`${versionSpace?.spaceId}:${versionSpace?.generation}:${currentUser?.id ?? 'guest'}:${managedSkillId}`} skill={skill} replaceSkill={replaceSkill} snapshotRequest={snapshotRequest} consumeSnapshotIntent={consumeSnapshotIntent} requestSnapshot={requestSnapshot} onBusyChange={setVersionBusy} />}
        {tab === 'logs' && detailTabs.some((item) => item.key === 'logs') && <RunLogTab key={`${currentUser?.id}:${managedSkillId}`} skillId={managedSkillId} accountUserId={currentUser?.id ?? null} focus={focus?.startsWith('run:') ? Number(focus.slice(4)) : undefined} onFillKeys={() => setSheetTab('environment')} />}
      </div>
    </div>

    <div className="insp-foot">
      {skill.isSystem ? (
        <div className="btn btn-white btn-sm full" aria-disabled="true">
          <Icon name="check" size={13} />{t("System Managed")}
        </div>
      ) : isStoreDrawer ? (
        <button
          type="button"
          className={`btn ${marketAction.update ? 'btn-iris' : marketAction.joined ? 'btn-installed' : 'btn-obsidian'} full`}
          title={offlineAt ? CATALOG_INSTALL_OFFLINE : marketAction.update ? sourceUpdateReason ?? undefined : undefined}
          disabled={Boolean(offlineAt) || marketBusy || (marketAction.update && Boolean(sourceUpdateReason)) || (marketAction.joined && !marketAction.update)}
          onClick={() => marketAction.update ? setMarketUpdateOpen(true) : void acquireFromStore()}
        >
          <Icon name={marketAction.update ? 'arrow-up' : marketAction.joined ? 'check-circle' : 'download'} size={13} />
          <span>{marketBusy ? t("Installing…") : marketAction.update && sourceChecking ? t("Checking…") : marketAction.update ? t("Update to {latestVersion}", { latestVersion: skill.version }) : marketAction.joined ? t("Installed in My Skills") : t("Add to My Skills")}</span>
        </button>
      ) : !skill.localPath ? (
        <button type="button" className="btn btn-obsidian full" onClick={() => void openInstall()}>
          <Icon name="download" size={13} />
          <span>{skill.marketplaceReplacementLocalId ? t("Update to Store Version") : t("Install to Device")}</span>
        </button>
      ) : (
        <>
          {ownerActionSkill ? <TeamShareAction key={`${skill.id}:${currentUser?.id}`} skill={ownerActionSkill} />
            : skill.acquisitionSource === 'team' && updateVisual ? <TeamSkillUpdateButton skill={skill} full /> : <>
          {hasVersionChanges ? (
            <button
              type="button"
              className="btn btn-obsidian full"
              aria-haspopup="dialog"
              disabled={versionBusy && headerVersionTask?.phase !== 'failed'}
              onClick={requestSnapshot}
            >
              <Icon name="send" size={13} />
              <span>{headerVersionTask?.phase === 'failed' ? t("View Save Status") : versionTaskBlocks(headerVersionTask) ? t("Saving Version…") : t("Save & Push Update")}</span>
            </button>
          ) : (
            <button type="button" className="btn btn-obsidian full" onClick={() => void openInstall()}>
              <Icon name="layers" size={13} />
              <span>{t("Manage Agents")}</span>
            </button>
          )}
          </>}
          <div className={`insp-foot-row${ownerActionSkill && !officialStoreFooter ? ' insp-foot-row-single' : ''}`}>
            <button type="button" className="btn btn-white btn-sm full" onClick={() => void openSkillDir(managedSkillId).catch((error: unknown) => toast(messageOf(error), 'error'))}>
              <Icon name="folder" size={ownerActionSkill ? 13 : 12} />{t(ownerActionSkill ? "Open Folder" : "Folder")}
            </button>
            {officialStoreFooter && <button type="button" className="btn btn-white btn-sm full" aria-haspopup="dialog"
              onClick={() => { setStoreSubmitRequest(skillId); setSheetTab('profile') }}>
              <Icon name="market" size={13} />{t('Submit to Store')}
            </button>}
            {!ownerActionSkill && manageTrigger(false)}
            <MotionPresence>{manageMenuOpen && inspectorActive && createPortal(
              <MotionSurface><div
                ref={managePanelRef}
                className="skill-manage-popover"
                role="menu"
                aria-label={t("Manage skill")}
                data-nested-popover
                style={manageMenuCoords ? { left: manageMenuCoords.left, top: manageMenuCoords.top } : { left: -9999, top: -9999, visibility: 'hidden' }}
              >
                {ownerActionSkill && <button type="button" role="menuitem" onClick={() => { setManageMenuOpen(false); void openInstall() }}>
                  <Icon name="layers" size={13} /><span>{t("Manage Agents")}</span>
                </button>}
                {ownerActionSkill && profile === 'selfhost' && currentUser && currentOwnedServerSkillId(ownerActionSkill, currentUser.id) &&
                  <button type="button" role="menuitem" onClick={() => {
                    setManageMenuOpen(false); setSelfhostStoreSkill(skillId); setSheetTab('profile')
                    requestAnimationFrame(() => document.getElementById('skill-detail-store')?.scrollIntoView({ block: 'nearest' }))
                  }}>
                    <Icon name="market" size={13} /><span>{t("Publish to the official store")}</span>
                  </button>}
                {ownerActionSkill && hasVersionChanges && <button type="button" role="menuitem" disabled={versionBusy && headerVersionTask?.phase !== 'failed'}
                  onClick={() => { setManageMenuOpen(false); requestSnapshot() }}>
                  <Icon name="send" size={13} /><span>{headerVersionTask?.phase === 'failed' ? t("View Save Status") : t("Save & Push Update")}</span>
                </button>}
                <button type="button" role="menuitem" onClick={() => { setManageMenuOpen(false); setConfirmation('uninstall') }}>
                  <Icon name="x" size={13} /><span>{t("Disable in all agents")}</span>
                </button>
                <button type="button" role="menuitem" onClick={() => { setManageMenuOpen(false); setUnmanageOpen(true) }}>
                  <Icon name="unlink-2" size={13} /><span>{t("Unmanage")}</span>
                </button>
                <hr role="separator" />
                <button type="button" role="menuitem" className="danger" onClick={() => { setManageMenuOpen(false); setDeleteError(null); setConfirmation('delete') }}>
                  <Icon name="trash-2" size={13} /><span>{t("Delete…")}</span>
                </button>
              </div></MotionSurface>,
              document.body,
            )}</MotionPresence>
          </div>
        </>
      )}
    </div>
  </>
  return <>
    <MotionPresence duration={220}>{mode === 'workspace'
      ? <section className="detail-sheet workspace on" aria-label={t("{displayName} details", { displayName: skill.displayName })}>{detailContent}</section>
      : <FocusTrapDialog className="detail-sheet on pop-in" label={t("{displayName} details", { displayName: skill.displayName })} onEscape={closeSheet}>{detailContent}</FocusTrapDialog>}</MotionPresence>
    <MotionPresence>{descriptionOpen && <FocusTrapDialog className="modal-layer above-sheet" label={t("{displayName} full description", { displayName: skill.displayName })} onEscape={() => setDescriptionOpen(false)}>
      <div className="modal-card sh-description-modal">
        <div className="modal-head"><h2>{skill.displayName}</h2><button type="button" className="ico-btn" onClick={() => setDescriptionOpen(false)} aria-label={t("Close description")}><Icon name="x" size={16} /></button></div>
        <p className="modal-copy" tabIndex={0}>{skill.description}</p>
      </div>
    </FocusTrapDialog>}</MotionPresence>
    <MotionPresence>{installOpen && <FocusTrapDialog className="modal-layer above-sheet" label={t("Install {displayName}", { displayName: skill.displayName })} onEscape={() => setInstallOpen(false)} escapeDisabled={installStep === 'running'}><div className="modal-card skill-dialog compact"><div className="modal-head"><div><span className="eyebrow">{t("Install Skill ·")} {installStep === 'agents' ? '1/4' : installStep === 'confirm' ? '2/4' : installStep === 'running' ? '3/4' : '4/4'}</span><h2>{skill.displayName}</h2></div><button className="ico-btn" onClick={() => installStep !== 'running' && setInstallOpen(false)} disabled={installStep === 'running'} aria-label={t("Close install dialog")}><Icon name="x" size={16} /></button></div>
      {installStep === 'agents' && <><p className="modal-copy">{t("Choose which agents to install this skill into.")}</p>{agentsLoading ? <SkeletonBlock layout="rows" count={2} compact label={LOADING_COPY.installAgents} /> : installAgents.length === 0 ? <EmptyState variant="inline" copy={EMPTY_COPY.installNoAgents} /> : <div className="agent-picker">{installAgents.map((agent) => <label key={agent.key} title={agentAcceptsSkillWrites(agent) ? undefined : UNCONFIRMED_SKILL_ROOT_HINT}><input type="checkbox" checked={selectedAgents.includes(agent.key)} disabled={!agentAcceptsSkillWrites(agent)} onChange={(event) => { setInstallPreflight(null); setSelectedAgents((current) => event.target.checked ? [...current, agent.key] : current.filter((key) => key !== agent.key)) }} /><span><b>{agent.name}</b><small>{agentAcceptsSkillWrites(agent) ? t("Detected") : t("Directory unconfirmed")} · {agent.dir}</small></span></label>)}</div>}{actionError && <div className="banner banner-error"><Icon name="warn" size={14} />{actionError}</div>}<div className="modal-actions"><button className="btn btn-ghost" onClick={() => setInstallOpen(false)}>{t("Cancel")}</button><button className="btn btn-primary" disabled={agentsLoading || installPreflightLoading || selectedAgents.length === 0} onClick={() => void reviewInstall()}>{installPreflightLoading ? t("Checking…") : t("Next")}</button></div></>}
      {installStep === 'confirm' && <><div className="selection-box"><b>{t("Target agents")}</b><span>{installAgents.filter((agent) => selectedAgents.includes(agent.key)).map((agent) => agent.name).join(', ')}</span><b>{t("Source")}</b><span>{skill.localPath ? t("SkillHub local files") : isMarketplaceCatalogSource(skill) ? t("Store release") : t("Cloud release")}</span></div>{skill.marketplaceReplacementLocalId && <div className="banner banner-info"><Icon name="hist" size={14} /><div><b>{t("Update to Store release")}</b><span>{t("Your current managed copy will be backed up to Trash first. If download or verification fails, your existing skill and agent links stay untouched.")}</span></div></div>}{adoptionAgentNames.length > 0 && <div className={`banner import-conflict-note ${installPreflight?.hasConflicts ? 'banner-warn' : 'banner-info'}`}><Icon name={installPreflight?.hasConflicts ? 'warn' : 'info'} size={14} /><div><b>{t("Existing skill with same name in")} {adoptionAgentNames.join(', ')}</b><span>{installPreflight?.hasConflicts ? t("Contents differ from this SkillHub version. Continuing backs up the existing folder to Trash before installing.") : t("Contents match this SkillHub version. Installing backs up the original folder to Trash and links it to SkillHub.")}</span></div></div>}{actionError && <div className="banner banner-error"><Icon name="warn" size={14} />{actionError}</div>}<div className="modal-actions"><button className="btn btn-ghost" onClick={() => { setInstallPreflight(null); setInstallStep('agents') }}>{t("Back")}</button><button className="btn btn-primary" onClick={() => void executeInstall()}>{skill.marketplaceReplacementLocalId || installPreflight?.hasConflicts ? t("Backup & Install") : t("Confirm Install")}</button></div></>}
      {installStep === 'running' && <div className="progress-state"><div className="spin-icon" /><h3>{skill.localPath ? t("Installing…") : t("Downloading, verifying & installing…")}</h3></div>}
      {installStep === 'done' && <div className="progress-state"><div className="success-mark"><Icon name="check" size={24} /></div><h3>{t("Installed")}</h3><p>{t("Installed to the selected agents.")}</p><button className="btn btn-primary" onClick={() => setInstallOpen(false)}>{t("Done")}</button></div>}
    </div></FocusTrapDialog>}</MotionPresence>
    <MotionPresence>{unmanageOpen && <UnmanageSkillDialog skill={skill} agents={agents} onClose={() => setUnmanageOpen(false)} onDone={(keptInSkillHub) => {
      setUnmanageOpen(false)
      if (keptInSkillHub) {
        toast(t("Copied a standalone copy to the selected agents; SkillHub original stays synced"))
        return
      }
      setSkills(useStore.getState().skills.filter((item) => item.id !== managedSkillId))
      closeSheet()
      toast(t("Unlinked from SkillHub; selected agents now manage their own local copies"))
    }} />}</MotionPresence>
    <MotionPresence>{confirmation === 'uninstall' && <ConfirmModal eyebrow={t("Manage Installs")} title={t("Disable \"{displayName}\" in all agents?", { displayName: skill.displayName })} description={t("Removes links from all agents only. Files, keys, and version history remain in SkillHub and can be re-enabled anytime.")} confirmLabel={t("Disable in All Agents")} busy={lifecycleBusy} destructive onCancel={() => setConfirmation(null)} onConfirm={() => void remove()} />}</MotionPresence>
    <MotionPresence>{confirmation === 'sync' && <ConfirmModal eyebrow={t("Re-sync")} title={t("Reconnect this skill?")} description={t("SkillHub will analyze and sync this skill. Make sure it does not contain private secrets or credentials.")} confirmLabel={t("Start Re-sync")} onCancel={() => setConfirmation(null)} onConfirm={() => { setConfirmation(null); void syncToServer() }} />}</MotionPresence>
    {envReviewElement}
    <MotionPresence>{confirmation === 'delete' && <DeleteSkillDialog skill={skill} busy={lifecycleBusy} error={deleteError} onCancel={() => setConfirmation(null)} onConfirm={(scope) => void deleteAsset(scope)} />}</MotionPresence>
  </>
}

function ProfileTab({ skill, installedAgents, agentsLoading, keyAttention, onOpenKeys, onOpenTeamKeys, ownerActionSkill, officialStoreFooter, storeSubmitRequested, showSelfhostStore, consumeStoreRequest, replaceSkill, onRefresh, onRepairAgent, onSync, onRequestSync, syncBusy, onDelete, showDiscussion, discussionTargetId }: { skill: LocalSkill; installedAgents: AgentInfo[]; agentsLoading: boolean; keyAttention: number; onOpenKeys: () => void; onOpenTeamKeys?: (teamId: string) => void; ownerActionSkill?: LocalSkill; officialStoreFooter: boolean; storeSubmitRequested?: boolean; showSelfhostStore?: boolean; consumeStoreRequest?: () => void; replaceSkill: (skill: LocalSkill) => void; onRefresh: () => Promise<void>; onRepairAgent: (agent: string) => void; onSync: (announce?: boolean) => Promise<LocalSkill | null>; onRequestSync: () => void; syncBusy: boolean; onDelete: () => void; showDiscussion: boolean; discussionTargetId?: string }) {
  useI18n()
  const currentUser = useStore((state) => state.currentUser)
  const managedSkillId = localManagedSkillId(skill)
  const [busyAgent, setBusyAgent] = useState<string | null>(null)
  const [rebuildOpen, setRebuildOpen] = useState(false)
  const [confirmAgent, setConfirmAgent] = useState<string | null>(null)
  const toggleAgent = async (agent: string, enabled: boolean): Promise<void> => {
    if (busyAgent || skill.isSystem) return
    const scope = captureSessionScope()
    setBusyAgent(agent)
    try {
      await (enabled ? disableSkill(managedSkillId, agent, scope) : enableSkill(managedSkillId, agent, scope))
      if (!sessionScopeMatches(scope)) return
      if (!enabled) refreshTeamSkillKeys(skill, useStore.getState().activeSpace, currentUser?.id)
      await onRefresh()
      const sharedWith = sharedProjectionAgents(agent, installedAgents)
      toast(enabled ? disabledToastMessage(agentDisplayName(agent), sharedWith) : t("{value} · On", { value: agentDisplayName(agent) }), 'default', enabled ? async () => { await enableSkill(managedSkillId, agent, scope); if (sessionScopeMatches(scope)) await onRefresh() } : undefined, undefined, scope)
    }
    catch (error: unknown) {
      const code = projectionErrorCode(error)
      if (!sessionScopeMatches(scope)) return
      if (code === 'UNMANAGED_CONFLICT') setConfirmAgent(agent)
      else if (code === 'NEEDS_CONSENT') onOpenKeys()
      else if (code === 'PROJECTION_BROKEN' || code === 'PROJECTION_THREE_WAY_CONFLICT') setRebuildOpen(true)
      else toast(messageOf(error), 'error')
    }
    finally { setBusyAgent(null) }
  }
  const visibleAgents = new Set(visibleAgentKeys(installedAgents, skill.agents))
  const agentEntries = orderedAgentEntries(skill.agents).filter(([agent]) => visibleAgents.has(agent))
  const activeAgentCount = agentEntries.filter(([, status]) => status === 'on').length
  const canManage = canManageSkillAsset(skill)
  const capabilities = useSpaceCapabilities()
  const canRelink = capabilities.uploads && Boolean(skill.localPath && skill.accountSyncRequired)
  return (
    <>
      <MotionPresence>{rebuildOpen && <ProjectionRebuildModal skillId={managedSkillId} onClose={() => setRebuildOpen(false)} onRebuilt={onRefresh} />}</MotionPresence>
      <MotionPresence>{confirmAgent && <AgentEnablementModal skillId={managedSkillId} agent={confirmAgent} onClose={() => setConfirmAgent(null)} onEnabled={onRefresh} />}</MotionPresence>
      {agentEntries.some(([, status]) => status === 'broken') && <button type="button" className="btn btn-ghost" onClick={() => setRebuildOpen(true)}>{t("Force Rebuild Projection")}</button>}
      {currentUser && skill.accountSyncRequired && (
        <div className="banner banner-warn">
          <Icon name="warn" size={14} />
          <span style={{ flex: 1 }}>{t("Relink to sync with your account")}</span>
          {canRelink && <button type="button" className="btn btn-white btn-sm" disabled={syncBusy} onClick={onRequestSync}>{syncBusy ? t("Syncing…") : t("Relink")}</button>}
        </div>
      )}

      {!isMarketplaceCatalogSource(skill) && (
        <div className="insp-sec no-border">
          <div className="insp-sec-title">
            <span>{t("Agents")}</span>
            <span>{activeAgentCount} {t("active")}</span>
          </div>
          {agentsLoading ? (
            <span className="compact-empty">{t("Detecting agents…")}</span>
          ) : agentEntries.length === 0 ? (
            <span className="compact-empty">{t("No compatible agents detected")}</span>
          ) : (
            agentEntries.map(([agent, status]) => {
              const info = installedAgents.find((item) => item.key === agent) ?? { key: agent, name: agentDisplayName(agent), dir: '', detected: true }
              const checked = skill.isSystem || status === 'on'
              const broken = status === 'broken'
              return (
                <div className="agent-row" key={agent}>
                  <div className="agent-row-l">
                    <AgentBrandIcon agent={info} size={18} />
                    <span>{agentDisplayName(info.key)}</span>
                    {broken && <span className="agent-status-pill">{t("Broken")}</span>}
                  </div>
                  {broken ? (
                    <button type="button" className="agent-repair-btn" onClick={() => onRepairAgent(agent)}>{t("Repair")}</button>
                  ) : (
                    <Switch
                      checked={checked}
                      disabled={!skill.localPath || busyAgent !== null || skill.isSystem}
                      busy={busyAgent === agent}
                      aria-label={t("Toggle {value}", { value: agentDisplayName(info.key) })}
                      onChange={() => void toggleAgent(agent, checked)}
                    />
                  )}
                </div>
              )
            })
          )}
        </div>
      )}

      <ProfilePanel
        skill={skill}
        keyAttention={keyAttention}
        onOpenKeys={onOpenKeys}
        replaceSkill={replaceSkill}
        canManage={canManage}
        onSync={onRequestSync}
        onDelete={onDelete}
      />

      {!skill.isSystem && !isMarketplaceCatalogSource(skill) && (
        <SharingSection skill={skill} canManage={canManage} onSync={onSync} onOpenTeamKeys={onOpenTeamKeys ?? onOpenKeys}
          ownerActionSkill={ownerActionSkill} officialStoreFooter={officialStoreFooter}
          storeSubmitRequested={storeSubmitRequested} showSelfhostStore={showSelfhostStore} consumeStoreRequest={consumeStoreRequest} />
      )}
      {capabilities.account && !skill.isSystem && showDiscussion && (
        <DiscussTab skill={skill} targetCommentId={discussionTargetId} />
      )}
    </>
  )
}

function ProfilePanel({ skill, keyAttention, onOpenKeys, replaceSkill, canManage, onSync }: { skill: LocalSkill; keyAttention: number; onOpenKeys: () => void; replaceSkill: (skill: LocalSkill) => void; canManage: boolean; onSync: () => void; onDelete: () => void }) {
  useI18n()
  const classificationContext = useStore(state => state.view === 'team-skills' ? 'team' : 'personal')
  const scopedTaxonomy = useStore(state => Boolean(state.serverInfo?.capabilities?.includes('skills.scoped-taxonomy.v1')))
  const teams = useStore((state) => state.teams)
  const organizer = useStore((state) => state.organizer)
  const currentUser = useStore((state) => state.currentUser)
  const ownedServerId = currentUser ? currentOwnedServerSkillId(skill, currentUser.id) : undefined
  const managedSkillId = localManagedSkillId(skill)
  const canTag = useStore((state) => state.skills.some((item) => item.id === skill.id)) && !isMarketplaceCatalogSource(skill) && classificationContext === 'personal'
  const [editing, setEditing] = useState(false)
  const [displayName, setDisplayName] = useState(skill.displayName)
  const [description, setDescription] = useState(skill.description ?? '')
  const [category, setCategory] = useState(skill.category ?? 'Engineering')
  const [labels, setLabels] = useState(skill.labels.join(', '))
  const [sourceUrl, setSourceUrl] = useState(skill.sourceUrl ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (editing) return
    setDisplayName(skill.displayName)
    setDescription(skill.description ?? '')
    setCategory(skill.category ?? 'Engineering')
    setLabels(skill.labels.join(', '))
    setSourceUrl(skill.sourceUrl ?? '')
  }, [editing, skill.category, skill.description, skill.displayName, skill.labels, skill.sourceUrl])

  const save = async (): Promise<void> => {
    const normalizedName = displayName.trim()
    const normalizedLabels = labels.split(/[、,，]/).map((label) => label.trim()).filter(Boolean).slice(0, 8)
    if (!normalizedName) return
    const checkedSource = validateSourceUrl(sourceUrl)
    if (!checkedSource.ok) {
      setError(checkedSource.error)
      return
    }
    setSaving(true)
    setError(null)
    const next = {
      ...skill,
      displayName: normalizedName,
      description: description.trim(),
      category,
      labels: normalizedLabels,
      sourceUrl: checkedSource.value,
    }
    const sourceChange = checkedSource.value === (skill.sourceUrl ?? null) ? {} : { sourceUrl: checkedSource.value }
    const clearedSource = checkedSource.value === null && skill.sourceUrl ? { clearedSourceUrl: skill.sourceUrl } : {}
    try {
      const saveSpace = await currentSpace()
      if (ownedServerId) {
        await apiUpdateSkill(ownedServerId, {
          displayName: next.displayName,
          description: next.description,
          category: next.category,
          labels: next.labels,
          ...sourceChange,
        })
      }
      if (skill.localPath) {
        const updated = await updateSkillProfile(managedSkillId, {
          serverId: skill.serverId,
          serverOwnerId: skill.serverOwnerId,
          displayName: next.displayName,
          description: next.description,
          ...sourceChange,
          ...clearedSource,
          category: next.category,
          labels: next.labels,
          triggerScenarios: skill.fitScenarios ?? [],
          compatibleAgents: skill.compatibleAgents,
          version: skill.version,
        }, saveSpace)
        replaceSkill({ ...next, ...updated })
      } else {
        replaceSkill(next)
      }
      setEditing(false)
      toast(t("Profile updated"))
    } catch (reason: unknown) {
      setError(messageOf(reason))
    } finally {
      setSaving(false)
    }
  }

  const teamName = skill.teamSharedFrom ? teams.find((team) => team.id === skill.teamSharedFrom)?.name : undefined
  const originLabel = isMarketplaceCatalogSource(skill) ? t("Store") : teamName ? t("Team · {teamName}", { teamName: teamName }) : t("Personal")
  const totalEnvDeps = skill.envDeps.filter((d) => !d.pending).length
  const collections = tagsForSkill(organizer, skillOrganizerKey(skill, currentUser?.id ?? null))
  const sourceHost = (() => {
    if (!skill.sourceUrl) return null
    try {
      const u = new URL(skill.sourceUrl)
      return u.hostname.includes('github.com') ? 'GitHub' : u.hostname.replace(/^www\./, '')
    } catch { return 'Link' }
  })()

  return <>
    {!skill.isSystem && !isMarketplaceCatalogSource(skill) && <SkillClassification skill={skill} context={classificationContext} />}
    <div className="insp-sec">
      <div className="insp-sec-title">
        <span>{t("Details")}</span>
        {canManage && (
          <button type="button" className="ico-btn sm" title={t("Edit Profile")} aria-label={t("Edit Profile")} onClick={() => setEditing(true)}>
            <Icon name="edit-3" size={12} />
          </button>
        )}
      </div>
      <div className="kv-row">
        <span className="kv-row-l"><Icon name={teamName ? 'users' : 'user'} size={12} />{t("Origin")}</span>
        <b>{originLabel}</b>
      </div>
      <div className="kv-row">
        <span className="kv-row-l"><Icon name="key-round" size={12} />{t("Keys")}</span>
        <button
          type="button"
          className="kv-row-link"
          style={{ color: keyAttention > 0 ? 'var(--color-warning)' : 'var(--color-success)' }}
          onClick={onOpenKeys}
        >
          {keyAttention > 0 ? t("{keyAttention} missing", { keyAttention: keyAttention }) : totalEnvDeps > 0 ? t("{totalEnvDeps} ready", { totalEnvDeps: totalEnvDeps }) : t("None")}
        </button>
      </div>
      {canTag && (!scopedTaxonomy || collections.length > 0) && (
        <div className="kv-row">
          <span className="kv-row-l"><Icon name="tag" size={12} />{t("Collections")}</span>
          {collections.length > 0 ? (
            <span className="chip">{collections.map((c) => `#${c}`).join(' ')}</span>
          ) : (
            !scopedTaxonomy && <SkillProfileCatalog skill={skill} />
          )}
        </div>
      )}
      {skill.sourceUrl && sourceHost && (
        <div className="kv-row">
          <span className="kv-row-l"><Icon name="git-branch" size={12} />{t("Source")}</span>
          <button type="button" className="kv-row-link" onClick={() => void openUrl(skill.sourceUrl!).catch((reason: unknown) => toast(messageOf(reason), 'error'))}>
            <span>{sourceHost}</span>
            <Icon name="external-link" size={11} />
          </button>
        </div>
      )}
    </div>

    <MotionPresence>{editing && (
      <FocusTrapDialog className="modal-layer above-sheet" label={t("Edit Skill Profile")} onEscape={() => setEditing(false)} escapeDisabled={saving}>
        <div className="modal-card skill-dialog compact">
          <div className="modal-head">
            <div><span className="eyebrow">{t("Skill Profile")}</span><h2>{t("Edit Details")}</h2></div>
            <button type="button" className="ico-btn sm" onClick={() => !saving && setEditing(false)} disabled={saving} aria-label={t("Close")}>
              <Icon name="x" size={14} />
            </button>
          </div>
          <div className="form-stack">
            <label>{t("Display Name")}<input autoFocus maxLength={80} value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></label>
            <label>{t("Summary")}<textarea rows={3} maxLength={500} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
            <label>{t("Category")}<select value={category} onChange={(event) => setCategory(event.target.value)}>{PROFILE_CATEGORIES.map((item) => <option key={item} value={item}>{PROFILE_CATEGORY_LABELS[item] ?? item}</option>)}</select></label>
            <label>{t("Tags (comma separated)")}<input value={labels} onChange={(event) => setLabels(event.target.value)} /></label>
            <label>{t("Source URL (optional)")}<input type="url" inputMode="url" spellCheck={false} maxLength={SOURCE_URL_MAX_LENGTH} placeholder="https://github.com/owner/repo" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} /></label>
          </div>
          {error && <div className="banner banner-error" style={{ marginTop: 10 }}><Icon name="warn" size={14} />{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)} disabled={saving}>{t("Cancel")}</button>
            <button type="button" className="btn btn-obsidian" onClick={() => void save()} disabled={saving || !displayName.trim()}>{saving ? t("Saving…") : t("Save")}</button>
          </div>
        </div>
      </FocusTrapDialog>
    )}</MotionPresence>
  </>
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return t("{bytes} B", { bytes: bytes })
  if (bytes < 1024 * 1024) return t("{value} KB", { value: (bytes / 1024).toFixed(1) })
  return t("{value} MB", { value: (bytes / 1024 / 1024).toFixed(1) })
}

function FrontmatterTable({ fields }: { fields: SkillMarkdownInspection['fields'] }) {
  useI18n()
  if (fields.length === 0) return null
  return <dl className="skill-frontmatter" aria-label={t("SKILL.md metadata")}>
    {fields.map((field) => <div key={field.key} className="skill-frontmatter-row">
      <dt className="mono">{field.key}</dt>
      <dd>{field.value.kind === 'list'
        ? <span className="skill-frontmatter-list">{field.value.value.map((item) => <i key={item}>{item}</i>)}</span>
        : field.value.kind === 'block'
          ? <pre>{field.value.value}</pre>
          : field.value.value}</dd>
    </div>)}
  </dl>
}

function MarkdownDocument({ html, onLink }: { html: string; onLink: (href: string) => void }) {
  useI18n()
  return <div
    className="markdown-body"
    onClick={(event) => {
      const anchor = (event.target as HTMLElement).closest('a')
      if (!anchor) return
      event.preventDefault()
      onLink(anchor.getAttribute('href') ?? '')
    }}
    dangerouslySetInnerHTML={{ __html: html }}
  />
}

function DetailsTab({ skill }: { skill: LocalSkill }) {
  useI18n()
  const currentUser = useStore((state) => state.currentUser)
  const managedSkillId = localManagedSkillId(skill)
  const readableServerId = currentUser
    ? currentAccountServerId(skill, currentUser.id)
    : undefined
  const [source, setSource] = useState('')
  const [tree, setTree] = useState<SkillTreeEntry[]>([])
  const [sourceLoading, setSourceLoading] = useState(true)
  const [treeLoading, setTreeLoading] = useState(Boolean(skill.localPath))
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [treeError, setTreeError] = useState<string | null>(null)
  const [inspection, setInspection] = useState<SkillMarkdownInspection | null>(null)
  const [documentView, setDocumentView] = useState<'rendered' | 'source'>('rendered')
  const [selectedPath, setSelectedPath] = useState('SKILL.md')
  const [filePreview, setFilePreview] = useState<SkillFilePreview | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  // 重试 on any document load error re-reads SKILL.md, the tree and the selected file.
  const [documentReload, setDocumentReload] = useState(0)
  const reloadDocument = (): void => setDocumentReload((value) => value + 1)
  useEffect(() => {
    let active = true
    setSourceLoading(true)
    setSourceError(null)
    const load = async (): Promise<string> => {
      if (isPublicMarketplaceSource(skill) && skill.marketplaceSkillMd !== undefined) {
        return skill.marketplaceSkillMd
      }
      if (skill.localPath) {
        try { return await readSkillMd(managedSkillId) }
        catch (reason: unknown) {
          if (skill.marketplaceSkillMd !== undefined) return skill.marketplaceSkillMd
          if (!readableServerId) throw reason
        }
      }
      if (skill.marketplaceSkillMd !== undefined) return skill.marketplaceSkillMd
      if (!readableServerId) throw new Error(t("No local SKILL.md available to read"))
      return (await apiGetSkillSource(readableServerId, undefined, skill.teamSharedFrom)).skillMd
    }
    void load()
      .then((content) => { if (active) setSource(content) })
      .catch((reason: unknown) => { if (active) setSourceError(messageOf(reason)) })
      .finally(() => { if (active) setSourceLoading(false) })
    return () => { active = false }
  }, [managedSkillId, readableServerId, skill.localPath, skill.marketplaceSkillMd, skill.teamSharedFrom, documentReload])
  useEffect(() => {
    let active = true
    setTree([])
    setTreeError(null)
    setTreeLoading(Boolean(skill.localPath))
    if (!skill.localPath) return () => { active = false }
    void getSkillTree(managedSkillId)
      .then((entries: SkillTreeEntry[]) => { if (active) setTree(entries) })
      .catch((reason: unknown) => { if (active) setTreeError(messageOf(reason)) })
      .finally(() => { if (active) setTreeLoading(false) })
    return () => { active = false }
  }, [managedSkillId, skill.localPath, documentReload])
  useEffect(() => {
    setSelectedPath('SKILL.md')
  }, [managedSkillId])
  useEffect(() => {
    let active = true
    setInspection(null)
    if (!source) return () => { active = false }
    void inspectSkillMarkdown(source)
      .then((result) => { if (active) setInspection(result) })
      .catch(() => { if (active) setInspection(null) })
    return () => { active = false }
  }, [source])
  useEffect(() => {
    let active = true
    setFilePreview(null)
    setFileError(null)
    if (selectedPath === 'SKILL.md' || !skill.localPath) {
      setFileLoading(false)
      return () => { active = false }
    }
    setFileLoading(true)
    void readSkillFile(managedSkillId, selectedPath)
      .then((preview) => { if (active) setFilePreview(preview) })
      .catch((reason: unknown) => { if (active) setFileError(messageOf(reason)) })
      .finally(() => { if (active) setFileLoading(false) })
    return () => { active = false }
  }, [managedSkillId, selectedPath, skill.localPath, documentReload])
  const skillFiles = useMemo(() => tree.filter((entry) => entry.kind === 'file').map((entry) => entry.path), [tree])
  const skillMdHtml = useMemo(() => inspection ? renderSkillMarkdown(inspection.body) : '', [inspection])
  const previewHtml = useMemo(() => (
    filePreview?.kind === 'text' && isMarkdownPath(filePreview.path) ? renderSkillMarkdown(filePreview.content) : ''
  ), [filePreview])
  const openLink = (href: string): void => {
    const target = classifyMarkdownLink(href, skillFiles, selectedPath)
    if (target.kind === 'external') void openUrl(target.url).catch((reason: unknown) => toast(messageOf(reason), 'error'))
    else if (target.kind === 'skill-file') setSelectedPath(target.path)
  }
  const viewingSkillMd = selectedPath === 'SKILL.md'
  const markdownSelected = viewingSkillMd || isMarkdownPath(selectedPath)
  const viewToggle = markdownSelected && <div className="document-view-toggle" role="group" aria-label={t("View mode")}>
    <button type="button" className={documentView === 'rendered' ? 'active' : ''} aria-pressed={documentView === 'rendered'} onClick={() => setDocumentView('rendered')}>{t("Preview")}</button>
    <button type="button" className={documentView === 'source' ? 'active' : ''} aria-pressed={documentView === 'source'} onClick={() => setDocumentView('source')}>{t("Raw")}</button>
  </div>
  const skillMdContent = sourceLoading
    ? <SkeletonBlock layout="text" label={LOADING_COPY.sheetSource} />
    : sourceError
      ? <LoadError variant="inline" message={loadFailedMessage('SKILL.md ', sourceError)} retrying={sourceLoading} onRetry={reloadDocument} />
      : documentView === 'source' || !inspection
        ? <pre className="skill-document-source">{source}</pre>
        : <div className="skill-document-rendered">
          {inspection.lint.length > 0 && <div className="skill-lint" role="note">
            <b><Icon name="warn" size={12} />{t("Lint notices")}</b>
            <ul>{inspection.lint.map((issue) => <li key={issue.code}>{issue.message}</li>)}</ul>
          </div>}
          <FrontmatterTable fields={inspection.fields} />
          <MarkdownDocument html={skillMdHtml} onLink={openLink} />
        </div>
  const fileContent = fileLoading
    ? <SkeletonBlock layout="text" label={LOADING_COPY.sheetFile} />
    : fileError
      ? <LoadError variant="inline" message={loadFailedMessage('File', fileError)} retrying={fileLoading} onRetry={reloadDocument} />
      : !filePreview
        ? null
        : filePreview.kind === 'tooLarge'
          ? <div className="compact-empty">{t("File size")} {formatFileSize(filePreview.size)} {t("exceeds the 1 MB preview limit. Open the folder to view it.")}</div>
          : filePreview.kind === 'binary'
            ? <div className="compact-empty">{t("Binary file (")}{formatFileSize(filePreview.size)}{t(") cannot be previewed as text. Open the folder to inspect.")}</div>
            : isMarkdownPath(filePreview.path) && documentView === 'rendered'
              ? <div className="skill-document-rendered"><MarkdownDocument html={previewHtml} onLink={openLink} /></div>
              : <pre className="skill-document-source">{filePreview.content}</pre>
  const copyText = viewingSkillMd ? source : filePreview?.kind === 'text' ? filePreview.content : ''
  return <div className="details-workspace">
    <aside className="skill-tree-panel" aria-label={t("Skill files")}>
      <div className="details-panel-head">
        <h3>{t("Files")}</h3>
        {skill.localPath && !skill.isSystem && (
          <button type="button" className="ico-btn sm" title={t("Open folder")} aria-label={t("Open skill folder")} onClick={() => void openSkillDir(managedSkillId).catch((reason: unknown) => toast(messageOf(reason), 'error'))}>
            <Icon name="folder" size={12} />
          </button>
        )}
      </div>
      {treeLoading ? <SkeletonBlock layout="text" count={4} compact label={LOADING_COPY.sheetTree} />
        : treeError ? <LoadError variant="inline" message={loadFailedMessage(t("Files"), treeError)} retrying={treeLoading} onRetry={reloadDocument} />
        : tree.length === 0 ? <EmptyState variant="inline" copy={skill.localPath ? EMPTY_COPY.sheetTreeEmpty : EMPTY_COPY.sheetTreeRemote} />
        : <ul className="skill-tree-list">{tree.map((entry) => (
          <li key={entry.path} className={entry.path === selectedPath ? 'active' : ''} style={{ paddingLeft: `${entry.depth * 12}px` }} title={entry.path}>
            {entry.kind === 'file'
              ? <button type="button" className="skill-tree-file" aria-current={entry.path === selectedPath ? 'true' : undefined} onClick={() => setSelectedPath(entry.path)}><Icon name="file-text" size={12} /><span>{entry.name}</span></button>
              : <span className="skill-tree-file"><Icon name="folder" size={12} /><span>{entry.name}</span></span>}
          </li>
        ))}</ul>}
    </aside>
    <section className="skill-document-panel" aria-label={selectedPath}>
      <div className="details-panel-head">
        <h3 className="mono">{selectedPath}</h3>
        <div className="details-head-actions">
          {viewToggle}
          {copyText && (
            <button type="button" className="ico-btn sm" aria-label={t("Copy content")} title={t("Copy content")} onClick={() => void navigator.clipboard.writeText(copyText).then(() => toast('Copied')).catch((reason: unknown) => toast(messageOf(reason), 'error'))}>
              <Icon name="copy" size={12} />
            </button>
          )}
        </div>
      </div>
      {viewingSkillMd ? skillMdContent : fileContent}
    </section>
  </div>
}

function VersionsTab({ skill, replaceSkill, snapshotRequest, consumeSnapshotIntent, requestSnapshot, onBusyChange }: {
  skill: LocalSkill
  replaceSkill: (skill: LocalSkill) => void
  snapshotRequest: number
  consumeSnapshotIntent: () => boolean
  requestSnapshot: () => void
  onBusyChange: (busy: boolean) => void
}) {
  useI18n()
  const capabilities = useSpaceCapabilities()
  const offlineAt = useCatalogOffline()
  const versionDisplay = skillVersionDisplay(skill)
  const currentUser = useStore((state) => state.currentUser)
  const managedSkillId = localManagedSkillId(skill)
  const canManage = canManageSkillAsset(skill)
  const publicMarketplaceSource = isPublicMarketplaceSource(skill)
  const remoteServerId = currentUser && !publicMarketplaceSource
    ? currentAccountServerId(skill, currentUser.id)
    : undefined
  const [snapshotOpen, setSnapshotOpen] = useState(false)
  const snapshotOpening = useRef(false)
  const lastHandledRequest = useRef<number | null>(null)
  const { reviewEnvDeclarations, envReviewElement } = useEnvDeclarationReview()
  const [version, setVersion] = useState('')
  const [changelog, setChangelog] = useState(t("Save current state"))
  const [restoreTarget, setRestoreTarget] = useState<{ hash: string; receiptId?: string } | null>(null)
  const [remoteVersions, setRemoteVersions] = useState<ApiSkillVersion[]>([])
  const [remoteLoading, setRemoteLoading] = useState(Boolean(remoteServerId))
  const [remoteError, setRemoteError] = useState<string | null>(null)
  const [remoteReload, setRemoteReload] = useState(0)
  const [snapshotDiff, setSnapshotDiff] = useState<SkillFileDiff[] | null>(null)
  const [snapshotTree, setSnapshotTree] = useState<SkillTreeEntry[]>([])
  const [snapshotReviewOpen, setSnapshotReviewOpen] = useState(false)
  const [snapshotError, setSnapshotError] = useState('')
  const [versionState, setVersionState] = useState<SkillVersionState | null>(null)
  const [suggestedVersion, setSuggestedVersion] = useState<string | null>(null)
  const [remoteRepair, setRemoteRepair] = useState<ApiSkillVersion | null>(null)
  const versionTask = useVersionCreateTask(managedSkillId)
  const versionScope = useRef(versionTaskKey(versionIdentity(managedSkillId)))
  const [abandonTask, setAbandonTask] = useState<string | null>(null)
  const [diffView, setDiffView] = useState<{ title: string; lines: SkillDiffLine[] } | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [dialogBusy, setBusy] = useState(false)
  const busy = dialogBusy || versionTaskBlocks(versionTask)
  useEffect(() => { onBusyChange(busy) }, [busy, onBusyChange])
  useEffect(() => () => onBusyChange(false), [onBusyChange])
  useEffect(() => {
    if (!remoteServerId) {
      setRemoteVersions([])
      setRemoteLoading(false)
      setRemoteError(null)
      return
    }
    let active = true
    setRemoteLoading(true)
    setRemoteError(null)
    const scope = captureSessionScope()
    void requireSessionSpace(scope).then(space => apiGetSkillVersions(remoteServerId, skill.teamSharedFrom, space))
      .then(async versions => { if (await sessionSpaceMatches(scope) && active) setRemoteVersions(versions) })
      .catch(async (error: unknown) => {
        if (!await sessionSpaceMatches(scope) || !active) return
        setRemoteVersions([])
        setRemoteError(messageOf(error))
      })
      .finally(async () => { if (await sessionSpaceMatches(scope) && active) setRemoteLoading(false) })
    return () => { active = false }
  }, [remoteReload, remoteServerId, skill.teamSharedFrom, versionTask?.phase])

  const versionRows = mergeSkillVersionHistory(skill.versions, remoteVersions, skill.formalVersionId)
  const saveSnapshot = async (): Promise<void> => {
    if (!canManage) return toast(t("Only the author can create versions for a team-shared skill"), 'error')
    if (!skill.localPath || !changelog.trim()) return
    const scope = captureSessionScope()
    const identity = versionIdentity(managedSkillId)
    const { accountId, space } = identity
    const sessionMatches = (): boolean => versionTaskKey(versionIdentity(managedSkillId)) === versionScope.current && versionTaskKey(identity) === versionScope.current
    const assertSession = (): void => { if (!sessionMatches()) throw new Error(t("Account switched. Re-open the version dialog.")) }
    if (busy) return
    setSnapshotError('')
    setBusy(true)
    try {
      const expected = await requireSessionSpace(scope)
      assertSession()
      const serverId = accountId ? currentOwnedServerSkillId(skill, accountId) : undefined
      let publishingFormal = false
      const allocation = skillSnapshotAllocation(version, suggestedVersion)
      if (!remoteRepair) {
        const state = await getSkillVersionState(managedSkillId, expected)
        await requireSessionSpace(scope)
        assertSession()
        setVersionState(state)
        publishingFormal = Boolean(serverId && !state.pendingAllocation)
        if (state.pending && !state.pendingAllocation && !skill.hasWorkingCopy) throw new Error(t("Current version binding is pending sync and cannot be renumbered yet"))
        const latestRemote = publishingFormal && serverId ? await apiGetSkillVersions(serverId, undefined, expected) : []
        await requireSessionSpace(scope)
        assertSession()
        const error = publishingFormal
          ? skillVersionInputError(version, state.highWater, latestRemote.flatMap((item) => [item.version, ...(item.aliases ?? [])]))
          : skillSnapshotInputError(version, state.highWater, allocation, state.pendingLabel)
        if (error) throw new Error(error)
      }
      if ((publishingFormal || remoteRepair) && (!accountId || !space)) throw new Error(t("Sign in and try again"))
      await versionCreateTasks.start({ ...identity, version, changelog: changelog.trim(), allocation,
        serverId: publishingFormal ? serverId : undefined, repair: remoteRepair ?? undefined })
      await requireSessionSpace(scope)
      setSnapshotOpen(false)
      setSnapshotReviewOpen(false)
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope) || !sessionMatches()) return
      const message = t("Save failed: {value}", { value: messageOf(error) })
      setSnapshotError(message)
    } finally { if (await sessionSpaceMatches(scope)) setBusy(false) }
  }
  const restore = async (target: { hash: string; receiptId?: string }): Promise<void> => {
    const scope = captureSessionScope()
    setBusy(true)
    try {
      const space = await requireSessionSpace(scope)
      await restoreSkillVersion(managedSkillId, target.hash, target.receiptId, space)
      if (!sessionScopeMatches(scope)) return
      const local = await getLocalSkill(managedSkillId, await requireSessionSpace(scope))
      await requireSessionSpace(scope)
      if (!sessionScopeMatches(scope)) return
      if (local) replaceSkill(reconcileLocalSkillRefresh(skill, local))
      setRestoreTarget(null)
      requestLibrarySync()
      toast(t("Version restored; highest version number kept"))
    }
    catch (error: unknown) { if (await sessionSpaceMatches(scope)) toast(messageOf(error), 'error') }
    finally { if (await sessionSpaceMatches(scope)) setBusy(false) }
  }
  const openSnapshot = async (): Promise<void> => {
    if (!canManage || busy || snapshotOpen || snapshotOpening.current) return
    if (!skill.hasWorkingCopy && skill.versionStatus !== 'unversioned' && skill.versionStatus !== 'pending') return
    const scope = captureSessionScope()
    snapshotOpening.current = true
    try {
      const space = await requireSessionSpace(scope)
      // A version published to the server first confirms its keys (#251); the
      // written frontmatter then shows up in the diff below.
      if (currentUser && currentOwnedServerSkillId(skill, currentUser.id)) {
        const reviewed = await reviewEnvDeclarations(managedSkillId, skill.envDeps)
        await requireSessionSpace(scope)
        if (!reviewed.ok) return
        if (reviewed.skill) replaceSkill(reconcileLocalSkillRefresh(skill, reviewed.skill))
      }
      setRemoteRepair(null)
      setVersionState(null)
      setSuggestedVersion(null)
      setVersion('')
      setChangelog(t("Save detected local edits"))
      setSnapshotDiff(null)
      setSnapshotTree([])
      setSnapshotReviewOpen(false)
      setSnapshotError('')
      setSnapshotOpen(true)
      setDiffLoading(true)
      try {
        const [state, diff, tree] = await Promise.all([getSkillVersionState(managedSkillId, space), getSkillWorkingFileDiffs(managedSkillId), getSkillTree(managedSkillId).catch((): SkillTreeEntry[] => [])])
        await requireSessionSpace(scope)
        setSnapshotTree(tree)
        setVersionState(state)
        const suggestion = skillSnapshotSuggestedVersion(state)
        setSuggestedVersion(suggestion)
        setVersion(suggestion)
        setSnapshotDiff(diff)
      } catch (error: unknown) { if (await sessionSpaceMatches(scope)) setSnapshotError(t("Could not read version state: {value}. Close and try again.", { value: messageOf(error) })) }
      finally { if (await sessionSpaceMatches(scope)) setDiffLoading(false) }
    } catch (error: unknown) {
      if (await sessionSpaceMatches(scope)) throw error
    } finally { snapshotOpening.current = false }
  }
  useEffect(() => {
    if (lastHandledRequest.current === snapshotRequest) return
    lastHandledRequest.current = snapshotRequest
    if (consumeSnapshotIntent()) void openSnapshot()
  }, [snapshotRequest, consumeSnapshotIntent])
  const openRemoteRepair = (remote: ApiSkillVersion): void => {
    setRemoteRepair(remote)
    setVersion(remote.version)
    setChangelog(remote.changelog?.trim() || t("Backfill local version record"))
    setSnapshotDiff(null)
    setSnapshotTree([])
    setSnapshotReviewOpen(false)
    setSnapshotError('')
    setSnapshotOpen(true)
    setDiffLoading(true)
    void Promise.all([getSkillWorkingFileDiffs(managedSkillId), getSkillTree(managedSkillId).catch((): SkillTreeEntry[] => [])])
      .then(([files, tree]) => { setSnapshotDiff(files); setSnapshotTree(tree) })
      .catch((error: unknown) => setSnapshotError(t("Could not read diff: {value}. Close and try again.", { value: messageOf(error) })))
      .finally(() => setDiffLoading(false))
  }
  const openHistoryDiff = async (fromHash: string, toHash: string, title: string): Promise<void> => {
    setDiffLoading(true)
    try { setDiffView({ title, lines: await getSkillDiff(managedSkillId, fromHash, toHash) }) }
    catch (error: unknown) { toast(t("Could not load diff: {value}", { value: messageOf(error) }), 'error') }
    finally { setDiffLoading(false) }
  }
  const repairingRemoteVersion = remoteRepair !== null
  const versionError = repairingRemoteVersion ? null
    : versionState ? versionState.pending && !versionState.pendingAllocation && !skill.hasWorkingCopy
      ? t("Current version binding is pending sync and cannot be renumbered yet")
      : currentUser && currentOwnedServerSkillId(skill, currentUser.id) && !versionState.pendingAllocation
        ? skillVersionInputError(version, versionState.highWater)
        : skillSnapshotInputError(version, versionState.highWater, skillSnapshotAllocation(version, suggestedVersion), versionState.pendingLabel)
      : t("Loading full version history…")
  const snapshotSubmitDisabled = diffLoading || snapshotDiff === null || Boolean(versionError) || (!repairingRemoteVersion && skill.versionStatus !== 'unversioned' && !versionState?.pendingAllocation && !snapshotDiff?.length) || !changelog.trim()
  const snapshotSubmitLabel = repairingRemoteVersion ? t("Confirm Backfill") : versionState?.pendingAllocation ? 'Save & Re-sync' : t("Create Version")
  const snapshotTitle = repairingRemoteVersion ? t("Backfill Local Version Record") : versionState?.pendingAllocation ? t("Adjust Pending Version") : t("Confirm Changes")
  const snapshotForm = (autoFocus: boolean): ReactNode => <div className="form-stack"><label>{t("Version")}<input autoFocus={autoFocus} value={version} disabled={dialogBusy} readOnly={repairingRemoteVersion} onChange={event => setVersion(event.target.value)} placeholder={t("e.g. 0.1.1")} /></label><label>{t("Release Notes")}<textarea rows={2} value={changelog} disabled={dialogBusy} readOnly={repairingRemoteVersion} onChange={event => setChangelog(event.target.value)} placeholder={t("Describe what changed")} /></label></div>
  const snapshotNotices = <>
    {repairingRemoteVersion && <div className="banner banner-info">{t("This version already exists in the cloud. This action backfills only the local version record without overwriting files. Click \"Review Diff\" to compare current files.")}</div>}
    {(snapshotError || versionError) && <div className="banner banner-error" role="alert">{snapshotError || versionError}</div>}
  </>
  return <><div><div className="panel-title-row"><div><h3>{t("Versions")}</h3><p className="panel-subtitle">{canManage ? t("Track snapshots whenever this skill changes") : t("Team shared versions — only the author can publish new versions")}</p></div></div>
    {versionTask && (versionTaskBlocks(versionTask) || versionTask.error) && <div className={`banner ${versionTask.error ? 'banner-error' : 'banner-info'}`} role="status"><span>{versionTask.error ?? t("Creating {version}…", { version: versionTask.version })}</span>{versionTask.phase === 'failed' && <><button className="btn btn-soft btn-sm" onClick={() => versionCreateTasks.retry(versionTask.key)}>{versionTask.result ? t("Backfill Local Record") : t("Retry")}</button>{versionTask.serverId && !versionTask.result && <button className="btn btn-ghost btn-sm" onClick={() => setAbandonTask(versionTask.key)}>{t("Abandon & Check History")}</button>}{(versionTask.result || !versionTask.serverId) && <button className="btn btn-ghost btn-sm" onClick={() => { versionCreateTasks.deferRecord(versionTask.key); requestLibrarySync() }}>{versionTask.result ? t("Backfill Later") : t("Re-check Version")}</button>}</>}</div>}
    <MotionPresence>{abandonTask && <ConfirmModal title={t("Abandon and check version history?")} description={t("A remote version may already exist. This only clears the local task without rolling back the server. Check version history to backfill or repair.")} confirmLabel={t("Abandon & Check")} destructive onCancel={() => setAbandonTask(null)} onConfirm={() => { versionCreateTasks.abandonUnknown(abandonTask); setAbandonTask(null); setRemoteReload(value => value + 1); requestLibrarySync() }} />}</MotionPresence>
    {(skill.hasWorkingCopy || skill.versionStatus === 'unversioned' || skill.versionStatus === 'pending') && <div className="working-copy-banner"><span className="working-copy-icon"><Icon name="hist" size={16} /></span><div><b>{skill.hasWorkingCopy ? t("Local edits detected") : versionDisplay.problem ? t("Version history needs attention") : skill.versionStatus === 'pending' ? t("Version pending confirmation") : t("Version not saved yet")}</b><span>{skill.hasWorkingCopy ? t("{value} changed file{value2}", { value: skill.workingCopyChanges ?? 0, value2: currentLanguage() === 'zh-CN' ? '' : (skill.workingCopyChanges ?? 0) === 1 ? '' : 's' }) : versionDisplay.problem ?? (skill.versionStatus === 'pending' ? t("Account sync has not confirmed this version yet") : t("Save current contents to track versions"))}</span></div>{canManage && <button className="btn btn-primary btn-sm" disabled={busy} onClick={requestSnapshot}>{versionTaskBlocks(versionTask) ? t("Creating…") : skill.versionStatus === 'pending' ? t("Inspect Pending") : t("Review & Save")}</button>}</div>}
    {remoteLoading && versionRows.length === 0
      ? <SkeletonBlock layout="rows" count={3} compact label={LOADING_COPY.sheetVersions} />
      : <>{remoteError && <LoadError message={loadFailedMessage(t("Server versions"), remoteError)} retrying={remoteLoading} onRetry={() => setRemoteReload((value) => value + 1)} />}{versionRows.length === 0
        ? <EmptyState copy={canManage ? EMPTY_COPY.sheetVersionsNone : EMPTY_COPY.sheetVersionsNoneReadOnly} icon="hist" compact />
        : <div className="version-list">{versionRows.map((item) => {
          const localIndex = item.localIndex
          const older = localIndex === undefined ? undefined : skill.versions[localIndex + 1]
          const isCurrent = item.isCurrent
          const remote = item.remoteVersion
          const source = item.source === 'agent' ? t("Agent") : item.source === 'local' ? t("Local") : localIndex === undefined && remote ? (skill.teamSharedFrom ? t("Team") : t("Other device")) : undefined
          const status = item.versionStatus === 'pending' ? t("Pending") : item.remote || item.versionStatus === 'confirmed' ? t("Synced") : item.versionStatus === 'local' ? t("Local only") : undefined
          // Reference order: who · when, then sync state.
          const when = item.sortTime > 0 ? notificationTimeLabel(item.sortTime) : item.date
          const metadata = [source, when, status, item.formalLabel && item.formalLabel !== item.version ? t("Upstream {formalLabel}", { formalLabel: item.formalLabel }) : undefined].filter(Boolean).join(' · ')
          return <VersionTimeline key={item.key} version={item.versionStatus === 'unversioned' || !item.version ? 'Snapshot' : item.version} versioned={item.versionStatus !== 'unversioned' && Boolean(item.version)} current={isCurrent} note={item.changelog} metadata={metadata} actions={<>
            {canManage && skill.localPath && remote && localIndex === undefined && <button className="btn btn-warn btn-sm" disabled={busy || diffLoading} title={t("Exists in the cloud, missing local record. Backfilling will not overwrite files.")} onClick={() => openRemoteRepair(remote)}>{t("Backfill")}</button>}
            {localIndex !== undefined && item.gitHash && older?.gitHash && <button className="btn btn-ghost btn-sm" disabled={diffLoading} onClick={() => void openHistoryDiff(older.gitHash as string, item.gitHash as string, `${older.version} → ${item.version}`)}>{t("Diff")}</button>}
            {localIndex !== undefined && !isCurrent && item.gitHash && <button className="btn btn-ghost btn-sm" onClick={() => setRestoreTarget({ hash: item.gitHash as string, receiptId: item.receiptId })}>{t("Restore")}</button>}
            {item.gitHash && <button className="btn btn-ghost btn-sm" title={t("Commit {gitHash}", { gitHash: item.gitHash })} onClick={() => void navigator.clipboard.writeText(item.gitHash as string).then(() => toast(t("Commit hash copied"))).catch((reason: unknown) => toast(t("Copy failed: {value}", { value: messageOf(reason) }), 'error'))}>{t("Copy hash")}</button>}
          </>} />
        })}</div>}</>}</div>
    {envReviewElement}
    <MotionPresence>{snapshotOpen && <FocusTrapDialog className="modal-layer above-sheet" label={t("Create skill version")} onEscape={() => setSnapshotOpen(false)} escapeDisabled={busy}
      ariaHidden={snapshotReviewOpen}
      style={snapshotReviewOpen ? { opacity: 0, pointerEvents: 'none' } : undefined}>
      <div className="modal-card compact"><div className="modal-head"><div><span className="eyebrow">{t("Versions")}</span><h2>{snapshotTitle}</h2></div><button className="ico-btn" onClick={() => setSnapshotOpen(false)} disabled={busy} aria-label={t("Close version dialog")}><Icon name="x" size={16} /></button></div>
        <InfoRows rows={[{ label: t("Changed files"), value: diffLoading ? t("Checking…") : `${snapshotDiff?.length ?? 0}` }]} />
        <button type="button" className="btn btn-soft" disabled={busy || diffLoading || snapshotDiff === null} onClick={() => setSnapshotReviewOpen(true)}>{t("Review Diff")}</button>
        {snapshotForm(true)}
        {snapshotNotices}
        <div className="modal-actions"><button className="btn btn-ghost" onClick={() => setSnapshotOpen(false)} disabled={busy}>{t("Cancel")}</button><button className="btn btn-primary" onClick={() => void saveSnapshot()} disabled={busy || snapshotSubmitDisabled}>{busy ? t("Saving…") : snapshotSubmitLabel}</button></div>
      </div>
    </FocusTrapDialog>}</MotionPresence>
    <MotionPresence>{snapshotOpen && snapshotReviewOpen && <FileDiffReview title={snapshotTitle} eyebrow={t("Versions")} files={snapshotDiff ?? []} tree={snapshotTree}
      summary={<><VersionChange current={skill.version || '—'} next={version || '—'} /><InfoRows rows={[{ label: t("Changed files"), value: `${snapshotDiff?.length ?? 0}` }]} /></>}
      form={snapshotForm(false)} notices={snapshotNotices} busy={busy} submitDisabled={snapshotSubmitDisabled} submitLabel={snapshotSubmitLabel}
      onBack={() => setSnapshotReviewOpen(false)} onCancel={() => { setSnapshotReviewOpen(false); setSnapshotOpen(false) }} onSubmit={() => void saveSnapshot()} />}</MotionPresence>
    <MotionPresence>{diffView && <FocusTrapDialog className="modal-layer above-sheet" label={t("Version diff")} onEscape={() => setDiffView(null)}><div className="modal-card skill-dialog diff-modal"><div className="modal-head"><div><span className="eyebrow">{t("Version Diff")}</span><h2>{diffView.title}</h2></div><button className="ico-btn" onClick={() => setDiffView(null)} aria-label={t("Close diff")}><Icon name="x" size={16} /></button></div><DiffPreview lines={diffView.lines} loading={false} /><div className="modal-actions"><button className="btn btn-primary" onClick={() => setDiffView(null)}>{t("Done")}</button></div></div></FocusTrapDialog>}</MotionPresence>
    <MotionPresence>{restoreTarget && <ConfirmModal eyebrow={t("Restore Version")} title={t("Restore to this version?")} description={t("Current files will revert to this version while keeping existing history and version ceiling intact.")} confirmLabel={t("Restore")} onCancel={() => setRestoreTarget(null)} onConfirm={() => void restore(restoreTarget)} busy={busy} />}</MotionPresence>
  </>
}

function SourceEdits({ skill, replaceSkill, checking, baselineError }: { skill: LocalSkill; replaceSkill: (skill: LocalSkill) => void; checking: boolean; baselineError: string | null }): ReactNode {
  useI18n()
  const managedId = localManagedSkillId(skill)
  const [busy, setBusy] = useState(false)
  const [action, setAction] = useState<'copy' | 'discard' | null>(null)
  const [diff, setDiff] = useState<SkillDiffLine[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const unavailable = skill.sourceModifiedFiles == null || skill.sourcePackageReady === false
  const label = sourceModificationLabel(skill) ?? (unavailable && (skill.acquisitionSource !== 'local' || skill.catalogOrigin) ? t("Original baseline unavailable") : null)
  const [copyId, setCopyId] = useState<string | null>(null)
  const showDiff = async (): Promise<void> => {
    setBusy(true); setError(null)
    try { setDiff(await getSkillSourceDiff(managedId)) } catch (e) { setError(userMessage(e)) } finally { setBusy(false) }
  }
  const apply = async (): Promise<void> => {
    const scope = captureSessionScope()
    setBusy(true); setError(null)
    const userId = useStore.getState().currentUser?.id
    const space = readAuthSpace()
    const current = (): boolean => useStore.getState().currentUser?.id === userId && readAuthSpace() === space
    try {
      if (action === 'discard') {
        const restored = await discardSkillSourceChanges(managedId)
        if (!current()) throw new Error(t("Account switched. Refresh the active account."))
        replaceSkill(restored)
      }
      else {
        const copy = copyId ? await getLocalSkill(copyId, await requireSessionSpace(scope)) : await saveSkillAsPersonal(managedId)
        await requireSessionSpace(scope)
        if (!current()) throw new Error(t("Account switched; personal copy kept in previous account"))
        if (!copy) throw new Error(t("Copy no longer exists. Refresh and try again."))
        setCopyId(copy.id)
        if (!useStore.getState().skills.some(item => item.id === copy.id)) useStore.getState().setSkills([...useStore.getState().skills, copy])
        if (userId && space) {
          await librarySyncRun()
          if (useStore.getState().currentUser?.id !== userId || readAuthSpace() !== space) throw new Error(t("Account switched; personal copy kept"))
          await libraryAuthorAsset(copy.id)
          const updated = await getLocalSkill(copy.id, await requireSessionSpace(scope))
          await requireSessionSpace(scope)
          if (updated && useStore.getState().currentUser?.id === userId && readAuthSpace() === space) useStore.getState().replaceSkill(copy.id, updated)
        }
        toast(t("Saved as your own personal skill copy"))
      }
      setAction(null); requestLibrarySync()
    } catch (e) { setAction(null); setError(userMessage(e)) } finally { setBusy(false) }
  }
  if (!label) return error ? <p className="banner banner-error" role="alert">{error}</p> : null
  return <>
    <div className="source-edits-banner">
      <div className="source-edits-banner-head">
        <Icon name="alert-circle" size={14} />
        <span>{unavailable ? (checking ? t("Verifying source baseline…") : t("Modified after sync")) : t("Modified locally ({value} files)", { value: skill.sourceModifiedFiles ?? 0 })}</span>
      </div>
      <div className="source-edits-banner-actions">
        <button type="button" className="btn btn-obsidian btn-sm" style={{ flex: 1 }} disabled={busy} onClick={() => setAction('copy')}>{t("Save Personal Copy")}</button>
        <button type="button" className="btn btn-white btn-sm" disabled={busy || unavailable} onClick={() => setAction('discard')}>{t("Discard")}</button>
        {skill.sourceModifiedFiles != null && (
          <button type="button" className="btn btn-white btn-sm" disabled={busy} onClick={() => void showDiff()}>{t("Diff")}</button>
        )}
      </div>
    </div>
    {error && <p className="banner banner-error" role="alert">{error}</p>}
    <MotionPresence>{action && <ConfirmModal title={action === 'copy' ? t("Save as Personal Copy") : t("Discard Local Edits")} description={action === 'copy' ? t("Creates an independent personal copy in My Skills without altering the shared original.") : t("Backs up your current files to Trash and restores the synced version.")} confirmLabel={action === 'copy' ? t("Save Copy") : t("Discard")} busy={busy} onCancel={() => setAction(null)} onConfirm={() => void apply()} />}</MotionPresence>
    <MotionPresence>{diff && <FocusTrapDialog className="modal-layer above-sheet" label={t("Local Changes")} onEscape={() => setDiff(null)}><div className="modal-card skill-dialog diff-modal"><div className="modal-head"><h2>{t("Local Changes")}</h2><button type="button" className="ico-btn sm" aria-label={t("Close")} onClick={() => setDiff(null)}><Icon name="x" size={14} /></button></div><DiffPreview lines={diff} loading={false} /></div></FocusTrapDialog>}</MotionPresence>
  </>
}

function DiffPreview({ lines, loading }: { lines: SkillDiffLine[]; loading: boolean }) {
  useI18n()
  if (loading) return <SkeletonBlock layout="text" compact label={LOADING_COPY.sheetDiff} />
  if (lines.length === 0) return <EmptyState variant="inline" copy={EMPTY_COPY.sheetDiffNone} />
  const additions = lines.filter((line) => line.kind === 'add').length
  const deletions = lines.filter((line) => line.kind === 'del').length
  return <div className="diff-preview"><div className="diff-summary"><span className="diff-add">+{additions}</span><span className="diff-del">-{deletions}</span><span>{lines.length} {t("context lines")}</span></div><pre>{lines.map((line, index) => <span key={`${index}-${line.content.slice(0, 16)}`} className={`diff-${line.kind}`}>{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}{line.content}</span>)}</pre></div>
}

function EnvironmentTab({ skill, replaceSkill, focusEnvName, focusTeamId }: { skill: LocalSkill; replaceSkill: (skill: LocalSkill) => void; focusEnvName?: string; focusTeamId?: string }) {
  useI18n()
  const vault = useUnifiedKeys()
  const canManage = !skill.isSystem && (canManageSkillAsset(skill) || skill.acquisitionSource === 'local')
  const currentUser = useStore((state) => state.currentUser)
  const setView = useStore((state) => state.setView)
  const managedSkillId = localManagedSkillId(skill)
  const policy = useSkillKeyPolicy(skill)
  const role = keyViewerRole({ canManage, signedIn: Boolean(currentUser), teamSkill: skill.acquisitionSource === 'team' || Boolean(skill.teamSharedFrom) })
  const section = keySectionElements(role, skill.accountSyncRequired)
  const [adding, setAdding] = useState(false)
  const [newKey, setNewKey] = useState('')
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [detectResult, setDetectResult] = useState<string | null>(null)
  const [detectedSuggestions, setDetectedSuggestions] = useState<EnvSuggestion[]>([])
  const [saveError, setSaveError] = useState<string | null>(null)
  const setKeysPageIntent = useStore((state) => state.setKeysPageIntent)
  // 「共享给团队」 (#294): the share dialog for this Skill's personal key, or the 钥匙 page's 团队 tab.
  const capabilities = useSpaceCapabilities()
  const offlineAt = useCatalogOffline()
  const [snapshot, setSnapshot] = useState<EnvDeclarationSnapshot | null>(null)
  const [declarationError, setDeclarationError] = useState<string | null>(null)
  const [declarationStale, setDeclarationStale] = useState(true)
  const declarationRequest = useRef(0)
  const declarationRead = useRef<Promise<boolean> | null>(null)
  const [copyRequest, setCopyRequest] = useState<{ key?: string; required?: boolean; snapshot: EnvDeclarationSnapshot } | null>(null)
  const { reviewEnvDeclarations, envReviewElement } = useEnvDeclarationReview()
  const [writingBack, setWritingBack] = useState(false)
  const canReadDeclarations = Boolean(skill.localPath)
  const currentContentHash = skill.versions.find(version => version.isCurrent)?.gitHash
  const startDeclarationRead = useCallback((): Promise<boolean> => {
    const request = ++declarationRequest.current
    setDeclarationStale(true); setDeclarationError(null)
    const pending = readSkillEnvDeclaration(managedSkillId)
      .then(next => { if (request !== declarationRequest.current) return false; setSnapshot(next); setDeclarationStale(false); return true })
      .catch((error: unknown) => { if (request === declarationRequest.current) setDeclarationError(messageOf(error)); return false })
    declarationRead.current = pending
    return pending
  }, [managedSkillId])
  useEffect(() => {
    if (!canReadDeclarations) return
    void startDeclarationRead()
    return () => { declarationRequest.current++ }
  }, [canReadDeclarations, startDeclarationRead, skill.workingCopyHash, skill.version, currentContentHash, currentUser?.id])
  const requirementSkill = { ...skill, envDeps: snapshot ? envDependenciesForSnapshot(snapshot, skill.envDeps) : [] }
  const targetDeclarations = envDeclarationsFromDependencies(requirementSkill.envDeps, true)
  const declarationsChanged = snapshot !== null && snapshot.state !== 'invalid' && (snapshot.state === 'undeclared' || envDeclarationsChanged(snapshot.entries, targetDeclarations))
  if (vault.context?.enabled) return <SkillKeyGraph key={JSON.stringify([vault.context.space.spaceId, vault.context.accountUserId, managedSkillId])} {...{ focusTeamId }} context={vault.context} skill={skill} rows={policy.rows.flatMap(row => row.resolution ? [row.resolution] : [])} snapshot={snapshot} declarationStale={declarationStale} canManage={canManage} loading={policy.loading || vault.loading} error={declarationError || policy.error || vault.error} reload={async (): Promise<boolean> => {
    vault.reload(); policy.reload()
    let pending = startDeclarationRead()
    let result = await pending
    // replaceSkill can trigger a newer read; its outcome owns freshness.
    while (declarationRead.current && declarationRead.current !== pending) { pending = declarationRead.current; result = await pending }
    return result
  }} replaceSkill={replaceSkill} focusEnvName={focusEnvName} />
  if (!skill.localPath) return <div className="key-empty" id="skill-detail-env">
    <span>{t("Install locally to configure required keys")}</span>
    {skill.envDeps.length > 0 && <span> ({skill.envDeps.map((dependency) => dependency.key).join(', ')})</span>}
  </div>
  const persistDependencies = async (keys: string[], suggestions: EnvSuggestion[] = []): Promise<LocalSkill> => {
    const existing = new Map(skill.envDeps.map((dependency) => [dependency.key, dependency]))
    const suggested = new Map(suggestions.map((suggestion) => [suggestion.key, suggestion]))
    const envDeps = keys.map((key): LocalSkill['envDeps'][number] => {
      const current = existing.get(key)
      if (current) return current
      const suggestion = suggested.get(key)
      return suggestion ? {
        key,
        description: t("Detected by static scan"),
        required: suggestion.confidence === 'declared' || suggestion.confidence === 'high',
        configured: false,
        sharePolicy: 'none',
        sharedTeams: [],
        origin: 'detected',
        confidence: suggestion.confidence,
      } : {
        key,
        description: t("Added manually"),
        required: true,
        configured: false,
        sharePolicy: 'none',
        sharedTeams: [],
        origin: 'manual',
      }
    })
    let updated = { ...skill, envDeps }
    const ownedServerId = currentUser ? currentOwnedServerSkillId(skill, currentUser.id) : undefined
    if (canManage && ownedServerId) {
      const actual = await readSkillEnvDeclaration(managedSkillId)
      if (actual.state === 'invalid') throw new Error(actual.reason ?? t("Invalid key declarations; fix and try again"))
      await apiUpdateSkill(ownedServerId, {
        envDependencies: actual.entries,
      })
    }
    if (skill.localPath) updated = await syncEnvDependencies(managedSkillId, keys, suggestions)
    replaceSkill(updated)
    return updated
  }
  const detect = async (): Promise<void> => {
    if (!skill.localPath || detecting) return
    setDetecting(true)
    setDetectResult(null)
    setDetectedSuggestions([])
    try {
      const suggestions = await detectEnvVarSuggestions(managedSkillId)
      setDetectedSuggestions(suggestions)
      // low confidence is a hint only and not added to declarations (#250).
      const detected = suggestions.filter((suggestion) => suggestion.confidence !== 'low').map((suggestion) => suggestion.key)
      const known = new Set(skill.envDeps.map((dependency) => dependency.key))
      const added = detected.filter((key) => !known.has(key))
      await persistDependencies([...known, ...added], suggestions)
      setDetectResult(added.length > 0 ? t("Added {value}", { value: added.join(', ') }) : t("No new keys found"))
    }
    catch (error: unknown) { setDetectResult(null); toast(messageOf(error), 'error') }
    finally { setDetecting(false) }
  }
  const confirmPending = async (key: string, required: boolean): Promise<void> => {
    if (!snapshot || snapshot.state === 'invalid') return
    const dependency = skill.envDeps.find((item) => item.key === key) ?? { key }
    const space = readAuthSpace()
    const userId = currentUser?.id
    try {
      const written = declarationsWithConfirmedKey(snapshot.entries, dependency, required)
      const updated = await declareSkillEnv(managedSkillId, written, snapshot.contentSha256)
      if (useStore.getState().currentUser?.id !== userId || !sameSpace(space, readAuthSpace())) return
      replaceSkill(updated)
      setSnapshot(await readSkillEnvDeclaration(managedSkillId))
      policy.reload()
      toast(t("{key} confirmed as required for this skill", { key: key }))
    } catch (error: unknown) { toast(messageOf(error), 'error') }
  }
  const writeBack = async (): Promise<void> => {
    if (!declarationsChanged || writingBack) return
    setWritingBack(true)
    try {
      const result = await reviewEnvDeclarations(managedSkillId, skill.envDeps)
      if (result.skill) { replaceSkill(result.skill); setSnapshot(await readSkillEnvDeclaration(managedSkillId)); policy.reload(); toast(KEY_COPY.writeBackDone) }
    } catch (error: unknown) { toast(messageOf(error), 'error') }
    finally { setWritingBack(false) }
  }
  const addDependency = async (): Promise<void> => {
    const normalized = newKey.trim().toUpperCase()
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(normalized)) {
      return setSaveError(t("Variable name must start with an uppercase letter and use only A–Z, 0–9, and _"))
    }
    if (skill.envDeps.some((dependency) => dependency.key === normalized)) {
      return setSaveError(t("This key is already in the list"))
    }
    setSaving(true)
    setSaveError(null)
    try {
      await persistDependencies([...skill.envDeps.map((dependency) => dependency.key), normalized])
      setAdding(false)
      setNewKey('')
      toast(t("{normalized} added as pending suggestion", { normalized: normalized }))
    } catch (error: unknown) { setSaveError(messageOf(error)) }
    finally { setSaving(false) }
  }
  const removeDependency = async (): Promise<void> => {
    if (!deletingKey) return
    setSaving(true)
    try {
      if (snapshot?.entries.some(entry => entry.key === deletingKey)) {
        const updated = await declareSkillEnv(managedSkillId, snapshot.entries.filter(entry => entry.key !== deletingKey), snapshot.contentSha256)
        replaceSkill(updated)
        setSnapshot(await readSkillEnvDeclaration(managedSkillId))
        await deleteSkillEnv(managedSkillId, deletingKey, currentUser?.id ?? null)
      } else {
        await persistDependencies(skill.envDeps.filter(dependency => dependency.key !== deletingKey).map(dependency => dependency.key))
      }
      toast(t("Removed declaration for {deletingKey}", { deletingKey: deletingKey }))
      setDeletingKey(null)
    } catch (error: unknown) { toast(messageOf(error), 'error') }
    finally { setSaving(false) }
  }
  const createPersonalCopy = async (): Promise<void> => {
    if (!copyRequest || saving) return
    setSaving(true)
    setSaveError(null)
    const space = readAuthSpace()
    const userId = currentUser?.id
    try {
      const dependency = copyRequest.key ? skill.envDeps.find(entry => entry.key === copyRequest.key) ?? { key: copyRequest.key } : null
      const copy = dependency
        ? await declareSkillEnv(managedSkillId, declarationsWithConfirmedKey(copyRequest.snapshot.entries, dependency, copyRequest.required), copyRequest.snapshot.contentSha256, true)
        : await saveSkillAsPersonal(managedSkillId)
      const state = useStore.getState()
      if (state.currentUser?.id !== userId || !sameSpace(space, readAuthSpace())) return
      state.setSkills([...state.skills, copy])
      state.setView('skills')
      state.openSkillSheet(copy.id, 'environment', 'env')
      setCopyRequest(null)
      toast(dependency ? t("Saved as personal skill and added key declaration") : t("Saved as personal skill — confirm required keys"))
    } catch (error: unknown) { setSaveError(messageOf(error)) }
    finally { setSaving(false) }
  }
  return <>
    <KeysExplainer />
    <section className="key-section-head" id="skill-detail-env">
      <div><h3>{t(KEYS_SECTION_TITLE)}</h3><p>{KEY_COPY.sectionSubtitle}</p></div>
      {section.shareHint && currentUser && <button type="button" className="btn btn-ghost btn-sm key-section-share" onClick={() => { setKeysPageIntent({ tab: 'personal' }); setView('keys') }}><Icon name="key-round" size={13} />{KEY_COPY.shareToTeam}</button>}
    </section>
    {policy.error && <div className="banner banner-error key-policy-error" role="alert"><Icon name="warn" size={14} />{loadFailedMessage(t("Key status"), policy.error)}<button type="button" className="link-button" onClick={policy.reload}>{RETRY_LABEL}</button></div>}
    {declarationError && <div className="banner banner-error" role="alert">{declarationError}</div>}
    {!snapshot && !declarationError && <SkeletonBlock layout="text" compact label={t("Loading key declarations")} />}
    {snapshot?.state === 'declared_empty' && <div className="key-empty"><span>{requirementSkill.envDeps.some(dependency => dependency.pending) ? t("Author confirmed no keys needed; pending suggestions below") : t("This skill requires no keys")}</span></div>}
    {snapshot?.state === 'undeclared' && <div className="banner banner-info" role="status">{t("Required keys not confirmed yet.")} {requirementSkill.envDeps.length > 0 ? t("Confirm suggestions below before use.") : canManage ? t("Add declarations or confirm none are needed.") : t("Ask the author to declare keys, or save a personal copy to configure.")}
      {!canManage && requirementSkill.envDeps.length === 0 && !skill.isSystem && <button type="button" className="btn btn-soft btn-sm" onClick={() => { setSaveError(null); setCopyRequest({ snapshot }) }}>{t("Save Personal Copy")}</button>}
    </div>}
    {snapshot?.state === 'invalid' && <div className="banner banner-error" role="alert">{snapshot.reason ?? t("Invalid key declaration format. Please fix and retry.")}</div>}
    {snapshot && snapshot.state !== 'invalid' && <KeyRequirementList skill={requirementSkill} role={role} policy={policy} replaceSkill={replaceSkill} onConfirmPending={canManage ? confirmPending : undefined} onCreatePersonalCopy={!canManage ? (key, required) => { setSaveError(null); setCopyRequest({ key, required, snapshot }) } : undefined} />}
    {section.authorTools && <section className="key-author-tools">
      <h4 className="key-author-heading"><Icon name="wrench" size={14} />{KEY_COPY.declarationsTitle}</h4>
      <div className="key-author-body">
        <div className="key-author-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setAdding(true); setSaveError(null) }}><Icon name="plus" size={13} />{t("Add manually")}</button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={detecting} onClick={() => void detect()}><Icon name="spark" size={13} />{detecting ? t("Scanning…") : t("Re-scan")}</button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!declarationsChanged || writingBack} title={skill.envDeps.some(entry => entry.pending) ? t("Confirm pending suggestions first") : declarationsChanged ? undefined : t("Declarations unchanged")} onClick={() => void writeBack()}><Icon name="doc" size={13} />{writingBack ? t("Writing…") : KEY_COPY.writeBack}</button>
        </div>
        {detectResult && <p className="key-author-note" role="status">{detectResult}</p>}
        {detectedSuggestions.length > 0 && <ul className="key-detect-list" aria-label={t("Scan results")}>
          {detectedSuggestions.map((suggestion) => <DetectedKeyRow key={suggestion.key} suggestion={suggestion} declared={skill.envDeps.some((dependency) => dependency.key === suggestion.key)} />)}
        </ul>}
        {requirementSkill.envDeps.length > 0 && <ul className="key-author-declared" aria-label={t("Key declarations and suggestions")}>
          {requirementSkill.envDeps.map((dependency) => <li key={dependency.key}>
            <code>{dependency.key}</code>
            <button type="button" className="btn btn-ghost btn-sm" aria-label={t("Remove declaration for {key}", { key: dependency.key })} onClick={() => setDeletingKey(dependency.key)}><Icon name="trash" size={13} />{t("Remove")}</button>
          </li>)}
        </ul>}
      </div>
    </section>}
    <MotionPresence>{adding && <FocusTrapDialog className="modal-layer above-sheet" label={t("Add key manually")} onEscape={() => setAdding(false)} escapeDisabled={saving}><div className="modal-card compact"><div className="modal-head"><div><span className="eyebrow">{KEY_COPY.declarationsTitle}</span><h2>{t("Add Key Manually")}</h2></div><button className="ico-btn" onClick={() => !saving && setAdding(false)} disabled={saving} aria-label={t("Close add key dialog")}><Icon name="x" size={16} /></button></div><p className="modal-copy">{t("Registers only the variable name — secret values are never written to your profile or skill package.")}</p><label className="secret-input-label"><span>{t("Key name")}</span><input autoFocus value={newKey} onChange={(event) => setNewKey(event.target.value.toUpperCase())} onKeyDown={(event) => { if (event.key === 'Enter') void addDependency() }} placeholder={t("e.g. OPENAI_API_KEY")} /></label>{saveError && <div className="banner banner-error"><Icon name="warn" size={14} />{saveError}</div>}<div className="modal-actions"><button className="btn btn-ghost" onClick={() => setAdding(false)} disabled={saving}>{t("Cancel")}</button><button className="btn btn-primary" onClick={() => void addDependency()} disabled={saving || !newKey.trim()}>{saving ? t("Adding…") : t("Add")}</button></div></div></FocusTrapDialog>}</MotionPresence>
    <MotionPresence>{deletingKey && <ConfirmModal eyebrow={KEY_COPY.declarationsTitle} title={t("Remove {deletingKey} declaration?", { deletingKey: deletingKey })} description={t("Removes the declaration and any per-skill value. Keys in your personal vault are unaffected.")} confirmLabel={t("Remove Declaration")} destructive busy={saving} onCancel={() => setDeletingKey(null)} onConfirm={() => void removeDependency()} />}</MotionPresence>
    <MotionPresence>{copyRequest && <ConfirmModal eyebrow={t("Key Requirements")} title={copyRequest.key ? t("Save Personal Copy & Declare") : t("Save as Personal Skill")} description={t("Your copy is independent, uses your own keys directly, does not auto-sync with the original, and does not inherit prior key bindings or consent. Confirm declarations in your copy.")} confirmLabel={copyRequest.key ? t("Save Copy & Declare") : t("Save Personal Copy")} busy={saving} onCancel={() => setCopyRequest(null)} onConfirm={() => void createPersonalCopy()}>
      {copyRequest.key && <InfoRows rows={[{ label: t("Variable"), value: copyRequest.key }, { label: t("Purpose"), value: 'Add variable declaration only' }]} />}
      {saveError && <div className="banner banner-error" role="alert">{saveError}</div>}
    </ConfirmModal>}</MotionPresence>
    {envReviewElement}
  </>
}

function marketplaceStatusLabel(status: MarketplaceSubmissionStatus): string {
  if (status === 'submitted') return t("Submitted")
  if (status === 'under_review') return t("In Review")
  if (status === 'approved') return 'Approved'
  if (status === 'rejected') return 'Rejected'
  return 'Withdrawn'
}

function MarketplaceShareBlock({ skill, canManage, onSync, submitFromFooter, storeSubmitRequested, consumeStoreRequest }: { skill: LocalSkill; canManage: boolean; onSync: (announce?: boolean) => Promise<LocalSkill | null>; submitFromFooter: boolean; storeSubmitRequested?: boolean; consumeStoreRequest?: () => void }) {
  useI18n()
  const currentUser = useStore((state) => state.currentUser)
  const promptForAuth = useStore((state) => state.promptForAuth)
  const [marketplace, setMarketplace] = useState<MarketplaceState | null>(null)
  const [remoteVersions, setRemoteVersions] = useState<ApiSkillVersion[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [submitOpen, setSubmitOpen] = useState(false)
  const [selectedVersionId, setSelectedVersionId] = useState('')
  const [submitterNote, setSubmitterNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmAction, setConfirmAction] = useState<'withdraw' | 'unpublish' | null>(null)
  const [actionServerId, setActionServerId] = useState<string | null>(null)
  const processedStoreRequest = useRef(false)
  const accountId = currentUser?.id
  const ownedServerId = accountId ? currentOwnedServerSkillId(skill, accountId) : undefined

  useEffect(() => {
    let active = true
    setMarketplace(null)
    setRemoteVersions([])
    setError(null)
    setActionError(null)
    if (!canManage || !ownedServerId || !accountId) {
      setLoading(false)
      return () => { active = false }
    }
    setActionServerId(ownedServerId)
    setLoading(true)
    const scope = captureSessionScope()
    void requireSessionSpace(scope).then(space => Promise.all([apiGetMarketplaceState(ownedServerId, space), apiGetSkillVersions(ownedServerId, undefined, space)]))
      .then(async ([state, versions]) => {
        if (!await sessionSpaceMatches(scope) || !active) return
        setMarketplace(state)
        setRemoteVersions(versions)
      })
      .catch(async (reason: unknown) => {
        if (await sessionSpaceMatches(scope) && active) setError(messageOf(reason))
      })
      .finally(async () => { if (await sessionSpaceMatches(scope) && active) setLoading(false) })
    return () => { active = false }
  }, [accountId, canManage, ownedServerId, reload])

  const latestSubmission = marketplace?.latestSubmission ?? null
  const publicListing = isPublicMarketplaceSource(skill)
    ? {
        submissionId: '',
        versionId: skill.marketplaceVersionId ?? '',
        version: skill.version,
        downloadCount: skill.installCount,
        publishedAt: skill.marketplacePublishedAt ?? '',
      }
    : null
  const listing = marketplace?.listing ?? publicListing
  const submissionPending = latestSubmission?.status === 'submitted' || latestSubmission?.status === 'under_review'
  const openSubmit = async (): Promise<void> => {
    if (!currentUser) {
      promptForAuth({ reason: t("Sign in to submit this skill to Store"), intent: { kind: 'share-skill', skillId: skill.id } })
      return
    }
    const scope = captureSessionScope()
    setBusy(true)
    setActionError(null)
    try {
      const space = await requireSessionSpace(scope)
      const prepared = await ensureCurrentAccountServerSkill({
        skill,
        currentUserId: currentUser.id,
        sync: () => onSync(false),
      })
      await requireSessionSpace(scope)
      const [state, versions] = await Promise.all([
        apiGetMarketplaceState(prepared.serverId, space),
        apiGetSkillVersions(prepared.serverId, undefined, space),
      ])
      await requireSessionSpace(scope)
      setMarketplace(state)
      setRemoteVersions(versions)
      setActionServerId(prepared.serverId)
      setSelectedVersionId(versions.find((version) => version.id === prepared.skill.formalVersionId)?.id
        ?? versions[0]?.id
        ?? '')
      setSubmitterNote(state.latestSubmission?.submitterNote ?? '')
      setSubmitOpen(true)
    } catch (reason: unknown) {
      if (await sessionSpaceMatches(scope)) setActionError(messageOf(reason))
    } finally {
      if (await sessionSpaceMatches(scope)) setBusy(false)
    }
  }
  useEffect(() => {
    if (!storeSubmitRequested) { processedStoreRequest.current = false; return }
    if (processedStoreRequest.current || (ownedServerId && !marketplace && !error) || loading || busy) return
    processedStoreRequest.current = true
    consumeStoreRequest?.()
    if (submissionPending || error) {
      document.getElementById('skill-detail-store')?.scrollIntoView({ block: 'nearest' })
      return
    }
    void openSubmit()
  }, [storeSubmitRequested, consumeStoreRequest, ownedServerId, marketplace, error, loading, busy, submissionPending, openSubmit])
  const submit = async (): Promise<boolean> => {
    if (!actionServerId || !selectedVersionId || !submitterNote.trim()) return false
    const scope = captureSessionScope()
    setBusy(true)
    setActionError(null)
    try {
      const space = await requireSessionSpace(scope)
      const state = await apiSubmitMarketplaceSkill(actionServerId, {
        versionId: selectedVersionId,
        note: submitterNote.trim(),
      }, space)
      await requireSessionSpace(scope)
      setMarketplace((current) => ({ listing: current?.listing ?? null, latestSubmission: state }))
      toast(listing ? t("New version submitted for review; current listing stays live") : t("Submitted to Store for review"))
      return true
    } catch (reason: unknown) {
      if (await sessionSpaceMatches(scope)) setActionError(messageOf(reason))
      return false
    } finally {
      if (await sessionSpaceMatches(scope)) setBusy(false)
    }
  }
  const withdraw = async (): Promise<void> => {
    if (!latestSubmission) return
    const scope = captureSessionScope()
    setBusy(true)
    setActionError(null)
    try {
      const space = await requireSessionSpace(scope)
      const state = await apiWithdrawMarketplaceSubmission(latestSubmission.id, space)
      await requireSessionSpace(scope)
      setMarketplace((current) => ({ listing: current?.listing ?? null, latestSubmission: state }))
      setConfirmAction(null)
      toast(listing ? t("Submission withdrawn; current listing unaffected") : t("Store submission withdrawn"))
    } catch (reason: unknown) {
      if (!await sessionSpaceMatches(scope)) return
      setActionError(messageOf(reason))
      setConfirmAction(null)
    } finally {
      if (await sessionSpaceMatches(scope)) setBusy(false)
    }
  }
  const unpublish = async (): Promise<void> => {
    if (!ownedServerId) return
    const scope = captureSessionScope()
    setBusy(true)
    setActionError(null)
    try {
      const space = await requireSessionSpace(scope)
      await apiUnpublishMarketplaceSkill(ownedServerId, space)
      await requireSessionSpace(scope)
      setMarketplace((current) => ({ listing: null, latestSubmission: current?.latestSubmission ?? null }))
      setConfirmAction(null)
      toast(t("Unpublished from Store"))
    } catch (reason: unknown) {
      if (!await sessionSpaceMatches(scope)) return
      setActionError(messageOf(reason))
      setConfirmAction(null)
    } finally {
      if (await sessionSpaceMatches(scope)) setBusy(false)
    }
  }

  if (!canManage) {
    if (!listing) return null
    return <div className="marketplace-share-card marketplace-public-card"><span className="marketplace-share-icon"><Icon name="market" size={16} /></span><div className="marketplace-share-copy"><b>{t("Published on Store")}</b><div className="marketplace-public-meta"><span><Icon name="user" size={12} />{skill.authorName ?? t("Store Author")}</span><span className="mono"><Icon name="hist" size={12} />{listing.version}</span></div></div></div>
  }

  if (!currentUser) return <div className="marketplace-share-card"><span className="marketplace-share-icon"><Icon name="market" size={16} /></span><div className="marketplace-share-copy"><b>{t("Publish to Store")}</b><span>{t("Sign in to submit to the public catalog.")}</span></div><button className="btn btn-white btn-sm" onClick={() => void openSubmit()}>{t("Sign In")}</button></div>
  if (submitFromFooter && !ownedServerId && !actionError) return null
  if (!ownedServerId) return <div className={`marketplace-share-card${actionError ? ' marketplace-state-error' : ''}`}><span className={`marketplace-share-icon${actionError ? ' danger' : ''}`}><Icon name={actionError ? 'warn' : 'market'} size={16} /></span><div className="marketplace-share-copy"><b>{t("Publish to Store")}</b><span>{actionError ?? t("Syncs to cloud, then choose a version to submit.")}</span></div><button className="btn btn-white btn-sm" disabled={busy} onClick={() => void openSubmit()}>{busy ? t("Preparing…") : actionError ? t("Retry") : t("Publish")}</button></div>
  if (loading) return <div className="marketplace-share-card marketplace-loading" role="status" aria-live="polite"><Skeleton width={32} height={32} radius={9} /><div className="marketplace-share-copy"><b>{t("Publish to Store")}</b><span>{t("Loading store status…")}</span></div></div>
  if (error) return <div className="marketplace-share-card marketplace-state-error" role="alert"><span className="marketplace-share-icon danger"><Icon name="warn" size={16} /></span><div className="marketplace-share-copy"><b>{loadFailedMessage(t("Store status"))}</b><span>{error}</span></div><button className="btn btn-white btn-sm" onClick={() => setReload((value) => value + 1)}>{RETRY_LABEL}</button></div>

  const canOpenSubmission = remoteVersions.length > 0
  const primaryTitle = listing
    ? t("Published on Store")
    : latestSubmission?.status === 'rejected'
      ? t("Changes Requested")
      : latestSubmission?.status === 'approved'
        ? 'Unpublished'
        : submissionPending
          ? t("Pending Review")
          : t("Publish to Store")
  const primaryDescription = listing
    ? t("v{version} · {value2} installs", { version: listing.version, value2: listing.downloadCount.toLocaleString() })
    : latestSubmission?.status === 'rejected'
      ? t("v{version} can be updated and resubmitted", { version: latestSubmission.version.version })
      : latestSubmission?.status === 'approved'
        ? t("Previous review kept for v{version}", { version: latestSubmission.version.version })
        : submissionPending
          ? t("v{value} awaiting approval", { value: latestSubmission?.version.version ?? '' })
          : t("Submit a confirmed version for public review.")
  return <>
    {(!submitFromFooter || listing || latestSubmission) && <div className="marketplace-share-card">
      <span className="marketplace-share-icon"><Icon name="market" size={16} /></span>
      <div className="marketplace-share-copy"><div className="marketplace-share-title"><b>{primaryTitle}</b>{listing && <span className="marketplace-status-chip approved">{t("Live")}</span>}{latestSubmission && !listing && <span className={`marketplace-status-chip ${latestSubmission.status}`}>{marketplaceStatusLabel(latestSubmission.status)}</span>}</div><span>{primaryDescription}</span>{latestSubmission?.status === 'rejected' && latestSubmission.reviewNote && <p className="marketplace-review-reason"><Icon name="info" size={12} />{latestSubmission.reviewNote}</p>}</div>
      <div className="marketplace-share-actions">{listing && <button className="btn btn-white btn-sm" disabled={busy} onClick={() => setConfirmAction('unpublish')}>{t("Unpublish")}</button>}{!submitFromFooter && !submissionPending && <button className="btn btn-obsidian btn-sm" disabled={!canOpenSubmission || busy} title={canOpenSubmission ? undefined : t("No server version available yet")} onClick={() => void openSubmit()}>{latestSubmission?.status === 'rejected' || latestSubmission?.status === 'approved' && !listing ? t("Resubmit") : listing ? t("Update") : t("Submit")}</button>}{submissionPending && <button className="btn btn-white btn-sm" disabled={busy} onClick={() => setConfirmAction('withdraw')}>{t("Withdraw")}</button>}</div>
    </div>}
    {listing && latestSubmission && latestSubmission.status !== 'approved' && latestSubmission.status !== 'withdrawn' && <div className={`marketplace-submission-note ${latestSubmission.status}`}><span className={`marketplace-status-chip ${latestSubmission.status}`}>{marketplaceStatusLabel(latestSubmission.status)}</span><span>{t("Version")} {latestSubmission.version.version}{submissionPending ? t(" is in review; current listing stays live.") : t(" was not approved; current listing stays live.")}</span>{latestSubmission.status === 'rejected' && latestSubmission.reviewNote && <b>{latestSubmission.reviewNote}</b>}</div>}
    {actionError && <div className="banner banner-error marketplace-action-error" role="alert"><Icon name="warn" size={14} />{actionError}</div>}
    <MotionPresence>{submitOpen && <StoreSubmissionDialog skill={skill} versions={remoteVersions} selectedVersionId={selectedVersionId} onVersionChange={setSelectedVersionId} note={submitterNote} onNoteChange={setSubmitterNote} busy={busy} error={actionError} onSubmit={submit} onClose={() => setSubmitOpen(false)} />}</MotionPresence>
    <MotionPresence>{confirmAction === 'withdraw' && <ConfirmModal eyebrow={t("Store Review")} title={t("Withdraw this submission?")} description={listing ? t("Only withdraws the pending update; the live listing remains public.") : t("Removes this version from the review queue. You can resubmit later.")} confirmLabel={t("Withdraw")} busy={busy} onCancel={() => setConfirmAction(null)} onConfirm={() => void withdraw()} />}</MotionPresence>
    <MotionPresence>{confirmAction === 'unpublish' && <ConfirmModal eyebrow={t("Store")} title={t("Unpublish from Store?")} description={t("Removes this skill from the public Store. Existing local copies and version history are unaffected.")} confirmLabel={t("Unpublish")} destructive busy={busy} onCancel={() => setConfirmAction(null)} onConfirm={() => void unpublish()} />}</MotionPresence>
  </>
}

function SharingSection({ skill, canManage, onSync, onOpenTeamKeys, ownerActionSkill, officialStoreFooter, storeSubmitRequested, showSelfhostStore, consumeStoreRequest }: { skill: LocalSkill; canManage: boolean; onSync: (announce?: boolean) => Promise<LocalSkill | null>; onOpenTeamKeys: (teamId: string) => void; ownerActionSkill?: LocalSkill; officialStoreFooter: boolean; storeSubmitRequested?: boolean; showSelfhostStore?: boolean; consumeStoreRequest?: () => void }) {
  useI18n()
  const { teams, currentUser, libraryEntries, view } = useStore(useShallow(state => ({
    teams: state.teams, currentUser: state.currentUser, libraryEntries: state.libraryEntries, view: state.view,
  })))
  const sourceTeam = teams.find((team) => team.id === skill.teamSharedFrom)
  const capabilities = useSpaceCapabilities()
  const publishMode = catalogPublishMode(capabilities.profile)
  const actionSkill = ownerActionSkill ?? skill
  const canPublish = canManage || Boolean(ownerActionSkill)
  const canShare = currentUser ? canShareSkill(actionSkill, currentUser.id, libraryEntries) : canManage
  const showTeamChannel = capabilities.teams && (canShare || Boolean(skill.teamSharedFrom))
  if (!capabilities.account) return null
  const hasPublicListing = Boolean(skill.marketplacePublishedAt)
  const showOfficialMarketplace = publishMode === 'official' && capabilities.marketplace && (canPublish || hasPublicListing)
  const showSelfhostCatalog = publishMode === 'selfhost' && canPublish
    && (showSelfhostStore || (!ownerActionSkill && (view !== 'skills' || !showTeamChannel)))
  const showConnectHint = publishMode !== 'official' && publishMode !== 'selfhost'
  const showPublishBlock = showOfficialMarketplace || showSelfhostCatalog || showConnectHint
  if (!showPublishBlock && !showTeamChannel) return null
  return <>
    {showTeamChannel && <div className="insp-sec" id="skill-detail-share">
      {canShare
        ? currentUser
          ? <TeamShareTab skill={actionSkill} onOpenTeamKeys={onOpenTeamKeys} />
          : <div className="compact-empty">{t("Sign in to share with teams.")}</div>
        : <div className="marketplace-share-card">
            <span className="tava2" style={{ background: sourceTeam?.color ?? 'var(--color-iris)' }}>{(sourceTeam?.name ?? 'T')[0]}</span>
            <div className="marketplace-share-copy"><b>{sourceTeam?.name ?? t("Team")}</b><span>{t("Shared v")}{skill.latestVersion ?? skill.version}</span></div>
            <span className="chip chip-ok">{t("Shared")}</span>
          </div>}
    </div>}
    {showPublishBlock && <div id="skill-detail-store" className="insp-sec">
      {showOfficialMarketplace
        ? <MarketplaceShareBlock skill={actionSkill} canManage={canPublish} onSync={onSync} submitFromFooter={officialStoreFooter}
          storeSubmitRequested={storeSubmitRequested} consumeStoreRequest={consumeStoreRequest} />
        : showSelfhostCatalog
          ? <CatalogPublish categories={PROFILE_CATEGORIES} key={`${actionSkill.id}:${currentUser?.id}:${useStore.getState().activeSpace?.spaceId}`} skill={actionSkill} />
          : <p className="compact-empty">{t("Connect to Yitan Cloud or Self-Hosted to publish.")}</p>}
    </div>}
  </>
}

function TeamShareTab({ skill, onOpenTeamKeys }: { skill: LocalSkill; onOpenTeamKeys: (teamId: string) => void }) {
  useI18n()
  const [unshareTeam, setUnshareTeam] = useState<string | null>(null)
  const [menuTeam, setMenuTeam] = useState<string | null>(null)
  const teams = useStore(state => state.teams)
  const vault = useUnifiedKeys()
  const capabilities = useSpaceCapabilities()
  const sharedTeams = teams.filter(team => Boolean(skill.sharedTo?.[team.id]))
  const currentVersion = skill.versionStatus === 'confirmed' ? skill.formalLabel ?? skill.version : skill.version
  const candidates = sharedTeams.filter(team => skill.hasWorkingCopy || skill.sharedTo[team.id].version !== currentVersion)
  const different = useTeamPushDestinations(skill, candidates)
  const outdated = candidates.filter(team => different.has(team.id))
  const requirements = new Set(skill.envDeps.map(dependency => dependency.key.toUpperCase()))
  const availableKeys = vault.context?.keys.filter(key => key.valueReady && requirements.has(key.envName.toUpperCase())) ?? []
  const navigateTeam = (teamId: string): void => {
    const state = useStore.getState()
    state.closeSheet()
    state.setActiveTeam(teamId)
    state.setView('teams')
  }

  return <>
    {sharedTeams.length > 0 && <>
      <div className="insp-sec-title team-share-heading"><span>{t("Team sharing")}</span>
        {outdated.length > 0 && <TeamSkillPushButton skill={skill} team={outdated[0]} additionalTeams={outdated.slice(1)} allTeams compact />}
      </div>
      <div className="share-list team-share-list">{sharedTeams.map(team => {
        const keys = availableKeys.flatMap(key => key.isOwner && key.grants.some(grant => grant.team?.id === team.id)
          ? [`↗ ${key.envName}`] : !key.isOwner && key.sources.some(source => source.kind === 'team' && source.teamId === team.id) ? [`↙ ${key.envName}`] : [])
        const { version } = skill.sharedTo[team.id]
        return <div key={team.id} className="team-share-row">
          <button type="button" className="team-share-link" title={t('Open team · {name}', { name: team.name })} onClick={() => navigateTeam(team.id)}>
            <TeamAvatar team={team} /><span>{team.name}</span>
          </button>
          {capabilities.teamKeys && <button type="button" className="team-share-key-count" aria-label={t('Active keys · {count}', { count: keys.length })}
            title={keys.length ? keys.join(' · ') : t('No active keys')} onClick={() => onOpenTeamKeys(team.id)}>
            <Icon name="key-round" size={12} />{keys.length}
          </button>}
          <span className="mono team-share-version" title={t('Current Skill version for this team · v{version}', { version })}>v{version}</span>
          <TeamSkillPushButton skill={skill} team={team} compact visible={different.has(team.id)} />
          <div className="team-share-options" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenuTeam(null) }}
            onKeyDown={event => { if (event.key === 'Escape' && menuTeam === team.id) {
              event.stopPropagation(); setMenuTeam(null); event.currentTarget.querySelector('button')?.focus()
            } }}>
            <button type="button" className="ico-btn sm" aria-expanded={menuTeam === team.id}
              aria-label={t('{name} options', { name: team.name })} onClick={() => setMenuTeam(menuTeam === team.id ? null : team.id)}>
              <Icon name="more-horizontal" size={14} />
            </button>
            {menuTeam === team.id && <div className="skill-manage-popover team-share-menu" data-nested-popover>
              {capabilities.teamKeys && <button type="button" onClick={() => { setMenuTeam(null); onOpenTeamKeys(team.id) }}>
                <Icon name="key-round" size={13} />{t('Share keys')}
              </button>}
              <button type="button" className="danger" onClick={() => { setMenuTeam(null); setUnshareTeam(team.id) }}>
                <Icon name="x" size={13} />{t('Stop sharing')}
              </button>
            </div>}
          </div>
        </div>
      })}</div>
    </>}
    <PendingTeamShares skill={skill} heading={!sharedTeams.length} />
    <MotionPresence>{unshareTeam && teams.find(team => team.id === unshareTeam) && <UnshareSkillDialog skill={skill} team={teams.find(team => team.id === unshareTeam)!} keepInspector onClose={() => setUnshareTeam(null)} />}</MotionPresence>
  </>
}

function MarketplaceDiscussTab({ skill }: { skill: LocalSkill }) {
  useI18n()
  const { currentUser, promptForAuth, teams, activeTeamId } = useStore(useShallow(state => ({ currentUser: state.currentUser, promptForAuth: state.promptForAuth, teams: state.teams, activeTeamId: state.activeTeamId })))
  const [visibility, setVisibility] = useState<MarketplaceCommentVisibility>('public')
  const [teamId, setTeamId] = useState(activeTeamId ?? teams[0]?.id ?? '')
  const [comments, setComments] = useState<ApiMarketplaceComment[]>([])
  const [content, setContent] = useState('')
  const [replyingId, setReplyingId] = useState<string | null>(null)
  const [replyContent, setReplyContent] = useState('')
  const [deleting, setDeleting] = useState<ApiMarketplaceComment | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const serverId = skill.serverId

  useEffect(() => {
    if (teamId && teams.some((team) => team.id === teamId)) return
    setTeamId(activeTeamId ?? teams[0]?.id ?? '')
  }, [activeTeamId, teamId, teams])

  const refresh = async (scope: SessionScope, active: () => boolean = () => true): Promise<void> => {
    if (!serverId || (visibility === 'team' && !teamId)) return
    const space = await requireSessionSpace(scope)
    const response = await apiGetMarketplaceComments(serverId, visibility, teamId || undefined, space)
    await requireSessionSpace(scope)
    if (active()) setComments(Array.isArray(response?.items) ? response.items : [])
  }

  useEffect(() => {
    let active = true
    setComments([])
    setError(null)
    if (!serverId || (visibility === 'team' && (!currentUser || !teamId))) {
      setLoading(false)
      return () => { active = false }
    }
    setLoading(true)
    const scope = captureSessionScope()
    void refresh(scope, () => active)
      .catch(async (reason: unknown) => { if (await sessionSpaceMatches(scope) && active) setError(messageOf(reason)) })
      .finally(async () => { if (await sessionSpaceMatches(scope) && active) setLoading(false) })
    return () => { active = false }
  }, [currentUser, serverId, teamId, visibility])

  const post = async (parentId?: string): Promise<void> => {
    if (!currentUser) {
      promptForAuth({ reason: t("Sign in to join Store discussions") })
      return
    }
    const nextContent = (parentId ? replyContent : content).trim()
    if (!serverId || !nextContent || (visibility === 'team' && !teamId)) return
    const scope = captureSessionScope()
    setBusy(true)
    setError(null)
    try {
      await apiPostMarketplaceComment(serverId, {
        visibility,
        teamId: visibility === 'team' ? teamId : undefined,
        parentId,
        content: nextContent,
      }, await requireSessionSpace(scope))
      await requireSessionSpace(scope)
      if (parentId) { setReplyingId(null); setReplyContent('') } else setContent('')
      await refresh(scope)
      await requireSessionSpace(scope)
      toast(parentId ? t("Reply posted") : t("Comment posted"))
    } catch (reason: unknown) {
      if (await sessionSpaceMatches(scope)) setError(messageOf(reason))
    } finally {
      if (await sessionSpaceMatches(scope)) setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!deleting) return
    const scope = captureSessionScope()
    setBusy(true)
    setError(null)
    try {
      await apiDeleteMarketplaceComment(deleting.id, await requireSessionSpace(scope))
      await requireSessionSpace(scope)
      setDeleting(null)
      await refresh(scope)
      await requireSessionSpace(scope)
      toast(t("Comment deleted"))
    } catch (reason: unknown) {
      if (await sessionSpaceMatches(scope)) setError(messageOf(reason))
    } finally {
      if (await sessionSpaceMatches(scope)) setBusy(false)
    }
  }

  const renderComment = (comment: ApiMarketplaceComment, isReply = false): ReactNode => {
    const mine = comment.userId === currentUser?.id
    return <article key={comment.id} className={isReply ? 'comment-reply' : ''}><div className="comment-head"><b>{comment.user.displayName}</b><time>{new Date(comment.createdAt).toLocaleString()}</time><div className="comment-actions">{!isReply && currentUser && <button onClick={() => { setReplyingId(comment.id); setReplyContent('') }}>{t("Reply")}</button>}{mine && <button className="danger" onClick={() => setDeleting(comment)}>{t("Delete")}</button>}</div></div><p>{comment.content}</p>{!isReply && comment.replies?.length > 0 && <div className="comment-replies">{comment.replies.map((reply) => renderComment(reply, true))}</div>}{!isReply && replyingId === comment.id && <div className="composer comment-reply-composer"><textarea autoFocus maxLength={2000} rows={2} value={replyContent} onChange={(event) => setReplyContent(event.target.value)} placeholder={t("Reply to {displayName}…", { displayName: comment.user.displayName })} /><button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setReplyingId(null)}>{t("Cancel")}</button><button className="btn btn-primary btn-sm" disabled={busy || !replyContent.trim()} onClick={() => void post(comment.id)}>{t("Reply")}</button></div>}</article>
  }

  return <><section className="sh-panel overview-section marketplace-discussion" id="skill-detail-discuss"><div className="panel-title-row"><div><h3>{t("Discussion")}</h3><p className="panel-subtitle">{t("Choose who can see this comment")}</p></div><div className="discussion-scope"><button className={visibility === 'public' ? 'active' : ''} onClick={() => setVisibility('public')}>{t("Public")}</button><button className={visibility === 'team' ? 'active' : ''} onClick={() => setVisibility('team')}>{t("Team")}</button></div></div>{visibility === 'team' && <div className="discussion-team-row">{teams.length > 0 ? <label><span>{t("Team")}</span><select value={teamId} onChange={(event) => setTeamId(event.target.value)}>{teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label> : <p>{t("Join a team to post private team comments.")}</p>}</div>}{loading ? <SkeletonBlock layout="rows" count={2} compact label={LOADING_COPY.sheetDiscussion} /> : (comments ?? []).length === 0 ? <EmptyState variant="inline" copy={EMPTY_COPY.sheetDiscussionNone} /> : <div className="comment-list compact">{(comments ?? []).map((comment) => renderComment(comment))}</div>}{error && <div className="banner banner-error"><Icon name="warn" size={14} />{error}</div>}{currentUser ? <div className="composer compact"><textarea value={content} onChange={(event) => setContent(event.target.value)} maxLength={2000} placeholder={visibility === 'public' ? t("Add a public comment…") : t("Comment privately with your team…")} rows={2} /><button className="btn btn-obsidian btn-sm" disabled={busy || !content.trim() || (visibility === 'team' && !teamId)} onClick={() => void post()}><Icon name="send" size={12} />{t("Post")}</button></div> : <div className="compact-empty auth-inline-empty">{t("Sign in to join the discussion.")}<button className="btn btn-white btn-sm" onClick={() => promptForAuth({ reason: t("Sign in to participate in Store discussions") })}>{t("Sign In")}</button></div>}</section><MotionPresence>{deleting && <ConfirmModal eyebrow={t("Discussion")} title={t("Delete this comment?")} description={deleting.replies?.length ? t("This comment and its replies will be removed.") : t("This comment will be removed.")} confirmLabel={t("Delete")} destructive busy={busy} onCancel={() => setDeleting(null)} onConfirm={() => void remove()} />}</MotionPresence></>
}

function DiscussTab({ skill, targetCommentId }: { skill: LocalSkill; targetCommentId?: string }) {
  useI18n()
  if (isPublicMarketplaceSource(skill)) return <MarketplaceDiscussTab skill={skill} />
  return <LegacyDiscussTab skill={skill} targetCommentId={targetCommentId} />
}

function renderMentionedContent(content: string, mentions: readonly ApiUser[]): ReactNode {
  const names = [...new Set(mentions.map((mention) => mention.displayName).filter(Boolean))]
    .sort((left, right) => right.length - left.length)
  if (names.length === 0) return content
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const expression = new RegExp(`(@(?:${escaped.join('|')}))`, 'g')
  return content.split(expression).map((part, index) => (
    part.startsWith('@') && names.includes(part.slice(1))
      ? <span key={`${part}-${index}`} className="comment-mention">{part}</span>
      : part
  ))
}

function LegacyDiscussTab({ skill, targetCommentId }: { skill: LocalSkill; targetCommentId?: string }) {
  useI18n()
  const activeTeamId = useStore((state) => state.activeTeamId)
  const currentUser = useStore((state) => state.currentUser)
  const promptForAuth = useStore((state) => state.promptForAuth)
  const serverId = currentUser
    ? currentAccountServerId(skill, currentUser.id)
    : undefined
  const teamId = commentScopeTeamId(skill, activeTeamId)
  const [comments, setComments] = useState<ApiComment[]>([])
  const [content, setContent] = useState('')
  const [mentions, setMentions] = useState<ApiUser[]>([])
  const [replyingId, setReplyingId] = useState<string | null>(null)
  const [replyContent, setReplyContent] = useState('')
  const [replyMentions, setReplyMentions] = useState<ApiUser[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editContent, setEditContent] = useState('')
  const [editMentions, setEditMentions] = useState<ApiUser[]>([])
  const [deleting, setDeleting] = useState<ApiComment | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const refresh = async (): Promise<void> => {
    if (!serverId) return
    setComments(await apiGetComments(serverId, teamId))
  }
  useEffect(() => {
    let active = true
    setComments([])
    setError(null)
    setReplyingId(null)
    setEditingId(null)
    setMentions([])
    setReplyMentions([])
    setEditMentions([])
    setLoading(Boolean(serverId))
    if (!serverId) return () => { active = false }
    void apiGetComments(serverId, teamId)
      .then((result) => { if (active) setComments(result) })
      .catch((reason: unknown) => { if (active) setError(messageOf(reason)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [serverId, teamId])
  useEffect(() => {
    if (!targetCommentId || loading) return
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(`comment-${targetCommentId}`)
      if (!target) return
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      target.setAttribute('tabindex', '-1')
      target.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [comments, loading, targetCommentId])
  const post = async (parentId?: string): Promise<void> => {
    const nextContent = parentId ? replyContent.trim() : content.trim()
    if (!serverId || !nextContent) return
    const nextMentions = parentId ? replyMentions : mentions
    setBusy(true)
    setError(null)
    try {
      await apiPostComment(serverId, nextContent, teamId, parentId, activeMentionIds(nextContent, nextMentions))
      if (parentId) {
        setReplyingId(null)
        setReplyContent('')
        setReplyMentions([])
      } else {
        setContent('')
        setMentions([])
      }
      await refresh()
      toast(parentId ? t("Reply posted") : t("Comment posted"))
    }
    catch (reason: unknown) { setError(messageOf(reason)) }
    finally { setBusy(false) }
  }
  const update = async (): Promise<void> => {
    if (!editingId || !editContent.trim()) return
    setBusy(true)
    setError(null)
    try {
      await apiUpdateComment(editingId, editContent.trim(), activeMentionIds(editContent, editMentions))
      setEditingId(null)
      setEditContent('')
      setEditMentions([])
      await refresh()
      toast(t("Comment updated"))
    } catch (reason: unknown) { setError(messageOf(reason)) }
    finally { setBusy(false) }
  }
  const remove = async (): Promise<void> => {
    if (!deleting) return
    setBusy(true)
    setError(null)
    try {
      await apiDeleteComment(deleting.id)
      setDeleting(null)
      await refresh()
      toast(t("Comment deleted"))
    } catch (reason: unknown) { setError(messageOf(reason)) }
    finally { setBusy(false) }
  }
  const renderComment = (comment: ApiComment, isReply = false): ReactNode => {
    const mine = comment.userId === currentUser?.id || comment.user.id === currentUser?.id
    const isEditing = editingId === comment.id
    const targeted = targetCommentId === comment.id
    return <article id={`comment-${comment.id}`} key={comment.id} className={`${isReply ? 'comment-reply ' : ''}${targeted ? 'comment-target' : ''}`.trim()}><div className="comment-head"><b>{comment.user.displayName}</b><time>{new Date(comment.createdAt).toLocaleString()}</time><div className="comment-actions">{!isReply && <button onClick={() => { setReplyingId(comment.id); setReplyContent(''); setReplyMentions([]) }}>{t("Reply")}</button>}{mine && <><button onClick={() => { setEditingId(comment.id); setEditContent(comment.content); setEditMentions(comment.mentions ?? []) }}>{t("Edit")}</button><button className="danger" onClick={() => setDeleting(comment)}>{t("Delete")}</button></>}</div></div>{isEditing ? <div className="comment-edit"><MentionComposer skillId={serverId ?? ''} teamId={teamId} value={editContent} onChange={setEditContent} mentions={editMentions} onMentionsChange={setEditMentions} placeholder={t("Edit comment…")} /><div><button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditingId(null)}>{t("Cancel")}</button><button className="btn btn-primary btn-sm" disabled={busy || !editContent.trim()} onClick={() => void update()}>{t("Save")}</button></div></div> : <p>{renderMentionedContent(comment.content, comment.mentions ?? [])}</p>}{!isReply && comment.replies?.length > 0 && <div className="comment-replies">{comment.replies.map((reply) => renderComment(reply, true))}</div>}{!isReply && replyingId === comment.id && <div className="composer comment-reply-composer"><MentionComposer skillId={serverId ?? ''} teamId={teamId} value={replyContent} onChange={setReplyContent} mentions={replyMentions} onMentionsChange={setReplyMentions} autoFocus placeholder={t("Reply to {displayName}…", { displayName: comment.user.displayName })} /><button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setReplyingId(null)}>{t("Cancel")}</button><button className="btn btn-primary btn-sm" disabled={busy || !replyContent.trim()} onClick={() => void post(comment.id)}>{t("Reply")}</button></div>}</article>
  }
  if (!serverId) return <section className="sh-panel overview-section" id="skill-detail-discuss"><div className="panel-title-row"><div><h3>{t("Discussion")}</h3><p className="panel-subtitle">{t("Collaborate with your team on this skill")}</p></div></div><div className="compact-empty auth-inline-empty">{currentUser ? t("Sync to SkillHub to enable discussions.") : t("Discussions require a cloud account; local skills work offline.")}{!currentUser && <button className="btn btn-ghost btn-sm" onClick={() => promptForAuth({ reason: t("Sign in to join skill discussions") })}>{t("Sign In")}</button>}</div></section>
  const commentCount = comments.reduce((total, comment) => total + 1 + (comment.replies?.length ?? 0), 0)
  return <><section className="sh-panel overview-section insp-sec discussion-compact" id="skill-detail-discuss"><div className="insp-sec-title"><span>{t("Discussion")}</span>{!loading && <span>{commentCount}</span>}</div>{loading ? <SkeletonBlock layout="rows" count={2} compact label={LOADING_COPY.sheetDiscussion} /> : comments.length > 0 && <div className="comment-list compact">{comments.map((comment) => renderComment(comment))}</div>}{error && <div className="banner banner-error"><Icon name="warn" size={14} />{error}</div>}<div className="comment-compose"><MentionComposer singleLine skillId={serverId} teamId={teamId} value={content} onChange={setContent} mentions={mentions} onMentionsChange={setMentions} onSubmit={() => { if (!busy && content.trim()) void post() }} placeholder={teamId ? t("Reply with @mention…") : t("Write a note…")} /><button type="button" className="ico-btn sm active" aria-label={t("Post comment")} disabled={busy || !content.trim()} onClick={() => void post()}><Icon name="arrow-up" size={13} /></button></div></section><MotionPresence>{deleting && <ConfirmModal eyebrow={t("Discussion")} title={t("Delete this comment?")} description={deleting.replies?.length ? t("This comment and all its replies will be permanently deleted.") : t("This comment will be permanently deleted.")} confirmLabel={t("Delete")} destructive busy={busy} onCancel={() => setDeleting(null)} onConfirm={() => void remove()} />}</MotionPresence></>
}


function SkillAvatarControl({ skill, hasUpdate = false, statusOnly = false }: {
  skill: LocalSkill
  hasUpdate?: boolean
  statusOnly?: boolean
}) {
  useI18n()
  const capabilities = useSpaceCapabilities()
  const currentUser = useStore((state) => state.currentUser)
  const space = useStore((state) => state.authSpace)
  const library = useStore(state => state.libraryEntries)
  const motionPresent = useMotionPresence()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [source, setSource] = useState<AvatarSource | null>(null)
  const [draft, setDraft] = useState<CustomAvatarImage | null | undefined>(undefined)
  const [history, setHistory] = useState<AvatarHistory | null>(null)
  const [historyDraft, setHistoryDraft] = useState<AvatarHistoryItem | null>(null)
  const [historyReady, setHistoryReady] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyAttempt, setHistoryAttempt] = useState(0)
  const operationJobsReady = useOperationJobsReady()
  const sessionEpoch = useSessionEpoch()
  const [review, setReview] = useState<AvatarReview | null>(null)
  const [reviewFailed, setReviewFailed] = useState(false)
  const [reviewAttempt, setReviewAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const open = useRef<object | null>(null)
  const inspectorActive = useInspectorDismiss(() => { open.current = null })
  const present = motionPresent && inspectorActive
  useLayoutEffect(() => {
    open.current = present ? {} : null
    setSettingsOpen(false)
    setRestoreOpen(false)
    setSource(null)
    setDraft(undefined)
    setHistory(null)
    setHistoryDraft(null)
    setReview(null)
    setReviewFailed(false)
    setBusy(false)
    return () => { open.current = null }
  }, [present, space, sessionEpoch, skill.id, skill.avatarLocalId])
  const personal = !isTeamDetailSkill(skill)
  const display = useSkillAvatarDisplay(skill, personal)
  const reviewId = display.review?.id
  const reviewReset = display.review?.reset
  const historyReview = display.review?.history === true
  const target = currentUser && avatarSelectionTarget(skill, currentUser.id, library)
  const pendingJob = usePendingAvatarJob(target)
  const pendingAvatar = display.pendingId ?? pendingJob
  const targetSignature = JSON.stringify(target)
  const historyEnabled = personal && capabilities.avatarHistory && Boolean(target)
  useLayoutEffect(() => {
    setHistory(null)
    setHistoryDraft(null)
  }, [historyEnabled, settingsOpen, targetSignature])
  useLayoutEffect(() => {
    setHistoryReady(false)
    setHistoryLoading(false)
    if (!present || !settingsOpen || !historyEnabled) return
    setHistoryLoading(true)
    const request = new AbortController()
    void readAvatarHistory(skill, request.signal).then(result => {
      if (!request.signal.aborted && result && result.selectionRevision >= (display.selectionRevision ?? 0)) {
        setHistory(result)
        setHistoryReady(true)
      }
    }).catch(() => { /* Upload and restore remain available if history cannot be read. */ }).finally(() => {
      if (!request.signal.aborted) setHistoryLoading(false)
    })
    return () => request.abort()
  }, [pendingAvatar, display.selectionRevision, historyAttempt, historyEnabled, present, reviewId, sessionEpoch, settingsOpen, skill.id, space, targetSignature])
  useEffect(() => {
    setReview(null)
    setReviewFailed(false)
    if (!present || !settingsOpen || !reviewId || historyReview || draft !== undefined) return
    const request = new AbortController()
    void readAvatarReview(skill, { id: reviewId, reset: Boolean(reviewReset) }, request.signal).then(result => {
      if (!request.signal.aborted) setReview(result)
    }, () => { if (!request.signal.aborted) setReviewFailed(true) })
    return () => request.abort()
  }, [draft, historyReview, present, reviewAttempt, reviewId, reviewReset, settingsOpen, skill.id, skill.serverId, space, targetSignature])
  const icon = <SkillAvatarIcon className="skill-av sm" avatarUrl={display.avatarUrl} previewUrl={display.previewUrl}
    instanceMedia={display.instanceMedia} size={32} hasUpdate={hasUpdate} />
  const customAvatar = skill.avatarSource === 'custom' && skill.avatarStatus === 'ready'
  const queued = capabilities.avatarSelection && Boolean(currentUser && (target || canDraftLocalAvatar(skill, currentUser.id)))
  const legacy = capabilities.avatarUpload && !capabilities.avatarSelection && canChangeSkillAvatar(skill, currentUser?.id)
  if (!currentUser || (!queued && !legacy)) return statusOnly ? null : icon
  if (statusOnly && !customAvatar && !reviewId && !restoreOpen && !settingsOpen) return null
  const userId = currentUser.id
  const isCurrent = (request: object | null): boolean => request !== null && open.current === request
    && readAuthSpace() === space && useStore.getState().currentUser?.id === userId
  const pick = async (): Promise<void> => {
    const request = open.current
    if (!isCurrent(request) || busy || source) return
    setBusy(true)
    try {
      const picked = await pickAvatarSource()
      if (picked && isCurrent(request)) setSource(picked)
    } catch (error: unknown) {
      if (isCurrent(request)) toast(messageOf(error), 'error')
    } finally { if (isCurrent(request)) setBusy(false) }
  }
  const activeHistory = historyEnabled && history && sessionScopeMatches(history.session) && JSON.stringify(history.target) === targetSignature
    ? history : null
  const selectedHistory = activeHistory && historyDraft
  const historyItem = activeHistory?.items.find(item => item.id === selectedHistory?.id)
  const historyCanConfirm = Boolean(operationJobsReady && historyReady && !pendingAvatar && historyItem)
  const save = async (image?: CustomAvatarImage, reviewed?: AvatarReview, useHistory = false): Promise<void> => {
    const request = open.current
    const requestIsCurrent = (): boolean => isCurrent(request)
    if (!space || !requestIsCurrent() || busy) return
    setBusy(true)
    try {
      if (queued) {
        if (useHistory) {
          if (!activeHistory || !historyItem || !historyCanConfirm) return
          await saveAvatarSelection(skill, undefined, undefined, { history: activeHistory, historyId: historyItem.id })
        } else await saveAvatarSelection(skill, image, reviewed)
        if (requestIsCurrent()) {
          setSettingsOpen(false)
          setDraft(undefined)
          setHistoryDraft(null)
          setSource(null)
        }
        return
      }
      const outcome = image
        ? await uploadCustomSkillAvatar(skill, image, userId, space, requestIsCurrent)
        : await restoreGeneratedSkillAvatar(skill, userId, space, requestIsCurrent)
      if (outcome.status === 'applied' && requestIsCurrent()) {
        setSettingsOpen(false)
        setRestoreOpen(false)
        setSource(null)
        toast(image ? t("Avatar updated") : t("Restored default avatar"))
      }
    } catch (error: unknown) {
      if (requestIsCurrent()) {
        setRestoreOpen(false)
        toast(queued ? t('Could not save the avatar. Try again.') : customAvatarErrorMessage(error, image ? 'upload' : 'restore'), 'error')
      }
    } finally { if (requestIsCurrent()) setBusy(false) }
  }
  const stageRestore = (): void => {
    if (!queued) { setRestoreOpen(true); return }
    setHistoryDraft(null)
    setDraft(null)
    setSettingsOpen(true)
  }
  const closeSettings = (): void => { setDraft(undefined); setHistoryDraft(null); setSettingsOpen(false) }
  const reviewing = queued && reviewId && !historyReview && draft === undefined && !selectedHistory
  const currentReview = reviewing && review?.draftId === reviewId ? review : null
  const currentHistoryItem = activeHistory?.items[0]
  const displayedHistoryItem = draft === undefined && !display.previewUrl && !currentReview
    ? display.hasPreview ? activeHistory?.items.find(item => item.url === display.avatarUrl) : currentHistoryItem
    : undefined
  const previewUrl = selectedHistory || currentReview || draft === null ? undefined
    : draft ? avatarPreviewUrl(draft) : display.previewUrl
  const previewAvatar = selectedHistory ? selectedHistory.url
    : currentReview ? currentReview.selection.avatarUrl
      : draft === null ? null
        : currentHistoryItem && !display.hasPreview ? currentHistoryItem.url : display.avatarUrl
  return <>
    {statusOnly
      ? reviewId
        ? <button type="button" className="link-button" onClick={() => setSettingsOpen(true)}>{t("Review avatar selection")}</button>
        : customAvatar && <div className="sh-avatar-status" data-avatar-status="custom">
        <span>{t("Custom avatar")}</span>
        <button type="button" className="link-button" disabled={busy} onClick={stageRestore}>{t("Restore default")}</button>
      </div>
      : <button type="button" className="sh-avatar-button" aria-label={t("Change avatar")} title={t("Change avatar")} aria-haspopup="dialog" onClick={() => setSettingsOpen(true)}>
        {icon}
        <span className="sh-avatar-badge" aria-hidden="true"><Icon name="camera" size={10} /></span>
      </button>}
    <MotionPresence>{present && (restoreOpen
      ? <ConfirmModal eyebrow={t("Skill Avatar")} title={t("Restore default avatar?")} description={t("Your uploaded image will no longer be used.")} confirmLabel={t("Restore Default")} busy={busy} onCancel={() => setRestoreOpen(false)} onConfirm={() => void save()} />
      : source
        ? <AvatarCropDialog source={source} busy={busy} onCancel={() => setSource(null)} onConfirm={image => {
          if (queued) { setHistoryDraft(null); setDraft(image); setSource(null) }
          else void save(image)
        }} />
        : settingsOpen && <FocusTrapDialog className="modal-layer above-sheet" label={t("Skill Avatar")} onEscape={closeSettings} escapeDisabled={busy}>
          <div className="modal-card compact">
            <div className="modal-head">
              <div><span className="eyebrow">{t("Skill Avatar")}</span><h2 className="mono">{skill.name}</h2></div>
              <button type="button" className="ico-btn" disabled={busy} aria-label={t("Close avatar dialog")} onClick={closeSettings}><Icon name="x" size={13} /></button>
            </div>
            <div className="sh-avatar-preview">
              <SkillAvatarIcon avatarUrl={previewAvatar} previewUrl={previewUrl}
                instanceMedia={currentReview ? space : selectedHistory || (currentHistoryItem && !display.hasPreview)
                  ? activeHistory?.session.space : display.instanceMedia}
                size={84} className="skill-av sh-avatar-preview-image" />
              <p>{currentReview
                ? t("This is the current avatar. Save to apply your previous selection.")
                : reviewing ? t("Check the current avatar before saving. Your selection is kept.")
                  : queued ? t("Square crop preview") : t("The avatar will be cropped to a square and saved at 512×512.")}</p>
              {reviewing && reviewFailed && <button type="button" className="link-button" onClick={() => setReviewAttempt(attempt => attempt + 1)}>{t("Retry")}</button>}
              {historyReview && activeHistory && !selectedHistory && draft === undefined && <p role="status">{t('The current avatar changed. Choose an avatar again.')}</p>}
              {activeHistory && <AvatarHistoryRail items={activeHistory.items} space={activeHistory.session.space}
                selectedId={historyItem?.id ?? displayedHistoryItem?.id ?? null}
                disabled={busy} onSelect={item => { setDraft(undefined); setHistoryDraft(item) }} />}
              {selectedHistory && (!operationJobsReady || pendingAvatar || historyLoading) && <p role="status">{t('Checking the current avatar…')}</p>}
              {selectedHistory && !pendingAvatar && !historyLoading && !historyReady && <button type="button" className="link-button"
                onClick={() => setHistoryAttempt(attempt => attempt + 1)}>{t('Retry')}</button>}
              {selectedHistory && historyReady && !historyItem && <p role="status">{t('This avatar is no longer available. Choose another avatar.')}</p>}
              <div className="sh-avatar-preview-actions">
                <button type="button" className={queued ? "btn btn-white btn-sm" : "btn btn-obsidian btn-sm"} disabled={busy} onClick={() => void pick()}><Icon name="upload" size={12} />{t("Upload Image")}</button>
                {(customAvatar || (queued && (draft || display.previewUrl))) && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={stageRestore}><Icon name="rotate-ccw" size={12} />{t("Restore Default")}</button>}
              </div>
            </div>
            {queued && <div className="modal-actions">
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={closeSettings}>{t("Cancel")}</button>
              <button type="button" className="btn btn-obsidian" disabled={busy || (selectedHistory ? !historyCanConfirm : draft === undefined && !currentReview)}
                onClick={() => void save(draft ?? undefined, currentReview ?? undefined, Boolean(selectedHistory))}>
                {selectedHistory ? t('Use this avatar') : t('Save')}
              </button>
            </div>}
          </div>
        </FocusTrapDialog>)}</MotionPresence>
  </>
}

export { ProfileTab }
export default memo(SkillDetailSheet)
