import MotionPresence from '../components/MotionPresence.js'
import { captureSessionScope, sessionScopeMatches, sessionSpaceMatches, requireSessionSpace, type SessionScope } from '../lib/session-scope.js'
import { loadMarketplaceCategoryCounts } from '../lib/marketplace-counts.js'
import MotionList from '../components/MotionList.js'
import MotionPanel from '../components/MotionPanel.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { useShallow } from 'zustand/react/shallow'
import { useCatalogOffline } from '../lib/use-catalog-offline.js'
import { catalogOfflineAt, catalogOfflineMessage, CATALOG_INSTALL_OFFLINE } from '../lib/catalog-cache.js'
import { marketplaceAction } from '../lib/marketplace-state.js'
import { userMessage } from '../lib/user-message.js'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../components/Icon.js'
import { SegmentedControl } from '../components/SegmentedControl.js'
import { BlankDragSpacer } from '../components/WindowDragRegion.js'
import { PageHeading } from '../components/PageHeading.js'
import ConfirmModal from '../components/ConfirmModal.js'
import FocusTrapDialog from '../components/FocusTrapDialog.js'
import { toast } from '../components/Toast.js'
import { EmptyState, LoadError, SkeletonBlock } from '../components/StateViews.js'
import { EMPTY_COPY, LOADING_COPY, RETRY_LABEL, loadFailedMessage } from '../lib/state-copy.js'
import {
  BoardStatTile, CatalogCard, CatalogFilterButton, CatalogSearch, RisingPanel, SectionTitle, StoreCard, StoreRow, StoreSkeleton, TopicCard,
} from '../components/store/StoreBoard.js'
import { StoreFeed, type StoreFilterDef } from '../components/store/StoreFeed.js'
import {
  API_KEY_OPTIONS, CATALOG_SEARCH_DEBOUNCE_MS, CATALOG_SORTS, DEFAULT_CATALOG_CRITERIA, DEFAULT_CATALOG_SORT,
  applyCapabilities, catalogQuery, catalogResetKey, disableFeatures, guardApiKeyFilter, pageHasMore, rankingPresetSort,
  readCapabilities, rejectedFeatures, visibleSorts,
  type CatalogCriteria, type FeedPage, type StoreCapabilities,
} from '../lib/store-catalog.js'
import { agentDisplayName } from '../lib/agents.js'
import {
  apiApproveMarketplaceSubmission,
  apiCreateMarketplaceInstallIntent, apiFinishMarketplaceInstallIntent,
  apiDownloadMarketplacePackage,
  apiGetMarketplace,
  apiGetMarketplaceCategoryCounts,
  apiGetMarketplaceCategories,
  apiGetMarketplaceHome,
  apiGetMarketplaceStats,
  apiGetMarketplaceTrending,
  apiGetMarketplaceAdminSubmission,
  apiGetMarketplaceAdminSubmissions,
  apiGetMarketplacePackageInspection,
  apiGetMarketplaceMine,
  apiGetMarketplaceSkill,
  apiGetMarketplaceTopic,
  apiRejectMarketplaceSubmission,
  apiStartMarketplaceReview,
  apiUnpublishMarketplaceSkill,
  apiWithdrawMarketplaceSubmission,
  type ApiMarketplaceAdminSubmission,
  type ApiMarketplaceHome,
  type ApiMarketplaceItem,
  type ApiMarketplaceMineItem,
  type ApiMarketplacePackageInspection,
  type ApiMarketplaceStats,
  type ApiMarketplaceTopic,
  type MarketplaceSubmissionStatus,
} from '../lib/api.js'
import { mergeMarketplaceSkill } from '../lib/skills.js'
import {
  formatAgo, formatStoreCount, heroTiles, loadRanking, loadStoreStats, shortHash, storeTabs, topicCover,
  type Ranking, type RankingRange, type StoreTab,
} from '../lib/store-home.js'
import { acquireMarketplaceSkill } from '../lib/marketplace-acquisition.js'
import { offerKeyInstallGuide } from '../lib/skill-keys.js'
import { buildMarketplaceShareUrl } from '../lib/marketplace-deep-link.js'
import { syncMarketplaceManagedPresence } from '../lib/marketplace-presence.js'
import { skillListText } from '../lib/skill-title.js'
import { getLocalSkills, importSkillPackage, type SpaceHandle } from '../lib/tauri.js'
import { requestLibrarySync } from '../lib/library-sync.js'
import { openUrl } from '@tauri-apps/plugin-opener'
import { classifyMarkdownLink } from '../lib/markdown.js'
import { topicArticleOf } from '../lib/topic-article.js'
import { TopicArticleBody } from '../components/store/TopicArticle.js'
import { articleSkills, installAllPlan, topicSkillMap, type InstallAllResult } from '../lib/topic-install.js'
import { useStore, type LocalSkill } from '../store/index.js'
import './MarketplacePage.css'

// 首页 / 全部技能 / 我的 (/ 审核队列), see storeTabs.
type MarketplaceMode = StoreTab
type CatalogPreset = Partial<CatalogCriteria>

const FEATURED_HOME_SIZE = 4
const HOME_TOPIC_LIMIT = 4

async function readLocalSkills(space: SpaceHandle): Promise<LocalSkill[]> {
  try { return await getLocalSkills(space) }
  catch { return useStore.getState().skills.filter((skill) => Boolean(skill.localPath)) }
}

function catalogLocals(skills: LocalSkill[]): LocalSkill[] {
  const space = useStore.getState().activeSpace
  return !space || space.spaceId === 'official' ? skills : skills.filter(skill => Boolean(skill.catalogOrigin))
}

function mergeCatalogItems(items: ApiMarketplaceItem[], localSkills: LocalSkill[]): LocalSkill[] {
  const userId = useStore.getState().currentUser?.id
  return items.map((item) => mergeMarketplaceSkill(item, catalogLocals(localSkills).find((skill) => skill.serverId === item.id), userId))
}
type MarketplaceView = 'card' | 'list'
type MineAction =
  | { kind: 'withdraw'; item: ApiMarketplaceMineItem; submissionId: string }
  | { kind: 'unpublish'; item: ApiMarketplaceMineItem }
  | null

const REVIEW_PAGE_SIZE = 25
const REVIEW_STATUSES: MarketplaceSubmissionStatus[] = [
  'submitted', 'under_review', 'approved', 'rejected', 'withdrawn',
]

const MARKETPLACE_DIRECTORIES = [
  { value: '\u5168\u90e8', get label() { return t("All") } },
  { value: '\u534f\u4f5c\u4e0e\u529e\u516c', get label() { return t("Work") } },
  { value: '\u5f00\u53d1\u4e0e\u5de5\u7a0b', get label() { return t("Development") } },
  { value: '\u5185\u5bb9\u4e0e\u521b\u4f5c', get label() { return t("Creative") } },
  { value: '\u81ea\u52a8\u5316\u4e0e\u96c6\u6210', get label() { return t("Automation") } },
  { value: '\u641c\u7d22\u4e0e\u7814\u7a76', get label() { return t("Research") } },
  { value: '\u6570\u636e\u4e0e\u5206\u6790', get label() { return t("Data") } },
  { value: '\u5176\u4ed6', get label() { return t("Other") } },
] as const

function categoryLabel(value: string): string {
  return MARKETPLACE_DIRECTORIES.find((directory) => directory.value === value)?.label ?? value
}

const STATUS_LABELS: Record<MarketplaceSubmissionStatus, string> = {
  get submitted() { return t("Submitted") },
  get under_review() { return t("In Review") },
  get approved() { return t("Approved") },
  get rejected() { return t("Changes Requested") },
  get withdrawn() { return t("Withdrawn") },
}

const MINE_STATUS_LABELS: Record<MarketplaceSubmissionStatus, string> = {
  get submitted() { return t("Review") },
  get under_review() { return t("Review") },
  get approved() { return t("Approved") },
  get rejected() { return t("Changes Requested") },
  get withdrawn() { return t("Withdrawn") },
}

function messageOf(error: unknown): string {
  return userMessage(error)
}

function formatDate(value: string | null | undefined): string {
  if (!value) return t("Unknown date")
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? t("Unknown date") : date.toLocaleString('en-US')
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return 'Unknown'
  if (value < 1024) return t("{value} B", { value: value })
  if (value < 1024 * 1024) return t("{value} KB", { value: (value / 1024).toFixed(1) })
  return t("{value} MB", { value: (value / (1024 * 1024)).toFixed(1) })
}

function statusTone(status: MarketplaceSubmissionStatus): string {
  if (status === 'approved') return 'chip-ok'
  if (status === 'rejected') return 'chip-danger'
  if (status === 'submitted' || status === 'under_review') return 'chip-accent'
  return ''
}

function SubmissionStatus({ status }: { status: MarketplaceSubmissionStatus }) {
  useI18n()
  return <span className={`chip marketplace-status ${statusTone(status)}`}>{STATUS_LABELS[status]}</span>
}

function MarketplacePage() {
  useI18n()
  const offlineAt = useCatalogOffline()
  const spaceCaps = useSpaceCapabilities()
  const {
    currentUser: businessUser, marketplaceSkills, agentCapabilities,
    setMarketplaceSkills, openSkillSheet, setView,
    pendingMarketplaceIntent, setPendingMarketplaceIntent,
    skillTitlePreference,
  } = useStore(useShallow(state => ({ currentUser: state.currentUser, marketplaceSkills: state.marketplaceSkills, agentCapabilities: state.agentCapabilities, setMarketplaceSkills: state.setMarketplaceSkills, openSkillSheet: state.openSkillSheet, setView: state.setView, pendingMarketplaceIntent: state.pendingMarketplaceIntent, setPendingMarketplaceIntent: state.setPendingMarketplaceIntent, skillTitlePreference: state.skillTitlePreference })))
  const currentUser = spaceCaps.profile === 'official' && spaceCaps.marketplace ? businessUser : null
  const [mode, setMode] = useState<MarketplaceMode>('home')
  const [catalogView, setCatalogView] = useState<MarketplaceView>(() => {
    try { return window.localStorage.getItem('skillhub:marketplace-view') === 'list' ? 'list' : 'card' }
    catch { return 'card' }
  })
  const [searchInput, setSearchInput] = useState('')
  // 全部技能: requested criteria; unsupported options are dropped by applyCapabilities below.
  const [catalogRequest, setCatalogRequest] = useState<CatalogCriteria>(DEFAULT_CATALOG_CRITERIA)
  const [capabilities, setCapabilities] = useState<StoreCapabilities>(readCapabilities)
  const catalog = useMemo(() => applyCapabilities(catalogRequest, capabilities), [catalogRequest, capabilities])
  const catalogKey = catalogResetKey(catalog)
  const [catalogRefresh, setCatalogRefresh] = useState(0)
  const [catalogCategories, setCatalogCategories] = useState<string[]>([])
  const [knownCategories, setKnownCategories] = useState<string[]>([])
  const [selectedTopic, setSelectedTopic] = useState<ApiMarketplaceTopic | null>(null)
  const [topicSkills, setTopicSkills] = useState<LocalSkill[]>([])
  const [topicInstall, setTopicInstall] = useState<{ running: boolean; results: Record<string, InstallAllResult> }>({ running: false, results: {} })
  // 首页: every panel loads on its own and hides itself when its source is unavailable.
  const [home, setHome] = useState<ApiMarketplaceHome | null>(null)
  const [homeError, setHomeError] = useState<string | null>(null)
  const [homeFeatured, setHomeFeatured] = useState<LocalSkill[] | null>(null)
  const [homeFeaturedError, setHomeFeaturedError] = useState(false)
  const [storeStats, setStoreStats] = useState<ApiMarketplaceStats | null>(null)
  const [rankingRange, setRankingRange] = useState<RankingRange>('day')
  const [ranking, setRanking] = useState<Ranking<LocalSkill> | null>(null)
  const [rankingLoading, setRankingLoading] = useState(true)
  const [rankingFailed, setRankingFailed] = useState(false)
  const trendingAvailable = useRef(true)
  const [categoryCounts, setCategoryCounts] = useState<Record<string, number>>({})
  const homeGenerationRef = useRef(0)
  const acquisitionBusy = useRef(false)
  const [acquisitionRevision, setAcquisitionRevision] = useState(0)
  const [updateTarget, setUpdateTarget] = useState<LocalSkill | null>(null)
  const [openingSkillId, setOpeningSkillId] = useState<string | null>(null)
  const [mineItems, setMineItems] = useState<ApiMarketplaceMineItem[]>([])
  const [mineLoading, setMineLoading] = useState(false)
  const [mineError, setMineError] = useState<string | null>(null)
  const [mineAction, setMineAction] = useState<MineAction>(null)
  const [mineBusy, setMineBusy] = useState(false)
  const [reviewStatus, setReviewStatus] = useState<MarketplaceSubmissionStatus>('submitted')
  const [reviewPage, setReviewPage] = useState(1)
  const [reviewTotal, setReviewTotal] = useState(0)
  const [reviewTotalPages, setReviewTotalPages] = useState(0)
  const [reviewItems, setReviewItems] = useState<ApiMarketplaceAdminSubmission[]>([])
  const [reviewLoading, setReviewLoading] = useState(false)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [reviewBusyId, setReviewBusyId] = useState<string | null>(null)
  const [reviewDetailId, setReviewDetailId] = useState<string | null>(null)
  const [reviewDetail, setReviewDetail] = useState<ApiMarketplaceAdminSubmission | null>(null)
  const [reviewPackage, setReviewPackage] = useState<ApiMarketplacePackageInspection | null>(null)
  const [selectedReviewFilePath, setSelectedReviewFilePath] = useState<string | null>(null)
  const [reviewPackageChecked, setReviewPackageChecked] = useState(false)
  const [reviewDetailLoading, setReviewDetailLoading] = useState(false)
  const [reviewDetailError, setReviewDetailError] = useState<string | null>(null)
  const [rejecting, setRejecting] = useState<ApiMarketplaceAdminSubmission | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const mineGenerationRef = useRef(0)
  const reviewGenerationRef = useRef(0)
  const reviewDetailGenerationRef = useRef(0)
  const accountGenerationRef = useRef(0)
  const isMarketplaceAdmin = currentUser?.marketplaceRole === 'admin'
  const sessionEpoch = useStore(() => captureSessionScope().epoch)
  const privilegeScope = `${sessionEpoch}:${currentUser?.id ?? 'guest'}:${isMarketplaceAdmin ? 'admin' : 'user'}`
  const [privilegedStateScope, setPrivilegedStateScope] = useState(privilegeScope)
  const privilegedStateIsCurrent = privilegedStateScope === privilegeScope

  // Merged catalog entries also carry the previous session's local paths.
  useEffect(() => {
    setHomeFeatured(null)
    setRanking(null)
    setSelectedTopic(null)
    setTopicSkills([])
    setTopicInstall({ running: false, results: {} })
    setOpeningSkillId(null)
  }, [sessionEpoch])

  // Search filters in place after 250ms; a changed query resets the feed.
  useEffect(() => {
    const timeout = window.setTimeout(() => {
      const next = searchInput.trim()
      setCatalogRequest((current) => current.query === next ? current : { ...current, query: next })
    }, CATALOG_SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timeout)
  }, [searchInput])

  useEffect(() => {
    // Author and reviewer data must never survive an account or role change.
    // The render gate below hides the old scope synchronously; these generation
    // bumps also prevent any in-flight response from restoring stale data.
    accountGenerationRef.current += 1
    mineGenerationRef.current += 1
    reviewGenerationRef.current += 1
    reviewDetailGenerationRef.current += 1
    setMineItems([])
    setMineLoading(false)
    setMineError(null)
    setMineAction(null)
    setUpdateTarget(null)
    setMineBusy(false)
    setReviewItems([])
    setReviewLoading(false)
    setReviewError(null)
    setReviewBusyId(null)
    setReviewDetailId(null)
    setReviewDetail(null)
    setReviewPackage(null)
    setSelectedReviewFilePath(null)
    setReviewPackageChecked(false)
    setReviewDetailLoading(false)
    setReviewDetailError(null)
    setRejecting(null)
    setRejectReason('')
    setPrivilegedStateScope(privilegeScope)
    setMode((currentMode) => (
      !currentUser || (!isMarketplaceAdmin && currentMode === 'review')
        ? currentMode === 'mine' || currentMode === 'review' ? 'home' : currentMode
        : currentMode
    ))
  }, [privilegeScope])

  /**
   * One 全部技能 page, merged with the local runtime state. A 400 that names rising or
   * apiKey hides that option for this session (the criteria then change, which resets
   * the feed); an older server that silently ignores apiKey is caught by the guard.
   */
  const fetchCatalogPage = useCallback(async (page: number): Promise<FeedPage<LocalSkill>> => {
    const scope = captureSessionScope()
    const request = catalogQuery(catalog, page)
    try {
      const space = await requireSessionSpace(scope)
      const [result, localSkills] = await Promise.all([apiGetMarketplace(request, space), readLocalSkills(space)])
      await requireSessionSpace(scope)
      const guarded = guardApiKeyFilter(result.items, catalog.apiKey)
      if (guarded.ignoredByServer) setCapabilities((current) => disableFeatures(current, ['apiKey']))
      if (result.categories?.length) {
        setKnownCategories((current) => Array.from(new Set([...current, ...(result.categories ?? []).map((category) => category.trim()).filter(Boolean)])))
      }
      return {
        items: mergeCatalogItems(guarded.items, localSkills),
        total: result.total,
        hasMore: pageHasMore(page, result.total, result.items.length),
      }
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope)) throw new DOMException('Session changed', 'AbortError')
      const rejected = rejectedFeatures(error, request)
      if (rejected.length) setCapabilities((current) => disableFeatures(current, rejected))
      throw error
    }
    // The feed resets on catalogKey; the callback follows exactly the same criteria.
  }, [catalogKey, sessionEpoch])

  // 场景分类 options; the home categories and the stable directory list remain the fallback.
  useEffect(() => {
    if (mode !== 'catalog') return
    let active = true
    const scope = captureSessionScope()
    void requireSessionSpace(scope).then(space => apiGetMarketplaceCategories(space)).then(async response => {
      if (await sessionSpaceMatches(scope) && active) setCatalogCategories(response.items.map((category) => category.name).filter(Boolean))
    }, () => undefined)
    return () => { active = false }
  }, [mode, sessionEpoch])

  /**
   * 首页 data: /marketplace/home (topics, latest, popular, categories), 精选 Skills,
   * /marketplace/stats and per-category counts. Each source fails on its own; stats
   * that are unavailable hide the 商店动态 panel instead of showing empty numbers.
   */
  const loadHome = useCallback(async (silent = false): Promise<void> => {
    const scope = captureSessionScope()
    const generation = ++homeGenerationRef.current
    const space = await requireSessionSpace(scope).catch(() => null)
    if (!space || generation !== homeGenerationRef.current) return
    if (!silent) { setHomeError(null); setHomeFeaturedError(false) }
    const [homeResult, featuredResult, statsResult, localSkills] = await Promise.all([
      apiGetMarketplaceHome(8, space).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })),
      apiGetMarketplace({ featured: true, sort: 'popular', page: 1, pageSize: FEATURED_HOME_SIZE }, space)
        .then((value) => ({ ok: true as const, value }), () => ({ ok: false as const })),
      loadStoreStats(() => apiGetMarketplaceStats(space)),
      readLocalSkills(space),
    ])
    if (!await sessionSpaceMatches(scope) || generation !== homeGenerationRef.current) return
    setStoreStats(statsResult)
    if (homeResult.ok) {
      setHome(homeResult.value)
      setHomeError(null)
      setKnownCategories(homeResult.value.categories.map((category) => category.name))
    } else if (!silent) setHomeError(messageOf(homeResult.error))
    if (featuredResult.ok) { setHomeFeatured(mergeCatalogItems(featuredResult.value.items, localSkills)); setHomeFeaturedError(false) }
    else if (!silent) setHomeFeaturedError(true)
  }, [sessionEpoch])

  // 飙升榜 (今日 / 本周); falls back to the popular ranking once trending is unavailable.
  useEffect(() => {
    if (mode !== 'home') return
    let active = true
    setRankingLoading(true)
    const scope = captureSessionScope()
    void requireSessionSpace(scope).then(async space => {
      const localSkills = await readLocalSkills(space)
      await requireSessionSpace(scope)
      return loadRanking<LocalSkill>({
        trending: (range, limit) => apiGetMarketplaceTrending(range, limit, space),
        popular: (limit) => apiGetMarketplace({ sort: 'popular', page: 1, pageSize: limit }, space).then(result => result.items),
        toSkill: (item) => mergeCatalogItems([item], localSkills)[0]!,
      }, rankingRange, trendingAvailable.current)
    }).then(async value => {
      if (!await sessionSpaceMatches(scope) || !active) return
      setRanking(value)
      setRankingFailed(false)
      if (value.mode === 'popular') trendingAvailable.current = false
    }, async () => { if (await sessionSpaceMatches(scope) && active) setRankingFailed(true) })
      .finally(async () => { if (await sessionSpaceMatches(scope) && active) setRankingLoading(false) })
    return () => { active = false }
  }, [mode, rankingRange, sessionEpoch])

  // One aggregate read; old servers use a bounded, shared fallback.
  useEffect(() => {
    if (mode !== 'home' || !home?.categories.length) return
    let active = true
    const scope = captureSessionScope()
    void requireSessionSpace(scope).then(space => loadMarketplaceCategoryCounts(home.categories.map(category => category.name),
      () => apiGetMarketplaceCategoryCounts(space),
      name => apiGetMarketplace({ category: name, page: 1, pageSize: 1 }, space)))
      .then(async result => { if (await sessionSpaceMatches(scope) && active) setCategoryCounts(result) }, () => undefined)
    return () => { active = false }
  }, [home, mode, sessionEpoch])

  /** Opens 全部技能 with a preset (search, sort, category or featured-only). */
  const openCatalog = (preset: CatalogPreset): void => {
    topicGeneration.current += 1 // a late topic read never reopens the topic
    setSelectedTopic(null)
    setTopicSkills([])
    const next: CatalogCriteria = { ...DEFAULT_CATALOG_CRITERIA, ...preset, query: preset.query?.trim() ?? '' }
    setSearchInput(next.query)
    setCatalogRequest(next)
    setMode('catalog')
  }

  const updateCatalog = (patch: Partial<CatalogCriteria>): void => setCatalogRequest((current) => ({ ...current, ...patch }))
  const clearCatalogFilters = (): void => {
    setSearchInput('')
    setCatalogRequest((current) => ({ ...DEFAULT_CATALOG_CRITERIA, sort: current.sort }))
  }

  const mergeTopicItems = async (items: ApiMarketplaceItem[], scope: SessionScope): Promise<LocalSkill[]> => {
    const local = await readLocalSkills(await requireSessionSpace(scope))
    await requireSessionSpace(scope)
    return mergeCatalogItems(items, local)
  }
  // #213 topic article: the home list has no body, so the topic is read again by slug.
  // `loading` keeps the old list out of sight until the body arrives; `failed` keeps the
  // old layout with a 重试 notice (offline); a Server without bodies keeps the old layout.
  const [topicLoad, setTopicLoad] = useState<'idle' | 'loading' | 'failed'>('idle')
  const topicGeneration = useRef(0)
  const homeScrollTop = useRef(0)
  const scrollPane = (): HTMLElement | null => document.querySelector<HTMLElement>('.app-main')
  const openTopic = async (topic: ApiMarketplaceTopic, keepScroll = false): Promise<void> => {
    const scope = captureSessionScope()
    const generation = ++topicGeneration.current
    try {
      if (!keepScroll) homeScrollTop.current = scrollPane()?.scrollTop ?? 0
      const initial = await mergeTopicItems(topic.items, scope)
      if (!await sessionSpaceMatches(scope) || generation !== topicGeneration.current) return
      setSelectedTopic(topic)
      setTopicSkills(initial)
      setTopicInstall({ running: false, results: {} })
      setTopicLoad('loading')
      if (!keepScroll) scrollPane()?.scrollTo({ top: 0 })
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope) || generation !== topicGeneration.current) return
      toast(t("Could not open topic: {value}", { value: messageOf(error) }), 'error')
      return
    }
    try {
      const detail = await apiGetMarketplaceTopic(topic.slug, await requireSessionSpace(scope))
      const merged = await mergeTopicItems(detail.items, scope)
      if (!await sessionSpaceMatches(scope) || generation !== topicGeneration.current) return
      setSelectedTopic(detail)
      setTopicSkills(merged)
      setTopicLoad('idle')
    } catch {
      if (await sessionSpaceMatches(scope) && generation === topicGeneration.current) setTopicLoad('failed')
    }
  }
  /** Back to home: back to where the home page was scrolled. */
  const closeTopic = (): void => {
    topicGeneration.current += 1
    setSelectedTopic(null)
    setTopicSkills([])
    setTopicLoad('idle')
    const top = homeScrollTop.current
    window.requestAnimationFrame(() => scrollPane()?.scrollTo({ top }))
  }
  const openTopicLink = (href: string): void => {
    // Topic links have no Skill files: only web links do something, in the system browser.
    const target = classifyMarkdownLink(href, [])
    if (target.kind === 'external') void openUrl(target.url).catch((reason: unknown) => toast(messageOf(reason), 'error'))
  }

  useEffect(() => {
    if (mode !== 'home') return
    void loadHome()
    return () => { homeGenerationRef.current += 1 }
  }, [loadHome, mode])

  useEffect(() => {
    const refreshFromNavigation = (): void => {
      if (mode === 'home') void loadHome(true)
      else if (mode === 'catalog') setCatalogRefresh((value) => value + 1)
      else setMode('home')
    }
    window.addEventListener('skillhub:refresh-marketplace', refreshFromNavigation)
    return () => window.removeEventListener('skillhub:refresh-marketplace', refreshFromNavigation)
  }, [loadHome, mode])

  const changeCatalogView = (next: MarketplaceView): void => {
    setCatalogView(next)
    try { window.localStorage.setItem('skillhub:marketplace-view', next) }
    catch { /* The current view still works when local preferences are unavailable. */ }
  }

  const shareMarketplaceSkill = async (skill: LocalSkill): Promise<void> => {
    try {
      await navigator.clipboard.writeText(buildMarketplaceShareUrl(skill.serverId ?? ''))
      toast(t("Share link copied"))
    } catch (error: unknown) { toast(t("Could not share: {value}", { value: messageOf(error) }), 'error') }
  }

  /** The one join / update path for every store surface. Resolves true when the Skill was joined or updated. */
  const joinMySkills = async (skill: LocalSkill, confirmed = false): Promise<boolean> => {
    const scope = captureSessionScope()
    if (catalogOfflineAt()) { toast(CATALOG_INSTALL_OFFLINE, 'error'); return false }
    if (acquisitionBusy.current) return false
    acquisitionBusy.current = true
    const activeIntent = { listingId: skill.serverId ?? skill.id, action: 'install' as const }
    useStore.getState().setActiveMarketplaceIntent(activeIntent)
    setOpeningSkillId(skill.id)
    let receipt = skill.marketplaceInstallIntentId
    try {
      const acquisitionSpace = await requireSessionSpace(scope)
      if (!sessionScopeMatches(scope)) return false
      if (marketplaceAction(skill).update && !confirmed) { setUpdateTarget(skill); return false }
      if (!skill.serverId) throw new Error(t("Missing marketplace Skill ID"))
      const detail = await apiGetMarketplaceSkill(skill.serverId, acquisitionSpace)
      await requireSessionSpace(scope)
      if (!confirmed && !receipt) receipt = await apiCreateMarketplaceInstallIntent(skill.serverId, skill.marketplaceInstallIntentKey ?? `app:${crypto.randomUUID()}`, skill.marketplaceInstallIntentKey ? 'web' : 'app', 'join', acquisitionSpace).then(value => value?.id).catch(() => undefined)
      await requireSessionSpace(scope)
      const local = await acquireMarketplaceSkill(mergeMarketplaceSkill(detail, undefined), {
        spaceId: acquisitionSpace.spaceId,
        currentUserId: scope.accountId ?? undefined,
        localSkills: () => getLocalSkills(acquisitionSpace),
        download: async (id) => apiDownloadMarketplacePackage(id, await requireSessionSpace(scope)),
        importPackage: async (data) => importSkillPackage(data, await requireSessionSpace(scope)),
        isCurrent: () => sessionScopeMatches(scope),
      }, confirmed)
      await requireSessionSpace(scope)
      if (!sessionScopeMatches(scope)) return false
      const state = useStore.getState()
      state.setSkills([...state.skills.filter(item => item.id !== local.id), local])
      if (state.currentUser) void syncMarketplaceManagedPresence(scope).catch(() => undefined)
      // 全部技能 rows pick up the new local state through withLiveRuntime; the home panels reload quietly.
      if (mode === 'home') void loadHome(true).catch(() => undefined)
      if (receipt) void apiFinishMarketplaceInstallIntent(receipt, 'completed', skill.serverId, scope.space ?? undefined).catch(() => undefined)
      // "加入即同步": the new or updated Skill joins the account right away.
      requestLibrarySync()
      setUpdateTarget(null)
      toast(confirmed ? t("Skill updated") : t("Added to My Skills"))
      if (!confirmed) offerKeyInstallGuide(local)
      return true
    } catch (error: unknown) { if (await sessionSpaceMatches(scope)) { if (receipt) void apiFinishMarketplaceInstallIntent(receipt, 'failed', skill.serverId, scope.space ?? undefined).catch(() => undefined); toast(t("Could not add Skill: {value}", { value: messageOf(error) }), 'error') } return false }
    finally {
      if (useStore.getState().activeMarketplaceIntent === activeIntent) useStore.getState().setActiveMarketplaceIntent(null)
      acquisitionBusy.current = false; setOpeningSkillId(null); setAcquisitionRevision(value => value + 1)
    }
  }

  /**
   * 全部安装 (#213 §4.4): the topic's Skills one after another through joinMySkills, with a
   * result per Skill. Joined ones are skipped, updates wait for their own confirmation, and
   * an account switch stops every later write.
   */
  const installTopicSkills = async (skills: LocalSkill[]): Promise<void> => {
    if (topicInstall.running) return
    const scope = captureSessionScope()
    try { await requireSessionSpace(scope) } catch { return }
    const results: Record<string, InstallAllResult> = {}
    const publish = (running: boolean): void => setTopicInstall({ running, results: { ...results } })
    for (const skill of skills) {
      const plan = installAllPlan(withLiveRuntime(skill))
      if (plan !== 'install') { results[skill.id] = plan; continue }
      if (!sessionScopeMatches(scope)) { results[skill.id] = 'stopped'; continue }
      results[skill.id] = 'running'; publish(true)
      results[skill.id] = await joinMySkills(withLiveRuntime(skill)) ? 'done' : 'failed'
      if (!await sessionSpaceMatches(scope)) return
    }
    publish(false)
  }

  const liveLocalSkills = useStore(state => state.skills)
  const withLiveRuntime = (catalog: LocalSkill): LocalSkill => {
    const local = catalogLocals(liveLocalSkills).find(item => item.serverId === catalog.serverId && item.localPath)
    return local ? { ...catalog, localPath: local.localPath, marketplaceLocalId: local.id, marketplaceLocalVersion: local.acquisitionVersion ?? local.version, agents: local.agents, installed: local.installed } : catalog
  }
  const loadMine = useCallback(async (): Promise<void> => {
    if (!currentUser) return
    const scope = captureSessionScope()
    const generation = ++mineGenerationRef.current
    setMineLoading(true)
    setMineError(null)
    try {
      const space = await requireSessionSpace(scope)
      const response = await apiGetMarketplaceMine(space)
      if (await sessionSpaceMatches(scope) && generation === mineGenerationRef.current) setMineItems(response.items)
    } catch (error: unknown) {
      if (await sessionSpaceMatches(scope) && generation === mineGenerationRef.current) setMineError(messageOf(error))
    } finally {
      if (await sessionSpaceMatches(scope) && generation === mineGenerationRef.current) setMineLoading(false)
    }
  }, [currentUser, sessionEpoch])

  useEffect(() => {
    if (mode !== 'mine') return
    void loadMine()
    return () => { mineGenerationRef.current += 1 }
  }, [loadMine, mode])

  const loadReviewQueue = useCallback(async (): Promise<void> => {
    if (!isMarketplaceAdmin) return
    const scope = captureSessionScope()
    const generation = ++reviewGenerationRef.current
    setReviewLoading(true)
    setReviewError(null)
    try {
      const space = await requireSessionSpace(scope)
      const response = await apiGetMarketplaceAdminSubmissions(
        reviewStatus,
        reviewPage,
        REVIEW_PAGE_SIZE, space,
      )
      if (await sessionSpaceMatches(scope) && generation === reviewGenerationRef.current) {
        const lastPage = Math.max(1, response.totalPages)
        if (reviewPage > lastPage) {
          setReviewPage(lastPage)
          return
        }
        setReviewItems(response.items)
        setReviewTotal(response.total)
        setReviewTotalPages(response.totalPages)
      }
    } catch (error: unknown) {
      if (await sessionSpaceMatches(scope) && generation === reviewGenerationRef.current) setReviewError(messageOf(error))
    } finally {
      if (await sessionSpaceMatches(scope) && generation === reviewGenerationRef.current) setReviewLoading(false)
    }
  }, [isMarketplaceAdmin, reviewPage, reviewStatus, sessionEpoch])

  useEffect(() => {
    if (mode !== 'review') return
    void loadReviewQueue()
    return () => { reviewGenerationRef.current += 1 }
  }, [loadReviewQueue, mode])

  const openReviewDetail = async (submissionId: string): Promise<void> => {
    const scope = captureSessionScope()
    const generation = ++reviewDetailGenerationRef.current
    setReviewDetailId(submissionId)
    setReviewDetail(null)
    setReviewPackage(null)
    setSelectedReviewFilePath(null)
    setReviewPackageChecked(false)
    setReviewDetailError(null)
    setReviewDetailLoading(true)
    try {
      const space = await requireSessionSpace(scope)
      const [detail, packageInspection] = await Promise.all([
        apiGetMarketplaceAdminSubmission(submissionId, space),
        apiGetMarketplacePackageInspection(submissionId, space),
      ])
      if (
        packageInspection.submissionId !== detail.id
        || packageInspection.versionId !== detail.version.id
        || (detail.version.packageSha256
          && detail.version.packageSha256 !== packageInspection.packageSha256)
        || (detail.version.packageSize !== null
          && detail.version.packageSize !== undefined
          && detail.version.packageSize !== packageInspection.packageSize)
      ) {
        throw new Error(t("The pinned package does not match the review submission"))
      }
      if (await sessionSpaceMatches(scope) && generation === reviewDetailGenerationRef.current) {
        setReviewDetail(detail)
        setReviewPackage(packageInspection)
        setSelectedReviewFilePath(
          packageInspection.files.find((file) => file.path === 'SKILL.md')?.path
          ?? packageInspection.files.find((file) => file.kind === 'text')?.path
          ?? packageInspection.files[0]?.path
          ?? null,
        )
      }
    } catch (error: unknown) {
      if (await sessionSpaceMatches(scope) && generation === reviewDetailGenerationRef.current) setReviewDetailError(messageOf(error))
    } finally {
      if (await sessionSpaceMatches(scope) && generation === reviewDetailGenerationRef.current) setReviewDetailLoading(false)
    }
  }

  const closeReviewDetail = (): void => {
    reviewDetailGenerationRef.current += 1
    setReviewDetailId(null)
    setReviewDetail(null)
    setReviewPackage(null)
    setSelectedReviewFilePath(null)
    setReviewPackageChecked(false)
    setReviewDetailError(null)
    setReviewDetailLoading(false)
  }

  const openMarketplaceSkill = async (skill: LocalSkill, action?: 'install' | 'discuss' | `install:${string}`): Promise<void> => {
    if (!skill.serverId || openingSkillId) return
    const scope = captureSessionScope()
    setOpeningSkillId(skill.id)
    try {
      const space = await requireSessionSpace(scope)
      const [detailResult, localResult] = await Promise.allSettled([
        apiGetMarketplaceSkill(skill.serverId, space),
        getLocalSkills(space),
      ])
      await requireSessionSpace(scope)
      if (detailResult.status === 'rejected') throw detailResult.reason
      const detail = detailResult.value
      const localSkills = localResult.status === 'fulfilled'
        ? localResult.value
        : useStore.getState().skills.filter((candidate) => Boolean(candidate.localPath))
      const merged = mergeMarketplaceSkill(
        detail,
        catalogLocals(localSkills).find((candidate) => candidate.serverId === detail.id),
        useStore.getState().currentUser?.id,
      )
      const current = useStore.getState().marketplaceSkills
      setMarketplaceSkills(current.some((candidate) => candidate.serverId === detail.id)
        ? current.map((candidate) => candidate.serverId === detail.id ? merged : candidate)
        : [...current, merged])
      openSkillSheet(merged.id, 'profile', action)
    } catch (error: unknown) {
      if (await sessionSpaceMatches(scope)) toast(t("Could not open Skill: {value}", { value: messageOf(error) }), 'error')
    } finally {
      if (await sessionSpaceMatches(scope)) setOpeningSkillId(null)
    }
  }

  useEffect(() => {
    if (!pendingMarketplaceIntent) return
    if (acquisitionBusy.current) return
    if (mode !== 'catalog') { setMode('catalog'); return }
    const intent = pendingMarketplaceIntent
    const scope = captureSessionScope()
    let active = true
    let handled = true
    const isCurrent = (): boolean => active && sessionScopeMatches(scope)
      && useStore.getState().pendingMarketplaceIntent === intent
    void requireSessionSpace(scope).then(space => Promise.all([apiGetMarketplaceSkill(intent.listingId, space), getLocalSkills(space)]))
      .then(async ([detail, localSkills]) => {
        if (!await sessionSpaceMatches(scope) || !isCurrent()) return
        const merged = {
          ...mergeMarketplaceSkill(
            detail,
            catalogLocals(localSkills).find((candidate) => candidate.serverId === detail.id),
            useStore.getState().currentUser?.id,
          ),
          marketplaceInstallIntentId: intent.intentId,
          marketplaceInstallIntentKey: intent.intentKey,
        }
        const current = useStore.getState().marketplaceSkills
        setMarketplaceSkills(current.some((candidate) => candidate.serverId === detail.id)
          ? current.map((candidate) => candidate.serverId === detail.id ? merged : candidate)
          : [...current, merged])
        if (intent.action === 'install') {
          if (acquisitionBusy.current) { handled = false; return }
          // Claim this exact intent only once it can start. A later click stays
          // pending while the download runs and is retried on lock release.
          const joining = joinMySkills(merged)
          setPendingMarketplaceIntent(null)
          await joining
        }
        else openSkillSheet(merged.id, 'profile', intent.action)
      })
      .catch(async (error: unknown) => {
        if (await sessionSpaceMatches(scope) && isCurrent()) toast(t("Could not open Skill: {value}", { value: messageOf(error) }), 'error')
      })
      .finally(() => { if (handled && isCurrent()) setPendingMarketplaceIntent(null) })
    return () => { active = false }
  }, [mode, openSkillSheet, pendingMarketplaceIntent, setMarketplaceSkills, setPendingMarketplaceIntent, acquisitionRevision])

  const executeMineAction = async (): Promise<void> => {
    if (!mineAction) return
    const scope = captureSessionScope()
    const accountGeneration = accountGenerationRef.current
    const action = mineAction
    setMineBusy(true)
    try {
      const space = await requireSessionSpace(scope)
      if (action.kind === 'withdraw') {
        await apiWithdrawMarketplaceSubmission(action.submissionId, space)
        if (!await sessionSpaceMatches(scope) || accountGeneration !== accountGenerationRef.current) return
        toast(t("Review submission withdrawn. The published version remains available."))
      } else {
        await apiUnpublishMarketplaceSkill(action.item.skillId, space)
        if (!await sessionSpaceMatches(scope) || accountGeneration !== accountGenerationRef.current) return
        toast(t("Skill unpublished. Local and library content remains available."))
      }
      setMineAction(null)
      await loadMine()
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope) || accountGeneration !== accountGenerationRef.current) return
      toast(t("Action failed: {value}", { value: messageOf(error) }), 'error')
    } finally {
      if (await sessionSpaceMatches(scope) && accountGeneration === accountGenerationRef.current) setMineBusy(false)
    }
  }

  const reviewAction = async (
    item: ApiMarketplaceAdminSubmission,
    action: 'start' | 'approve',
  ): Promise<void> => {
    if (action === 'approve' && (
      !reviewPackage
      || !reviewPackageChecked
      || reviewPackage.submissionId !== item.id
      || reviewPackage.versionId !== item.version.id
    )) {
      toast(t("Load and confirm the package with the current hash first"), 'error')
      return
    }
    const scope = captureSessionScope()
    const accountGeneration = accountGenerationRef.current
    setReviewBusyId(item.id)
    try {
      const space = await requireSessionSpace(scope)
      if (action === 'start') await apiStartMarketplaceReview(item.id, space)
      else await apiApproveMarketplaceSubmission(item.id, {}, space)
      if (!await sessionSpaceMatches(scope) || accountGeneration !== accountGenerationRef.current) return
      toast(action === 'start' ? t("Review started") : t("Approved and marketplace version updated"))
      closeReviewDetail()
      await loadReviewQueue()
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope) || accountGeneration !== accountGenerationRef.current) return
      toast(t("Review failed: {value}", { value: messageOf(error) }), 'error')
    } finally {
      if (await sessionSpaceMatches(scope) && accountGeneration === accountGenerationRef.current) setReviewBusyId(null)
    }
  }

  const rejectSubmission = async (): Promise<void> => {
    if (!rejecting || !rejectReason.trim()) return
    const scope = captureSessionScope()
    const accountGeneration = accountGenerationRef.current
    const submission = rejecting
    const reason = rejectReason.trim()
    setReviewBusyId(submission.id)
    try {
      const space = await requireSessionSpace(scope)
      await apiRejectMarketplaceSubmission(submission.id, { reason }, space)
      if (!await sessionSpaceMatches(scope) || accountGeneration !== accountGenerationRef.current) return
      toast(t("Returned to the author for changes"))
      setRejecting(null)
      setRejectReason('')
      await loadReviewQueue()
    } catch (error: unknown) {
      if (!await sessionSpaceMatches(scope) || accountGeneration !== accountGenerationRef.current) return
      toast(t("Could not return submission: {value}", { value: messageOf(error) }), 'error')
    } finally {
      if (await sessionSpaceMatches(scope) && accountGeneration === accountGenerationRef.current) setReviewBusyId(null)
    }
  }

  // 场景分类: the server's enabled categories; until they load, the stable directory list plus
  // any category seen on home or in results. The selected value always stays selectable.
  const categoryOptions = useMemo(() => {
    const fallback = [
      ...MARKETPLACE_DIRECTORIES.filter((directory) => directory.value !== '\u5168\u90e8').map((directory) => directory.value),
      ...knownCategories,
    ]
    const names = catalogCategories.length > 0 ? catalogCategories : fallback
    return Array.from(new Set([...names, ...(catalog.category ? [catalog.category] : [])]))
  }, [catalogCategories, knownCategories, catalog.category, currentLanguage()])
  // Agents come from AGENT_DEFINITIONS for this platform (agentCapabilities); never a guessed list.
  const marketplaceAgentKeys = useMemo(
    () => Array.from(new Set(agentCapabilities.map((agent) => agent.key))),
    [agentCapabilities, currentLanguage()],
  )
  const catalogFilters = useMemo<StoreFilterDef[]>(() => {
    const agentKeys = [...marketplaceAgentKeys, ...(catalog.agent && !marketplaceAgentKeys.includes(catalog.agent) ? [catalog.agent] : [])]
    const filters: StoreFilterDef[] = [
      { id: 'category', label: t("Category"), value: catalog.category, options: [{ value: '', label: t("All Categories") }, ...categoryOptions.map((name) => ({ value: name, label: categoryLabel(name) }))] },
      { id: 'agent', label: t("Agent"), value: catalog.agent, options: [{ value: '', label: t("All Agents") }, ...agentKeys.map((key) => ({ value: key, label: agentDisplayName(key) }))] },
    ]
    if (capabilities.apiKey) filters.push({ id: 'apiKey', label: t("API Key"), value: catalog.apiKey, options: API_KEY_OPTIONS })
    return filters
  }, [capabilities.apiKey, catalog.agent, catalog.apiKey, catalog.category, categoryOptions, marketplaceAgentKeys, currentLanguage()])
  const onCatalogFilterChange = (id: string, value: string): void => {
    if (id === 'category') updateCatalog({ category: value })
    else if (id === 'agent') updateCatalog({ agent: value })
    else if (id === 'apiKey') updateCatalog({ apiKey: value === 'none' || value === 'required' ? value : '' })
  }
  const activeCatalogChips = [
    catalog.featured && { key: 'featured', text: t("Featured only"), clear: () => updateCatalog({ featured: false }) },
    catalog.query && { key: 'query', text: t("Search: {query}", { query: catalog.query }), clear: () => { setSearchInput(''); updateCatalog({ query: '' }) } },
    catalog.category && { key: 'category', text: categoryLabel(catalog.category), clear: () => updateCatalog({ category: '' }) },
    catalog.agent && { key: 'agent', text: agentDisplayName(catalog.agent), clear: () => updateCatalog({ agent: '' }) },
    catalog.apiKey && { key: 'apiKey', text: API_KEY_OPTIONS.find((option) => option.value === catalog.apiKey)?.label ?? t("API Key"), clear: () => updateCatalog({ apiKey: '' }) },
  ].filter((chip): chip is { key: string; text: string; clear: () => void } => Boolean(chip))
  const selectedReviewFile = reviewPackage?.files.find(
    (file) => file.path === selectedReviewFilePath,
  ) ?? null
  const visibleReviewCompatibleAgents = reviewDetail?.snapshot.compatibleAgents
    .filter((agent) => marketplaceAgentKeys.includes(agent)) ?? []

  const homeTopics = home?.topics.slice(0, HOME_TOPIC_LIMIT) ?? []
  const homeCategories = home?.categories ?? []
  // Without curated topics the Store's real categories (with their Skill counts) fill the topic grid.
  const categoryCards = homeTopics.length === 0 ? homeCategories.filter((category) => categoryCounts[category.name] !== undefined).slice(0, HOME_TOPIC_LIMIT) : []
  const openStoreSkill = (skill: LocalSkill): void => { void openMarketplaceSkill(skill) }
  const installStoreSkill = (skill: LocalSkill): void => { void joinMySkills(skill) }
  const storeItemProps = (skill: LocalSkill) => {
    const live = withLiveRuntime(skill)
    return { skill: live, busy: openingSkillId === skill.id, onOpen: () => openStoreSkill(live), onInstall: () => installStoreSkill(live) }
  }
  // Topic page: back → large topic card → the article (body + embedded store cards) when the Server
  // sends one; otherwise the Bundle header with Install All and the Skill rows. A 重试 notice when the body could not be read.
  const topicPage = (topic: ApiMarketplaceTopic) => {
    const article = topicArticleOf(topic)
    const skills = topicSkills.map(withLiveRuntime)
    const installable = skills.filter((skill) => installAllPlan(skill) === 'install').length
    const legacy = <>
      {topic.introContent && <p className="sb-topic-intro">{topic.introContent}</p>}
      <div className="sb-bundle-head">
        <b>{t("Bundle")}</b>
        <button type="button" className="btn btn-obsidian btn-sm" title={offlineAt ? CATALOG_INSTALL_OFFLINE : undefined} disabled={Boolean(offlineAt) || topicInstall.running || installable === 0} onClick={() => void installTopicSkills(skills)}>
          <Icon name="download" size={12} strokeWidth={1.75} />{topicInstall.running ? t("Installing…") : installable === 0 && skills.length > 0 ? t("All added") : t("Install All")}
        </button>
      </div>
      {skills.length > 0 ? <MotionList className="list-stack">{skills.map((skill) => <StoreRow key={skill.id} {...storeItemProps(skill)} />)}</MotionList> : <EmptyState copy={EMPTY_COPY.storeTopicNone} icon="box" compact className="marketplace-empty"><button type="button" className="btn btn-ghost btn-sm" onClick={closeTopic}>{t("Back to Discover")}</button></EmptyState>}
    </>
    return <section className="sb-page sb-topic-page" aria-label={t("{title} topic", { title: topic.title })} data-topic-layout={article ? 'article' : topicLoad === 'loading' ? 'loading' : 'legacy'}>
      <div><button type="button" className="btn btn-white btn-sm" onClick={closeTopic}><Icon name="arrow-left" size={12} strokeWidth={1.75} />{t("Discover")}</button></div>
      <TopicCard large title={topic.title} body={topic.description} count={topicSkills.length} cover="dark-cover" />
      {article
        ? <TopicArticleBody article={article} skills={topicSkillMap(skills)} busyId={openingSkillId}
          onOpen={(skill) => void openMarketplaceSkill(skill)} onInstall={(skill) => void joinMySkills(skill)} onLink={openTopicLink}
          installAll={topicInstall} onInstallAll={() => void installTopicSkills(articleSkills(article, topicSkillMap(skills)))} />
        : topicLoad === 'loading'
          ? <SkeletonBlock layout="text" className="tsh-article-loading" label={LOADING_COPY.topicArticle} />
          : <>
            {topicLoad === 'failed' && <p className="tsh-article-error" role="alert">{loadFailedMessage(t("Topic content"))}{t(". Showing the Skill list instead.")}<button type="button" className="tsh-btn tsh-btn-sm" onClick={() => void openTopic(topic, true)}>{RETRY_LABEL}</button></p>}
            {legacy}
          </>}
    </section>
  }

  const switchTab = (next: MarketplaceMode): void => {
    topicGeneration.current += 1
    setSelectedTopic(null)
    setTopicSkills([])
    // The All Skills tab itself never carries the Featured preset; other filters are kept.
    if (next === 'catalog') updateCatalog({ featured: false })
    setMode(next)
  }

  const tiles = heroTiles(storeStats, marketplaceAgentKeys.length)
  const risingTitle = ranking?.mode === 'popular' ? t("Popular") : t("Rising")
  const openRising = (): void => openCatalog({ sort: rankingPresetSort(ranking?.mode, capabilities) })
  // Discover: Hero (Verified Agent Skills + stat tiles) → topics → Featured grid + Rising.
  const storeHome = <div className="sb-page" aria-label={t("Skill Store Discover")}>
    <section className={tiles.length > 0 ? 'store-hero' : 'store-hero is-single'} data-store-section="hero" aria-label={t("Verified Agent Skills")}>
      <div>
        <h2>{t("Verified Agent Skills.")}</h2>
        <div className="store-hero-actions">
          <button type="button" className="btn btn-obsidian btn-sm" onClick={() => openCatalog({})}>{t("Browse All")}</button>
          <button type="button" className="btn btn-white btn-sm" onClick={openRising}>{t("Rising")}</button>
        </div>
      </div>
      {tiles.length > 0 && <div className="stat-grid" data-store-section="stats" aria-label={t("Store metrics")}>
        {tiles.map((tile) => <BoardStatTile key={tile.label} tile={tile} />)}
      </div>}
    </section>

    {homeError && <p className="sb-error" role="alert">{loadFailedMessage(t("Store Discover"), homeError)}<button type="button" className="btn btn-white btn-sm" onClick={() => void loadHome()}>{RETRY_LABEL}</button></p>}

    {(homeTopics.length > 0 || categoryCards.length > 0) && <section data-store-section="topics" aria-label={t("Curated topics")}>
      <MotionList className="topic-grid">
        {homeTopics.map((topic, index) => <TopicCard key={topic.id || topic.slug} title={topic.title} body={topic.description} count={topic.items.length} cover={topicCover(index)} onOpen={() => void openTopic(topic)} />)}
        {categoryCards.map((category, index) => <TopicCard key={category.id || category.name} title={categoryLabel(category.name)} body={t("Browse {value} Skills in the Store.", { value: categoryLabel(category.name) })} count={categoryCounts[category.name] ?? 0} cover={topicCover(index)} onOpen={() => openCatalog({ category: category.name })} />)}
      </MotionList>
    </section>}

    <section className={rankingFailed ? 'sb-page' : 'store-split'} data-store-section="featured">
      <div>
        <SectionTitle action={<button type="button" className="btn btn-ghost btn-sm sb-ghost" onClick={() => openCatalog({ featured: true, sort: 'popular' })}>{t("All")}<Icon name="arrow-right" size={12} strokeWidth={1.75} /></button>}>{t("Featured")}</SectionTitle>
        {homeFeaturedError
          ? <p className="sb-error" role="alert">{loadFailedMessage(t("Featured Skills"))}<button type="button" className="btn btn-white btn-sm" onClick={() => void loadHome()}>{RETRY_LABEL}</button></p>
          : <MotionList className="store-grid-2" aria-busy={homeFeatured === null}>{homeFeatured === null
            ? Array.from({ length: FEATURED_HOME_SIZE }, (_, index) => <StoreSkeleton key={index} variant="card" />)
            : homeFeatured.slice(0, FEATURED_HOME_SIZE).map((skill) => <StoreCard key={skill.id} {...storeItemProps(skill)} />)}</MotionList>}
        {homeFeatured !== null && homeFeatured.length === 0 && !homeFeaturedError && <p className="sb-muted">{t("No featured skills yet. Browse All Skills to explore.")}</p>}
      </div>
      {!rankingFailed && <div data-store-section="ranking">
        <RisingPanel title={risingTitle} items={ranking?.items.slice(0, 5).map((item) => ({ ...item, skill: withLiveRuntime(item.skill) })) ?? []} loading={rankingLoading}
          showRange={ranking?.mode === 'trending'} range={rankingRange} onRangeChange={setRankingRange} onOpen={openStoreSkill} onMore={openRising} />
      </div>}
    </section>
  </div>

  return <div className="v2-page">
    <MotionPresence>{updateTarget && <ConfirmModal title={t("Update \"{displayName}\"?", { displayName: updateTarget.displayName })} description={t("Update from {marketplaceLocalVersion} to {version}. Your current files are backed up to Trash and agent installations remain intact.", { marketplaceLocalVersion: updateTarget.marketplaceLocalVersion ?? "?", version: updateTarget.version })} confirmLabel={t("Backup & Update")} busy={Boolean(openingSkillId)} onCancel={() => setUpdateTarget(null)} onConfirm={() => void joinMySkills(updateTarget, true)} />}</MotionPresence>
    <PageHeading
      title={t("Store")}
      className="marketplace-title-row"
      actions={<>
        <BlankDragSpacer />
        <div className="head-actions">
          <SegmentedControl
            size="sm"
            aria-label={t("Store view")}
            value={mode}
            onChange={(next) => switchTab(next as MarketplaceMode)}
            options={storeTabs({ signedIn: Boolean(currentUser), admin: isMarketplaceAdmin }).map((tab) => ({
              value: tab.id,
              label: tab.label,
              icon: tab.icon,
            }))}
          />
        </div>
      </>}
    />

    <MotionPanel className="list-scroll marketplace-page" index={storeTabs({ signedIn: Boolean(currentUser), admin: isMarketplaceAdmin }).findIndex(tab => tab.id === mode)}>
      {offlineAt && <div className="banner" role="status" style={{ margin: '0 18px 10px' }}>{catalogOfflineMessage(offlineAt)} · {CATALOG_INSTALL_OFFLINE}</div>}
      {mode === 'home' && (selectedTopic ? topicPage(selectedTopic) : storeHome)}

      {mode === 'catalog' && <div className="sb-page sb-catalog" aria-label={t("Skill Store Catalog")}>
        <div className="sb-tools">
          <CatalogSearch value={searchInput} onChange={setSearchInput} />
          <label className="sb-select sb-sort">
            <span className="sb-sr">{t("Sort")}</span>
            <select aria-label={t("Sort Skill Store")} value={catalog.sort} onChange={(event) => updateCatalog({ sort: CATALOG_SORTS.find((sort) => sort.id === event.target.value)?.id ?? DEFAULT_CATALOG_SORT })}>
              {visibleSorts(capabilities).map((sort) => <option key={sort.id} value={sort.id}>{sort.label}</option>)}
            </select>
            <Icon name="chev" size={14} strokeWidth={1.75} />
          </label>
          <CatalogFilterButton filters={catalogFilters} onChange={onCatalogFilterChange} activeCount={catalogFilters.filter((filter) => filter.value).length} />
          <SegmentedControl size="sm" mode="radiogroup" aria-label={t("Skill display")} value={catalogView} onChange={changeCatalogView}
            options={[
              { value: 'card', label: <span className="sb-sr">{t("Card view")}</span>, icon: 'layout-grid' },
              { value: 'list', label: <span className="sb-sr">{t("List view")}</span>, icon: 'list' },
            ]} />
        </div>
        {activeCatalogChips.length > 0 && <div className="sb-filters">
          {activeCatalogChips.map((chip) => <button key={chip.key} type="button" className="chip chip-iris sb-chip-clear" aria-label={t("Clear filter: {text}", { text: chip.text })} onClick={chip.clear}>{chip.text}<Icon name="x" size={10} strokeWidth={1.75} /></button>)}
        </div>}
        <StoreFeed<LocalSkill> key={`${catalogKey}:${catalogRefresh}:${sessionEpoch}`} resetKey={`${catalogKey}:${catalogRefresh}:${sessionEpoch}`} fetchPage={fetchCatalogPage} keyOf={(skill) => skill.id} view={catalogView}
          renderItem={(skill, view) => view === 'card' ? <CatalogCard {...storeItemProps(skill)} /> : <StoreRow {...storeItemProps(skill)} />}
          onClearFilters={activeCatalogChips.length > 0 ? clearCatalogFilters : undefined} />
      </div>}

      {mode === 'mine' && privilegedStateIsCurrent && currentUser && <section className="sb-page marketplace-account-panel" aria-label={t("My Store Submissions")}>
        <div className="sb-head-line"><h2>{t("Submissions")}</h2><button type="button" className="btn btn-white btn-sm" disabled={mineLoading} onClick={() => void loadMine()}><Icon name="refresh" size={12} />{t("Refresh")}</button></div>
        {mineError && <LoadError message={loadFailedMessage(t("Submissions"), mineError)} retrying={mineLoading} onRetry={() => void loadMine()} />}
        {mineLoading && mineItems.length === 0 ? <SkeletonBlock layout="rows" count={3} label={LOADING_COPY.storeMine} /> : mineItems.length === 0 ? <EmptyState copy={EMPTY_COPY.storeMineNone} icon="send" className="marketplace-empty"><button type="button" className="btn btn-obsidian btn-sm" onClick={() => setView('skills')}>{t("Go to My Skills")}</button></EmptyState> : <MotionList className="list-stack">{mineItems.map((item) => {
          const submission = item.latestSubmission
          const canWithdraw = submission?.status === 'submitted' || submission?.status === 'under_review'
          const unpublished = !item.listing && submission?.status === 'approved'
          const title = skillListText(item.skill, skillTitlePreference)
          const when = formatAgo(submission?.submittedAt ?? item.listing?.publishedAt)
          const meta = [item.listing && t("{value} downloads", { value: item.listing.downloadCount.toLocaleString('en-US') }), when].filter(Boolean).join(' · ')
          return <article className="sb-row is-static" key={item.skillId}>
            <div className="sb-row-main">
              <div className="sb-row-top">
                <b className={`sb-name${skillTitlePreference === 'skill-name' ? ' mono' : ''}`} title={title.primary}>{title.primary}</b>
                {item.listing ? <span className="chip chip-ok mono">{t("Published")} {item.listing.version}</span> : <span className="chip">{unpublished ? t("Unpublished") : t("Draft")}</span>}
                {submission && submission.status !== 'approved' && <span className={`chip mono marketplace-status ${statusTone(submission.status)}`}>{MINE_STATUS_LABELS[submission.status]} {submission.version.version}</span>}
              </div>
              {meta && <div className="sb-row-sub tabular">{meta}</div>}
              {submission?.reviewNote && <p className={submission.status === 'rejected' ? 'sb-row-note is-rejected' : 'sb-row-note'}>{submission.reviewNote}</p>}
            </div>
            <div className="sb-row-actions">{canWithdraw && submission && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMineAction({ kind: 'withdraw', item, submissionId: submission.id })}>{t("Withdraw")}</button>}{item.listing && <button type="button" className="btn btn-danger-soft btn-sm" onClick={() => setMineAction({ kind: 'unpublish', item })}>{t("Unpublish")}</button>}</div>
          </article>
        })}</MotionList>}
      </section>}

      {mode === 'review' && privilegedStateIsCurrent && isMarketplaceAdmin && <section className="sb-page marketplace-account-panel" aria-label={t("Store Review Queue")}>
        <div className="sb-head-line"><h2>{t("Review Queue ·")} <span className="tabular">{reviewTotal}</span></h2><button type="button" className="btn btn-white btn-sm" disabled={reviewLoading} onClick={() => void loadReviewQueue()}><Icon name="refresh" size={12} />{t("Refresh")}</button></div>
        <div className="sb-statuses" role="tablist" aria-label={t("Review status")}>{REVIEW_STATUSES.map((status) => <button type="button" role="tab" aria-selected={reviewStatus === status} key={status} className="chip chip-button sb-status-btn" onClick={() => { setReviewPage(1); setReviewStatus(status) }}>{STATUS_LABELS[status]}</button>)}</div>
        {reviewError && <LoadError message={loadFailedMessage(t("Review Queue"), reviewError)} retrying={reviewLoading} onRetry={() => void loadReviewQueue()} />}
        {reviewLoading && reviewItems.length === 0 ? <SkeletonBlock layout="rows" count={3} label={LOADING_COPY.storeReview} /> : reviewItems.length === 0 ? <EmptyState copy={EMPTY_COPY.storeReviewNone} icon="check" compact className="marketplace-empty" /> : <MotionList className="list-stack">{reviewItems.map((item) => {
          const title = skillListText(item.skill, skillTitlePreference)
          const loadingThis = reviewDetailLoading && reviewDetailId === item.id
          const hash = shortHash(item.version.packageSha256)
          return <article className="sb-row is-static" key={item.id}>
            <div className="sb-row-main">
              <div className="sb-row-top"><SubmissionStatus status={item.status} /><b className={`sb-name${skillTitlePreference === 'skill-name' ? ' mono' : ''}`} title={title.primary}>{title.primary}</b><span className="chip mono">{item.version.version}</span></div>
              <div className="sb-row-sub">{[t("Author {displayName}", { displayName: item.author.displayName }), hash && t("SHA-256 {hash}", { hash: hash }), formatAgo(item.submittedAt)].filter(Boolean).join(' · ')}</div>
              {item.reviewNote && <p className="sb-row-note">{item.reviewNote}</p>}
            </div>
            <div className="sb-row-actions"><button type="button" className="btn btn-obsidian btn-sm" disabled={loadingThis} onClick={() => void openReviewDetail(item.id)}><Icon name="shield-check" size={12} strokeWidth={1.75} />{loadingThis ? t("Loading…") : t("Audit Package")}</button></div>
          </article>
        })}</MotionList>}
        {reviewTotalPages > 1 && <nav className="marketplace-pagination" aria-label={t("Review pagination")}><button type="button" className="btn btn-white btn-sm" disabled={reviewPage <= 1 || reviewLoading} onClick={() => setReviewPage((value) => Math.max(1, value - 1))}><Icon name="left" size={12} />{t("Prev")}</button><span>{t("Page")} {reviewPage} / {reviewTotalPages}</span><button type="button" className="btn btn-white btn-sm" disabled={reviewPage >= reviewTotalPages || reviewLoading} onClick={() => setReviewPage((value) => Math.min(reviewTotalPages, value + 1))}>{t("Next")}<Icon name="left" size={12} className="marketplace-next-icon" /></button></nav>}
      </section>}
    </MotionPanel>

    <MotionPresence>{mineAction && privilegedStateIsCurrent && currentUser && <ConfirmModal eyebrow={mineAction.kind === 'withdraw' ? t("Withdraw submission") : t("Unpublish Skill")} title={mineAction.kind === 'withdraw' ? t("Withdraw the submission for {displayName}?", { displayName: mineAction.item.skill.displayName }) : t("Unpublish {displayName}?", { displayName: mineAction.item.skill.displayName })} description={mineAction.kind === 'withdraw' ? t("Only the latest submission will be withdrawn. Any published version remains available.") : t("Public downloads will stop. Local assets, version history, and team shares will be kept.")} confirmLabel={mineAction.kind === 'withdraw' ? t("Withdraw") : t("Unpublish")} destructive={mineAction.kind === 'unpublish'} busy={mineBusy} onCancel={() => setMineAction(null)} onConfirm={() => void executeMineAction()} />}</MotionPresence>

    <MotionPresence>{reviewDetailId && privilegedStateIsCurrent && isMarketplaceAdmin && <FocusTrapDialog className="modal-layer" label={t("View pinned marketplace version")} onEscape={() => !reviewBusyId && closeReviewDetail()} escapeDisabled={Boolean(reviewBusyId)}><div className="modal-card marketplace-review-detail"><div className="modal-head"><div><span className="eyebrow">{t("Marketplace package review")}</span><h2>{reviewDetail?.snapshot.displayName ?? t("Loading submission")}</h2></div><button type="button" className="ico-btn" disabled={Boolean(reviewBusyId)} aria-label={t("Close review")} onClick={closeReviewDetail}><Icon name="x" size={16} /></button></div>
      {reviewDetailLoading && <SkeletonBlock layout="detail" label={LOADING_COPY.storeReviewDetail} />}
      {reviewDetailError && <LoadError message={loadFailedMessage(t("Review content"), reviewDetailError)} retrying={reviewDetailLoading} onRetry={() => void openReviewDetail(reviewDetailId)} />}
      {reviewDetail && reviewPackage && <div className="marketplace-review-detail-body">
        <div className="marketplace-review-detail-meta"><SubmissionStatus status={reviewDetail.status} /><span className="mono">{reviewDetail.version.version}</span><span><Icon name="user" size={12} />{reviewDetail.author.displayName}</span><span>{t("Submitted")} {formatDate(reviewDetail.submittedAt)}</span></div>
        <section className="marketplace-review-note"><h3>{t("Author note")}</h3><p>{reviewDetail.submitterNote || t("No submission note provided.")}</p></section>
        <section className="marketplace-review-profile"><div className="marketplace-review-section-head"><div><h3>{t("Public profile")}</h3><p>{t("The following pinned content will appear in the marketplace after approval.")}</p></div><span className="chip">{categoryLabel(reviewDetail.snapshot.category || t("Other"))}</span></div><p className="marketplace-review-description">{reviewDetail.snapshot.description || t("No description")}</p><dl><div><dt>{t("Name")}</dt><dd>{reviewDetail.snapshot.name}</dd></div><div><dt>{t("Labels")}</dt><dd>{reviewDetail.snapshot.labels.length > 0 ? reviewDetail.snapshot.labels.join(', ') : t("None")}</dd></div><div><dt>{t("When to use")}</dt><dd>{reviewDetail.snapshot.triggerScenarios.length > 0 ? reviewDetail.snapshot.triggerScenarios.join('; ') : t("Not provided")}</dd></div><div><dt>{t("Compatible agents")}</dt><dd>{visibleReviewCompatibleAgents.length > 0 ? visibleReviewCompatibleAgents.map(agentDisplayName).join(', ') : t("Not specified")}</dd></div></dl></section>
        <section className="marketplace-review-env"><div className="marketplace-review-section-head"><div><h3>{t("Skill configuration names")}</h3><p>{t("Only variable names and purposes are reviewed. Credential values are not shown.")}</p></div><span className="count">{reviewDetail.snapshot.envDependencies.length}</span></div>{reviewDetail.snapshot.envDependencies.length === 0 ? <p className="marketplace-review-muted">{t("This version declares no Skill configuration.")}</p> : <ul>{reviewDetail.snapshot.envDependencies.map((dependency) => <li key={dependency.key}><code>{dependency.key}</code><span>{dependency.description || t("No purpose provided")}</span><i>{dependency.required ? t("Required") : t("Optional")}</i></li>)}</ul>}</section>
        <section className="marketplace-review-package">
          <div className="marketplace-review-section-head"><div><h3>{t("Pinned package")}</h3><p>{t("These files are from the submitted version. Binary files show only their path and size.")}</p></div><span className="chip">{reviewPackage.files.length} {t("paths")}</span></div>
          <dl className="marketplace-review-integrity"><div><dt>{t("Version")}</dt><dd className="mono">{reviewPackage.version}</dd></div><div><dt>{t("ZIP size")}</dt><dd>{formatBytes(reviewPackage.packageSize)}</dd></div><div className="hash"><dt>{t("SHA-256")}</dt><dd className="mono">{reviewPackage.packageSha256}</dd></div></dl>
          <div className="marketplace-review-workbench">
            <ul className="marketplace-review-file-tree" aria-label={t("Pinned package file tree")}>{reviewPackage.files.map((file) => <li key={file.path}><button type="button" className={selectedReviewFilePath === file.path ? 'active' : ''} onClick={() => setSelectedReviewFilePath(file.path)}><Icon name={file.kind === 'directory' ? 'folder' : 'doc'} size={12} /><span>{file.path}</span><i>{file.kind === 'directory' ? t("Folder") : file.kind === 'binary' ? t("Binary · {value}", { value: formatBytes(file.size) }) : formatBytes(file.size)}</i></button></li>)}</ul>
            <div className="marketplace-review-file-preview">{!selectedReviewFile ? <p>{t("Select a file to view.")}</p> : selectedReviewFile.kind === 'text' ? <><div><span className="mono">{selectedReviewFile.path}</span><button type="button" className="link-button" onClick={() => void navigator.clipboard.writeText(selectedReviewFile.content ?? '').then(() => toast(t("File contents copied"))).catch((error: unknown) => toast(messageOf(error), 'error'))}>{t("Copy")}</button></div><pre>{selectedReviewFile.content}</pre></> : <div className="marketplace-review-no-preview"><Icon name={selectedReviewFile.kind === 'directory' ? 'folder' : 'doc'} size={18} /><strong>{selectedReviewFile.kind === 'directory' ? t("This is a folder") : t("Binary file contents are not returned")}</strong><span>{selectedReviewFile.path}</span></div>}</div>
          </div>
        </section>
        <section className="marketplace-review-source"><div className="marketplace-review-section-head"><div><h3>{t("Public SKILL.md snapshot")}</h3><p>{t("Check that the marketplace profile matches the package.")}</p></div><button type="button" className="btn btn-ghost btn-sm" onClick={() => void navigator.clipboard.writeText(reviewDetail.snapshot.skillMd).then(() => toast(t("SKILL.md copied"))).catch((error: unknown) => toast(messageOf(error), 'error'))}><Icon name="doc" size={12} />{t("Copy")}</button></div><pre>{reviewDetail.snapshot.skillMd}</pre></section>
        {reviewDetail.status === 'under_review' && <label className="marketplace-review-confirm"><input type="checkbox" checked={reviewPackageChecked} onChange={(event) => setReviewPackageChecked(event.target.checked)} /><span>{t("I have checked the pinned package with SHA-256")} <b className="mono">{reviewPackage.packageSha256}</b> {t("and all readable files.")}</span></label>}
      </div>}
      <div className="modal-actions marketplace-review-detail-actions"><button type="button" className="btn btn-ghost" disabled={Boolean(reviewBusyId)} onClick={closeReviewDetail}>{t("Close")}</button>{reviewDetail?.status === 'submitted' && <button type="button" className="btn btn-primary" disabled={Boolean(reviewBusyId) || !reviewPackage} onClick={() => void reviewAction(reviewDetail, 'start')}>{reviewBusyId ? t("Processing…") : t("Start review")}</button>}{reviewDetail?.status === 'under_review' && <><button type="button" className="btn btn-danger-soft" disabled={Boolean(reviewBusyId)} onClick={() => { setRejecting(reviewDetail); setRejectReason(''); closeReviewDetail() }}>{t("Return for changes")}</button><button type="button" className="btn btn-primary" disabled={Boolean(reviewBusyId) || !reviewPackage || !reviewPackageChecked} onClick={() => void reviewAction(reviewDetail, 'approve')}>{reviewBusyId ? t("Processing…") : t("Approve and publish")}</button></>}</div>
    </div></FocusTrapDialog>}</MotionPresence>

    <MotionPresence>{rejecting && privilegedStateIsCurrent && isMarketplaceAdmin && <FocusTrapDialog className="modal-layer" label={t("Request changes")} onEscape={() => !reviewBusyId && setRejecting(null)} escapeDisabled={Boolean(reviewBusyId)}><div className="modal-card compact"><div className="modal-head"><div><span className="eyebrow">{t("Store Review")}</span><h2>{t("Request Changes")}</h2></div><button type="button" className="ico-btn" disabled={Boolean(reviewBusyId)} aria-label={t("Close dialog")} onClick={() => setRejecting(null)}><Icon name="x" size={16} /></button></div><p className="modal-copy">{t("Explain what needs to be updated. The author will see this note under Submissions.")}</p><div className="form-stack"><label>{t("Review note")}<textarea autoFocus rows={4} maxLength={500} value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} placeholder={t("e.g. Please specify compatible agents and setup notes")} /></label></div><div className="modal-actions"><button type="button" className="btn btn-ghost" disabled={Boolean(reviewBusyId)} onClick={() => setRejecting(null)}>{t("Cancel")}</button><button type="button" className="btn btn-danger" disabled={Boolean(reviewBusyId) || !rejectReason.trim()} onClick={() => void rejectSubmission()}>{reviewBusyId ? t("Sending…") : t("Send Feedback")}</button></div></div></FocusTrapDialog>}</MotionPresence>
  </div>
}
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'

export default memo(MarketplacePage)
