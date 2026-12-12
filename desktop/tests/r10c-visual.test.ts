import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { runInNewContext } from 'node:vm'
import { teamSkillCategories, matchesTeamPortal, teamSpotlight } from '../src/lib/team-portal.ts'
import { bareVersion, skillUpdateVersions } from '../src/lib/skill-update-visual.ts'
import { orderTeamSharedSkills } from '../src/lib/skill-library.ts'
import { captureScrollAnchor, restoreScrollAnchor } from '../src/lib/scroll-anchor.ts'
import { en, zhCN } from '../src/lib/i18n-dictionary.ts'
import { readTokens, colorValue, contrastRatio } from '../scripts/generate-design-tokens.mjs'
import type { LocalSkill } from '../src/store/index.ts'

const read = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const skill = (id: string, patch: Partial<LocalSkill> = {}): LocalSkill => ({ id, name: id, displayName: id, labels: [], version: '0.4.0', latestVersion: '0.4.0', installCount: 0, sources: [], agents: {}, installed: false, isOwn: false, acquisitionSource: 'team', envDeps: [], sharedTo: {}, versions: [], compatibleAgents: [], localPath: '', ...patch })

test('R10c scroll snapshot compensates row reflow and scrollport movement before paint', () => {
  let rowTop = 600
  const scroller = { parentElement: null, scrollHeight: 2000, clientHeight: 700, scrollTop: 400, isConnected: true, getBoundingClientRect: () => ({ top: 100, bottom: 800 }) }
  const row = { parentElement: scroller, dataset: { skillId: 'bottom' }, isConnected: true, getBoundingClientRect: () => ({ top: rowTop, bottom: rowTop + 70, height: 70 }) }
  const main = { querySelectorAll: () => [row], contains: (node: unknown) => node === row }
  const root = { querySelector: () => main } as unknown as HTMLElement
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: () => ({ overflowY: 'auto' }) })
  try {
    const snapshot = captureScrollAnchor(root, 'bottom')
    rowTop += 295
    restoreScrollAnchor(snapshot)
    assert.equal(scroller.scrollTop, 695)
    row.isConnected = false
    restoreScrollAnchor(snapshot)
    assert.equal(scroller.scrollTop, 695, 'disconnected rows never scroll a new view')
  } finally {
    if (previous) Object.defineProperty(globalThis, 'getComputedStyle', previous)
    else Reflect.deleteProperty(globalThis, 'getComputedStyle')
  }
})

test('R10c real-data search covers descriptions, authors, categories and tags; filters compose', () => {
  const item = skill('writer', { description: 'Proofread newsletters', authorName: 'Ada', category: 'Writing', labels: ['Writing', 'Email'], localPath: '/writer', installed: true, envDeps: [{ key: 'API_KEY', required: true, configured: true, sharePolicy: 'team', sharedTeams: [] }] })
  assert.deepEqual(teamSkillCategories(item), ['Writing', 'Email'])
  for (const query of ['writer', 'newsletters', 'ADA', 'writing', 'email']) assert.equal(matchesTeamPortal(item, query, 'Email', true), true, query)
  assert.equal(matchesTeamPortal(item, 'ada', 'Design', false), false)
  assert.equal(matchesTeamPortal(skill('no-key'), '', '', true), false)
  assert.deepEqual(orderTeamSharedSkills([item, skill('remote')], 'installed', 'latest').map(value => value.id), ['writer'])
})

test('R10c Spotlight uses actual install signals and updatedAt, falls back deterministically, handles 0–2 skills', () => {
  const items = [skill('b'), skill('a'), skill('c', { installCount: 9, updatedAt: '2026-12-11T00:00:00Z' })]
  assert.deepEqual(teamSpotlight(items).top.map(value => value.id), ['c', 'a', 'b'])
  assert.equal(teamSpotlight(items).recent[0].id, 'c')
  assert.deepEqual(teamSpotlight([]), { top: [], recent: [] })
  assert.equal(teamSpotlight(items.slice(0, 2)).recent.length, 2)
  assert.deepEqual(items.map(value => value.id), ['b', 'a', 'c'], 'sorting never mutates the cached directory')
})

test('R10c update display shares the real update predicate and strips only numeric v prefixes', () => {
  const local = skill('update', { localPath: '/update', acquisitionVersion: '0.3.0', latestVersion: '0.5.0', teamUpdateStatus: 'update_available' })
  assert.deepEqual(skillUpdateVersions(local), { current: '0.3.0', next: '0.5.0' })
  assert.equal(skillUpdateVersions({ ...local, teamUnshared: true }), null)
  assert.equal(skillUpdateVersions(skill('remote', { latestVersion: '0.5.0' })), null)
  assert.equal(bareVersion('v0.5.0'), '0.5.0')
  assert.equal(bareVersion('verified'), 'verified')
})

test('R10c VersionChip renders one merged chip with next at rest and a transform-only drum', () => {
  type Node = { type: string; props: { className?: string; children?: unknown; 'aria-label'?: string; tabIndex?: number } }
  const exports: { default?: (props: { current: string; next?: string }) => Node } = {}
  const source = ts.transpileModule(read('src/components/VersionChip.tsx'), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText
  runInNewContext(source, { exports, require: (name: string) => name === 'react/jsx-runtime' ? { jsx: (type: string, props: Node['props']) => ({ type, props }), jsxs: (type: string, props: Node['props']) => ({ type, props }) } : name.endsWith('/i18n.js') ? { useI18n() {}, t: (_key: string, values: { current: string; next: string }) => `${values.current} → ${values.next}` } : name.endsWith('/skill-update-visual.js') ? { bareVersion } : {} })
  const node = exports.default!({ current: 'v0.4.0', next: 'v0.5.0' })
  assert.equal(node.props.className, 'chip mono ver-odo')
  assert.equal(node.props.tabIndex, 0)
  assert.equal(node.props['aria-label'], '0.4.0 → 0.5.0')
  const serialized = JSON.stringify(node)
  assert.equal((serialized.match(/chip mono/g) ?? []).length, 1)
  assert.doesNotMatch(serialized, /v0\./)
  const css = read('src/components/VersionChip.css')
  assert.match(css, /translateY\(-14px\)/)
  assert.match(css, /prefers-reduced-motion: reduce/)
  assert.match(css, /\.ver-odo:focus-visible \.ver-odo-drum/)
  assert.match(css, /animation: version-roll 2\.2s infinite;/)
  assert.match(css, /@media \(hover: hover\) and \(pointer: fine\) \{\s*\.ver-odo:hover \.ver-odo-drum/)
  assert.doesNotMatch(css, /transition:[^;]*(?:height|width|top|margin)/)
})

test('R10c account is opaque Pearl/Obsidian wash with a frameless hero and one shell metrics strip', () => {
  const css = read('src/components/UserProfileModal.css')
  assert.doesNotMatch(css, /backdrop-filter|blur\(/)
  assert.match(css, /radial-gradient\(86% 46% at 14% 0%/)
  assert.match(css, /44%\), var\(--color-surface\)/)
  assert.match(css, /\.profile-stat-grid\s*\{[^}]*grid-template-columns: repeat\(3,[^}]*background: var\(--color-shell\)/s)
  assert.match(css, /\.profile-stat-tile:last-child \{ border-right: 0; \}/)
  assert.match(css, /1\.75px dashed var\(--color-warning\)/)
  assert.doesNotMatch(read('src/components/UserProfileModal.tsx'), /eyebrow/)
})

test('R10c portal and picker preserve three tiers, fixed rails, portal anchoring and sibling key controls', () => {
  const page = read('src/pages/TeamSharedPage.tsx')
  const picker = read('src/components/TeamSwitcher.tsx')
  const css = read('src/pages/TeamSharedPage.css')
  assert.ok(page.indexOf('className="tp-dash"') < page.indexOf('<TeamSpotlight'))
  assert.ok(page.indexOf('<TeamSpotlight') < page.indexOf('className="tp-catalog-sec"'))
  assert.match(page, /\[spotlightCollapsed, setSpotlightCollapsed\] = useState\(false\)/)
  assert.doesNotMatch(page, /setSpotlightExpanded|spotlightExpanded === null/)
  assert.match(page, /aria-label=\{t\("Clear search"\)\}/)
  assert.match(css, /grid-template-columns: 42px 22px 18px/)
  assert.match(css, /@container teampane \(max-width: 740px\)/)
  assert.match(picker, /<AnchoredPopover/)
  assert.match(picker, /localStorage\.setItem\(storageKey/)
  assert.match(picker, /saved.key === storageKey/)
  for (const file of ['pages/TeamSharedPage.tsx', 'components/TeamSwitcher.tsx', 'components/SkillLibraryList.tsx', 'components/TeamSpotlight.tsx']) {
    const source = ts.createSourceFile(file, read(`src/${file}`), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    function visit(node: ts.Node, buttonDepth = 0): void {
      const button = ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === 'button'
      assert.ok(!button || buttonDepth === 0, `nested button in ${file}`)
      ts.forEachChild(node, child => visit(child, buttonDepth + Number(button)))
    }
    visit(source)
  }
})

test('R10c update visuals, AA color pairs and EN/zh-CN dictionary parity', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zhCN).sort())
  assert.equal(zhCN.Keys, '钥匙')
  const tokens = readTokens()
  for (const theme of ['light', 'dark']) for (const surface of ['surface', 'shell', 'surface-sunken']) {
    assert.ok(contrastRatio(colorValue(tokens, 'ink-muted', theme), colorValue(tokens, surface, theme)) >= 4.5, `${theme} ${surface}`)
  }
  assert.ok(contrastRatio(colorValue(tokens, 'warning', 'light'), colorValue(tokens, 'warning-tint', 'light')) >= 4.5)
  const global = read('src/styles/global.css')
  assert.match(global, /\.avatar-update-dot \{[^}]*top: -3px; right: -3px;[^}]*border-radius: 50%/)
  assert.match(global, /\.btn\.btn-iris \{ background: var\(--color-iris\); color: var\(--color-on-obsidian\)/)
  assert.match(read('src/components/SkillLibraryList.tsx'), /skillUpdateVersions\(skill\) && <span className="avatar-update-dot"/)
  assert.match(read('src/components/SkillDetailSheet.tsx'), /hasUpdate=\{Boolean\(updateVisual\)\}/)
  assert.doesNotMatch(read('src/components/SkillLibraryList.css'), /hover[^}]*animation-duration/)
})
