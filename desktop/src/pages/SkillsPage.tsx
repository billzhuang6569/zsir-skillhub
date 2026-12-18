import MotionPresence from '../components/MotionPresence.js'
import MotionPanel from '../components/MotionPanel.js'
import MotionList from '../components/MotionList.js'
import TaxonomyBar from '../components/TaxonomyBar.js'
import { useTaxonomy } from '../lib/use-taxonomy.js'
import { taxonomyLabel } from '../lib/taxonomy.js'
import { ignoredUnmanagedKey, matchesUnmanaged, readIgnoredPaths } from '../lib/unmanaged.js'
import { browserCacheStorage } from '../lib/team-shared-cache.js'
import UnmanagedMenu from '../components/UnmanagedMenu.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import type { SpaceHandle } from '../lib/tauri.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { spaceCapabilities } from '../lib/space-capabilities.js'
import { userMessage } from '../lib/user-message.js'
import { refreshAgentCapabilities } from '../lib/agent-detection.js'
import { refreshDeployments } from '../lib/deployments.js'
import { matchesDeploymentAgents } from '../lib/deployment-skills.js'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import { useStore } from '../store/index.js'
import { useShallow } from 'zustand/react/shallow'
import SkillLibraryList from '../components/SkillLibraryList.js'
import SkillTagGroups from '../components/SkillTagGroups.js'
import { allTags, skillOrganizerKey } from '../lib/skill-organizer.js'
import SkillBatchDialog from '../components/SkillBatchDialog.js'
import FocusTrapDialog from '../components/FocusTrapDialog.js'
import UnmanagedSkillCard from '../components/UnmanagedSkillCard.js'
import { emptyStateActions } from '../lib/onboarding.js'
import AgentBrandIcon from '../components/AgentBrandIcon.js'
import { cloudEnrichmentProgress, cloudLibrarySkills, hasPendingCloudEnrichment, managedOutsideAccount, startCloudSkillRefresh } from '../lib/cloud-library.js'
import { startLibraryWatch } from '../lib/library-watch.js'
import { createRefreshCoalescer } from '../lib/refresh-coalescer.js'
import type { ApiSkill } from '../lib/api.js'
import { runSkillsLoad } from '../lib/skills-load.js'
import { reconcileLocalSkillRefresh } from '../lib/ui-helpers.js'
import { Icon } from '../components/Icon.js'
import { SegmentedControl } from '../components/SegmentedControl.js'
import { EmptyState, LoadError, SkeletonBlock } from '../components/StateViews.js'
import { CLEAR_FILTERS_LABEL, EMPTY_COPY, LOADING_COPY, loadFailedMessage } from '../lib/state-copy.js'
import { BlankDragSpacer, blankDragRegion } from '../components/WindowDragRegion.js'
import { PageHeading } from '../components/PageHeading.js'
import { avatarIdentityFor } from '../lib/avatar-identity.js'
import {
  createSkillPackage,
  detectEnvVarSuggestions,
  isImportedEnvSuggestion,
  getSkillEnvSourcePolicy,
  getLocalSkills,
  getInstalledAgents,
  getUnmanagedAgentSkills,
  importSkill,
  preflightImportSkill,
  readSkillMd,
  inspectSkillMarkdown,
  skillLibraryFingerprint,
  syncEnvDependencies,
  updateSkillProfile,
  ensureSkillAvatarIdentity,
  libraryListEntries, librarySyncStatus,
  listLastRunFailures,
} from '../lib/tauri.js'
import { ApiError, apiGetMySkills, apiImportSkill, sameSpace } from '../lib/api.js'
import { readTeams as apiGetTeams, readTeamSkills as apiGetTeamSkills } from '../lib/shared-reads.js'
import { mergeSkillSources } from '../lib/skills.js'
import {
  isTeamSharedSkill, sameEnvKeySummary, summarizeRequiredEnvRows, type EnvKeySummary, locallyManagedSkillNames, unmanagedLocalSkills, isGenericLocalSkill, mapSettledWithConcurrency, orderSkills, orderSkillsByName, reconcileAgentFilter, type SkillSortPreference,
  selectedVisibleLocalSkills,
} from '../lib/skill-library.js'
import { nextRovingIndex } from '../lib/ui-helpers.js'
import { readAuthSpace } from '../store/index.js'
import { LIBRARY_ENTRIES_CHANGED_EVENT, type KeptLocalSkill } from '../lib/library-sync.js'
import {
  ENV_READINESS_CHANGED_EVENT, ENV_READINESS_CONCURRENCY, envReadinessSignature, needsEnvReadinessCheck,
  type EnvReadinessChange,
} from '../lib/env-readiness.js'
import { toast } from '../components/Toast.js'
import type { AgentDetectionStatus, LocalSkill } from '../store/index.js'
import type { AgentInfo, ImportSkillPreflight, UnmanagedSkill } from '../lib/tauri.js'

type ImportStep = 'select' | 'confirm'

type ImportedAsset = {
  displayName: string
  analysisStatus: 'completed' | 'fallback' | 'recovered' | 'local'
  syncError?: string
}

type ImportCandidate = {
  path: string
  skillId: string | null
  displayName: string
  localSelectionId?: string
}

type PreparedImport = ImportCandidate & { plan: ImportSkillPreflight }

type LassoBox = { left: number; top: number; width: number; height: number }
/** `count` is absent when the read failed. */
type EnvReadinessResult = { signature: string; keys?: EnvKeySummary }

function sameRecord<Value>(
  left: Record<string, Value>,
  right: Record<string, Value>,
  same: (a: Value | undefined, b: Value | undefined) => boolean = (a, b) => a === b,
): boolean {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => same(left[key], right[key]))
}
/** How often the Skills page re-reads `skillhub run` failure records (#292). */
const LAST_RUN_POLL_MS = 30_000
type ManagedScope = 'all' | 'team'

async function importRealSkill(
  path: string,
  selectedSkillId: string | null,
  accountUserId: string | null,
  accountSpace: SpaceHandle | null,
  plan: ImportSkillPreflight,
  onLocalReady?: () => Promise<void>,
): Promise<ImportedAsset> {
  const imported = await importSkill(path, selectedSkillId, {
    replaceConflicts: plan.hasConflicts,
    planDigest: plan.planDigest,
  })
  let local: LocalSkill = imported
  const importWarning = imported.importWarnings.join('; ') || undefined
  await onLocalReady?.()
  try {
    // Same rule as `skillhub skill import apply`: declared / high / medium are kept, low is a hint only.
    const suggestions = await detectEnvVarSuggestions(local.id)
    const keys = [...new Set([
      ...local.envDeps.map((dependency) => dependency.key),
      ...suggestions.filter(isImportedEnvSuggestion).map((suggestion) => suggestion.key),
    ])]
    local = await syncEnvDependencies(local.id, keys, suggestions)
  } catch (error: unknown) {
    return {
      displayName: local.displayName,
      analysisStatus: 'local',
      syncError: [importWarning, t("Key check can be retried later: {value}", { value: messageOf(error) })].filter(Boolean).join('; '),
    }
  }
  const state = useStore.getState()
  if (!accountUserId || !accountSpace || !spaceCapabilities(state.activeSpace, state.serverInfo, state.spacePending).ai) {
    return { displayName: local.displayName, analysisStatus: 'local', syncError: importWarning }
  }
  const sessionStillMatches = (): boolean => (
    useStore.getState().currentUser?.id === accountUserId
    && readAuthSpace() === accountSpace
  )
  if (!sessionStillMatches()) {
    return { displayName: local.displayName, analysisStatus: 'local', syncError: [importWarning, t("Account switched; AI tags were not uploaded")].filter(Boolean).join('; ') }
  }
  try {
    const [skillMd, skillPackage, deviceAvatarId] = await Promise.all([
      readSkillMd(local.id),
      createSkillPackage(local.id),
      ensureSkillAvatarIdentity(local.id),
    ])
    // Stable account identity + device alias from the first registration (#149).
    const avatarIdentity = avatarIdentityFor(local, accountUserId, deviceAvatarId)
    if (!sessionStillMatches()) {
      return { displayName: local.displayName, analysisStatus: 'local', syncError: [importWarning, t("Account switched; AI tags were not uploaded")].filter(Boolean).join('; ') }
    }
    const currentCapabilities = useStore.getState().agentCapabilities
    const platformAgents = currentCapabilities.length > 0
      ? currentCapabilities
      : await getInstalledAgents()
    const result = await apiImportSkill({
      name: local.name,
      localSkillId: avatarIdentity?.stableId ?? deviceAvatarId,
      aliasLocalIds: avatarIdentity?.aliasLocalIds,
      skillMd,
      compatibleAgents: platformAgents.map((agent) => agent.key),
      envDependencies: (await inspectSkillMarkdown(skillMd)).envDeclaration.entries,
      currentVersion: local.version,
      aiAnalysisConsent: true,
      packageBase64: skillPackage.base64,
      packageSha256: skillPackage.sha256,
    }, accountSpace)
    if (!sessionStillMatches()) {
      return { displayName: local.displayName, analysisStatus: 'local', syncError: [importWarning, t("Account switched; AI tags can be re-synced in the previous account")].filter(Boolean).join('; ') }
    }
    await updateSkillProfile(local.id, {
      serverId: result.skill.id,
      serverOwnerId: result.skill.authorId,
      displayName: result.skill.displayName,
      description: result.skill.description,
      category: result.skill.category,
      labels: result.skill.labels,
      triggerScenarios: result.skill.triggerScenarios,
      compatibleAgents: result.skill.compatibleAgents,
      version: result.skill.currentVersion,
    }, accountSpace)
    return { syncError: importWarning, displayName: result.skill.displayName, analysisStatus: result.analysis.status === 'unanalysed' ? 'local' : result.analysis.status }
  } catch (error: unknown) {
    return {
      displayName: local.displayName,
      analysisStatus: 'local',
      syncError: [importWarning, t("AI tags can be retried in details: {value}", { value: messageOf(error) })].filter(Boolean).join('; '),
    }
  }
}

function messageOf(error: unknown): string {
  return userMessage(error)
}

function SkillsPage() {
  useI18n()
  const capabilities = useSpaceCapabilities()
  const {
    skills, setSkills, skillTab, setSkillTab, setView,
    searchQuery, setSearchQuery, categoryFilter, setCategoryFilter, currentUser, authStatus, teams,
    isLoadingSkills, setLoadingSkills, sheet, openSkillSheet, closeSheet,
    localSkillPreview, setLocalSkillPreview, localImportRequestId, clearLocalSkillImportRequest,
    agentCapabilities, agentDetectionStatus,
  } = useStore(useShallow(state => ({
    skills: state.skills, setSkills: state.setSkills, skillTab: state.skillTab, setSkillTab: state.setSkillTab, setView: state.setView,
    searchQuery: state.searchQuery, setSearchQuery: state.setSearchQuery, categoryFilter: state.categoryFilter, setCategoryFilter: state.setCategoryFilter,
    currentUser: state.currentUser, authStatus: state.authStatus, teams: state.teams, isLoadingSkills: state.isLoadingSkills,
    setLoadingSkills: state.setLoadingSkills, sheet: state.sheet, openSkillSheet: state.openSkillSheet, closeSheet: state.closeSheet,
    localSkillPreview: state.localSkillPreview, setLocalSkillPreview: state.setLocalSkillPreview, localImportRequestId: state.localImportRequestId,
    clearLocalSkillImportRequest: state.clearLocalSkillImportRequest, agentCapabilities: state.agentCapabilities, agentDetectionStatus: state.agentDetectionStatus,
  })))
  const activeSpace = useStore(state => state.activeSpace)
  const [agentLocalSkills, setUnmanagedSkills] = useState<UnmanagedSkill[]>([])
  const [keptLocalState, setKeptLocal] = useState<{ userId: string; items: KeptLocalSkill[] } | null>(null)
  const keptLocal = keptLocalState?.userId === currentUser?.id ? keptLocalState?.items ?? [] : []
  const loadError = useStore(state => state.skillsListError)
  const setLoadError = useStore(state => state.setSkillsListError)
  // The cloud phase of a load has its own indicator: local tabs never wait for it.
  const [cloudLoading, setCloudLoading] = useState(false)
  const [batchBarTarget, setBatchBarTarget] = useState<HTMLDivElement | null>(null)
  const [batchCount, setBatchCount] = useState(0)
  const taxonomy = useTaxonomy()
  const ignoredKey = ignoredUnmanagedKey(activeSpace?.spaceId ?? 'local', currentUser?.id ?? null)
  const [ignoredState, setIgnoredState] = useState(() => ({ key: ignoredKey, paths: readIgnoredPaths(browserCacheStorage(), ignoredKey) }))
  const ignoredPaths = ignoredState.key === ignoredKey ? ignoredState.paths : readIgnoredPaths(browserCacheStorage(), ignoredKey)
  const [ignoredOpen, setIgnoredOpen] = useState(false)
  const [localContext, setLocalContext] = useState<{ skill: UnmanagedSkill; x: number; y: number } | null>(null)
  const [leavingPath, setLeavingPath] = useState<string | null>(null)
  const ignoreTimer = useRef<ReturnType<typeof setTimeout>>()
  const writeIgnored = (paths: string[]): void => {
    try { browserCacheStorage()?.setItem(ignoredKey, JSON.stringify(paths)) } catch { toast(t('Could not save. Your draft is kept; try again.'), 'error'); return }
    setIgnoredState({ key: ignoredKey, paths })
  }
  useEffect(() => { setLocalContext(null); setIgnoredOpen(false); setLeavingPath(null); clearTimeout(ignoreTimer.current); return () => clearTimeout(ignoreTimer.current) }, [ignoredKey, skillTab])
  useEffect(() => { setBatchCount(0) }, [skillTab, currentUser?.id, activeSpace?.generation])
  const skillSortPreference = useStore((state) => state.skillSortPreference)
  const setSkillSortPreference = useStore((state) => state.setSkillSortPreference)
  const loadGenerationRef = useRef(0)
  // One in-flight owned-Skills request per account: a native refresh started
  // while the previous cloud answer is still pending reuses it instead of
  // issuing another request; its own generation decides whether to publish it.
  const teamSourcesRef = useRef<{ userId: string; space: SpaceHandle | null; expires: number; request: Promise<{ teamId: string; skills: ApiSkill[] | null }[]> } | null>(null)
  const ownedInFlightRef = useRef<{ userId: string; space: SpaceHandle | null; request: Promise<ApiSkill[]> } | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [importStep, setImportStep] = useState<ImportStep>('select')
  const [importError, setImportError] = useState<string | null>(null)
  const [batchQueue, setBatchQueue] = useState<UnmanagedSkill[]>([])
  const [preparedImports, setPreparedImports] = useState<PreparedImport[]>([])
  const [preflightLoading, setPreflightLoading] = useState(false)
  const preflightGenerationRef = useRef(0)
  const [selectedLocalIds, setSelectedLocalIds] = useState<Set<string>>(() => new Set())
  const [managedScope, setManagedScope] = useState<ManagedScope>('all')
  const [cloudBatch, setCloudBatch] = useState<{ skills: LocalSkill[]; action: 'share' | 'delete' } | null>(null)
  const [shareSelectionRevision, setShareSelectionRevision] = useState(0)
  // Stable identity: an inline arrow here defeated memo(SkillLibraryList) on every page render.
  const startCloudBatch = useCallback((batch: LocalSkill[], action: 'share' | 'delete'): void => setCloudBatch(current => current ?? { skills: batch, action }), [])
  const [agentFilter, setAgentFilter] = useState<string[]>([])
  const deployments = useStore(state => state.deployments)
  const [lassoBox, setLassoBox] = useState<LassoBox | null>(null)
  const [envKeysBySkill, setEnvKeysBySkill] = useState<Record<string, EnvKeySummary>>({})
  const [envPolicyErrorBySkill, setEnvPolicyErrorBySkill] = useState<Record<string, true>>({})
  const envPolicyGenerationRef = useRef(0)
  const localSelectionRef = useRef<HTMLDivElement>(null)
  const localOptionRefs = useRef(new Map<string, HTMLDivElement>())
  const [focusedLocalId, setFocusedLocalId] = useState<string | null>(null)
  const lastSelectedLocalIdRef = useRef<string | null>(null)
  const lassoSessionRef = useRef<{
    pointerId: number
    startClientX: number
    startClientY: number
    baseSelection: Set<string>
    additive: boolean
    moved: boolean
  } | null>(null)

  const detectedAgents = useMemo(() => agentCapabilities.filter((agent) => agent.detected), [agentCapabilities])
  const retryAgentDetection = useCallback(async (): Promise<void> => {
    await refreshAgentCapabilities()
  }, [])

  useEffect(() => {
    setAgentFilter((selected) => selected.filter(selectedKey => reconcileAgentFilter(
      selectedKey,
      agentDetectionStatus === 'success',
      new Set(detectedAgents.map((agent) => agent.key)),
    )))
  }, [agentDetectionStatus, detectedAgents])

  useEffect(() => {
    setAgentFilter([])
  }, [currentUser?.id])

  // One native read at a time for this account: overlapping asks (mount,
  // focus, library events, directory fingerprint) collapse into at most one
  // follow-up; see `createRefreshCoalescer`. Recreated when the account or
  // the load function changes, so a queued run never publishes for the old one.
  const runLoad = useCallback(async (silent: boolean): Promise<void> => {
    const expectedUserId = currentUser?.id ?? null
    const expectedSpace = useStore.getState().activeSpace
    if (!expectedSpace) return
    const generation = ++loadGenerationRef.current
    const current = (): boolean => (useStore.getState().activeSpace === expectedSpace || sameSpace(useStore.getState().activeSpace, expectedSpace)) && generation === loadGenerationRef.current
      && (useStore.getState().currentUser?.id ?? null) === expectedUserId
    if (!silent && useStore.getState().skills.length === 0) setLoadingSkills(true)
    let teamRefreshFailed = false
    const ownedRequest = expectedUserId ? async (): Promise<ApiSkill[]> => {
      let catalog = teamSourcesRef.current
      if (!catalog || catalog.userId !== expectedUserId || !sameSpace(catalog.space, expectedSpace) || catalog.expires < Date.now() || !silent) {
        catalog = { userId: expectedUserId, space: expectedSpace, expires: Date.now() + 30_000,
          request: apiGetTeams(expectedSpace ?? undefined).then(teams => Promise.all(teams.map(async team => ({
            teamId: team.id, skills: await apiGetTeamSkills(team.id, expectedSpace ?? undefined).catch((error: unknown) =>
              error instanceof ApiError && [403, 404].includes(error.status ?? 0) ? [] : null),
          })))) }
        teamSourcesRef.current = catalog
      }
      let request = ownedInFlightRef.current?.userId === expectedUserId && sameSpace(ownedInFlightRef.current.space, expectedSpace) ? ownedInFlightRef.current.request : null
      if (!request) {
        request = apiGetMySkills(expectedSpace ?? undefined).finally(() => {
          if (ownedInFlightRef.current?.request === request) ownedInFlightRef.current = null
        })
        ownedInFlightRef.current = { userId: expectedUserId, space: expectedSpace, request }
      }
      const [owned, sources] = await Promise.all([request, catalog.request.catch(() => null)])
      teamRefreshFailed = !sources || sources.some(source => source.skills === null)
      if (teamRefreshFailed && teamSourcesRef.current === catalog) teamSourcesRef.current = null
      if (sources) { mergeContext.teamSources = sources; mergeContext.membershipsValidated = true }
      return owned
    } : null
    const mergeContext = { accountUserId: currentUser?.id, selfhost: capabilities.profile === 'selfhost', activeTeamId: null, membershipsValidated: false, teamSources: [] as { teamId: string; skills: ApiSkill[] | null }[] }
    const publishMerged = (merged: LocalSkill[]): void => {
      const state = useStore.getState()
      setSkills([...merged.filter(skill => skill.localPath),
        ...cloudLibrarySkills([...merged, ...state.skills.filter(skill => skill.cloudDownload)], state.libraryEntries, expectedUserId, state.libraryTransfers).filter(skill => !skill.localPath)])
    }
    const readInventory = Boolean(expectedUserId && (!silent || useStore.getState().skillsListError || useStore.getState().libraryEntries?.userId !== expectedUserId))
    let inventoryDone = !readInventory
    let inventoryError: string | null = null
    let sourcesDone = false
    let sourcesError: string | null = null
    const report = (): void => {
      if (!current()) return
      if (inventoryError || sourcesError || teamRefreshFailed) setLoadError(t("Could not refresh skills. Try again."))
      else if (inventoryDone && sourcesDone) setLoadError(null)
    }
    try {
      // Start the lightweight inventory independently: do not wait for files or AI data.
      const inventoryAtStart = useStore.getState().libraryEntries
      if (readInventory) void libraryListEntries(expectedSpace).then(list => {
        if (!current()) return
        const state = useStore.getState()
        if (state.libraryEntries === inventoryAtStart) {
          state.setLibraryEntries(list)
          state.setSkills([...state.skills.filter(skill => skill.localPath),
            ...cloudLibrarySkills(state.skills, list, expectedUserId, state.libraryTransfers).filter(skill => !skill.localPath)])
        }
        inventoryDone = true
        report()
      }).catch(reason => {
        inventoryError = messageOf(reason)
        inventoryDone = true
        report()
      })
      let localSkills: LocalSkill[] | null = null
      if (ownedRequest) setCloudLoading(true)
      const load = await runSkillsLoad(
        {
          local: async (): Promise<LocalSkill[]> => {
            const local = await getLocalSkills(expectedSpace)
            // Re-read the authoritative ledger after scanning files; a failed
            // refresh keeps the last known snapshot instead of inventing errors.
            void refreshDeployments().catch(() => undefined)
            return local
          },
          unmanaged: getUnmanagedAgentSkills,
          owned: ownedRequest,
        },
        {
          isCurrent: current,
          messageOf,
          publishLocal: (local, unmanaged) => {
            // Native results are shown at once. A Skill the page already holds
            // keeps the ownership/authorization it proved earlier in this
            // session until the cloud answer below replaces or revokes it;
            // nothing new is marked validated here.
            if (local !== null) {
              const previous = new Map(useStore.getState().skills.filter(skill => skill.localPath).map(skill => [skill.id, skill]))
              localSkills = mergeSkillSources(local, null, mergeContext).map(skill => {
                const known = previous.get(skill.id)
                return known && known.avatarLocalId === skill.avatarLocalId && known.serverId === skill.serverId
                  && (known.serverAccessValidatedForUserId === expectedUserId || known.accountSyncRequired || known.teamUnshared)
                  ? reconcileLocalSkillRefresh(known, skill)
                  : skill
              })
              publishMerged(localSkills)
            }
            if (unmanaged !== null) {
              setUnmanagedSkills(unmanaged.filter((skill) => skill.name !== 'yitan-skillhub-manager'))
            } else if (local !== null) {
              setUnmanagedSkills([])
            }
            if (expectedUserId) void librarySyncStatus().then(status => {
              if (current() && status.userId === expectedUserId) setKeptLocal({ userId: status.userId, items: status.keptLocal })
            }).catch(() => undefined)
            // Native results are on screen: the list placeholder goes away now,
            // whatever the cloud request is doing.
            if (!silent) setLoadingSkills(false)
          },
          publishOwned: (owned) => {
            // Fresh authorization from the authenticated endpoint: merge it in.
            publishMerged(mergeSkillSources(localSkills ?? useStore.getState().skills.filter(skill => skill.localPath), owned, mergeContext))
          },
          publishOwnedFailure: () => {
            // Keep the reconciled local/display snapshot; failure is not a grant or revocation.
          },
          publishError: message => { sourcesError = message; sourcesDone = true; report() },
        },
      )
      // The native phase is done; the cloud phase continues on its own so the
      // next native refresh (file change, install, window return) can start.
      if (load.cloud) void load.cloud.finally(() => { if (current()) setCloudLoading(false) })
      else if (current()) setCloudLoading(false)
    } catch (reason: unknown) {
      if (current()) {
        setLoadError(loadFailedMessage(t("Skills"), messageOf(reason)))
      }
    } finally {
      if (current() && !silent) setLoadingSkills(false)
    }
  }, [currentUser?.id, activeSpace?.spaceId, activeSpace?.generation, capabilities.profile, setLoadingSkills, setSkills])
  const loadCoalescer = useMemo(() => createRefreshCoalescer(runLoad, 5_000,
    JSON.stringify(['skills', activeSpace?.spaceId, activeSpace?.generation, currentUser?.id])), [runLoad])
  const loadSkills = useCallback((silent = false): Promise<void> => loadCoalescer.request(silent), [loadCoalescer])

  useEffect(() => {
    // The unmanaged inventory belongs to this mounted page, unlike managed Skills in the store.
    // A recent refresh timestamp cannot stand in for that missing local snapshot after remount.
    loadCoalescer.invalidate()
    void loadSkills(useStore.getState().skills.length > 0)
    const refresh = (event: Event): void => {
      const detail: unknown = event instanceof CustomEvent ? event.detail : null
      if (!(detail && typeof detail === 'object' && 'reason' in detail && detail.reason === 'navigation')) {
        loadGenerationRef.current += 1; teamSourcesRef.current = null; ownedInFlightRef.current = null; loadCoalescer.invalidate()
      }
      void loadSkills(true)
    }
    const refreshTeam = refresh
    window.addEventListener('skillhub-local-changed', refresh)
    window.addEventListener(LIBRARY_ENTRIES_CHANGED_EVENT, refresh)
    window.addEventListener('skillhub:refresh-team-shares', refreshTeam)
    return () => { loadGenerationRef.current += 1; loadCoalescer.cancel(); window.removeEventListener('skillhub-local-changed', refresh); window.removeEventListener(LIBRARY_ENTRIES_CHANGED_EVENT, refresh); window.removeEventListener('skillhub:refresh-team-shares', refreshTeam) }
  }, [loadSkills, loadCoalescer])

  const rawManagedSkills = useMemo(
    () => skills.filter((skill) => Boolean(skill.localPath)),
    [skills],
  )
  const libraryEntries = useStore(state => state.libraryEntries)
  const libraryTransfers = useStore(state => state.libraryTransfers)
  const managedSkills = useMemo(() => cloudLibrarySkills(skills, libraryEntries, currentUser?.id ?? null, libraryTransfers), [skills, libraryEntries, currentUser?.id, libraryTransfers])
  const managedNames = useMemo(() => locallyManagedSkillNames(rawManagedSkills), [rawManagedSkills])
  const unmanagedSkills = useMemo(() => {
    const managedLocal = managedOutsideAccount(rawManagedSkills, currentUser?.id ?? null).map(skill => ({
      id: `managed:${skill.id}`, managedSkillId: skill.id, name: skill.name, displayName: skill.displayName,
      description: skill.description, category: skill.category, labels: skill.labels, version: skill.version,
      localPath: skill.localPath, sources: [{ agentKey: 'skillhub', agentName: 'SkillHub', entryName: skill.id }],
      joinLocalId: !skill.libraryAccountId ? keptLocal.find(item => item.skillId === skill.id)?.localId : undefined,
    }))
    return unmanagedLocalSkills([...managedLocal, ...agentLocalSkills], new Set(rawManagedSkills.map(skill => skill.localPath)))
  }, [rawManagedSkills, currentUser?.id, keptLocal, agentLocalSkills, currentLanguage()])
  const [localAgentFilter, setLocalAgentFilter] = useState('')
  const hasGenericSkills = unmanagedSkills.some(isGenericLocalSkill)
  useEffect(() => {
    if (localAgentFilter === 'generic' ? !hasGenericSkills : localAgentFilter && !detectedAgents.some(agent => agent.key === localAgentFilter)) setLocalAgentFilter('')
  }, [detectedAgents, hasGenericSkills, localAgentFilter])
  const teamIds = useMemo(() => new Set(teams.map((team) => team.id)), [teams, currentLanguage()])

  // Environment readiness: each read may call the Server, so results are
  // cached per account by input signature and only stale Skills are read
  // again. Avatar or list refreshes that leave the inputs alone cost nothing.
  const envAccountUserId = currentUser?.id ?? null
  const envCandidates = useMemo(() => managedSkills.filter(needsEnvReadinessCheck), [managedSkills])
  const envCandidatesSignature = useMemo(
    () => envCandidates.map(envReadinessSignature).sort().join('\n'),
    [envCandidates, currentLanguage()],
  )
  const envCandidatesRef = useRef(envCandidates)
  envCandidatesRef.current = envCandidates
  const envResultsRef = useRef(new Map<string, EnvReadinessResult>())
  const envInFlightRef = useRef(new Map<string, object>())
  const envCacheAccountRef = useRef<string | null>(null)
  const [envInvalidation, setEnvInvalidation] = useState(0)

  const publishEnvResults = useCallback((accountUserId: string | null): void => {
    if ((useStore.getState().currentUser?.id ?? null) !== accountUserId) return
    const missing: Record<string, EnvKeySummary> = {}
    const errors: Record<string, true> = {}
    for (const skill of envCandidatesRef.current) {
      const result = envResultsRef.current.get(skill.id)
      if (!result || result.signature !== envReadinessSignature(skill)) continue
      if (result.keys === undefined) errors[skill.id] = true
      else missing[skill.id] = result.keys
    }
    setEnvKeysBySkill((previous) => sameRecord(previous, missing, sameEnvKeySummary) ? previous : missing)
    setEnvPolicyErrorBySkill((previous) => sameRecord(previous, errors) ? previous : errors)
  }, [])

  useEffect(() => {
    const invalidate = (event: Event): void => {
      const change = (event as CustomEvent<EnvReadinessChange | undefined>).detail ?? {}
      const all = !change.skillId && !change.serverId
      for (const skill of envCandidatesRef.current) {
        if (all || skill.id === change.skillId || (change.serverId !== undefined && skill.serverId === change.serverId)) {
          envResultsRef.current.delete(skill.id)
          envInFlightRef.current.delete(skill.id)
        }
      }
      if (all) envResultsRef.current.clear()
      setEnvInvalidation((value) => value + 1)
    }
    // Returning to the window retries only reads that failed, never the whole list.
    const retryFailed = (): void => {
      let retried = false
      for (const [skillId, result] of envResultsRef.current) {
        if (result.keys === undefined) { envResultsRef.current.delete(skillId); retried = true }
      }
      if (retried) setEnvInvalidation((value) => value + 1)
    }
    window.addEventListener(ENV_READINESS_CHANGED_EVENT, invalidate)
    window.addEventListener('focus', retryFailed)
    return () => {
      window.removeEventListener(ENV_READINESS_CHANGED_EVENT, invalidate)
      window.removeEventListener('focus', retryFailed)
    }
  }, [])

  useEffect(() => {
    const generation = ++envPolicyGenerationRef.current
    const accountUserId = envAccountUserId
    if (envCacheAccountRef.current !== accountUserId) {
      envResultsRef.current.clear()
      envInFlightRef.current.clear()
      envCacheAccountRef.current = accountUserId
    }
    const candidates = envCandidatesRef.current
    if (authStatus === 'restoring' || candidates.length === 0) {
      setEnvKeysBySkill({})
      setEnvPolicyErrorBySkill({})
      return
    }
    publishEnvResults(accountUserId)
    const stale = candidates.filter((skill) => {
      const signature = envReadinessSignature(skill)
      return envResultsRef.current.get(skill.id)?.signature !== signature
        && !envInFlightRef.current.has(skill.id)
    })
    if (stale.length === 0) return
    const space = accountUserId ? readAuthSpace() : null
    const current = (): boolean => (useStore.getState().currentUser?.id ?? null) === accountUserId && readAuthSpace() === space
    void mapSettledWithConcurrency(stale, ENV_READINESS_CONCURRENCY, async (skill) => {
      // A newer pass owns the queue; requests already sent still finish below.
      if (generation !== envPolicyGenerationRef.current || !current()) return
      const signature = envReadinessSignature(skill)
      const request = {}
      envInFlightRef.current.set(skill.id, request)
      let result: EnvReadinessResult
      try {
        result = { signature, keys: summarizeRequiredEnvRows(await getSkillEnvSourcePolicy(skill.id, accountUserId, capabilities.teamKeys)) }
      } catch {
        result = { signature }
      }
      // Dropped when the account changed or an edit invalidated this read.
      if (envInFlightRef.current.get(skill.id) !== request) return
      envInFlightRef.current.delete(skill.id)
      if (!current()) return
      envResultsRef.current.set(skill.id, result)
      publishEnvResults(accountUserId)
    })
  }, [authStatus, envAccountUserId, capabilities.teamKeys, envCandidatesSignature, envInvalidation, publishEnvResults])

  // Last-run failures (#292): `skillhub run` happens outside the APP, so the
  // records are read with the library, on readiness edits, on focus and
  // every LAST_RUN_POLL_MS while this page is visible.
  const setLastRunFailures = useStore(state => state.setLastRunFailures)
  const lastRunSkillIds = useMemo(() => skills.map(skill => skill.id).sort().join('\n'), [skills, currentLanguage()])
  useEffect(() => {
    if (authStatus === 'restoring') return
    let active = true
    const accountUserId = envAccountUserId
    const refresh = (): void => {
      if (document.visibilityState === 'hidden') return
      void listLastRunFailures(accountUserId).then((records) => {
        if (active && (useStore.getState().currentUser?.id ?? null) === accountUserId) setLastRunFailures(records)
      }).catch(() => { /* Mid-switch or unreadable records: try again on the next tick. */ })
    }
    refresh()
    const timer = window.setInterval(refresh, LAST_RUN_POLL_MS)
    window.addEventListener('focus', refresh)
    window.addEventListener(ENV_READINESS_CHANGED_EVENT, refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener(ENV_READINESS_CHANGED_EVENT, refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [authStatus, envAccountUserId, setLastRunFailures, lastRunSkillIds])

  const enrichmentPending = hasPendingCloudEnrichment(skills)
  useEffect(() => {
    const polling = startCloudSkillRefresh(Boolean(currentUser) && authStatus === 'authenticated' && enrichmentPending,
      () => { void loadSkills(true) }, () => document.visibilityState === 'visible',
      () => cloudEnrichmentProgress(useStore.getState().skills))
    const refreshOnReturn = (): void => { polling.resume(); void loadSkills(true) }
    window.addEventListener('focus', refreshOnReturn)
    window.addEventListener('pointerdown', polling.resume)
    window.addEventListener('keydown', polling.resume)
    return () => {
      window.removeEventListener('focus', refreshOnReturn)
      window.removeEventListener('pointerdown', polling.resume)
      window.removeEventListener('keydown', polling.resume)
      polling.stop()
    }
  }, [loadSkills, currentUser?.id, authStatus, enrichmentPending])

  // Picks up Skills that Agents or the terminal add, edit or remove while
  // SkillHub stays visible, without waiting for the window to regain focus.
  useEffect(() => startLibraryWatch({
    readFingerprint: skillLibraryFingerprint,
    onChange: async () => {
      // Lets the title indicator show "待同步" for edits made outside SkillHub.
      void skillLibraryFingerprint()
        .then((fingerprint) => useStore.getState().dispatchLibrarySync({ type: 'local-change', fingerprint }))
        .catch(() => undefined)
      await loadSkills(true)
    },
    isVisible: () => document.visibilityState === 'visible',
  }), [loadSkills])

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        setSelectedLocalIds(new Set())
        setLassoBox(null)
        lastSelectedLocalIdRef.current = null
      }
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [])

  const categories = useMemo(() => {
    if (taxonomy.supported && skillTab !== 'local') return ['All', ...(taxonomy.taxonomy?.categories.map(item => item.id) ?? [])]
    const values = skillTab === 'local'
      ? new Set(unmanagedSkills.flatMap((skill) => skill.sources.map((source) => source.agentName)))
      : new Set(managedSkills.flatMap((skill) => (
          skill.labels.length > 0
            ? skill.labels.map((label) => label.trim()).filter(Boolean)
            : skill.category?.trim() ? [skill.category.trim()] : []
        )))
    return ['All', ...Array.from(values).sort((left, right) => left.localeCompare(right, 'en'))]
  }, [skillTab, managedSkills, unmanagedSkills, currentLanguage(), taxonomy.supported, taxonomy.taxonomy])

  useEffect(() => {
    if (!categories.includes(categoryFilter)) setCategoryFilter('All')
  }, [categories, categoryFilter, setCategoryFilter])

  const filtered = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    return orderSkills(managedSkills.filter((skill) =>
      (!query || skill.displayName.toLowerCase().includes(query) || skill.name.toLowerCase().includes(query) || taxonomy.supported && (taxonomy.items[skill.libraryEntryId ?? '']?.tags.some(tag => (tag.name.toLowerCase().includes(query) || taxonomyLabel(tag, 'en').toLowerCase().includes(query))) ?? false)) &&
      (skillTab === 'tags' || categoryFilter === 'All' || (taxonomy.supported ? taxonomy.items[skill.libraryEntryId ?? '']?.category?.id === categoryFilter : skill.labels.includes(categoryFilter) || (skill.labels.length === 0 && skill.category === categoryFilter))) &&
      matchesDeploymentAgents(skill, agentFilter, deployments) &&
      (managedScope === 'all' || isTeamSharedSkill(skill, currentUser?.id ?? null, teamIds))
    ), skillSortPreference)
  }, [agentFilter, deployments, categoryFilter, currentUser?.id, managedScope, managedSkills, searchQuery, skillSortPreference, teamIds, taxonomy.supported, taxonomy.items, skillTab])

  const personalManagedSkillCount = filtered.length
  const agentHasSkills = managedSkills.some(skill => matchesDeploymentAgents(skill, agentFilter, deployments))

  const managedFiltering = Boolean(searchQuery.trim()) || skillTab === 'skillhub' && categoryFilter !== 'All' || agentFilter.length > 0 || managedScope !== 'all'
  const tagCount = useStore((state) => allTags(state.organizer, new Set(managedSkills.map(skill => skillOrganizerKey(skill, state.currentUser?.id ?? null)))).length)

  const clearManagedFilters = useCallback((): void => {
    setAgentFilter([])
    setManagedScope('all')
    setSearchQuery('')
    setCategoryFilter('All')
  }, [setCategoryFilter, setSearchQuery])

  // Sidebar quick access (#325) reveals a Skill: drop the page's own filters so it stays visible.
  const skillReveal = useStore((state) => state.skillReveal)
  const clearSkillReveal = useStore((state) => state.clearSkillReveal)
  useEffect(() => {
    if (!skillReveal) return
    setAgentFilter([])
    setManagedScope('all')
    clearSkillReveal(skillReveal.nonce)
  }, [clearSkillReveal, skillReveal])

  const initialSkillSelected = useRef(false)
  useEffect(() => {
    // Wait until a pending reveal has cleared the filters, or the revealed Skill would be replaced.
    if (skillReveal) return
    if (skillTab === 'local') {
      if (sheet?.kind === 'skill') closeSheet()
      return
    }
    if (isLoadingSkills || cloudLoading) return
    if (filtered.length === 0) {
      if (sheet?.kind === 'skill') closeSheet()
      return
    }
    if (sheet?.kind === 'team') return
    const firstSelection = !initialSkillSelected.current
    initialSkillSelected.current = true
    if (!firstSelection && sheet?.kind !== 'skill') return
    if (sheet?.kind !== 'skill' || !filtered.some((skill) => skill.id === sheet.skillId)) {
      const firstSkill = filtered[0]
      if (firstSkill) openSkillSheet(firstSkill.id)
    }
  }, [closeSheet, filtered, openSkillSheet, sheet, skillReveal, skillTab, isLoadingSkills, cloudLoading])
  const filteredUnmanaged = useMemo(() => {
    // 本地 Skills carry no timestamps, so 排序 (#361) applies to the account list only.
    return orderSkillsByName(unmanagedSkills.filter((skill) =>
      !ignoredPaths.includes(skill.localPath) && matchesUnmanaged(skill, searchQuery, localAgentFilter)
    ))
  }, [localAgentFilter, searchQuery, unmanagedSkills, ignoredPaths])
  const visibleLocalIds = useMemo(
    () => filteredUnmanaged.map((skill) => skill.id),
    [filteredUnmanaged],
  )
  const selectableLocalIds = useMemo(
    () => filteredUnmanaged.filter((skill) => !managedNames.has(skill.name)).map((skill) => skill.id),
    [filteredUnmanaged, managedNames],
  )
  const selectedLocalSkills = useMemo(
    () => selectedVisibleLocalSkills(filteredUnmanaged, selectedLocalIds, managedNames),
    [filteredUnmanaged, managedNames, selectedLocalIds],
  )

  useEffect(() => {
    setFocusedLocalId((current) => current && visibleLocalIds.includes(current)
      ? current
      : visibleLocalIds[0] ?? null)
  }, [visibleLocalIds])

  useEffect(() => {
    if (skillTab !== 'local') return
    const selected = filteredUnmanaged.find((skill) => skill.id === localSkillPreview?.id)
      ?? filteredUnmanaged[0]
      ?? null
    if (!selected) {
      if (localSkillPreview) setLocalSkillPreview(null)
      return
    }
    const alreadyManaged = managedNames.has(selected.name)
    if (localSkillPreview?.id === selected.id && localSkillPreview.alreadyManaged === alreadyManaged && localSkillPreview.joinLocalId === selected.joinLocalId) return
    setLocalSkillPreview({ ...selected, alreadyManaged })
  }, [filteredUnmanaged, localSkillPreview, managedNames, setLocalSkillPreview, skillTab])

  useEffect(() => {
    const available = new Set(unmanagedSkills.filter((skill) => !managedNames.has(skill.name)).map((skill) => skill.id))
    setSelectedLocalIds((current) => {
      const next = new Set(Array.from(current).filter((id) => available.has(id)))
      return next.size === current.size ? current : next
    })
  }, [managedNames, unmanagedSkills])

  const toggleLocalSkillSelection = (
    skill: UnmanagedSkill,
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>,
  ): void => {
    if (managedNames.has(skill.name)) return
    setFocusedLocalId(skill.id)
    const additive = event.metaKey || event.ctrlKey
    setSelectedLocalIds((current) => {
      if (event.shiftKey && lastSelectedLocalIdRef.current) {
        const anchorIndex = selectableLocalIds.indexOf(lastSelectedLocalIdRef.current)
        const targetIndex = selectableLocalIds.indexOf(skill.id)
        if (anchorIndex >= 0 && targetIndex >= 0) {
          const range = selectableLocalIds.slice(
            Math.min(anchorIndex, targetIndex),
            Math.max(anchorIndex, targetIndex) + 1,
          )
          return new Set(additive ? [...current, ...range] : range)
        }
      }
      const next = new Set(current)
      if (next.has(skill.id)) next.delete(skill.id)
      else next.add(skill.id)
      return next
    })
    lastSelectedLocalIdRef.current = skill.id
  }

  const onLocalOptionKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    skill: UnmanagedSkill,
    index: number,
  ): void => {
    if (event.target !== event.currentTarget) return
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      setSelectedLocalIds(new Set(selectableLocalIds))
      return
    }
    const nextIndex = nextRovingIndex(index, visibleLocalIds.length, event.key, 'vertical')
    if (nextIndex !== null) {
      event.preventDefault()
      const nextId = visibleLocalIds[nextIndex]
      if (!nextId) return
      setFocusedLocalId(nextId)
      localOptionRefs.current.get(nextId)?.focus()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      setLocalSkillPreview({ ...skill, alreadyManaged: managedNames.has(skill.name) })
      return
    }
    if (event.key === ' ' && !managedNames.has(skill.name)) {
      event.preventDefault()
      toggleLocalSkillSelection(skill, event)
    }
  }

  const onSelectionPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (target.closest('.unmanaged-select-item, button, input, a')) return
    const surface = localSelectionRef.current
    if (!surface) return
    const additive = event.metaKey || event.ctrlKey
    lassoSessionRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      baseSelection: additive ? new Set(selectedLocalIds) : new Set(),
      additive,
      moved: false,
    }
    surface.setPointerCapture(event.pointerId)
  }

  const onSelectionPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const session = lassoSessionRef.current
    const surface = localSelectionRef.current
    if (!session || !surface || session.pointerId !== event.pointerId) return
    const distance = Math.hypot(event.clientX - session.startClientX, event.clientY - session.startClientY)
    if (!session.moved && distance < 4) return
    event.preventDefault()
    session.moved = true
    const surfaceRect = surface.getBoundingClientRect()
    const clientLeft = Math.min(session.startClientX, event.clientX)
    const clientTop = Math.min(session.startClientY, event.clientY)
    const clientRight = Math.max(session.startClientX, event.clientX)
    const clientBottom = Math.max(session.startClientY, event.clientY)
    setLassoBox({
      left: clientLeft - surfaceRect.left + surface.scrollLeft,
      top: clientTop - surfaceRect.top + surface.scrollTop,
      width: clientRight - clientLeft,
      height: clientBottom - clientTop,
    })
    const hits = Array.from(surface.querySelectorAll<HTMLElement>('.unmanaged-select-item[data-selectable="true"]'))
      .filter((element) => {
        const rect = element.getBoundingClientRect()
        return rect.left <= clientRight && rect.right >= clientLeft && rect.top <= clientBottom && rect.bottom >= clientTop
      })
      .flatMap((element) => element.dataset.skillId ? [element.dataset.skillId] : [])
    setSelectedLocalIds(new Set([...session.baseSelection, ...hits]))
  }

  const finishSelectionPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const session = lassoSessionRef.current
    const surface = localSelectionRef.current
    if (!session || session.pointerId !== event.pointerId) return
    if (!session.moved && !session.additive) {
      setSelectedLocalIds(new Set())
      lastSelectedLocalIdRef.current = null
    }
    if (surface?.hasPointerCapture(event.pointerId)) surface.releasePointerCapture(event.pointerId)
    lassoSessionRef.current = null
    setLassoBox(null)
  }

  const startImport = useCallback((): void => {
    preflightGenerationRef.current += 1
    setShowImport(true)
    setImportStep('select')
    setImportError(null)
    setBatchQueue([])
    setPreparedImports([])
    setPreflightLoading(false)
  }, [])

  useEffect(() => {
    const onOpenImport = (): void => startImport()
    window.addEventListener('skillhub:open-import-modal', onOpenImport)
    return () => window.removeEventListener('skillhub:open-import-modal', onOpenImport)
  }, [startImport])

  const closeImport = (): void => {
    preflightGenerationRef.current += 1
    setShowImport(false)
    setPreflightLoading(false)
  }

  const prepareImports = async (candidates: ImportCandidate[]): Promise<void> => {
    const generation = ++preflightGenerationRef.current
    setShowImport(true)
    setImportStep('confirm')
    setPreparedImports([])
    setPreflightLoading(true)
    setImportError(null)
    const settled = await mapSettledWithConcurrency(candidates, 2, async (candidate) => ({
      ...candidate,
      plan: await preflightImportSkill(candidate.path, candidate.skillId),
    }))
    if (generation !== preflightGenerationRef.current) return
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) {
      setImportError(t("Could not inspect selected skill: {value}", { value: messageOf(failed.reason) }))
      setPreflightLoading(false)
      return
    }
    setPreparedImports(settled.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []))
    setPreflightLoading(false)
  }

  const startImportForSkill = (skill: UnmanagedSkill): void => {
    setBatchQueue([])
    void prepareImports([{
      path: skill.localPath,
      skillId: skill.name,
      displayName: skill.displayName,
      localSelectionId: skill.id,
    }])
  }

  useEffect(() => {
    if (!localImportRequestId) return
    const requested = unmanagedSkills.find((skill) => skill.id === localImportRequestId)
    clearLocalSkillImportRequest()
    if (requested && !managedNames.has(requested.name)) startImportForSkill(requested)
  }, [clearLocalSkillImportRequest, localImportRequestId, managedNames, unmanagedSkills])

  const startBatchImport = (): void => {
    if (selectedLocalSkills.length === 0) return
    setBatchQueue(selectedLocalSkills)
    void prepareImports(selectedLocalSkills.map((skill) => ({
      path: skill.localPath,
      skillId: skill.name,
      displayName: skill.displayName,
      localSelectionId: skill.id,
    })))
  }

  const chooseFolder = async (): Promise<void> => {
    try {
      const selected = await open({ directory: true, multiple: false, title: t("Choose skill folder") })
      if (typeof selected === 'string') {
        setBatchQueue([])
        void prepareImports([{ path: selected, skillId: null, displayName: 'Selected Skill' }])
      }
    } catch (error: unknown) {
      setImportError(t("Could not open file picker: {value}", { value: messageOf(error) }))
    }
  }

  const chooseZip = async (): Promise<void> => {
    try {
      const selected = await open({
        directory: false,
        multiple: false,
        title: t("Choose skill archive (.zip)"),
        filters: [{ name: 'Skill ZIP', extensions: ['zip'] }],
      })
      if (typeof selected === 'string') {
        setBatchQueue([])
        void prepareImports([{ path: selected, skillId: null, displayName: 'Selected Skill' }])
      }
    } catch (error: unknown) {
      setImportError(t("Could not open file picker: {value}", { value: messageOf(error) }))
    }
  }

  const executeImport = (): void => {
    if (preparedImports.length === 0 || preflightLoading) return
    const queuedImports = [...preparedImports]
    const accountUserId = currentUser?.id ?? null
    const accountSpace = currentUser ? readAuthSpace() : null
    closeImport()
    toast(queuedImports.length > 1 ? t("Importing {length} skills", { length: queuedImports.length }) : t("Import started — you can keep using SkillHub"))
    void (async (): Promise<void> => {
    if (queuedImports.length > 1) {
      const settled = await mapSettledWithConcurrency(queuedImports, 2, async (job) => (
        importRealSkill(job.path, job.skillId, accountUserId, accountSpace, job.plan)
      ))
      const failedIds = new Set(settled.flatMap((result, index) => (
        result.status === 'rejected' && queuedImports[index]?.localSelectionId
          ? [queuedImports[index].localSelectionId]
          : []
      )))
      const pendingSync = settled.filter((result) => result.status === 'fulfilled' && result.value.syncError).length
      const notices = settled.flatMap((result) => result.status === 'fulfilled' && result.value.syncError ? [`${result.value.displayName}: ${result.value.syncError}`] : [])
      setSelectedLocalIds(failedIds)
      await loadSkills()
      const succeeded = settled.length - failedIds.size
      if (failedIds.size === 0 && pendingSync === 0) toast(t("{succeeded} skills added to SkillHub", { succeeded: succeeded }))
      else if (failedIds.size === 0) toast(t("{succeeded} skills added ({pendingSync} notices): {value3}", { succeeded: succeeded, pendingSync: pendingSync, value3: notices.join('; ') }), 'warn')
      else if (succeeded > 0) toast(t("{succeeded} imported, {size} failed{value3}", { succeeded: succeeded, size: failedIds.size, value3: notices.length > 0 ? `; ${notices.join('; ')}` : '' }), 'error')
      else toast(t("Import failed: {value}", { value: settled.find((result) => result.status === 'rejected')?.reason ? messageOf(settled.find((result) => result.status === 'rejected')?.reason) : 'Try again later' }), 'error')
      return
    }
    try {
      const job = queuedImports[0]
      if (!job) return
      const result = await importRealSkill(
        job.path,
        job.skillId,
        accountUserId,
        accountSpace,
        job.plan,
        () => loadSkills(true),
      )
      await loadSkills()
      toast(
        result.syncError
          ? t("\"{displayName}\" added to SkillHub; {syncError}", { displayName: result.displayName, syncError: result.syncError })
          : t("\"{displayName}\" added to SkillHub", { displayName: result.displayName }),
        result.syncError ? 'warn' : 'default',
      )
    } catch (error: unknown) {
      await loadSkills()
      toast(t("Import failed: {value}", { value: messageOf(error) }), 'error')
    }
    })()
  }

  const conflictingAgents = Array.from(new Set(preparedImports.flatMap((job) => (
    job.plan.sources.filter((source) => !source.matchesSelected).map((source) => source.agentName)
  ))))
  const hasImportConflicts = preparedImports.some((job) => job.plan.hasConflicts)

  // Refreshing shows only on the icon (rotation, or a dimmed static icon with
  // reduced motion): no status text, so the button never changes size (#317).
  // It stays clickable and focused: loadSkills coalesces overlapping clicks, and a
  // stalled cloud phase must not block rescanning local Skills.
  const skillsRefreshing = isLoadingSkills || cloudLoading

  const importTitle = importStep === 'select'
    ? t("Import Skill")
    : t("Confirm Import")

  const sortIsName = skillSortPreference === 'name' || skillSortPreference === 'name-desc'

  return (
    <div className="v2-page">
      <PageHeading
        title={t("My Skills")}
        className="skills-title-row"
        actions={<>
          <BlankDragSpacer />
          <div className="head-actions">
            <SegmentedControl
              className="skills-source-tabs"
              aria-label={t("Skill source")}
              value={skillTab}
              onChange={setSkillTab}
              options={[
                { value: 'skillhub', label: <>{capabilities.library ? t("Library") : t("Managed")} {managedSkills.length}{agentFilter.length > 0 && <span className="seg-filter"> · {detectedAgents.filter(agent => agentFilter.includes(agent.key)).map(agent => agent.name).join(', ')} {personalManagedSkillCount}</span>}</>, icon: capabilities.library ? 'cloud' : 'layers' },
                { value: 'tags', label: t("Collections"), icon: 'folder', count: tagCount },
                { value: 'local', label: t("Unmanaged"), icon: 'hard-drive', count: unmanagedSkills.length },
              ]}
            />
            <button
              type="button"
              className={`ico-btn header-refresh${skillsRefreshing ? ' refreshing' : ''}`}
              onClick={() => void loadSkills()}
              aria-busy={skillsRefreshing}
              title={skillsRefreshing ? t("Refreshing…") : t("Refresh & Sync")}
              aria-label={skillsRefreshing ? t("Refreshing…") : t("Refresh")}
            ><Icon name="refresh-cw" size={14} /></button>
            <button type="button" className="btn btn-obsidian btn-sm" onClick={startImport}>
              <Icon name="plus" size={13} />{t("Import")}
            </button>
          </div>
        </>}
      />

      {skillTab === 'local' && (
        <div className="unm-toolbar">
          <div className="unm-top-row"><div className="unm-search-box"><Icon name="search" size={13} /><input aria-label={t('Search unmanaged skills, path, or Agent')} placeholder={t('Search unmanaged skills, path, or Agent')} value={searchQuery} onChange={event => setSearchQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setSearchQuery('') }} /><span className="unm-count-chip">{filteredUnmanaged.length}</span></div>
            {ignoredPaths.length > 0 && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setIgnoredOpen(true)}>{t('Ignored {count} items', { count: ignoredPaths.length })}</button>}
            {selectedLocalSkills.length > 0 && <button type="button" className="btn btn-obsidian btn-sm" onClick={startBatchImport}><Icon name="import" size={12} />{t('Import selected {count}', { count: selectedLocalSkills.length })}</button>}
          </div>
          <div className="cmd-bar" style={{ flexShrink: 0 }}>
          <div className="cmd-filters" aria-label={t("Agents")}>
            {detectedAgents.map((agent) => (
              <button
                type="button"
                key={agent.key}
                className={`flt-pill${localAgentFilter === agent.key ? ' active' : ''}`}
                aria-pressed={localAgentFilter === agent.key}
                onClick={() => setLocalAgentFilter((current) => current === agent.key ? '' : agent.key)}
              >
                <AgentBrandIcon agent={agent} size={13} />
                <span>{agent.name}</span>
              </button>
            ))}
            {hasGenericSkills && (
              <button
                type="button"
                className={`flt-pill${localAgentFilter === 'generic' ? ' active' : ''}`}
                aria-pressed={localAgentFilter === 'generic'}
                onClick={() => setLocalAgentFilter((current) => current === 'generic' ? '' : 'generic')}
              >
                <Icon name="layers" size={12} />
                <span>{t("Universal")}</span>
              </button>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedLocalIds(current => selectableLocalIds.every(id => current.has(id)) ? new Set() : new Set(selectableLocalIds))}>{t('Select current results ({count})', { count: selectableLocalIds.length })}</button>
          {selectedLocalSkills.length > 0 && (
            <div className="local-selection-toolbar" aria-live="polite">
              <span>{selectedLocalSkills.length} {t("selected")}</span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setSelectedLocalIds(new Set()); lastSelectedLocalIdRef.current = null }}>
                {t("Clear")}
              </button>
            </div>
          )}
          </div>
        </div>
      )}

      {/* The toolbar shares selection state with its list, but never its scrollport. */}
      <div className="skills-batch-slot" ref={setBatchBarTarget} data-taxonomy={skillTab === 'skillhub' && taxonomy.supported || undefined} data-batch={batchCount >= 2 || undefined}>
        {skillTab === 'skillhub' && taxonomy.supported && <TaxonomyBar model={taxonomy} selected={categoryFilter} onSelect={setCategoryFilter} batch={batchCount >= 2} counts={Object.values(taxonomy.items).reduce<Record<string, number>>((counts, item) => { if (item.category?.id) counts[item.category.id] = (counts[item.category.id] ?? 0) + 1; return counts }, {})} />}
      </div>
      <MotionPanel className="list-scroll" id={`skill-source-panel-${skillTab}`} role="tabpanel" aria-label={skillTab === 'local' ? t("Local unmanaged skills") : skillTab === 'tags' ? t("Skill collections") : t("Managed skills")} index={['skillhub', 'tags', 'local'].indexOf(skillTab)}>
        {loadError && <LoadError message={loadError} onRetry={() => void loadSkills()} />}
        {agentDetectionStatus === 'error' && (
          <div className="banner banner-warn" role="status" style={{ marginBottom: 8 }}>
            <Icon name="warn" size={13} />
            <span>{agentCapabilities.length > 0 ? t("Agent detection failed — using cached results.") : t("Agent detection unavailable.")}</span>
            <button type="button" className="link-button" onClick={() => void retryAgentDetection()}>{t("Retry")}</button>
          </div>
        )}
        {isLoadingSkills && !(skillTab !== 'local' && managedSkills.length > 0) ? (
          <SkeletonBlock layout="rows" label={LOADING_COPY.skills} />
        ) : skillTab === 'local' ? (
          filteredUnmanaged.length === 0
            ? <EmptyLocalSkills query={searchQuery} />
            : (
              <div
                ref={localSelectionRef}
                id="local-skills-surface"
                className="local-skill-surface list"
                role="listbox"
                aria-label={t("Local unmanaged skills")}
                aria-describedby="local-skills-selection-help"
                onPointerDown={onSelectionPointerDown}
                onPointerMove={onSelectionPointerMove}
                onPointerUp={finishSelectionPointer}
                onPointerCancel={finishSelectionPointer}
              >
                <span id="local-skills-selection-help" className="sr-only">{t("Click a skill to preview. Use checkboxes or Shift-click to select multiple skills to import.")}</span>
                <MotionList className="local-skills-list local-skills-layout" resetKey={JSON.stringify([searchQuery, agentFilter, skillSortPreference])}>
                  {filteredUnmanaged.map((skill) => {
                    const alreadyManaged = managedNames.has(skill.name)
                    const selected = selectedLocalIds.has(skill.id)
                    const previewed = localSkillPreview?.id === skill.id
                    const visibleIndex = visibleLocalIds.indexOf(skill.id)
                    return (
                      <div
                        ref={(element) => { if (element) localOptionRefs.current.set(skill.id, element); else localOptionRefs.current.delete(skill.id) }}
                        key={skill.id}
                        className={`unmanaged-select-item unm-row${selected ? ' selected is-checked' : ''}${previewed ? ' previewed' : ''}${alreadyManaged ? ' ineligible' : ''}${leavingPath === skill.localPath ? ' is-leaving' : ''}`}
                        data-skill-id={skill.id}
                        data-selectable={!alreadyManaged}
                        role="option"
                        aria-selected={previewed}
                        tabIndex={focusedLocalId === skill.id ? 0 : -1}
                        onFocus={(event) => { if (event.target === event.currentTarget) setFocusedLocalId(skill.id) }}
                        onClick={() => setLocalSkillPreview({ ...skill, alreadyManaged })}
                        onContextMenu={event => { event.preventDefault(); setLocalContext({ skill, x: event.clientX, y: event.clientY }) }}
                        onKeyDown={(event) => { if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) { event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); setLocalContext({ skill, x: rect.left + 24, y: rect.bottom }); return } onLocalOptionKeyDown(event, skill, visibleIndex) }}
                      >
                        {!alreadyManaged && <button
                          type="button"
                          className="local-selection-indicator"
                          role="checkbox"
                          aria-checked={selected}
                          aria-label={`${selected ? t("Deselect") : t("Select")} ${skill.displayName}`}
                          onClick={(event) => { event.stopPropagation(); toggleLocalSkillSelection(skill, event) }}
                        ><Icon name="check" size={11} /></button>}
                        <UnmanagedSkillCard
                          skill={skill}
                          alreadyManaged={alreadyManaged}
                          previewed={previewed}
                          onImport={() => startImportForSkill(skill)}
                        />
                      </div>
                    )
                  })}
                </MotionList>
                {lassoBox && <span className="local-lasso" style={lassoBox} aria-hidden="true" />}
              </div>
            )
        ) : (
          managedSkills.length === 0 && agentFilter.length === 0
            ? loadError ? null : cloudLoading && !libraryEntries ? <SkeletonBlock layout="rows" label={LOADING_COPY.skills} /> : <EmptyManagedSkills onImport={startImport} />
            : filtered.length > 0 || (skillTab === 'tags' && !managedFiltering)
              ? skillTab === 'tags'
                ? <SkillTagGroups allSkills={managedSkills} skills={filtered} filtering={managedFiltering} batchBarTarget={batchBarTarget} selectionResetKey={JSON.stringify([searchQuery, categoryFilter, managedScope, agentFilter, skillSortPreference, shareSelectionRevision])} onBatch={startCloudBatch} envKeysBySkill={envKeysBySkill} envPolicyErrorBySkill={envPolicyErrorBySkill} />
                : <SkillLibraryList skills={filtered} batchBarTarget={batchBarTarget} onSelectionChange={setBatchCount} selectionResetKey={JSON.stringify([searchQuery, categoryFilter, managedScope, agentFilter, skillSortPreference, shareSelectionRevision])} onBatch={startCloudBatch} envKeysBySkill={envKeysBySkill} envPolicyErrorBySkill={envPolicyErrorBySkill} />
              : <EmptyState copy={agentFilter.length > 0 && !agentHasSkills ? EMPTY_COPY.skillsAgentScope : managedScope === 'team' && agentFilter.length === 0 ? EMPTY_COPY.skillsTeamScope : EMPTY_COPY.skillsNoMatch}><button type="button" className="btn btn-white btn-sm" onClick={clearManagedFilters}><Icon name="rotate-ccw" size={12} />{CLEAR_FILTERS_LABEL}</button></EmptyState>
        )}
      </MotionPanel>

      <MotionPresence>{localContext && <UnmanagedMenu {...localContext} count={selectedLocalSkills.length} onClose={() => setLocalContext(null)} onImport={() => selectedLocalSkills.length > 1 ? startBatchImport() : startImportForSkill(localContext.skill)} onIgnore={() => { const path = localContext.skill.localPath; setLeavingPath(path); ignoreTimer.current = setTimeout(() => { writeIgnored([...new Set([...ignoredPaths, path])]); setLeavingPath(null); if (localSkillPreview?.localPath === path) setLocalSkillPreview(null) }, 180) }} />}</MotionPresence>
      <MotionPresence>{ignoredOpen && <FocusTrapDialog className="modal-layer above-sheet" label={t('Ignored items')} onEscape={() => setIgnoredOpen(false)}><div className="modal-card taxonomy-modal"><div className="modal-head"><h2>{t('Ignored items')}</h2><button className="ico-btn" aria-label={t('Close')} onClick={() => setIgnoredOpen(false)}><Icon name="x" size={16} /></button></div><div className="ignored-paths">{ignoredPaths.length ? ignoredPaths.map(path => <div key={path}><span className="mono" title={path}>{path}</span><button className="btn btn-white btn-sm" onClick={() => writeIgnored(ignoredPaths.filter(value => value !== path))}>{t('Restore item')}</button></div>) : <p>{t('No ignored items')}</p>}</div></div></FocusTrapDialog>}</MotionPresence>

      {skillTab !== 'local' && (
        <div className="cmd-dock">
          <div className="cmd-row">
            <Icon name="search" size={14} />
            <input
              type="text"
              value={searchQuery}
              placeholder={t("Search skills or tags… (↑↓ navigate · ⌘-click batch · ⌘K jump)")}
              aria-label={t("Search skills")}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape' && searchQuery) { event.stopPropagation(); setSearchQuery('') } }}
            />
            {searchQuery && (
              <button type="button" className="cmd-clear-btn" aria-label={t("Clear search")} onClick={() => setSearchQuery('')}>
                <Icon name="x" size={10} />
              </button>
            )}
          </div>
          <div className="cmd-bar">
            <div className="cmd-filters">
              {detectedAgents.slice(0, 4).map((agent) => (
                <button
                  type="button"
                  key={agent.key}
                  className={`flt-pill${agentFilter.includes(agent.key) ? ' active' : ''}`}
                  title={agent.name}
                  aria-label={t("Filter by {name}", { name: agent.name })}
                  aria-pressed={agentFilter.includes(agent.key)}
                  onClick={() => setAgentFilter((current) => current.includes(agent.key) ? current.filter(key => key !== agent.key) : [...current, agent.key])}
                >
                  <AgentBrandIcon agent={agent} size={13} />
                  {agentFilter.includes(agent.key) && <span>{agent.name}</span>}
                  {agent.key === 'workbuddy-ai' && <span className="flt-pill-badge">{t("AI")}</span>}
                </button>
              ))}
              {agentFilter.length > 0 && <button type="button" className="flt-pill flt-clear" onClick={() => setAgentFilter([])}><Icon name="x" size={11} />{t("Clear filter")}</button>}
              {capabilities.teams && (
                <button
                  type="button"
                  className={`flt-pill${managedScope === 'team' ? ' active' : ''}`}
                  aria-pressed={managedScope === 'team'}
                  onClick={() => setManagedScope((current) => current === 'team' ? 'all' : 'team')}
                >
                  <Icon name="users" size={11} />
                  <span>{t("Shared")}</span>
                </button>
              )}
              <button
                type="button"
                className="flt-pill"
                onClick={() => setSkillSortPreference(sortIsName ? 'time' : 'name')}
                title={t("Toggle sort order")}
              >
                <Icon name="arrow-up-down" size={11} />
                <span>{sortIsName ? 'A–Z' : t("Latest")}</span>
              </button>
            </div>
            <button type="button" className="cmd-plus" title={t("Import Skill")} aria-label={t("Import Skill")} onClick={startImport}>
              <Icon name="plus" size={14} />
            </button>
          </div>
        </div>
      )}

      <MotionPresence>{cloudBatch && <SkillBatchDialog skills={cloudBatch.skills} action={cloudBatch.action} onClose={() => setCloudBatch(null)} onShared={() => setShareSelectionRevision(value => value + 1)} />}</MotionPresence>
      <MotionPresence>{showImport && (
        <FocusTrapDialog className="modal-layer" label={t("Import Skill")} onEscape={closeImport}>
          <div className="modal-card">
            <div className="modal-head">
              <div><span className="eyebrow">{t("Import · Step")} {importStep === 'select' ? '1 / 2' : '2 / 2'}</span><h2>{importTitle}</h2></div>
              <button type="button" className="ico-btn sm" onClick={closeImport} aria-label={t("Close import")}><Icon name="x" size={14} /></button>
            </div>
            {importStep === 'select' && (
              <>
                {importError && <div className="banner banner-error"><Icon name="warn" size={14} />{importError}</div>}
                <div className="import-source-options">
                  <button type="button" className="import-source-card" onClick={() => void chooseFolder()}>
                    <span><Icon name="folder" size={18} /></span>
                    <b>{t("From Folder")}</b>
                    <small>{t("Pick a local directory containing SKILL.md")}</small>
                  </button>
                  <button type="button" className="import-source-card" onClick={() => void chooseZip()}>
                    <span><Icon name="package" size={18} /></span>
                    <b>{t("From .zip Archive")}</b>
                    <small>{t("Import a packaged skill archive directly")}</small>
                  </button>
                </div>
              </>
            )}
            {importStep === 'confirm' && (
              <>
                {batchQueue.length > 0 ? (
                  <div className="batch-confirm-box">
                    <b>{batchQueue.length} {t("local skills selected")}</b>
                    <div>{batchQueue.map((skill) => <span key={skill.id}>{skill.displayName}</span>)}</div>
                  </div>
                ) : (
                  <div className="selection-box compact"><b>{t("Skill")}</b><span className="mono">{preparedImports[0]?.plan.skillId ?? t("Selected Skill")}</span></div>
                )}
                {preflightLoading && <div className="import-preflight-status"><span className="spin-icon" />{t("Validating SKILL.md & conflicts…")}</div>}
                {hasImportConflicts && (
                  <div className="banner banner-warn import-conflict-note">
                    <Icon name="warn" size={15} />
                    <div>
                      <b>{t("Name conflict detected")}</b>
                      <span>{t("Existing copies in")} {conflictingAgents.length > 0 ? conflictingAgents.join(', ') : t("other agents")} {t("will be backed up to Trash.")}</span>
                    </div>
                  </div>
                )}
                {importError && <div className="banner banner-error import-error"><Icon name="warn" size={14} />{importError}</div>}
                <div className="modal-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => {
                    if (batchQueue.length > 0 || hasImportConflicts) closeImport()
                    else {
                      preflightGenerationRef.current += 1
                      setPreparedImports([])
                      setPreflightLoading(false)
                      setImportStep('select')
                    }
                  }}>{hasImportConflicts ? t("Cancel") : batchQueue.length > 0 ? t("Cancel") : t("Back")}</button>
                  <button type="button" className="btn btn-obsidian" disabled={preflightLoading || preparedImports.length === 0} onClick={executeImport}>
                    {preflightLoading ? t("Validating…") : hasImportConflicts ? t("Replace & Import") : batchQueue.length > 0 ? t("Import {length}", { length: batchQueue.length }) : t("Import")}
                  </button>
                </div>
              </>
            )}
          </div>
        </FocusTrapDialog>
      )}</MotionPresence>
    </div>
  )
}

function EmptyManagedSkills({ onImport }: { onImport: () => void }) {
  useI18n()
  return (
    <EmptyState copy={EMPTY_COPY.skillsLibrary} icon="package">
      {emptyStateActions({ teams: false }, 'skills').map((action) => (
        <button
          type="button"
          key={action}
          className={`btn ${action === 'import' ? 'btn-obsidian' : 'btn-white'} btn-sm`}
          onClick={() => action === 'import' ? onImport() : useStore.getState().setView('marketplace')}
        >
          {action === 'import' ? t("Import Skill") : t("Browse Store")}
        </button>
      ))}
    </EmptyState>
  )
}

function EmptyLocalSkills({ query }: { query: string }) {
  useI18n()
  return <EmptyState copy={query ? EMPTY_COPY.localNoMatch : EMPTY_COPY.localNone} icon={query ? 'search' : 'check'} />
}

export default memo(SkillsPage)
