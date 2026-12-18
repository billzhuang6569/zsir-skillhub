import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { EMPTY_COPY } from '../src/lib/state-copy.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const page = readFileSync(resolve(desktopRoot, 'src/pages/MarketplacePage.tsx'), 'utf8')
const styles = readFileSync(resolve(desktopRoot, 'src/pages/MarketplacePage.css'), 'utf8')
const store = readFileSync(resolve(desktopRoot, 'src/store/index.ts'), 'utf8')
const card = readFileSync(resolve(desktopRoot, 'src/components/SkillCard.tsx'), 'utf8')
const api = readFileSync(resolve(desktopRoot, 'src/lib/api.ts'), 'utf8')
const sidebar = readFileSync(resolve(desktopRoot, 'src/components/Sidebar.tsx'), 'utf8')
const storeUi = readFileSync(resolve(desktopRoot, 'src/components/store/StoreUI.tsx'), 'utf8')
const storeCss = readFileSync(resolve(desktopRoot, 'src/components/store/StoreUI.css'), 'utf8')
const boardUi = readFileSync(resolve(desktopRoot, 'src/components/store/StoreBoard.tsx'), 'utf8')
const boardCss = readFileSync(resolve(desktopRoot, 'src/components/store/StoreBoard.css'), 'utf8')
const storeFeed = readFileSync(resolve(desktopRoot, 'src/components/store/StoreFeed.tsx'), 'utf8')

test('Marketplace loads a real public catalog without gating guest browsing', () => {
  assert.match(page, /apiGetMarketplace\(\{/)
  assert.match(page, /apiGetMarketplaceSkill\(skill\.serverId, space\)/)
  assert.match(page, /getLocalSkills\(space\)/)
  assert.match(page, /mergeMarketplaceSkill/)
  assert.doesNotMatch(page, /mock|demo|即将上线/i)
  assert.match(api, /preserveSessionOn401: true/)
})

test('Marketplace supports search, stable Skill directories, sorting, filters and card/list views', () => {
  assert.match(boardUi, /aria-label="Search Skill Store" placeholder="Search store catalog…"/)
  // Esc clears a non-empty query; the clear button also refocuses the input.
  assert.match(boardUi, /event\.key === 'Escape' && value/)
  assert.match(boardUi, /aria-label="Clear search"/)
  assert.match(page, /const MARKETPLACE_DIRECTORIES =/)
  assert.match(page, /label: 'Work'/)
  assert.match(page, /label: 'Development'/)
  assert.match(page, /setKnownCategories/)
  // Phase 2: 场景分类 options come from /marketplace/categories, with the page facet and directories as fallback.
  assert.match(page, /result\.categories\?\.length/)
  assert.match(page, /apiGetMarketplaceCategories\(space\)/)
  assert.match(api, /categories\?: string\[\]/)
  assert.match(page, /aria-label="Skill Store Catalog"/)
  // The Agent filter is back per #209 §C, built only from the platform's detected agents (never AGENT_KEYS).
  assert.match(page, /\{ id: 'agent', label: 'Agent', value: catalog\.agent, options: \[\{ value: '', label: 'All Agents' \}/)
  assert.match(page, /agentCapabilities\.map\(\(agent\) => agent\.key\)/)
  assert.match(page, /visibleReviewCompatibleAgents/)
  assert.doesNotMatch(page, /import \{[^}]*AGENT_KEYS/)
  // Sort tabs replaced 按最新 / 按热门 with the five design-system sorts.
  assert.match(page, /aria-label="Sort Skill Store"/)
  assert.match(page, /visibleSorts\(capabilities\)\.map\(\(sort\) => <option key=\{sort\.id\} value=\{sort\.id\}>\{sort\.label\}<\/option>\)/)
  assert.match(page, /apiGetMarketplaceHome/)
  assert.match(page, /aria-label="Curated topics"/)
  // 「View all」 from Featured presets All Skills to featured listings only.
  assert.match(page, /openCatalog\(\{ featured: true, sort: 'popular' \}\)/)
  assert.match(page, /type MarketplaceView = 'card' \| 'list'/)
  assert.match(page, /skillhub:marketplace-view/)
  assert.match(page, /<span className="sb-sr">Card view<\/span>/)
  assert.match(page, /<span className="sb-sr">List view<\/span>/)
  // The topic page lists its Skills with the same store rows.
  assert.match(page, /<MotionList className="list-stack">\{skills\.map\(\(skill\) => <StoreRow key=\{skill\.id\} \{\.\.\.storeItemProps\(skill\)\} \/>\)\}<\/MotionList>/)
  // Page-number pagination was replaced by the lazy feed (Load More / Showing all).
  assert.doesNotMatch(page, /aria-label="Skill 商店分页"/)
})

test('Marketplace shows the filtered count and refreshes when its sidebar entry is selected', () => {
  // The count is shown beside the catalog heading fed by the feed snapshot.
  // No separate count line: the toolbar goes straight to the cards and the feed keeps its own footer count.
  assert.doesNotMatch(page, /catalogHeading|setTotal\(/)
  assert.match(page, /<CatalogFilterButton filters=\{catalogFilters\} onChange=\{onCatalogFilterChange\} activeCount=/)
  assert.match(storeFeed, /Showing all <span className="tabular">\{formatStoreCount\(snapshot\.items\.length\)\}<\/span> results/)
  // The count lives in the feed footer only, so it always matches the rows actually shown.
  assert.match(storeFeed, /Showing all <span className="tabular">/)
  assert.doesNotMatch(page, /\{formatStoreCount\(total\)\}/)
  assert.match(page, /skillhub:refresh-marketplace/)
  assert.match(page, /else if \(mode === 'catalog'\) setCatalogRefresh\(\(value\) => value \+ 1\)/)
  assert.match(sidebar, /item\.view === 'marketplace'.*skillhub:refresh-marketplace/)
  assert.doesNotMatch(page, /刷新 Skill 商店/)
  assert.doesNotMatch(page, /<h2>公开 Skill<\/h2>/)
  assert.doesNotMatch(page, /className="marketplace-intro"/)
})

test('Marketplace keeps public, author, and admin surfaces separate and fully stateful', () => {
  // Tabs come from storeTabs (Discover / All Skills / Submissions / Review).
  assert.match(page, /storeTabs\(\{ signedIn: Boolean\(currentUser\), admin: isMarketplaceAdmin \}\)/)
  assert.match(page, /<h2>Submissions<\/h2>/)
  assert.match(page, /item\.listing/)
  assert.match(page, /item\.latestSubmission/)
  assert.match(page, /apiWithdrawMarketplaceSubmission/)
  assert.match(page, /apiUnpublishMarketplaceSkill/)
  assert.match(page, /apiStartMarketplaceReview/)
  assert.match(page, /apiApproveMarketplaceSubmission/)
  assert.match(page, /apiRejectMarketplaceSubmission/)
  assert.match(page, /apiGetMarketplaceAdminSubmission\(submissionId, space\)/)
  assert.match(page, /apiGetMarketplacePackageInspection\(submissionId, space\)/)
  assert.match(page, /packageInspection\.versionId !== detail\.version\.id/)
  assert.match(page, /reviewPackage\.packageSha256/)
  assert.match(page, /Pinned package file tree/)
  assert.match(page, /Binary file contents are not returned/)
  assert.match(page, /reviewPackageChecked/)
  assert.match(page, /!reviewPackage \|\| !reviewPackageChecked/)
  assert.match(page, /disabled=\{Boolean\(reviewBusyId\) \|\| !reviewPackage \|\| !reviewPackageChecked\}/)
  assert.match(page, /I have checked the pinned package with SHA-256/)
  assert.match(page, /'Audit Package'/)
  assert.match(page, /reviewDetail\.snapshot\.skillMd/)
  assert.match(page, /reviewDetail\.snapshot\.envDependencies/)
  assert.match(page, /reviewDetail\.submitterNote/)
  assert.match(page, /aria-label="Review pagination"/)
  assert.match(page, /REVIEW_PAGE_SIZE/)
  assert.match(api, /pageSize: String\(pageSize\)/)
  assert.match(page, /Marketplace package review/)
  assert.match(api, /\/marketplace\/admin\/submissions\/\$\{encodeURIComponent\(submissionId\)\}/)
  assert.match(api, /\/package-inspection/)
  // Catalog loading / failure / empty copy moved to the design-system feed.
  assert.match(storeFeed, /\{LOAD_FAILED_TITLE\}<button/)
  assert.match(storeFeed, /<strong>\{EMPTY_COPY\.storeNoResults\.title\}<\/strong>\{EMPTY_COPY\.storeNoResults\.hint\}/)
  assert.deepEqual(EMPTY_COPY.storeNoResults, { title: 'No matching skills', hint: 'Try another keyword or reset filters.' })
})

test('Marketplace clears and render-gates private author and reviewer state on account changes', () => {
  assert.match(page, /const privilegeScope = `\$\{sessionEpoch\}:\$\{currentUser\?\.id \?\? 'guest'\}:\$\{isMarketplaceAdmin \? 'admin' : 'user'\}`/)
  assert.match(page, /const privilegedStateIsCurrent = privilegedStateScope === privilegeScope/)
  assert.match(page, /accountGenerationRef\.current \+= 1/)
  assert.match(page, /mineGenerationRef\.current \+= 1/)
  assert.match(page, /reviewGenerationRef\.current \+= 1/)
  assert.match(page, /reviewDetailGenerationRef\.current \+= 1/)
  assert.match(page, /setMineItems\(\[\]\)/)
  assert.match(page, /setReviewItems\(\[\]\)/)
  assert.match(page, /setReviewDetail\(null\)/)
  assert.match(page, /setReviewPackage\(null\)/)
  assert.match(page, /setRejecting\(null\)/)
  assert.match(page, /mode === 'mine' && privilegedStateIsCurrent && currentUser/)
  assert.match(page, /mode === 'review' && privilegedStateIsCurrent && isMarketplaceAdmin/)
  assert.match(page, /reviewDetailId && privilegedStateIsCurrent && isMarketplaceAdmin/)
  assert.match(page, /accountGeneration !== accountGenerationRef\.current/)
})

test('Marketplace detail remains usable when the local Skill scan is unavailable', () => {
  assert.match(page, /const \[detailResult, localResult\] = await Promise\.allSettled/)
  assert.match(page, /if \(detailResult\.status === 'rejected'\) throw detailResult\.reason/)
  assert.match(page, /localResult\.status === 'fulfilled'/)
  assert.match(page, /useStore\.getState\(\)\.skills\.filter\(\(candidate\) => Boolean\(candidate\.localPath\)\)/)
  assert.match(page, /openSkillSheet\(merged\.id, 'profile', action\)/)
})

test('Marketplace catalog identity never contaminates My Skills state', () => {
  assert.match(store, /marketplaceSkills: LocalSkill\[\]/)
  assert.match(store, /setMarketplaceSkills/)
  assert.match(store, /resolveSkillFromSources/)
  assert.match(page, /marketplaceSkills/)
  const outsideAcquisition = page.replace(/  const joinMySkills =[\s\S]*?  const loadMine = useCallback/, '')
  assert.doesNotMatch(outsideAcquisition, /setSkills\(/)
  assert.match(card, /context\?: 'library' \| 'marketplace'/)
  assert.match(card, /isMarketplace\s*\?\s*skill\.authorName/)
  assert.match(card, /title="Installs"/)
  assert.match(card, /title="Active users"/)
})

test('Marketplace keeps compact controls while topic covers use the board dark and pearl tones', () => {
  // The old cover-art topic card (blurred, masked ::after) stays gone (ex-#183).
  assert.doesNotMatch(styles + boardCss, /\.marketplace-topic-card/)
  assert.doesNotMatch(boardCss, /\.topic-[a-z-]+[^{]*\{[^}]*(mask|z-index: -)/)
  assert.match(boardCss, /prefers-reduced-motion: reduce/)
  assert.match(boardCss, /@media \(max-width: 760px\)/)
  assert.match(boardCss, /\.sb-select select \{[^}]*border-radius: var\(--radius-pill\);/s)
  assert.doesNotMatch(styles, /\.marketplace-agent-filter\s*\{/)
  assert.doesNotMatch(styles, /\.marketplace-intro\s*\{/)
})

test('the topic page shows a back button, the large topic card and the full introduction', () => {
  assert.match(api, /export type ApiMarketplaceTopic = \{[^}]*introContent\?: string \| null/s)
  assert.doesNotMatch(page, /TopicArtwork|coverImageUrl/)
  assert.match(page, /<Icon name="arrow-left" size=\{12\} strokeWidth=\{1\.75\} \/>Discover<\/button>/)
  assert.match(page, /<TopicCard large title=\{topic\.title\} body=\{topic\.description\} count=\{topicSkills\.length\} cover="dark-cover" \/>/)
  assert.match(page, /topic\.introContent && <p className="sb-topic-intro">/)
  assert.match(page, /<b>Bundle<\/b>/)
  assert.match(page, />Back to Discover</)
  assert.match(boardCss, /\.topic-card\.is-large \{ min-height: 142px; \}/)
  assert.match(boardCss, /\.topic-body \{[^}]*-webkit-line-clamp: 2;/)
})

test('Discover topics are board topic cards; real categories fill in when there are no curated topics', () => {
  assert.match(page, /homeTopics\.map\(\(topic, index\) => <TopicCard key=\{topic\.id \|\| topic\.slug\} title=\{topic\.title\} body=\{topic\.description\} count=\{topic\.items\.length\} cover=\{topicCover\(index\)\}/)
  assert.match(page, /const categoryCards = homeTopics\.length === 0 \? homeCategories\.filter\(\(category\) => categoryCounts\[category\.name\] !== undefined\)/)
  assert.match(page, /onOpen=\{\(\) => openCatalog\(\{ category: category\.name \}\)\}/)
  assert.match(boardUi, /<span className="topic-badge">\{count\} \{count === 1 \? 'Skill' : 'Skills'\}<\/span>/)
  assert.match(boardCss, /\.topic-grid \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/)
  assert.doesNotMatch(boardCss, /backdrop-filter: blur\(8px\);\s*-webkit-backdrop-filter/)
})

test('list rows put the name, version, store badges and key beside each other, with category · uploader · users below', () => {
  const row = boardUi.slice(boardUi.indexOf('export function StoreRow('), boardUi.indexOf('export function StoreSkeleton('))
  assert.match(row, /<div className="sb-row-top">\s*<b className=\{`sb-name\$\{title\.mono \? ' mono' : ''\}`\}[^>]*>\{title\.primary\}<\/b>\s*\{skill\.version && <span className="chip mono">\{skill\.version\}<\/span>\}\s*<BoardBadges badges=\{skill\.marketplaceBadges\} \/>/)
  assert.match(row, /\{needsApiKey\(skill\.envDeps\) && <span className="chip chip-warn"/)
  assert.match(row, /\[skill\.category, uploader\(skill\), `\$\{formatStoreCount\(users\)\} users`\]/)
  // The name truncates first; the key and version chips never wrap onto their own line.
  assert.match(boardCss, /\.sb-name \{[^}]*overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;/)
})
