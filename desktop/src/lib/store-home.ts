import { t } from './i18n.ts'
// Pure logic for the desktop Skill store (Tan Skillhub Design System, #209).
// It mirrors the shipped web store contract (landing-page/src/marketplace/home-data.ts,
// shared/contracts.ts normalizeBadges / normalizeStats) so both surfaces show the
// same badges, the same dashboard numbers and the same fallbacks. No React here,
// so every rule is unit-testable under node:test.
import type {
  ApiMarketplaceItem,
  ApiMarketplaceStats,
  ApiMarketplaceTrend,
  ApiMarketplaceTrending,
  MarketplaceBadge,
} from './api.js'

/** Fixed render order of the four store badges. */
export const STORE_BADGES: readonly MarketplaceBadge[] = ['featured', 'original', 'hot', 'new']

export type StoreBadgeView = {
  label: string
  tone: 'brand' | 'outline' | 'warning' | 'success'
  icon: 'star' | 'badge-check' | 'flame' | 'sparkles'
}

export const STORE_BADGE_VIEW: Record<MarketplaceBadge, StoreBadgeView> = {
  featured: { get label() { return t("Featured") }, tone: 'brand', icon: 'star' },
  original: { get label() { return t("Original") }, tone: 'outline', icon: 'badge-check' },
  hot: { get label() { return t("Popular") }, tone: 'warning', icon: 'flame' },
  new: { get label() { return t("New") }, tone: 'success', icon: 'sparkles' },
}

/**
 * Badges exactly as the server decides them: unknown values ignored, each at most
 * once, in the fixed order Featured / Original / Popular / New. An older server that only
 * sends the `featured` / `original` booleans gets those two back-filled once.
 * Popular and New are never derived on the client.
 */
export function normalizeStoreBadges(value: unknown, flags: { featured?: unknown; original?: unknown } = {}): MarketplaceBadge[] {
  const present = new Set<string>(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
  if (flags.featured === true) present.add('featured')
  if (flags.original === true) present.add('original')
  return STORE_BADGES.filter((badge) => present.has(badge))
}

const BADGE_LEGACY_LABELS: Record<MarketplaceBadge, string> = {
  featured: '\u7cbe\u9009',
  original: '\u539f\u521b',
  hot: '\u70ed\u95e8',
  new: '\u65b0\u4e0a\u67b6',
}

/** Editorial short labels without any word already shown as a store badge (no second 「Featured」). */
export function editorialLabelsBesideBadges(labels: readonly string[] | undefined, badges: readonly MarketplaceBadge[] | undefined): string[] {
  const shown = new Set<string>([
    '\u7cbe\u9009',
    t("Featured"),
    ...(badges ?? []).flatMap((badge) => [STORE_BADGE_VIEW[badge].label, BADGE_LEGACY_LABELS[badge]]),
  ])
  const seen = new Set<string>()
  const result: string[] = []
  for (const label of labels ?? []) {
    const text = label.trim()
    if (!text || shown.has(text) || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/** Compact English counts above ten thousand, thousands separators below. */
export function formatStoreCount(value: number | undefined | null): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1e4) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`
  return Math.round(n).toLocaleString('en-US')
}

/** "+214%" style growth; null when there is no comparable previous period. */
export function formatGrowth(percent: number | null | undefined): string | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null
  const rounded = Math.round(percent)
  return `${rounded >= 0 ? '+' : ''}${rounded.toLocaleString('en-US')}%`
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const countSeries = (value: unknown): number[] | null => Array.isArray(value) && value.every(isCount) ? value as number[] : null

/** Store stats, or null when any required figure is missing (the panel is then hidden, never zero-filled). */
export function normalizeStoreStats(value: unknown): ApiMarketplaceStats | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  const dailyInstalls = countSeries(raw.dailyInstalls)
  const weeklyNewSkills = countSeries(raw.weeklyNewSkills)
  if (!isCount(raw.totalSkills) || !isCount(raw.newThisWeek) || !isCount(raw.installsToday) || !isCount(raw.activeAuthors) || !dailyInstalls || !weeklyNewSkills) return null
  return {
    totalSkills: raw.totalSkills,
    newThisWeek: raw.newThisWeek,
    installsToday: raw.installsToday,
    activeAuthors: raw.activeAuthors,
    dailyInstalls,
    weeklyNewSkills,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : undefined,
  }
}

export type HeroTile = { label: string; value: string; icon: 'package' | 'download' | 'trending-up' | 'cpu'; good?: boolean }

/**
 * The four hero tiles. The Server has no 7-day install delta, so the third tile is this week's
 * new Skills (stats.newThisWeek), and "Installs" is today's installs (stats.installsToday). Agents
 * is the number of agents this app supports on this computer. Without Store stats no tile is shown.
 */
export function heroTiles(stats: ApiMarketplaceStats | null, agentCount: number): HeroTile[] {
  if (!stats) return []
  return [
    { label: t("Skills"), value: formatStoreCount(stats.totalSkills), icon: 'package' },
    { label: t("Installs today"), value: formatStoreCount(stats.installsToday), icon: 'download' },
    { label: t("New this week"), value: `+${formatStoreCount(stats.newThisWeek)}`, icon: 'trending-up', good: stats.newThisWeek > 0 },
    ...(agentCount > 0 ? [{ label: t("Agents"), value: formatStoreCount(agentCount), icon: 'cpu' as const }] : []),
  ]
}

/** Stats or null; any failure (404 on an older server, a bad payload) hides the panel. */
export async function loadStoreStats(fetchStats: () => Promise<unknown>): Promise<ApiMarketplaceStats | null> {
  try { return normalizeStoreStats(await fetchStats()) } catch { return null }
}

export const RANKING_LIMIT = 8
export type RankingRange = 'day' | 'week'
export type RankedItem<T> = { skill: T; growth: string | null; metric?: { value: string; title: string } }
export type Ranking<T> = { mode: 'trending' | 'popular'; items: RankedItem<T>[] }

export type RankingApi<T> = {
  trending: (range: RankingRange, limit: number) => Promise<ApiMarketplaceTrending>
  popular: (limit: number) => Promise<ApiMarketplaceItem[]>
  toSkill: (item: ApiMarketplaceItem) => T
}

function trendOf(value: unknown): ApiMarketplaceTrend | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  if (!isCount(raw.recentInstalls) || !isCount(raw.previousInstalls)) return null
  const growth = typeof raw.growthPercent === 'number' && Number.isFinite(raw.growthPercent) ? raw.growthPercent : null
  return { recentInstalls: raw.recentInstalls, previousInstalls: raw.previousInstalls, growthPercent: growth }
}

/**
 * 飙升榜; when trending is unavailable (older server 404 or any failure) it falls back
 * to the popular ranking without growth figures. If the fallback fails too, this
 * rejects and the page hides the panel.
 */
export async function loadRanking<T>(api: RankingApi<T>, range: RankingRange, trendingAvailable: boolean): Promise<Ranking<T>> {
  if (trendingAvailable) {
    try {
      const response = await api.trending(range, RANKING_LIMIT)
      if (!Array.isArray(response?.items)) throw new Error(t("Trending data is incomplete"))
      return {
        mode: 'trending',
        items: response.items.slice(0, RANKING_LIMIT).map((item) => {
          const trend = trendOf(item.trend)
          return {
            skill: api.toSkill(item),
            growth: trend ? formatGrowth(trend.growthPercent) : null,
            // The server keeps the field name, but counts downloads + installs.
            metric: trend ? { value: formatStoreCount(trend.recentInstalls), title: t("{recentInstalls} recent downloads and installs", { recentInstalls: trend.recentInstalls }) } : undefined,
          }
        }),
      }
    } catch { /* fall back to the popular ranking */ }
  }
  const popular = await api.popular(RANKING_LIMIT)
  return {
    mode: 'popular',
    items: popular.slice(0, RANKING_LIMIT).map((item) => ({
      skill: api.toSkill(item),
      growth: null,
      metric: { value: formatStoreCount(item.installCount ?? item.downloadCount), title: t("{value} installs", { value: item.installCount ?? item.downloadCount }) },
    })),
  }
}

export type StoreTab = 'home' | 'catalog' | 'mine' | 'review'

/** Top tabs: Discover / All Skills / Submissions (signed in) / Review (store admins). */
export function storeTabs({ signedIn, admin }: { signedIn: boolean; admin: boolean }): Array<{ id: StoreTab; label: string; icon: 'compass' | 'layout-grid' | 'upload' | 'shield-check' }> {
  const tabs: Array<{ id: StoreTab; label: string; icon: 'compass' | 'layout-grid' | 'upload' | 'shield-check' }> = [
    { id: 'home', label: t("Discover"), icon: 'compass' },
    { id: 'catalog', label: t("All Skills"), icon: 'layout-grid' },
  ]
  if (signedIn) tabs.push({ id: 'mine', label: t("Submissions"), icon: 'upload' })
  if (signedIn && admin) tabs.push({ id: 'review', label: t("Review"), icon: 'shield-check' })
  return tabs
}

export type TopicCover = 'dark-cover' | 'pearl-cover'

/** Checkerboard of dark and pearl covers across the two-column topic grid. */
export function topicCover(index: number): TopicCover {
  return index % 4 === 0 || index % 4 === 3 ? 'dark-cover' : 'pearl-cover'
}

export type StoreInstallState = { label: string; disabled: boolean; kind: 'install' | 'update' | 'joined' }

/** The store card / row primary button, derived from the existing marketplaceAction state. */
export function storeInstallState(action: { joined: boolean; update: boolean }, busy = false): StoreInstallState {
  if (action.update) return { label: t("Update"), disabled: busy, kind: 'update' }
  if (action.joined) return { label: t("Added"), disabled: true, kind: 'joined' }
  return { label: t("Install"), disabled: busy, kind: 'install' }
}

type StoppableEvent = { stopPropagation: () => void; preventDefault: () => void }

/** The Install button runs the install flow only; the click never reaches the card's open-details handler. */
export function runInstallClick(event: StoppableEvent, install: () => void): void {
  event.preventDefault()
  event.stopPropagation()
  install()
}

/** Any required env dependency means 「需配置 API Key」. */
export function needsApiKey(envDependencies: ReadonlyArray<{ required: boolean }> | undefined): boolean {
  return (envDependencies ?? []).some((dependency) => dependency.required)
}

/** Local calendar date `YYYY-MM-DD`; empty for a missing or invalid timestamp. */
export function formatStoreDate(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

type StoreDetailSource = {
  installCount?: number | null
  marketplaceUserCount?: number | null
  marketplaceDownloadCount?: number | null
  marketplaceFirstPublishedAt?: string | null
  marketplacePublishedAt?: string | null
}

const isCountValue = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

/**
 * The store detail stats strip (design-system SkillDetailPage): Installs / Active users /
 * ZIP downloads / Listed. A value the Server did not report is left out, never shown as 0.
 */
/** Design-system icon for each stat (download / users-round / package / calendar). */
export type StoreDetailStat = { key: 'installs' | 'users' | 'downloads' | 'listed'; label: string; value: string; icon: 'download' | 'users-round' | 'package' | 'calendar' }

export function storeDetailStats(skill: StoreDetailSource): StoreDetailStat[] {
  const stats: StoreDetailStat[] = []
  if (isCountValue(skill.installCount)) stats.push({ key: 'installs', label: t("Installs"), value: formatStoreCount(skill.installCount), icon: 'download' })
  if (isCountValue(skill.marketplaceUserCount)) stats.push({ key: 'users', label: t("Active users"), value: formatStoreCount(skill.marketplaceUserCount), icon: 'users-round' })
  if (isCountValue(skill.marketplaceDownloadCount)) stats.push({ key: 'downloads', label: t("ZIP downloads"), value: formatStoreCount(skill.marketplaceDownloadCount), icon: 'package' })
  const listed = formatStoreDate(skill.marketplaceFirstPublishedAt ?? skill.marketplacePublishedAt)
  if (listed) stats.push({ key: 'listed', label: t("Listed"), value: listed, icon: 'calendar' })
  return stats
}

export type StoreDetailBylinePair = { key: 'uploader' | 'version' | 'updated'; label: string; value: string; icon: 'user-round' | 'tag' | 'calendar' }

/**
 * Uploader byline as label + value pairs: 「Uploader」, 「Version」, 「Updated」. Pairs
 * without a value are omitted. The store says 上传者, never 作者.
 */
export function storeDetailByline(skill: { authorName?: string | null; version?: string | null; marketplacePublishedAt?: string | null }): StoreDetailBylinePair[] {
  const pairs: StoreDetailBylinePair[] = []
  const uploader = skill.authorName?.trim()
  if (uploader) pairs.push({ key: 'uploader', label: t("Uploader"), value: uploader, icon: 'user-round' })
  const version = skill.version?.trim()
  if (version) pairs.push({ key: 'version', label: t("Version"), value: version, icon: 'tag' })
  const updated = formatStoreDate(skill.marketplacePublishedAt)
  if (updated) pairs.push({ key: 'updated', label: t("Updated"), value: updated, icon: 'calendar' })
  return pairs
}

/** "just now", "5m ago", "2h ago", "3d ago", then the local date; empty for a missing or invalid timestamp. */
export function formatAgo(value: string | null | undefined, now: number = Date.now()): string {
  if (!value) return ''
  const time = new Date(value).getTime()
  if (Number.isNaN(time)) return ''
  const seconds = Math.max(0, Math.round((now - time) / 1000))
  if (seconds < 60) return t("just now")
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t("{minutes}m ago", { minutes: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t("{hours}h ago", { hours: hours })
  const days = Math.floor(hours / 24)
  return days < 30 ? t("{days}d ago", { days: days }) : formatStoreDate(value)
}

/** `8f4a2c…91e0` for a SHA-256 hex digest; the whole value when it is already short. */
export function shortHash(value: string | null | undefined): string {
  const text = (value ?? '').trim()
  return text.length > 14 ? `${text.slice(0, 6)}…${text.slice(-4)}` : text
}
