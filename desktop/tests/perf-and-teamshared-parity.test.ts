import assert from 'node:assert/strict'
import { readdirSync, statSync } from 'node:fs'
import { readFileSync } from './helpers/english-ui-source.ts'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const src = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name)
    return statSync(full).isDirectory() ? walk(full) : /\.tsx?$/.test(name) ? [full] : []
  })
}

test('no component subscribes to the whole store (every set() would re-render it)', () => {
  const root = fileURLToPath(new URL('../src', import.meta.url))
  const offenders = walk(root).filter(file => /\buseStore\(\)/.test(readFileSync(file, 'utf8')))
  assert.deepEqual(offenders, [])
})

test('library rows are memoized and receive a stable handler facade', () => {
  const list = src('components/SkillLibraryList.tsx')
  assert.match(list, /const SkillLibraryRow = memo\(function SkillLibraryRow/)
  assert.match(list, /const rowHandlers = useMemo<RowHandlers>/)
  // Inspector reflow needs the real heights of preceding rows; estimated
  // content-visibility heights changed scroll range on a bottom-row click.
  assert.doesNotMatch(src('components/SkillLibraryList.css'), /content-visibility: auto/)
  assert.match(src('pages/SkillsPage.tsx'), /const startCloudBatch = useCallback/)
})

test('route pages and the sidebar are memoized so App-level store updates do not cascade', () => {
  for (const file of ['pages/SkillsPage.tsx', 'pages/AgentsPage.tsx', 'pages/TeamSharedPage.tsx', 'pages/TeamsPage.tsx', 'pages/MarketplacePage.tsx', 'components/Sidebar.tsx']) {
    assert.match(src(file), /export default memo\(/, file)
  }
})

test('the always-on aggregate status strip is gone; only the obsidian batch bar shows, and only with a selection', () => {
  assert.doesNotMatch(src('App.tsx'), /AccountSwitchBanner/)
  const list = src('components/SkillLibraryList.tsx')
  assert.match(list, /selection\.ids\.length >= 2 && batchBarTarget && createPortal\(<MotionSurface><div className="batch-bar"/)
  assert.doesNotMatch(list, /local-selection-toolbar/)
  const css = src('styles/app.css')
  assert.match(css, /\.batch-bar \{[^}]*border-radius: 999px;[^}]*padding: 6px 8px 6px 14px;[^}]*box-shadow: var\(--shadow-obsidian\)/)
})

test('Discussion is the compact v2.3 form: count in title, pill input, round arrow-up post', () => {
  const full = src('components/SkillDetailSheet.tsx')
  assert.doesNotMatch(full, /Team discussion — type @ to mention members/)
  const compact = full.slice(full.indexOf('const commentCount'), full.indexOf('{deleting && <ConfirmModal', full.indexOf('const commentCount')))
  assert.doesNotMatch(compact, /EmptyState/)
  assert.match(compact, /<div className="insp-sec-title"><span>Discussion<\/span>\{!loading && <span>\{commentCount\}<\/span>\}<\/div>/)
  assert.match(compact, /<MentionComposer singleLine /)
  assert.match(compact, /Reply with @mention…/)
  assert.match(compact, /className="ico-btn sm active" aria-label="Post comment"[^]*?<Icon name="arrow-up" size=\{13\} \/>/)
  const composer = src('components/MentionComposer.tsx')
  assert.match(composer, /event\.key === 'Enter' && !event\.nativeEvent\.isComposing/)
})
