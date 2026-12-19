import MotionPresence from '../components/MotionPresence.js'
import TeamSwitcher from '../components/TeamSwitcher.js'
import TaxonomyBar from '../components/TaxonomyBar.js'
import { useTaxonomy } from '../lib/use-taxonomy.js'
import TeamSpotlight from '../components/TeamSpotlight.js'
import { matchesTeamPortal, teamSkillCategories } from '../lib/team-portal.js'
import { SCOPED_TAXONOMY, UNCLASSIFIED, classificationPending, taxonomyLabel } from '../lib/taxonomy.js'
import AnchoredPopover from '../components/AnchoredPopover.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { userMessage } from '../lib/user-message.js'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { createRefreshCoalescer } from '../lib/refresh-coalescer.js'
import { LIBRARY_ENTRIES_CHANGED_EVENT } from '../lib/library-sync.js'
import SkillLibraryList from '../components/SkillLibraryList.js'
import { Icon } from '../components/Icon.js'
import { SegmentedControl } from '../components/SegmentedControl.js'
import { EmptyState, LoadError, SkeletonBlock } from '../components/StateViews.js'
import { CLEAR_FILTERS_LABEL, EMPTY_COPY, LOADING_COPY, RETRY_LABEL, loadFailedMessage } from '../lib/state-copy.js'
import { BlankDragSpacer } from '../components/WindowDragRegion.js'
import { PageHeading } from '../components/PageHeading.js'
import { useStore, type PendingCommentNavigation } from '../store/index.js'
import { ApiError, apiGetMySkills, sameSpace } from '../lib/api.js'
import { readTeams as apiGetTeams, readTeamSkills as apiGetTeamSkills, readEnvPolicy as getSkillEnvSourcePolicy } from '../lib/shared-reads.js'
import { readAuthSpace } from '../store/index.js'
import {
  orderTeamSharedSkills, summarizeRequiredEnvRows, teamSkillHasUpdate, type EnvKeySummary,
  type TeamSkillAvailability, type TeamSkillSort,
} from '../lib/skill-library.js'
import { mergeSkillSources, mergeApiSkill, reconcileTeamAccess, type TeamSkillSource } from '../lib/skills.js'
import { getLocalSkills } from '../lib/tauri.js'
import { reconcileLocalSkillRefresh } from '../lib/ui-helpers.js'
import './TeamSharedPage.css'
import { TEAM_SKILL_UNAVAILABLE } from '../lib/team-skill-link.js'
import { toast } from '../components/Toast.js'
import {
  browserCacheStorage, cacheUpdatedLabel, nextTeamSharedCache, readTeamSharedCache, writeTeamSharedCache,
} from '../lib/team-shared-cache.js'
import type { ApiSkill } from '../lib/api.js'

/** Key summaries are local reads; keep the last ones per session so a revisit shows them at once (#629). */
const envSummaryMemory = new Map<string, { keys: Record<string, EnvKeySummary>; errors: Record<string, true> }>()
function envSummaryIdentity(userId: string | undefined, space: { spaceId: string; generation: number } | null): string | null {
  return userId && space ? JSON.stringify([space.spaceId, space.generation, userId]) : null
}

function messageOf(error: unknown): string {
  return userMessage(error)
}

function TeamSharedPage() {
  useI18n()
  const capabilities = useSpaceCapabilities()
  const scopedTaxonomy = useStore(state => Boolean(state.serverInfo?.capabilities?.includes(SCOPED_TAXONOMY)))
  const {
    currentUser, teams, activeTeamId, teamSkills: cachedTeamSkills, setTeamSkills,
    setTeams, setActiveTeam, setView, openTeamSheet,
    sheet, openSkillSheet, closeSheet, pendingCommentNavigation, setPendingCommentNavigation,
  } = useStore(useShallow(state => ({
    currentUser: state.currentUser, teams: state.teams, activeTeamId: state.activeTeamId,
    teamSkills: state.teamSkills, setTeamSkills: state.setTeamSkills, setTeams: state.setTeams, setActiveTeam: state.setActiveTeam,
    setView: state.setView, openTeamSheet: state.openTeamSheet, sheet: state.sheet, openSkillSheet: state.openSkillSheet,
    closeSheet: state.closeSheet, pendingCommentNavigation: state.pendingCommentNavigation, setPendingCommentNavigation: state.setPendingCommentNavigation,
  })))
  const activeSpace = useStore(state => state.activeSpace)
  const taxonomy = useTaxonomy(activeTeamId ?? undefined, scopedTaxonomy && Boolean(activeTeamId))
  const [loading, setLoading] = useState(() => !activeTeamId || !cachedTeamSkills[activeTeamId])
  const [loadedTeamId, setLoadedTeamId] = useState<string | null>(null)
  const [loadedNavigation, setLoadedNavigation] = useState<PendingCommentNavigation | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const loadError = useStore(state => state.activeTeamId ? state.teamListErrors[state.activeTeamId] : null)
  const [membershipError, setMembershipError] = useState<string | null>(null)
  const [unavailableTeamIds, setUnavailableTeamIds] = useState<Set<string>>(() => new Set())
  const [searchQuery, setSearchQuery] = useState('')
  const [availabilityFilter, setAvailabilityFilter] = useState<TeamSkillAvailability>('all')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [keysOnly, setKeysOnly] = useState(false)
  const [spotlightCollapsed, setSpotlightCollapsed] = useState(false)
  const filterActive = Boolean(searchQuery.trim() || categoryFilter || keysOnly || availabilityFilter !== 'all')
  const [sortMode, setSortMode] = useState<TeamSkillSort>('latest')
  const envIdentity = envSummaryIdentity(currentUser?.id, activeSpace)
  const [envKeysBySkill, setEnvKeysBySkill] = useState<Record<string, EnvKeySummary>>(() => (envIdentity && envSummaryMemory.get(envIdentity)?.keys) || {})
  const [envPolicyErrorBySkill, setEnvPolicyErrorBySkill] = useState<Record<string, true>>(() => (envIdentity && envSummaryMemory.get(envIdentity)?.errors) || {})
  /** The last refresh loaded every list, so 「上次更新于」 would only repeat now. */
  const [refreshComplete, setRefreshComplete] = useState(false)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(() => {
    const space = readAuthSpace()
    return space && currentUser ? readTeamSharedCache(browserCacheStorage(), space.spaceId, currentUser.id)?.savedAt || null : null
  })
  const loadGenerationRef = useRef(0)
  const envPolicyGenerationRef = useRef(0)
  const sortMenuRef = useRef<HTMLDivElement>(null)
  const [sortMenuOpen, setSortMenuOpen] = useState(false)

  useLayoutEffect(() => {
    const space = readAuthSpace()
    const userId = currentUser?.id
    const state = useStore.getState()
    if (!space || !userId) return
    const cache = readTeamSharedCache(browserCacheStorage(), space.spaceId, userId)
    setLastUpdatedAt(cache?.savedAt || null)
    setRefreshComplete(false)
    if (!cache || state.teamsLoaded || state.teams.length > 0) return
    const selfhost = capabilities.profile === 'selfhost'
    // Same row builder as a live refresh, minus the access proof: cached rows
    // are display only until the Server answers again.
    const rows = Object.fromEntries(Object.entries(cache.teamSkills).map(([teamId, skills]) => [teamId, skills.map(remote => ({
      ...mergeApiSkill(remote, state.skills.find(skill => skill.serverId === remote.id && skill.localPath), teamId, userId, selfhost),
      serverAccessValidatedForUserId: undefined,
    }))]))
    if (state.hydrateTeamShared(userId, space, cache.teams, rows)) {
      const active = useStore.getState().activeTeamId
      if (!active || rows[active]) setLoading(false)
    }
  }, [currentUser?.id, activeSpace?.spaceId, activeSpace?.generation, capabilities.profile])

  const runTeamLoad = useCallback(async (silent = false): Promise<void> => {
    if (!currentUser) {
      setLoading(false)
      return
    }
    const expectedUserId = currentUser.id
    const expectedSpace = readAuthSpace()
    if (!expectedSpace) return
    const navigation = useStore.getState().pendingCommentNavigation
    const generation = ++loadGenerationRef.current
    if (silent) setRefreshing(true)
    else if (!useStore.getState().teamSkills[useStore.getState().activeTeamId ?? '']) setLoading(true)

    try {
      const [localResult, ownedResult, teamsResult] = await Promise.allSettled([
        getLocalSkills(expectedSpace),
        apiGetMySkills(expectedSpace ?? undefined),
        apiGetTeams(expectedSpace ?? undefined),
      ])
      const membershipTeams = teamsResult.status === 'fulfilled'
        ? teamsResult.value
        : useStore.getState().teams
      const teamResults = await Promise.allSettled(
        membershipTeams.map((team) => apiGetTeamSkills(team.id, expectedSpace ?? undefined)),
      )

      if (
        generation !== loadGenerationRef.current
        || !sameSpace(expectedSpace, readAuthSpace())
        || useStore.getState().currentUser?.id !== expectedUserId
      ) return

      if (teamsResult.status === 'fulfilled') setTeams(membershipTeams)
      let selectedTeamId = useStore.getState().activeTeamId
      if (teamsResult.status === 'fulfilled' && (!selectedTeamId || !membershipTeams.some((team) => team.id === selectedTeamId))) {
        if (useStore.getState().pendingCommentNavigation) {
          useStore.getState().setPendingCommentNavigation(null)
          toast(TEAM_SKILL_UNAVAILABLE, 'error')
        }
        selectedTeamId = membershipTeams[0]?.id ?? null
        if (selectedTeamId) setActiveTeam(selectedTeamId)
      }

      const localSkills = localResult.status === 'fulfilled'
        ? localResult.value
        : useStore.getState().skills.filter((skill) => Boolean(skill.localPath))
      const ownedSkills = ownedResult.status === 'fulfilled' ? ownedResult.value : null
      const teamSources: TeamSkillSource[] = membershipTeams.map((team, index) => ({
        teamId: team.id,
        skills: teamResults[index]?.status === 'fulfilled' ? teamResults[index].value : null,
      }))
      const merged = mergeSkillSources(localSkills, ownedSkills, {
        accountUserId: currentUser.id,
        selfhost: capabilities.profile === 'selfhost',
        activeTeamId: selectedTeamId,
        membershipsValidated: teamsResult.status === 'fulfilled',
        teamSources,
      })
      // Local installation state is read from the common inventory. Each
      // team's protected response owns only its own display/permission slice.
      const authoritativeTeamIds: string[] = []
      membershipTeams.forEach((team, index) => {
        const result = teamResults[index]
        if (result?.status === 'fulfilled') {
          authoritativeTeamIds.push(team.id)
          setTeamSkills(team.id, result.value.map(remote => mergeApiSkill(remote,
            merged.find(skill => skill.serverId === remote.id && skill.localPath), team.id, expectedUserId, capabilities.profile === 'selfhost')),
            localResult.status === 'rejected' || ownedResult.status === 'rejected' || teamsResult.status === 'rejected' ? t("Could not refresh some data. Try again.") : null)
        } else {
          const revoked = result?.status === 'rejected' && result.reason instanceof ApiError
            && [403, 404].includes(result.reason.status ?? 0)
          if (revoked) authoritativeTeamIds.push(team.id)
          const known = useStore.getState().teamSkills[team.id]
          if (!revoked && !known) {
            setTeamSkills(team.id, undefined, t("Could not refresh team shared skills. Try again."))
            return
          }
          const retained = localResult.status === 'fulfilled' ? (known ?? []).map(skill => {
            const local = localSkills.find(item => item.serverId === skill.serverId && item.localPath)
            return local ? reconcileLocalSkillRefresh(skill, local)
              : skill.localPath ? { ...skill, localPath: '', installed: false, agents: {} } : skill
          }) : known ?? []
          setTeamSkills(team.id, revoked ? [] : retained,
            t("Could not refresh team shared skills. Try again."))
        }
      })
      if (teamsResult.status === 'fulfilled' && expectedSpace) {
        const storage = browserCacheStorage()
        const results: Record<string, ApiSkill[] | 'revoked' | 'failed'> = Object.fromEntries(membershipTeams.map((team, index) => {
          const result = teamResults[index]
          if (result?.status === 'fulfilled') return [team.id, result.value]
          const revoked = result?.status === 'rejected' && result.reason instanceof ApiError && [403, 404].includes(result.reason.status ?? 0)
          return [team.id, revoked ? 'revoked' : 'failed']
        }))
        const next = nextTeamSharedCache(readTeamSharedCache(storage, expectedSpace.spaceId, expectedUserId), membershipTeams, results, Date.now())
        writeTeamSharedCache(storage, expectedSpace.spaceId, expectedUserId, next)
        if (next.savedAt) setLastUpdatedAt(next.savedAt)
        setRefreshComplete(Object.values(results).every(result => result !== 'failed'))
      }
      if (ownedResult.status === 'fulfilled' && teamsResult.status === 'fulfilled' && teamResults.every(result => result.status === 'fulfilled')) {
        const state = useStore.getState()
        // Commit permissions once, after all grants are known. Team display
        // rows never replace the personal inventory.
        state.setSkills(state.skills.map(known => {
          const authoritative = merged.find(skill => skill.id === known.id && skill.localPath)
          return authoritative ? { ...known, isOwn: authoritative.isOwn, serverId: authoritative.serverId,
            serverOwnerId: authoritative.serverOwnerId,
            serverAccessValidatedForUserId: authoritative.serverAccessValidatedForUserId, teamSharedFrom: authoritative.teamSharedFrom,
            sharedTo: authoritative.sharedTo, teamUnshared: authoritative.teamUnshared, teamUpdateStatus: authoritative.teamUpdateStatus,
            accountSyncRequired: authoritative.accountSyncRequired } : known
        }))
      } else {
        const state = useStore.getState()
        state.setSkills(reconcileTeamAccess(state.skills, state.teamSkills, authoritativeTeamIds, expectedUserId))
      }

      const unavailable = new Set<string>()
      const errors: string[] = []
      if (localResult.status === 'rejected') errors.push(t("Local skills: {value}", { value: messageOf(localResult.reason) }))
      if (ownedResult.status === 'rejected') errors.push(t("Personal skills: {value}", { value: messageOf(ownedResult.reason) }))
      if (teamsResult.status === 'rejected') errors.push(t("Teams: {value}", { value: messageOf(teamsResult.reason) }))
      teamResults.forEach((result, index) => {
        if (result.status !== 'rejected') return
        const team = membershipTeams[index]
        if (team) unavailable.add(team.id)
        errors.push(`${team?.name ?? t("Team")}: ${messageOf(result.reason)}`)
      })
      setUnavailableTeamIds(unavailable)
      setLoadedTeamId(selectedTeamId)
      setLoadedNavigation(navigation)
      setMembershipError(errors.length > 0 ? t("Could not refresh some data. Try again.") : null)
    } catch (error: unknown) {
      if (
        generation === loadGenerationRef.current
        && sameSpace(expectedSpace, readAuthSpace())
        && useStore.getState().currentUser?.id === expectedUserId
      ) setMembershipError(loadFailedMessage(t("Team Shared"), messageOf(error)))
    } finally {
      if (
        generation === loadGenerationRef.current
        && sameSpace(expectedSpace, readAuthSpace())
        && useStore.getState().currentUser?.id === expectedUserId
      ) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [currentUser?.id, activeSpace?.spaceId, activeSpace?.generation, capabilities.profile, setActiveTeam, setTeamSkills, setTeams])
  const coalescer = useMemo(() => createRefreshCoalescer(runTeamLoad, 5_000,
    JSON.stringify(['team-skills', activeSpace?.spaceId, activeSpace?.generation, currentUser?.id])), [runTeamLoad])
  const loadTeamLibrary = useCallback((silent = false): Promise<void> => coalescer.request(silent), [coalescer])

  useEffect(() => {
    const state = useStore.getState()
    if (!state.activeTeamId || !state.teamSkills[state.activeTeamId]) coalescer.invalidate()
    void loadTeamLibrary(true)
    return () => { loadGenerationRef.current += 1; coalescer.cancel() }
  }, [loadTeamLibrary, coalescer])
  useEffect(() => {
    if (pendingCommentNavigation || (activeTeamId && !useStore.getState().teamSkills[activeTeamId])) {
      coalescer.invalidate()
    }
    void loadTeamLibrary(true)
  }, [activeTeamId, pendingCommentNavigation, loadTeamLibrary, coalescer])

  useEffect(() => {
    const refreshOnReturn = (): void => { void loadTeamLibrary(true) }
    window.addEventListener('focus', refreshOnReturn)
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') refreshOnReturn() }, 30_000)
    return () => { window.removeEventListener('focus', refreshOnReturn); window.clearInterval(timer) }
  }, [loadTeamLibrary])

  useEffect(() => {
    const refreshFromNavigation = (event: Event): void => {
      const detail: unknown = event instanceof CustomEvent ? event.detail : null
      if (detail && typeof detail === 'object' && 'unsharedTeamId' in detail && 'unsharedSkillId' in detail
        && typeof detail.unsharedTeamId === 'string' && typeof detail.unsharedSkillId === 'string') {
        const { unsharedTeamId, unsharedSkillId } = detail
        const state = useStore.getState()
        state.setTeamSkills(unsharedTeamId, (state.teamSkills[unsharedTeamId] ?? []).filter(skill => skill.serverId !== unsharedSkillId), state.teamListErrors[unsharedTeamId] ?? null)
        state.setSkills(reconcileTeamAccess(state.skills, useStore.getState().teamSkills, [unsharedTeamId], state.currentUser?.id))
      }
      if (!(detail && typeof detail === 'object' && 'reason' in detail && detail.reason === 'navigation')) {
        loadGenerationRef.current += 1
        coalescer.invalidate()
      }
      void loadTeamLibrary(true)
    }
    window.addEventListener('skillhub:refresh-team-shares', refreshFromNavigation)
    window.addEventListener('skillhub-local-changed', refreshFromNavigation)
    window.addEventListener(LIBRARY_ENTRIES_CHANGED_EVENT, refreshFromNavigation)
    return () => {
      window.removeEventListener('skillhub:refresh-team-shares', refreshFromNavigation)
      window.removeEventListener('skillhub-local-changed', refreshFromNavigation)
      window.removeEventListener(LIBRARY_ENTRIES_CHANGED_EVENT, refreshFromNavigation)
    }
  }, [loadTeamLibrary, coalescer])

  useEffect(() => {
    if (!sortMenuOpen) return
    const closeOutside = (event: PointerEvent): void => {
      if (!sortMenuRef.current?.contains(event.target as Node) && !(event.target instanceof Element && event.target.closest('[data-overlay-root]'))) setSortMenuOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setSortMenuOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [sortMenuOpen])

  const activeTeam = teams.find((team) => team.id === activeTeamId) ?? null
  const teamSkills = useMemo(() => {
    if (!activeTeamId) return []
    const rows = cachedTeamSkills[activeTeamId] ?? []
    return scopedTaxonomy ? rows.map(skill => skill.teamClassification === undefined ? { ...skill, teamClassification: null } : skill) : rows
  }, [activeTeamId, cachedTeamSkills, scopedTaxonomy])

  useEffect(() => {
    if (!pendingCommentNavigation || loadedNavigation !== pendingCommentNavigation || loading || loadedTeamId !== activeTeamId || pendingCommentNavigation.teamId !== activeTeamId) return
    if ((pendingCommentNavigation.accountUserId && pendingCommentNavigation.accountUserId !== currentUser?.id)
      || (pendingCommentNavigation.space && !sameSpace(pendingCommentNavigation.space, activeSpace))) {
      setPendingCommentNavigation(null)
      return
    }
    if (activeTeamId && unavailableTeamIds.has(activeTeamId)) return
    const target = teamSkills.find((skill) => (
      skill.serverId === pendingCommentNavigation.serverSkillId
      || skill.id === pendingCommentNavigation.serverSkillId
    ))
    if (target) {
      if (pendingCommentNavigation.requireTeamVersion && pendingCommentNavigation.teamVersionId !== target.teamVersionId) {
        toast(t("The team sharing status has changed."), 'warn')
        setPendingCommentNavigation(null)
        return
      }
      if (pendingCommentNavigation.tab === 'environment' && target.localPath) {
        const localId = target.marketplaceLocalId ?? target.id
        const installed = useStore.getState().skills.find(s => s.localPath && (s.id === localId || s.marketplaceLocalId === localId))
        if (installed) { useStore.getState().setView('skills'); useStore.getState().setSkillTab('skillhub'); openSkillSheet(installed.id, 'environment', 'env') }
        else toast(t("This installed copy is currently unavailable. Refresh My Skills."), 'error')
        setPendingCommentNavigation(null)
        return
      }
      if (pendingCommentNavigation.tab === 'environment' && pendingCommentNavigation.teamVersionId && pendingCommentNavigation.teamVersionId !== target.teamVersionId) {
        toast(t("The skill version for this key tag has changed. Refresh Keys to locate the current version."), 'error')
        setPendingCommentNavigation(null)
        return
      }
      if (pendingCommentNavigation.teamVersionId && pendingCommentNavigation.teamVersionId !== target.teamVersionId) toast(t("Team shared version updated; opened the current version"))
      setSearchQuery('')
      setCategoryFilter('')
      setKeysOnly(false)
      setAvailabilityFilter('all')
      openSkillSheet(target.id, pendingCommentNavigation.tab ?? 'profile', pendingCommentNavigation.commentId ? `comment:${pendingCommentNavigation.commentId}` : pendingCommentNavigation.focus)
    } else {
      toast(TEAM_SKILL_UNAVAILABLE, 'error')
    }
    setPendingCommentNavigation(null)
  }, [activeTeamId, loadedTeamId, loadedNavigation, loading, openSkillSheet, pendingCommentNavigation, setPendingCommentNavigation, teamSkills, unavailableTeamIds, currentUser?.id, activeSpace])

  useEffect(() => {
    const generation = ++envPolicyGenerationRef.current
    const space = readAuthSpace()
    const expectedUserId = currentUser?.id
    const candidates = teamSkills.filter((skill) => (
      Boolean(skill.localPath)
      && skill.envDeps.some((dependency) => dependency.required)
    ))
    if (!space || !expectedUserId || candidates.length === 0) {
      setEnvKeysBySkill({})
      setEnvPolicyErrorBySkill({})
      return
    }
    void Promise.allSettled(candidates.map(async (skill) => ({
      skillId: skill.id,
      keys: summarizeRequiredEnvRows(
        await getSkillEnvSourcePolicy(skill.id, expectedUserId, capabilities.teamKeys, skill.workingCopyHash),
      ),
    }))).then((results) => {
      if (
        generation !== envPolicyGenerationRef.current
        || !sameSpace(space, readAuthSpace())
        || useStore.getState().currentUser?.id !== expectedUserId
      ) return
      const counts: Record<string, EnvKeySummary> = {}
      const failures: Record<string, true> = {}
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') counts[result.value.skillId] = result.value.keys
        else {
          const candidate = candidates[index]
          if (candidate) failures[candidate.id] = true
        }
      })
      setEnvKeysBySkill(counts)
      setEnvPolicyErrorBySkill(failures)
      const identity = envSummaryIdentity(expectedUserId, space)
      if (identity) envSummaryMemory.set(identity, { keys: counts, errors: failures })
    })
  }, [currentUser?.id, activeSpace?.spaceId, activeSpace?.generation, teamSkills, capabilities.teamKeys])

  const categories = useMemo(() => {
    const counts = new Map<string, number>()
    teamSkills.forEach(skill => teamSkillCategories(skill, scopedTaxonomy).forEach(category => counts.set(category, (counts.get(category) ?? 0) + 1)))
    return [...counts].sort(([a], [b]) => a.localeCompare(b))
  }, [teamSkills, scopedTaxonomy])
  const taxonomyPending = scopedTaxonomy && teamSkills.some(skill => classificationPending(skill.teamClassification))
  useEffect(() => {
    if (!taxonomyPending || !activeTeamId) return
    let stopped = false, attempts = 0, timer: ReturnType<typeof setTimeout> | undefined
    const run = async (): Promise<void> => {
      if (stopped || document.hidden || attempts >= 8) return
      attempts++; await loadTeamLibrary(true)
      if (!stopped && useStore.getState().teamSkills[activeTeamId]?.some(skill => classificationPending(skill.teamClassification))) timer = setTimeout(() => void run(), Math.min(30000, 2000 * 2 ** attempts))
    }
    timer = setTimeout(() => void run(), 2000)
    const resume = (): void => { clearTimeout(timer); if (!document.hidden) { attempts = 0; void run() } }
    document.addEventListener('visibilitychange', resume)
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', resume) }
  }, [taxonomyPending, activeTeamId, activeSpace?.spaceId, activeSpace?.generation, currentUser?.id, loadTeamLibrary])
  useEffect(() => { if (categoryFilter && !categories.some(([category]) => category === categoryFilter) && !taxonomy.taxonomy?.categories.some(category => category.id === categoryFilter)) setCategoryFilter('') }, [categories, categoryFilter, taxonomy.taxonomy])
  const categoryName = (id: string): string => {
    if (id === UNCLASSIFIED) return t('Unclassified')
    const category = scopedTaxonomy ? teamSkills.find(skill => teamSkillCategories(skill, true)[0] === id)?.teamClassification?.category : undefined
    return category ? taxonomyLabel(category, currentLanguage()) : id
  }
  const filteredSkills = useMemo(() => {
    const matches = teamSkills.filter(skill => matchesTeamPortal(skill, searchQuery, categoryFilter, keysOnly, scopedTaxonomy))
    return orderTeamSharedSkills(matches, availabilityFilter, sortMode)
  }, [availabilityFilter, searchQuery, categoryFilter, keysOnly, sortMode, teamSkills, scopedTaxonomy])

  const initialSkillSelected = useRef(false)
  useEffect(() => {
    if (pendingCommentNavigation) return
    if (loading || refreshing) return
    if (filteredSkills.length === 0) {
      if (sheet?.kind === 'skill') closeSheet()
      return
    }
    if (sheet?.kind === 'team') return
    const firstSelection = !initialSkillSelected.current
    initialSkillSelected.current = true
    if (!firstSelection && sheet?.kind !== 'skill') return
    if (sheet?.kind !== 'skill' || !filteredSkills.some((skill) => skill.id === sheet.skillId)) {
      const firstSkill = filteredSkills[0]
      if (firstSkill) openSkillSheet(firstSkill.id)
    }
  }, [closeSheet, filteredSkills, openSkillSheet, sheet, pendingCommentNavigation, loading, refreshing])

  const installedCount = teamSkills.filter((skill) => Boolean(skill.localPath)).length
  const availableCount = Math.max(0, teamSkills.length - installedCount)
  const updateCount = teamSkills.filter(teamSkillHasUpdate).length
  const selectedTeamUnavailable = Boolean(activeTeamId && unavailableTeamIds.has(activeTeamId))

  const chooseTeam = (teamId: string): void => {
    if (teamId === activeTeamId) return
    setAvailabilityFilter('all')
    setSearchQuery('')
    setCategoryFilter('')
    setKeysOnly(false)
    closeSheet()
    setActiveTeam(teamId)
  }

  if (!currentUser) return <div className="v2-page"><PageHeading title={t("Team Shared")} /><div className="list-scroll">
    <EmptyState copy={EMPTY_COPY.teamSignedOut} icon="team" className="team-shared-empty">
      <button type="button" className="btn btn-white btn-sm" onClick={() => useStore.getState().promptForAuth({ reason: t("Sign in to view team skills."), intent: { kind: 'view', view: 'team-skills' } })}>{t("Sign in")}</button>
    </EmptyState>
  </div></div>

  return <div className="v2-page team-portal-page">
    <PageHeading
      title={t("Team Shared")}
      className="team-shared-title-row"
      actions={<>
        {activeTeam && <TeamSwitcher teams={teams} activeTeam={activeTeam} teamSkills={cachedTeamSkills} identity={JSON.stringify([activeSpace?.spaceId, currentUser.id])} onChoose={chooseTeam} onManage={() => setView('teams')} />}
        <BlankDragSpacer />
        <div className="head-actions">
          <button type="button" className="ico-btn sm" aria-label={t("Refresh")} disabled={refreshing} onClick={() => void loadTeamLibrary(true)}><Icon name="refresh-cw" size={13} /></button>
          {activeTeam && <button type="button" className="btn btn-white btn-sm" onClick={() => openTeamSheet(activeTeam.id)}>{t("Manage")}</button>}
        </div>
      </>}
    />

    <div className="team-shared-v2-body">
      {(loadError || membershipError) && <LoadError message={`${loadError || membershipError || t("Refresh failed")}${lastUpdatedAt && !refreshComplete ? t(" · Updated {value}", { value: cacheUpdatedLabel(lastUpdatedAt, Date.now()) }) : ''}`} retrying={loading} onRetry={() => void loadTeamLibrary()} />}

      {loading && teams.length === 0 ? <div className="list-scroll"><SkeletonBlock layout="rows" label={LOADING_COPY.teamShared} /></div> : teams.length === 0 ? membershipError ? null : <div className="list-scroll"><EmptyState copy={EMPTY_COPY.teamNone} icon="team" className="team-shared-empty">
        <button className="btn btn-obsidian" onClick={() => setView('teams')}><Icon name="plus" size={14} />{t("Open My Teams")}</button>
      </EmptyState></div> : <section id="team-shared-panel" className="list-scroll team-portal-scroll">
        <div className="tp-stack">
          {activeTeam && <div className="tp-dash" role="group" aria-label={t("Team Dashboard")}>
            <button type="button" className={`tp-stat-tile${!filterActive ? ' active' : ''}`} onClick={() => { setAvailabilityFilter('all'); setCategoryFilter(''); setSearchQuery(''); setKeysOnly(false) }}><span className="tp-stat-top"><b>{teamSkills.length}</b><Icon name="package" size={15} /></span><span>{t("Shared")}</span></button>
            <button type="button" className={`tp-stat-tile${availabilityFilter === 'installed' ? ' active' : ''}`} aria-pressed={availabilityFilter === 'installed'} onClick={() => setAvailabilityFilter(value => value === 'installed' ? 'all' : 'installed')}><span className="tp-stat-top"><b>{installedCount}</b><Icon name="download" size={15} /></span><span>{t("Installed locally")}</span></button>
            <button type="button" className={`tp-stat-tile has-updates${availabilityFilter === 'updates' ? ' active' : ''}`} aria-pressed={availabilityFilter === 'updates'} onClick={() => setAvailabilityFilter(value => value === 'updates' ? 'all' : 'updates')}><span className="tp-stat-top"><b>{updateCount}</b><Icon name="arrow-up" size={15} /></span><span>{t("Pending updates")}</span></button>
            <div className="tp-stat-tile-wrap">
              <button type="button" className={`tp-stat-tile${keysOnly ? ' active' : ''}`} aria-pressed={keysOnly} onClick={() => setKeysOnly(value => !value)}><span className="tp-stat-top"><b>{activeTeam.credentialCount ?? 0}</b><Icon name="key-round" size={15} /></span><span>{t("Team Keys")}</span></button>
              <button type="button" className="tp-stat-ext-btn ico-btn sm" aria-label={t("Open Team Keys")} onClick={() => { useStore.getState().setKeysPageIntent({ tab: 'team', teamId: activeTeam.id }); setView('keys') }}><Icon name="external-link" size={12} /></button>
            </div>
          </div>}

          <TeamSpotlight skills={teamSkills} collapsed={spotlightCollapsed} resetKey={activeTeamId ?? ''} onToggle={() => setSpotlightCollapsed(value => !value)} />

          <section className="tp-catalog-sec" aria-label={t("All Team Skills")}>
            <div className="tp-catalog-head"><h2>{t("All Team Skills")}<span className="chip">{teamSkills.length}</span></h2>
              <div className="team-shared-sort" ref={sortMenuRef}>
                <button type="button" className="team-shared-sort-trigger" aria-haspopup="menu" aria-expanded={sortMenuOpen} aria-label={t("Sort by: {value}", { value: sortMode === 'latest' ? t("Latest") : t("Downloads") })} onClick={() => setSortMenuOpen(open => !open)}>{sortMode === 'latest' ? t("Latest") : t("Downloads")}<Icon name="chevron-down" size={12} /></button>
                <MotionPresence>{sortMenuOpen && <AnchoredPopover anchor={sortMenuRef} className="team-shared-sort-menu" align="end" onClose={() => setSortMenuOpen(false)}><div role="menu" aria-label={t("Sort order")}>
                  {([['latest', t("Latest")], ['downloads', t("Downloads")]] as const).map(([value, label]) => <button key={value} type="button" role="menuitemradio" aria-checked={sortMode === value} onClick={() => { setSortMode(value); setSortMenuOpen(false) }}><span>{label}</span>{sortMode === value && <Icon name="check" size={13} />}</button>)}
                </div></AnchoredPopover>}</MotionPresence>
              </div>
            </div>
            <label className="team-shared-search"><Icon name="search" size={14} /><input aria-label={t("Search team skills")} placeholder={t("Filter team skills…")} value={searchQuery} onChange={event => setSearchQuery(event.target.value)} />
              {filterActive && <span className="tp-hit-badge" role="status">{t("{count} matches", { count: filteredSkills.length })}</span>}
              {searchQuery && <button type="button" className="ico-btn sm" aria-label={t("Clear search")} onClick={() => setSearchQuery('')}><Icon name="x" size={12} /></button>}
            </label>
            {taxonomy.supported && taxonomy.taxonomy ? <div className="tp-cats tp-taxonomy-bar" role="group" aria-label={t("Categories")}>
              <TaxonomyBar key={taxonomy.key} model={taxonomy} selected={categoryFilter || 'All'} onSelect={id => setCategoryFilter(id === 'All' ? '' : id)} batch={false} counts={Object.fromEntries(categories)} allCount={teamSkills.length} extraCategories={categories.filter(([id]) => !taxonomy.taxonomy!.categories.some(category => category.id === id)).map(([id, count]) => ({ id, name: categoryName(id), count }))} />
            </div> : <>
            <div className="tp-cats" role="group" aria-label={t("Categories")}>
              <button className={`tp-cat-pill${!categoryFilter ? ' active' : ''}`} type="button" aria-pressed={!categoryFilter} onClick={() => setCategoryFilter('')}>{t("All")}<span>{teamSkills.length}</span></button>
              {categories.map(([category, count]) => <button key={category} className={`tp-cat-pill${categoryFilter === category ? ' active' : ''}`} type="button" aria-pressed={categoryFilter === category} onClick={() => setCategoryFilter(category)}>{categoryName(category)}<span>{count}</span></button>)}
            </div>
            </>}
            <SegmentedControl
              className="team-shared-availability"
              mode="radiogroup"
              size="sm"
              aria-label={t("Install status")}
              value={availabilityFilter}
              onChange={setAvailabilityFilter}
              options={[
                { value: 'all', label: t("All") },
                { value: 'uninstalled', label: t("Ready to install"), count: availableCount },
                { value: 'installed', label: t("Installed"), count: installedCount },
                { value: 'updates', label: t("Has updates"), count: updateCount },
              ]}
            />

            {loading && teamSkills.length === 0 ? <SkeletonBlock layout="rows" label={LOADING_COPY.teamSharedSkills} /> : (selectedTeamUnavailable || loadError) && teamSkills.length === 0 ? <EmptyState copy={EMPTY_COPY.teamSharedUnavailable} icon="warn" compact className="team-shared-empty">
              <button className="btn btn-white btn-sm" disabled={loading} onClick={() => void loadTeamLibrary()}>{RETRY_LABEL}</button>
            </EmptyState> : teamSkills.length === 0 ? <EmptyState copy={EMPTY_COPY.teamSharedNone} icon="skills" compact className="team-shared-empty">
              {activeTeam && <button className="btn btn-white btn-sm" onClick={() => openTeamSheet(activeTeam.id)}>{t("Manage Team")}</button>}
            </EmptyState> : filteredSkills.length === 0 ? <EmptyState copy={EMPTY_COPY.skillsNoMatch} icon="search" compact className="team-shared-empty">
              <button className="btn btn-white btn-sm" onClick={() => { setSearchQuery(''); setAvailabilityFilter('all'); setCategoryFilter(''); setKeysOnly(false) }}>{CLEAR_FILTERS_LABEL}</button>
            </EmptyState> : <SkillLibraryList context="team" selectionResetKey={JSON.stringify([activeTeamId, searchQuery, availabilityFilter, categoryFilter, keysOnly, sortMode])} skills={filteredSkills} envKeysBySkill={envKeysBySkill} envPolicyErrorBySkill={envPolicyErrorBySkill} />}
          </section>
        </div>
      </section>}
    </div>
  </div>
}
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'

export default memo(TeamSharedPage)
