import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { STAGGER_LIMIT, staggerDelay, tabEnterClass } from '../src/lib/motion.ts'

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

// Execute the real TSX with a small hook host, so direction/state and row writes
// are tested without adding a DOM test dependency to the shipping app.
function hookHost(path: string, extras: Record<string, unknown> = {}) {
  const slots: unknown[] = []
  let cursor = 0
  let effects: Array<() => void> = []
  const hooks = {
    useState: (initial: unknown) => {
      const slot = cursor++
      if (!(slot in slots)) slots[slot] = initial
      return [slots[slot], (value: unknown) => { slots[slot] = value }]
    },
    useRef: (initial: unknown) => {
      const slot = cursor++
      if (!(slot in slots)) slots[slot] = { current: initial }
      return slots[slot]
    },
    useLayoutEffect: (effect: () => void) => { effects.push(effect) },
  }
  const exported: Record<string, (props: Record<string, unknown>) => { props: Record<string, unknown> }> = {}
  const jsx = (_type: unknown, props: Record<string, unknown>) => ({ props })
  const source = ts.transpileModule(read(path), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText
  runInNewContext(source, {
    exports: exported,
    require: (name: string) => name === 'react' ? hooks : name === 'react/jsx-runtime' ? { jsx } : name.endsWith('motion.js') ? { STAGGER_LIMIT, staggerDelay, tabEnterClass } : extras[name],
    ...extras,
  })
  return {
    render(props: Record<string, unknown>) { cursor = 0; effects = []; return exported.default(props) },
    commit() { effects.forEach(effect => effect()) },
  }
}

test('panel entries follow option order, preserve direction, and restart consecutive same-direction changes', () => {
  const host = hookHost('components/MotionPanel.tsx')
  assert.equal(host.render({ index: 0, className: 'panel' }).props.className, 'panel ')
  const right = host.render({ index: 1 }).props
  assert.match(String(right.className), /tab-enter-r/)
  const nextRight = host.render({ index: 2 }).props
  assert.match(String(nextRight.className), /tab-enter-r/)
  assert.notEqual(right['data-motion-phase'], nextRight['data-motion-phase'])
  assert.match(String(host.render({ index: 0 }).props.className), /tab-enter-l/)
  assert.equal(tabEnterClass(2, 2), '')
  assert.match(read('App.tsx'), /className=\{`app-main view-enter \$\{navigationEntry.className\}`\}/)
  assert.match(read('pages/SkillsPage.tsx'), /index=\{\['skillhub', 'tags', 'local'\]\.indexOf\(skillTab\)\}/)
})

test('60-row lists only measure/animate the first 8, skip offscreen rows, and never replay on ordinary render or scroll', () => {
  class Row {
    reads = 0
    writes = 0
    classes = new Set<string>()
    style = { setProperty: (_key: string, _value: string): void => { this.writes++ } }
    classList = { remove: (...values: string[]): void => { values.forEach(value => this.classes.delete(value)) }, add: (value: string): void => { this.classes.add(value) } }
    top: number
    constructor(top: number) { this.top = top }
    getBoundingClientRect() { this.reads++; return { top: this.top, bottom: this.top + 30, height: 30 } }
  }
  const rows = Array.from({ length: 60 }, (_, index) => new Row(index * 40))
  const host = hookHost('components/MotionList.tsx', {
    HTMLElement: Row, window: { innerHeight: 250 },
    './MotionPanel.js': { useTabEntry: () => ({ className: '', phase: false }) },
  })
  const render = (resetKey: string): void => {
    const element = host.render({ resetKey, children: rows })
    ;(element.props.ref as { current: unknown }).current = { children: rows, closest: () => null }
    host.commit()
  }
  render('all')
  assert.equal(rows.filter(row => row.classes.size).length, 7)
  assert.equal(rows.slice(STAGGER_LIMIT).reduce((sum, row) => sum + row.reads + row.writes, 0), 0)
  const writes = rows.map(row => row.writes)
  rows[7].top = 20 // Scrolling brings a previously offscreen row into view.
  render('all')
  assert.deepEqual(rows.map(row => row.writes), writes)
  render('filtered')
  assert.equal(rows[7].writes, 1)
  assert.ok(rows[0].classes.has('row-enter-alt'))
  assert.equal(staggerDelay(7), 210)
  assert.equal(staggerDelay(8), null)
  assert.equal(staggerDelay(59), null)
})

test('CSS avoids layout transitions and supplies compositor entries plus reduced-motion fades', () => {
  const walk = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(resolve(directory, entry.name)) : [resolve(directory, entry.name)])
  const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url))
  for (const path of walk(sourceRoot).filter(path => path.endsWith('.css'))) {
    const css = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(css, /transition:\s*all\b/, path)
    assert.doesNotMatch(css, /transition:[^;{}]*\b(?:height|width|max-height|max-width|margin(?:-\w+)?|padding(?:-\w+)?|flex-basis)\s/, path)
  }
  const css = read('styles/motion.css')
  assert.match(css, /viewFadeIn 170ms var\(--ease-out\)/)
  assert.match(css, /tabSlideR 175ms var\(--ease-out\)/)
  assert.match(css, /tabSlideL 175ms var\(--ease-out\)/)
  assert.match(css, /surfaceEnter 200ms var\(--ease-out\)/)
  assert.match(css, /surfaceEnter 150ms var\(--ease-out\)/)
  assert.match(css, /@starting-style/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*motionFade 50ms[\s\S]*transform: none !important/)
  assert.doesNotMatch(css, /scale\(0\)/)
  for (const keyframes of css.matchAll(/@keyframes\s+(\w+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
    const properties = [...keyframes[2].matchAll(/([\w-]+):/g)].map(match => match[1])
    assert.ok(properties.every(property => property === 'transform' || property === 'opacity'), keyframes[1])
  }
})
