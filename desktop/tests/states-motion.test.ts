// Design System v2 (Pearl & Obsidian): app-wide empty/error/loading states, emil-design-eng
// motion tokens, strict CSS hygiene (zero hardcoded hex, zero transition:all), reduced motion, and a11y.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CLEAR_FILTERS_LABEL, EMPTY_COPY, LOADING_COPY, LOAD_FAILED_TITLE, RETRY_LABEL, loadFailedMessage } from '../src/lib/state-copy.ts'
import { KEYS_EMPTY_COPY } from '../src/lib/keys.ts'
import { colorValue, contrastRatio, readTokens } from '../scripts/generate-design-tokens.mjs'
import { LEGACY_TOKEN_PATTERN } from './legacy-token-names.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')
const stripCssComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name)
  return statSync(path).isDirectory() ? walk(path) : [path]
})
const sourceFiles = walk(resolve(desktopRoot, 'src')).filter((path) => /\.(css|tsx?|json)$/.test(path))
const componentCssFiles = sourceFiles.filter((file) => file.endsWith('.css') && !file.endsWith('design-tokens.css'))

test('no legacy token, --tsh- alias, Manrope or legacy SaaS blue anywhere under desktop/src', () => {
  const forbidden = /--tsh-|Manrope|#3574f0|#1859e6|--accent\b|--ink2|--line2/i
  for (const path of sourceFiles) {
    const source = readFileSync(path, 'utf8')
    const where = relative(desktopRoot, path)
    assert.doesNotMatch(source, forbidden, where)
    assert.doesNotMatch(source, LEGACY_TOKEN_PATTERN, `${where} uses a deprecated var(--…) alias`)
    assert.doesNotMatch(source, /tsh-tokens|store-tokens/, where)
  }
  assert.equal(existsSync(resolve(desktopRoot, 'src/styles/store-tokens.css')), false)
  const tokensCss = read('src/styles/design-tokens.css')
  assert.doesNotMatch(tokensCss, /Legacy names|var\(--/)
  assert.equal((JSON.parse(read('design-tokens.json')) as { legacy?: unknown }).legacy, undefined)
})

test('strict v2 CSS hygiene: zero hardcoded hex colors and zero transition:all / shorthand transitions', () => {
  for (const path of componentCssFiles) {
    const where = relative(desktopRoot, path)
    const css = stripCssComments(readFileSync(path, 'utf8'))
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${where} contains hardcoded hex color`)
    assert.doesNotMatch(css, /transition:\s*all\b/i, `${where} uses forbidden transition: all`)
    assert.doesNotMatch(css, /transition:\s*\.?\d+m?s\s*;/i, `${where} uses shorthand transition without explicit properties`)
    assert.doesNotMatch(css, /cubic-bezier\(/, `${where} hardcodes a cubic-bezier instead of motion tokens`)
  }
})

test('state copy: concise English-first empty states, Retry, Reset Filters, and Failed to load', () => {
  assert.equal(RETRY_LABEL, 'Retry')
  assert.equal(CLEAR_FILTERS_LABEL, 'Reset Filters')
  assert.equal(LOAD_FAILED_TITLE, 'Failed to load')
  assert.equal(loadFailedMessage('Teams', ' Network timeout '), 'Teams failed to load: Network timeout')
  assert.equal(loadFailedMessage('Key vault'), 'Key vault failed to load')
  assert.equal(loadFailedMessage('', null), 'Failed to load')
  for (const [name, copy] of Object.entries(EMPTY_COPY)) {
    assert.ok(copy.title.length > 0 && !/[。.]$/.test(copy.title), `${name} title is a short statement`)
    assert.match(copy.hint, /\.$/, `${name} hint ends cleanly with a period`)
    assert.notEqual(copy.title, copy.hint, name)
  }
  assert.ok(KEYS_EMPTY_COPY.includes(EMPTY_COPY.keysNone.title))
  for (const label of Object.values(LOADING_COPY)) assert.match(label, /…$/)
})

const STATEFUL = [
  'src/pages/SkillsPage.tsx', 'src/pages/TeamsPage.tsx', 'src/pages/TeamSharedPage.tsx', 'src/pages/MarketplacePage.tsx',
  'src/pages/KeysPage.tsx', 'src/pages/KeyVaultPage.tsx', 'src/components/SkillDetailSheet.tsx', 'src/components/TeamDetailSheet.tsx',
  'src/components/NotificationCenter.tsx', 'src/components/store/StoreFeed.tsx',
]

test('pages with empty / error / loading states use the shared copy helper, not inline sentences or spinners', () => {
  for (const path of STATEFUL) {
    const source = read(path)
    assert.match(source, /from '(?:\.\.\/)+lib\/state-copy\.js'/, `${path} imports lib/state-copy`)
    assert.doesNotMatch(source, /className="loading-block/, `${path} still renders a spinner loading block`)
  }
})

test('the shared views render EmptyState, LoadError, and SkeletonBlock cleanly', () => {
  const views = read('src/components/StateViews.tsx')
  assert.match(views, /<h3>\{copy\.title\}<\/h3>\s*<p>\{copy\.hint\}<\/p>\s*\{children\}/)
  assert.match(views, /role="alert"[^]*\{message\}[^]*onClick=\{onRetry\}>\{t\(RETRY_LABEL\)\}<\/button>/)
  assert.match(views, /role="status" aria-live="polite" data-skeleton=\{layout\}>\s*<span className="sr-only">\{label\}<\/span>/)
  assert.doesNotMatch(views, /spin-icon/)
  const storeBoard = read('src/components/store/StoreBoard.tsx')
  assert.match(storeBoard, /import \{ Skeleton \} from '\.\.\/StateViews\.js'/)
})

test('skeleton: brief shared fade, static under reduced motion', () => {
  const css = read('src/components/StateViews.css')
  assert.match(css, /\.skeleton \{[^}]*background: var\(--color-surface-sunken\);[^}]*animation: motionFade 200ms var\(--ease-out\);/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.skeleton \{ animation: none; \}/)
})

test('emil-design-eng motion tokens, interruptible toasts, and reduced motion rules', () => {
  const tokens = read('src/styles/design-tokens.css')
  assert.match(tokens, /--dur-fast: 140ms;/)
  assert.match(tokens, /--dur-glider: 170ms;/)
  assert.match(tokens, /--dur-ui: 190ms;/)
  assert.match(tokens, /--dur-drawer: 220ms;/)
  assert.match(tokens, /--ease-out: cubic-bezier\(0\.23, 1, 0\.32, 1\);/)
  assert.match(tokens, /--ease-drawer: cubic-bezier\(0\.32, 0\.72, 0, 1\);/)

  const global = read('src/styles/global.css')
  assert.match(global, /@property --aura-angle/)
  assert.match(global, /\.pop-in \{ animation: pop var\(--dur-ui\) var\(--ease-out\); \}/)
  assert.match(global, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(global, /\.spin, \.spin-icon \{ animation: none !important; \}/)

  const toastTsx = read('src/components/Toast.tsx')
  const toastCss = read('src/components/Toast.css')
  assert.match(toastTsx, /export const TOAST_EXIT_MS = 220/)
  assert.match(toastCss, /transition: transform 220ms var\(--ease-out\), opacity 180ms ease;/)
})

test('focus: every interactive element gets the 2px iris ring; skip link and FocusTrapDialog intact', () => {
  const global = read('src/styles/global.css')
  assert.match(global, /:where\(a\[href\], button, input, select, textarea, summary, \[tabindex\]:not\(\[tabindex="-1"\]\),[^)]*\[role="tab"\][^)]*\):focus-visible \{\n\s*outline: 2px solid var\(--color-iris\);\n\s*outline-offset: 2px;/)
  assert.match(global, /\.skip-link:focus \{ top: var\(--space-3\); \}/)
  const app = read('src/App.tsx')
  assert.match(app, /<main\b[^>]*className=\{`app-main view-enter \$\{navigationEntry.className\}`\}[^>]*id="main-content" tabIndex=\{-1\}>/)
  for (const path of sourceFiles.filter((file) => file.endsWith('.tsx') && !file.endsWith('FocusTrapDialog.tsx'))) {
    const modal = (readFileSync(path, 'utf8').match(/<[a-z]+\b[^>]*\brole="dialog"[^>]*>/g) ?? []).filter((tag) => !tag.includes('aria-modal="false"'))
    assert.deepEqual(modal, [], `${relative(desktopRoot, path)} hand-rolls a dialog without the focus trap`)
  }
})

test('icon-only buttons carry an aria-label', () => {
  const iconOnly = /<button\b((?:[^>]|=>)*?)>\s*<(?:Icon|StoreIcon)\b[^>]*\/>\s*<\/button>/g
  for (const path of sourceFiles.filter((file) => file.endsWith('.tsx'))) {
    const source = readFileSync(path, 'utf8')
    for (const match of source.matchAll(iconOnly)) {
      assert.match(match[1] ?? '', /aria-label(?:ledby)?=/, `${relative(desktopRoot, path)}: ${match[0].slice(0, 120)}`)
    }
  }
})

test('iris focus ring reaches WCAG 3:1 contrast against shell, surface, and surface-sunken in both themes', () => {
  const tokens = readTokens()
  for (const theme of ['light', 'dark'] as const) {
    for (const background of ['surface', 'shell', 'surface-sunken']) {
      const ratio = contrastRatio(colorValue(tokens, 'iris', theme), colorValue(tokens, background, theme))
      assert.ok(ratio >= 3, `focus ring on ${background} (${theme}) is ${ratio.toFixed(2)}:1`)
    }
  }
})
