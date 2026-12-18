import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  RANKING_LIMIT, editorialLabelsBesideBadges, formatAgo, formatStoreCount, heroTiles, loadRanking, loadStoreStats,
  needsApiKey, normalizeStoreBadges, runInstallClick, shortHash, storeInstallState, storeTabs, topicCover,
} from '../src/lib/store-home.ts'
import { mergeMarketplaceSkill } from '../src/lib/skills.ts'
import type { ApiMarketplaceItem, ApiMarketplaceStats } from '../src/lib/api.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')
const page = read('src/pages/MarketplacePage.tsx')
const storeUi = read('src/components/store/StoreUI.tsx')
const storeCss = read('src/components/store/StoreUI.css')
const boardUi = read('src/components/store/StoreBoard.tsx')
const boardCss = read('src/components/store/StoreBoard.css')
const designTokens = read('src/styles/design-tokens.css')
const api = read('src/lib/api.ts')

const item = (overrides: Partial<ApiMarketplaceItem> = {}): ApiMarketplaceItem => ({
  id: 'skill-1', name: 'code-review', displayName: '代码审查官', description: 'desc', labels: [], triggerScenarios: [],
  compatibleAgents: [], envDependencies: [], currentVersion: '1.0.0',
  author: { id: 'u1', displayName: 'Bill' } as ApiMarketplaceItem['author'],
  version: { id: 'v1', version: '1.0.0', createdAt: '2026-10-01T00:00:00Z' }, downloadCount: 3, installCount: 12, publishedAt: '2026-10-01T00:00:00Z',
  ...overrides,
})

const stats: ApiMarketplaceStats = {
  totalSkills: 191243, newThisWeek: 40, installsToday: 2318, activeAuthors: 87,
  dailyInstalls: [10, 20, 30], weeklyNewSkills: [10, 20, 40],
}

test('tabs are Discover / All Skills / Submissions, with Review only for store admins', () => {
  assert.deepEqual(storeTabs({ signedIn: false, admin: false }).map((tab) => tab.label), ['Discover', 'All Skills'])
  assert.deepEqual(storeTabs({ signedIn: true, admin: false }).map((tab) => tab.label), ['Discover', 'All Skills', 'Submissions'])
  assert.deepEqual(storeTabs({ signedIn: true, admin: true }).map((tab) => [tab.id, tab.label, tab.icon]), [['home', 'Discover', 'compass'], ['catalog', 'All Skills', 'layout-grid'], ['mine', 'Submissions', 'upload'], ['review', 'Review', 'shield-check']])
  // Submissions renders the author's published skills; Review stays admin-only.
  assert.match(page, /mode === 'mine' && privilegedStateIsCurrent && currentUser && <section className="sb-page marketplace-account-panel"/)
  assert.match(page, /mode === 'review' && privilegedStateIsCurrent && isMarketplaceAdmin && <section className="sb-page marketplace-account-panel"/)
})

test('badges render in the fixed server order, ignore unknown values and back-fill old boolean flags once', () => {
  assert.deepEqual(normalizeStoreBadges(['new', 'hot', 'original', 'featured', 'new', 'vip']), ['featured', 'original', 'hot', 'new'])
  assert.deepEqual(normalizeStoreBadges(['new'], { featured: true, original: true }), ['featured', 'original', 'new'])
  assert.deepEqual(normalizeStoreBadges(['featured'], { featured: true }), ['featured'])
  assert.deepEqual(normalizeStoreBadges(undefined, { featured: false }), [])
  // 热门 / 新上架 are never derived on the client, even for a brand-new, heavily installed listing.
  assert.deepEqual(normalizeStoreBadges(undefined, {}), [])
  const merged = mergeMarketplaceSkill(item({ badges: ['hot'], featured: true, original: true, userCount: 4, managedUserCount: 9, firstPublishedAt: '2026-09-01T00:00:00Z' }), undefined)
  assert.deepEqual(merged.marketplaceBadges, ['featured', 'original', 'hot'])
  assert.equal(merged.marketplaceOriginal, true)
  assert.equal(merged.marketplaceUserCount, 9)
  assert.equal(merged.marketplaceFirstPublishedAt, '2026-09-01T00:00:00Z')
  assert.equal(mergeMarketplaceSkill(item({ userCount: 4 }), undefined).marketplaceUserCount, 4)
})

test('精选 is never repeated among editorial short labels', () => {
  assert.deepEqual(editorialLabelsBesideBadges(['精选', '效率工具', '热门', '效率工具 '], ['featured', 'hot']), ['效率工具'])
  assert.deepEqual(editorialLabelsBesideBadges(['精选', '写作'], []), ['写作'])
  assert.doesNotMatch(page + read('src/components/SkillCard.tsx') + read('src/components/SkillDetailSheet.tsx'), /<EditorialLabels featured=/)
})

test('StoreBadges show icon and word for each badge and wrap instead of folding into +N', () => {
  assert.match(storeUi, /badges\.map\(\(badge\) => <StoreTag key=\{badge\} tone=\{STORE_BADGE_VIEW\[badge\]\.tone\} icon=\{STORE_BADGE_VIEW\[badge\]\.icon\}>\{BADGE_LABEL_EN\[badge\]\}/)
  assert.match(storeCss, /\.tsh-badges \{[^}]*flex-wrap: wrap;/)
  assert.match(read('src/components/SkillCard.tsx'), /return <StoreBadges badges=\{badges\} \/>/)
})

test('hero tiles use real Store figures; missing stats hide the grid instead of showing zeros', async () => {
  const tiles = heroTiles(stats, 5)
  assert.deepEqual(tiles.map((tile) => [tile.label, tile.value, tile.icon]), [['Skills', '191.2K', 'package'], ['Installs today', '2,318', 'download'], ['New this week', '+40', 'trending-up'], ['Agents', '5', 'cpu']])
  assert.equal(tiles[2]?.good, true)
  // The Server has no 7-day install delta: the third tile is this week's new Skills; no Agents tile without platform agents.
  assert.equal(heroTiles(stats, 0).some((tile) => tile.label === 'Agents'), false)
  assert.equal(heroTiles({ ...stats, newThisWeek: 0 }, 5)[2]?.good, false)
  assert.deepEqual(heroTiles(null, 5), [])
  assert.equal(formatStoreCount(273000), '273K')
  assert.equal(await loadStoreStats(async () => { throw new Error('404 Not Found') }), null)
  assert.equal(await loadStoreStats(async () => ({ totalSkills: 3 })), null)
  assert.deepEqual(await loadStoreStats(async () => stats), { ...stats, generatedAt: undefined })
  assert.match(page, /const tiles = heroTiles\(storeStats, marketplaceAgentKeys\.length\)/)
  assert.match(page, /\{tiles\.length > 0 && <div className="stat-grid" data-store-section="stats" aria-label="Store metrics">/)
})

test('topic covers alternate dark and pearl; relative times and hashes are compact', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(topicCover), ['dark-cover', 'pearl-cover', 'pearl-cover', 'dark-cover', 'dark-cover'])
  const now = Date.parse('2026-11-10T12:00:00Z')
  assert.equal(formatAgo('2026-11-10T11:59:40Z', now), 'just now')
  assert.equal(formatAgo('2026-11-10T11:55:00Z', now), '5m ago')
  assert.equal(formatAgo('2026-11-10T10:00:00Z', now), '2h ago')
  assert.equal(formatAgo('2026-11-07T12:00:00Z', now), '3d ago')
  assert.equal(formatAgo(null, now), '')
  assert.equal(formatAgo('nope', now), '')
  assert.equal(shortHash('8f4a2c1b7d3e9a0c5b6d4e2f1a8c7b3d9e0f6a5b4c3d2e1f0a9b8c7d6e591e0'), '8f4a2c…91e0')
  assert.equal(shortHash(undefined), '')
})

test('Rising falls back to the popular ranking when trending is unavailable, and fails only if both fail', async () => {
  const calls: string[] = []
  const toSkill = (value: ApiMarketplaceItem): string => value.id
  const trending = await loadRanking({
    trending: async (range, limit) => { calls.push(`trending:${range}:${limit}`); return { range, items: [{ ...item({ id: 'a' }), trend: { recentInstalls: 12000, previousInstalls: 4000, growthPercent: 200 } }, { ...item({ id: 'b' }), trend: null }] } },
    popular: async () => { calls.push('popular'); return [] },
    toSkill,
  }, 'week', true)
  assert.equal(trending.mode, 'trending')
  assert.deepEqual(trending.items, [{ skill: 'a', growth: '+200%', metric: { value: '12K', title: '12000 recent downloads and installs' } }, { skill: 'b', growth: null, metric: undefined }])
  assert.deepEqual(calls, [`trending:week:${RANKING_LIMIT}`])

  const fallback = await loadRanking({
    trending: async () => { throw new Error('404') },
    popular: async (limit) => { assert.equal(limit, RANKING_LIMIT); return [item({ id: 'p', installCount: 2318 })] },
    toSkill,
  }, 'day', true)
  assert.deepEqual(fallback, { mode: 'popular', items: [{ skill: 'p', growth: null, metric: { value: '2,318', title: '2318 installs' } }] })

  let trendingCalled = false
  await loadRanking({ trending: async () => { trendingCalled = true; return { range: 'day', items: [] } }, popular: async () => [], toSkill }, 'day', false)
  assert.equal(trendingCalled, false)

  await assert.rejects(loadRanking({ trending: async () => { throw new Error('404') }, popular: async () => { throw new Error('down') }, toSkill }, 'day', true))
  // The page remembers that trending is unavailable and hides the panel when both sources fail.
  assert.match(page, /if \(value\.mode === 'popular'\) trendingAvailable\.current = false/)
  assert.match(page, /\{!rankingFailed && <div data-store-section="ranking">/)
})

test('ranking zero counts retain the full accessible meaning for both ranges', async () => {
  for (const range of ['day', 'week'] as const) {
    const ranking = await loadRanking({
      trending: async (requested) => {
        assert.equal(requested, range)
        return { range, items: [{ ...item(), trend: { recentInstalls: 0, previousInstalls: 0, growthPercent: null } }] }
      },
      popular: async () => [], toSkill: (value) => value.id,
    }, range, true)
    assert.deepEqual(ranking.items[0], { skill: 'skill-1', growth: null, metric: { value: '0', title: '0 recent downloads and installs' } })
  }
  assert.match(boardUi, /item\.metric && <span className="chip mono" title=\{item\.metric\.title\}>\{item\.metric\.value\}<\/span>/)
})

test('row columns stay aligned across install states and truncate with a hover title', () => {
  assert.match(boardCss, /\.sb-row \{[^}]*display: flex;/s)
  // Install counts and the action sit in fixed-width columns, so every row lines up whether or not the Skill is installed.
  assert.match(boardCss, /\.sb-row-installs \{[^}]*justify-content: flex-end;[^}]*width: 64px;[^}]*flex: none;/s)
  assert.match(boardCss, /\.sb-row > \.sb-action \{ width: 88px; justify-content: center; flex: none; \}/)
  assert.match(boardCss, /\.sb-row-sub \{[^}]*overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/)
  assert.match(boardUi, /<div className="sb-row-sub" title=\{uploader\(skill\)\}>/)
  assert.match(boardCss, /\.sb-row-main \{ flex: 1; min-width: 0; \}/)
})

test('Discover sections follow the board order (hero, topics, Featured + Rising) without a download-client banner', () => {
  const order = ['hero', 'stats', 'topics', 'featured', 'ranking']
    .map((section) => page.indexOf(`data-store-section="${section}"`))
  assert.ok(order.every((index) => index > 0), String(order))
  assert.deepEqual([...order].sort((left, right) => left - right), order)
  assert.doesNotMatch(page, /下载客户端/)
  assert.match(page, /apiGetMarketplace\(\{ featured: true, sort: 'popular', page: 1, pageSize: FEATURED_HOME_SIZE \}, space\)/)
  assert.match(page, /const FEATURED_HOME_SIZE = 4/)
  assert.match(page, /openCatalog\(\{ category: category\.name \}\)/)
})

test('the store 安装 button joins through the existing flow and never opens the detail sheet', () => {
  const events: string[] = []
  const event = { preventDefault: () => events.push('prevent'), stopPropagation: () => events.push('stop') }
  runInstallClick(event, () => events.push('install'))
  assert.deepEqual(events, ['prevent', 'stop', 'install'])
  assert.deepEqual(storeInstallState({ joined: false, update: false }), { label: 'Install', disabled: false, kind: 'install' })
  assert.deepEqual(storeInstallState({ joined: true, update: true }), { label: 'Update', disabled: false, kind: 'update' })
  assert.deepEqual(storeInstallState({ joined: true, update: false }), { label: 'Added', disabled: true, kind: 'joined' })
  assert.equal(storeInstallState({ joined: false, update: false }, true).disabled, true)
  assert.match(boardUi, /onClick=\{\(event\) => runInstallClick\(event, onInstall\)\}/)
  assert.match(boardUi, /storeInstallState\(marketplaceAction\(skill\), busy\)/)
  // Both store items carry the chip; the page wires it to joinMySkills (update confirmation, intents, guards).
  // Discover card, compact All Skills card and the list row all carry the chip.
  assert.equal(boardUi.match(/<InstallChip skill=\{skill\}/g)?.length, 3)
  assert.match(page, /const installStoreSkill = \(skill: LocalSkill\): void => \{ void joinMySkills\(skill\) \}/)
  // The open target is a sibling overlay; card content above it lets clicks through, the button stays clickable.
  assert.match(boardCss, /\.store-card > :not\(\.sb-open\), \.sb-row > :not\(\.sb-open\) \{[^}]*pointer-events: none;/)
  assert.match(boardCss, /\.store-card \.sb-action, \.sb-row \.sb-action[^{]*\{ pointer-events: auto; \}/)
  assert.equal(needsApiKey([{ required: false }, { required: true }]), true)
  assert.equal(needsApiKey([{ required: false }]), false)
})

test('store cards follow the board card and respect reduced motion', () => {
  assert.match(boardCss, /\.store-card \{[^}]*border: 1px solid var\(--color-line-whisper\);[^}]*border-radius: 15px;/s)
  assert.match(boardCss, /\.store-card:hover \{ border-color: var\(--color-line-strong\); \}/)
  assert.match(boardCss, /@media \(prefers-reduced-motion: reduce\) \{[^@]*@media \(hover: hover\) and \(pointer: fine\) \{[^@]*transform: none;/)
  assert.match(boardCss, /\.topic-card\.dark-cover \{ background: linear-gradient/)
  assert.match(boardCss, /\.topic-card\.pearl-cover \{ background: var\(--aura-gradient\);/)
})

test('the store renders from the global design tokens; store-tokens.css and --tsh-* are gone (#263)', () => {
  assert.equal(existsSync(resolve(desktopRoot, 'src/styles/store-tokens.css')), false)
  assert.doesNotMatch(storeCss, /--tsh-|\.tsh-tokens/)
  assert.doesNotMatch(storeUi, /store-tokens|tsh-tokens/)
  assert.match(designTokens, /--color-iris: #5558C6;/)
  assert.match(designTokens, /--radius-lg: 16px;/)
  assert.doesNotMatch(designTokens, /--tsh-/)
  assert.match(page, /className="list-scroll marketplace-page"/)
})

test('desktop API exposes the store stats, trending and categories contract', () => {
  assert.match(api, /badges\?: Array<MarketplaceBadge>/)
  assert.match(api, /export type MarketplaceBadge = 'featured' \| 'original' \| 'hot' \| 'new'/)
  assert.match(api, /original\?: boolean/)
  assert.match(api, /firstPublishedAt\?: string \| null/)
  assert.match(api, /managedUserCount\?: number/)
  assert.match(api, /popularKind: 'hot' \| 'latest' \| 'recommended'/)
  assert.match(api, /apiFetch\('\/marketplace\/stats'/)
  assert.match(api, /\/marketplace\/trending\?\$\{new URLSearchParams\(\{ range, limit: String\(limit\) \}\)/)
  assert.match(api, /apiFetch\('\/marketplace\/categories'/)
})
