import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('presence retains the actual subtree through exit and cancels removal on reopen', () => {
  const slots: unknown[] = []
  let cursor = 0, reduced = false, parentPresent = true
  let pending: (() => void) | undefined, delay = 0, cleanup: (() => void) | undefined
  let effect: (() => (() => void) | void) | undefined
  const hooks = {
    createContext: () => ({ Provider: 'provider' }), useContext: () => parentPresent,
    useRef: (initial: unknown) => { const slot = cursor++; return slots[slot] ??= { current: initial } },
    useState: (initial: unknown) => { const slot = cursor++; if (!(slot in slots)) slots[slot] = initial; return [slots[slot], (value: unknown) => { slots[slot] = value }] },
    useLayoutEffect: (next: typeof effect) => { effect = next },
    cloneElement: (node: { props: object }, props: object) => ({ ...node, props: { ...node.props, ...props } }),
  }
  type Element = { props: { children: unknown; value: boolean; 'data-motion-presence'?: string; inert?: string; 'aria-hidden'?: boolean } }
  const exported: { default?: (props: { children: unknown }) => Element; MotionSurface?: (props: { children: Element }) => Element } = {}
  const code = ts.transpileModule(read('components/MotionPresence.tsx'), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText
  runInNewContext(code, { exports: exported, require: (id: string) => id === 'react' ? hooks : { jsx: (_type: unknown, props: object) => ({ props }) }, window: { matchMedia: () => ({ matches: reduced }), setTimeout: (fn: () => void, ms: number) => { pending = fn; delay = ms; return 1 }, clearTimeout: () => { pending = undefined } } })
  const render = (children: unknown): Element => { cursor = 0; return exported.default!({ children }) }
  const commit = (): void => { cleanup?.(); cleanup = effect?.() || undefined }
  const first = { type: 'real-dialog', props: { children: 'original' } }
  assert.equal(render(first).props.children, first); commit()
  assert.equal(render(null).props.children, first); commit()
  assert.equal(delay, 200)
  const replacement = { type: 'real-dialog', props: { children: 'replacement' } }
  assert.equal(render(replacement).props.children, replacement); commit()
  assert.equal(pending, undefined, 'reopening cancels stale cleanup')
  parentPresent = false
  assert.equal(render(replacement).props.value, false, 'nested presence respects parent exit')
  const surface = exported.MotionSurface!({ children: first as Element })
  assert.equal(surface.props['data-motion-presence'], 'exiting')
  assert.equal(surface.props.inert, '')
  assert.equal(surface.props['aria-hidden'], true)
  parentPresent = true; reduced = true
  render(null); commit()
  assert.equal(delay, 80)
  pending!()
  assert.equal(render(null).props.children, null)
})

test('Spotlight preference is manual and disclosures retain accessible content', () => {
  const page = read('pages/TeamSharedPage.tsx')
  assert.equal((page.match(/setSpotlightCollapsed\(/g) ?? []).length, 1)
  assert.match(page, /onToggle=\{\(\) => setSpotlightCollapsed\(value => !value\)\}/)
  assert.doesNotMatch(page, /setSpotlightExpanded|filterActive : !spotlight/)
  const spotlight = read('components/TeamSpotlight.tsx')
  assert.doesNotMatch(spotlight, /if \(collapsed\) return|!collapsed &&/)
  assert.match(spotlight, /<Collapse collapsed=\{collapsed\}/)
  const disclosure = read('components/Collapse.tsx')
  assert.match(disclosure, /\.inert = collapsed/)
  assert.match(disclosure, /aria-hidden=\{collapsed\}/)
  const groups = read('components/SkillTagGroups.tsx')
  assert.match(groups, /motionResetKey=\{`\$\{selectionResetKey\}:\$\{groupId\}:\$\{isCollapsed\}`\}/)
})

test('app motion has bounded durations, compositor entries, precise transitions and pointer-aware hover', () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(item => item.isDirectory() ? walk(resolve(dir, item.name)) : [resolve(dir, item.name)])
  for (const file of walk(fileURLToPath(new URL('../src/', import.meta.url))).filter(path => path.endsWith('.css'))) {
    const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(css, /transition:\s*all\b|\bease-in(?!-out)\b|scale\(0\)/, file)
    for (const declaration of css.matchAll(/(?:animation|transition)(?:-duration)?:\s*([^;{}]+)/g)) {
      // Loading indicators, approved loops and the deliberate 800ms hold are exceptions.
      const approvedLoop = basename(file) === 'VersionChip.css' && declaration[1].trim() === 'version-roll 2.2s infinite'
        || basename(file) === 'SkillLibraryList.css' && declaration[1].trim() === 'aura-spin 8s linear infinite'
        || basename(file) === 'Taxonomy.css' && /^catHoldRingGrow 500ms linear forwards$|^unmPathPan var\(--unm-dur, 4\.8s\) ease-in-out infinite$/.test(declaration[1].trim())
      if (approvedLoop || /\b(?:spin|avatar-uploader-spin|sh-avatar-spin|key-flow)\b/.test(declaration[1])) continue
      for (const time of declaration[1].matchAll(/([.\d]+)(ms|s)\b/g)) assert.ok(Number(time[1]) * (time[2] === 's' ? 1000 : 1) < 300, `${file}: ${declaration[0]}`)
    }
    const blocks: string[] = []
    for (const token of css.matchAll(/([^{}]+)\{|\}/g)) {
      if (token[0] === '}') { blocks.pop(); continue }
      const selector = token[1].trim()
      if (selector.includes(':hover')) assert.ok(blocks.some(parent => /@media.*hover:\s*hover.*pointer:\s*fine/.test(parent)), `${file}: ${selector}`)
      blocks.push(selector)
    }
  }
  const css = read('styles/motion.css')
  assert.match(css, /rowEnter 200ms var\(--ease-out\)/)
  assert.match(css, /translateY\(6px\)/)
  assert.match(css, /grid-template-rows 220ms var\(--ease-out\)/)
  assert.match(css, /transition: transform 220ms var\(--ease-drawer\)/)
  assert.match(css, /cmdk-layer[^]*transition: none !important/)
  assert.doesNotMatch(read('components/MotionList.tsx'), /selectedSkillId|sheet\?\.|pointer-events/)
})

test('owner-approved version and shared-avatar loops remain continuous with reduced-motion fallbacks', () => {
  const version = read('components/VersionChip.css')
  assert.equal((version.match(/animation: version-roll 2\.2s infinite;/g) ?? []).length, 2)
  assert.match(version, /@media \(hover: hover\) and \(pointer: fine\) \{\s*\.ver-odo:hover \.ver-odo-drum \{ animation: version-roll 2\.2s infinite;/)
  assert.match(version, /@media \(prefers-reduced-motion: reduce\) \{\s*\.ver-odo-drum \{ animation: none !important;/)
  const avatar = read('components/SkillLibraryList.css')
  assert.match(avatar, /\.skill-av\.shared::after \{[^}]*animation: aura-spin 8s linear infinite;/)
  assert.match(avatar, /@media \(prefers-reduced-motion: reduce\)[^]*\.skill-av\.shared::after \{ animation: none; \}/)
  assert.doesNotMatch(avatar, /\.skill-av[^{}]*:hover[^{}]*::after\s*\{[^}]*\b(?:padding|inset|animation):/)
})
