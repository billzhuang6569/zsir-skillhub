import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const css = read('styles/app.css')
const source = read('components/InspectorPresence.tsx')

type Tree = { type: unknown; props: Record<string, unknown> }
type Effect = { deps: unknown[]; cleanup?: () => void }
function presenceFixture(reduced = false) {
  const slots: unknown[] = []
  const effects: Array<() => void> = []
  const timers = new Map<number, { callback: () => void; delay: number }>()
  let cursor = 0, dirty = false, timerId = 0, focused = false, active = true
  const panel = { inert: false, contains: (target: unknown) => target === 'inside' }
  const react = {
    createContext: () => ({ Provider: 'provider' }),
    useContext: () => active,
    useState: (initial: unknown) => {
      const index = cursor++
      if (!(index in slots)) slots[index] = initial
      return [slots[index], (next: unknown) => { if (slots[index] !== next) { slots[index] = next; dirty = true } }]
    },
    useRef: (initial: unknown) => {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useLayoutEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
      const index = cursor++, previous = slots[index] as Effect | undefined
      if (!previous || deps.some((value, i) => value !== previous.deps[i])) {
        effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() } })
      }
    },
  }
  const jsx = (type: unknown, props: Record<string, unknown>, key?: unknown): Tree => ({ type, props: { ...props, key } })
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports: { default?: (props: Record<string, unknown>) => Tree; useInspectorDismiss?: (close: () => void) => boolean } = {}
  new Function('require', 'exports', 'window', 'document', output)(
    (name: string) => name === 'react' ? react : { jsx, jsxs: jsx }, exports,
    { matchMedia: () => ({ matches: reduced }), setTimeout: (callback: () => void, delay: number) => { timers.set(++timerId, { callback, delay }); return timerId }, clearTimeout: (id: number) => timers.delete(id) },
    { activeElement: 'inside', getElementById: () => ({ focus: () => { focused = true } }) },
  )
  return {
    timers, panel,
    focused: () => focused,
    render(open: boolean, children: unknown = 'skill'): Tree {
      let tree: Tree
      do { dirty = false; cursor = 0; effects.length = 0; tree = exports.default!({ open, children, resizer: 'resizer' }) } while (dirty)
      ;(tree.props.ref as { current: unknown }).current = panel
      while (effects.length) effects.shift()!()
      return tree
    },
    dismiss(close: () => void): boolean { active = false; cursor = 0; const result = exports.useInspectorDismiss!(close); while (effects.length) effects.shift()!(); return result },
  }
}
const contents = (tree: Tree): unknown => ((tree.props.children as Tree[])[1]).props.children

test('open/close changes state only once, retains real content inert during exit, then removes it', () => {
  const fixture = presenceFixture()
  fixture.render(false)
  let calls = 0
  const skill = { action: () => calls++ }
  const opened = fixture.render(true, skill)
  assert.equal(opened.props.className, 'inspector-wrap open')
  assert.equal(fixture.panel.inert, false)
  assert.equal(contents(opened), skill)
  ;(contents(opened) as typeof skill).action()
  assert.equal(calls, 1)
  assert.equal(fixture.timers.size, 0)
  fixture.render(true, skill)
  assert.equal(fixture.timers.size, 0)
  const closed = fixture.render(false, null)
  assert.equal(closed.props.className, 'inspector-wrap')
  assert.equal(closed.props['aria-hidden'], true)
  assert.equal(fixture.panel.inert, true)
  assert.equal(fixture.focused(), true)
  assert.equal(contents(closed), skill)
  assert.equal((closed.props.children as unknown[])[0], false)
  assert.equal([...fixture.timers.values()][0].delay, 220)
  ;(closed.props.onTransitionEnd as (event: unknown) => void)({ target: 'panel', currentTarget: 'panel', propertyName: 'transform' })
  assert.equal(contents(fixture.render(false, null)), null)
})

test('reopening cancels stale exit and remounts content; reduced motion retains only a brief fade', () => {
  const fixture = presenceFixture()
  const first = fixture.render(true, 'old')
  fixture.render(false, null)
  const reopened = fixture.render(true, 'new')
  assert.equal(contents(reopened), 'new')
  assert.equal(fixture.timers.size, 0)
  assert.notEqual((reopened.props.children as Tree[])[1].props.key, (first.props.children as Tree[])[1].props.key)
  fixture.render(false)
  ;[...fixture.timers.values()][0].callback()
  assert.equal(contents(fixture.render(false)), null)
  const reduced = presenceFixture(true)
  reduced.render(true)
  reduced.render(false)
  assert.equal([...reduced.timers.values()][0].delay, 80)
})

test('sheet-owned portals call their close handlers and cannot remain active during exit', () => {
  let closed = 0
  assert.equal(presenceFixture().dismiss(() => closed++), false)
  assert.equal(closed, 1)
  assert.match(read('components/FocusTrapDialog.tsx'), /useInspectorDismiss\(onEscape\)/)
  assert.match(read('components/FocusTrapDialog.tsx'), /if \(!inspectorActive\) return null/)
  assert.match(read('components/SkillTagPopover.tsx'), /if \(!inspectorActive\) return null/)
  assert.match(read('components/SkillDetailSheet.tsx'), /manageMenuOpen && inspectorActive && createPortal/)
})

test('workspace width changes synchronously, panel only transforms/fades, resizing and reduced motion are instant', () => {
  assert.doesNotMatch(css, /transition:\s*padding-right/)
  assert.match(read('App.tsx'), /<ScrollStableWorkspace/)
  assert.match(css, /\.inspector-wrap\s*\{[^}]*transition: transform 220ms var\(--ease-drawer\), opacity 170ms ease/s)
  assert.match(css, /\.app-workspace\.inspector-open \{ padding-right:/)
  assert.match(css, /\.app-workspace\.inspector-resizing \{ transition: none/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.app-workspace, \.inspector-wrap \{ transition: none/)
  assert.doesNotMatch(css, /transition:\s*all\b/)
  assert.doesNotMatch(source, /scroll|requestAnimationFrame|getBoundingClientRect|offsetWidth/)
  assert.match(read('App.tsx'), /resizer=\{workspaceSkillSheet &&/)
  assert.match(read('App.tsx'), /localSkillWorkspace && <LocalSkillPreviewPanel/)
  assert.match(read('App.tsx'), /!localSkillWorkspace && <InspectorPresence/)
  assert.match(css, /\.app-workspace\.local-preview-workspace \{ transition: none/)
})

for (const [file, list] of [['pages/SkillsPage.tsx', 'filtered'], ['pages/TeamSharedPage.tsx', 'filteredSkills']]) {
  test(`${file}: explicit close survives filtering/sorting; first entry and disappearing selection still select`, () => {
    const page = read(file)
    const ast = ts.createSourceFile(file, page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    let effect = ''
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' && node.arguments[0]?.getText(ast).includes('const firstSkill =')) effect = node.arguments[0].getText(ast)
      ts.forEachChild(node, visit)
    }
    visit(ast)
    assert.ok(effect)
    const initialSkillSelected = { current: false }
    const selects: string[] = []
    const execute = (sheet: unknown, ids: string[]): void => {
      new Function(list!, 'sheet', 'initialSkillSelected', 'openSkillSheet', 'closeSheet', 'skillReveal', 'skillTab', 'isLoadingSkills', 'cloudLoading', 'pendingCommentNavigation', 'loading', 'refreshing', `(${effect})()`)(ids.map(id => ({ id })), sheet, initialSkillSelected, (id: string) => selects.push(id), () => {}, false, 'skillhub', false, false, false, false, false)
    }
    execute(null, ['a', 'b'])
    assert.deepEqual(selects, ['a'])
    execute(null, ['b', 'a'])
    execute(null, [])
    execute(null, ['b'])
    assert.deepEqual(selects, ['a'])
    execute({ kind: 'skill', skillId: 'a' }, ['b'])
    assert.deepEqual(selects, ['a', 'b'])
  })
}
