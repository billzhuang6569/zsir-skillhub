import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import ts from 'typescript'

type Element = ReactElement<Record<string, unknown>>
const elements = (node: ReactNode): Element[] => Children.toArray(node).flatMap(child => isValidElement<Record<string, unknown>>(child) ? [child, ...elements(child.props.children as ReactNode)] : [])

test('account switch clears undo, stale rendered buttons and late old-account toasts stay inert', async () => {
  const state = { activeSpace: { spaceId: 'official', generation: 1 }, currentUser: { id: 'A' }, spacePending: false }
  const subscribers = new Set<(next: typeof state, previous: typeof state) => void>()
  const useStore = { getState: () => state, subscribe: (listener: (next: typeof state, previous: typeof state) => void) => { subscribers.add(listener); return () => subscribers.delete(listener) } }
  const compile = (file: string): string => ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const scope: Record<string, Function> = {}
  new Function('require', 'exports', compile('lib/session-scope.ts'))(() => ({ useStore }), scope)
  const values: unknown[] = []
  const cleanups: Array<() => void> = []
  let cursor = 0, cleared = 0
  const react = {
    useState: (initial: unknown) => { const index = cursor++; if (!(index in values)) values[index] = initial; return [values[index], (value: unknown) => { values[index] = typeof value === 'function' ? value(values[index]) : value }] },
    useRef: (initial: unknown) => { const index = cursor++; return values[index] ??= { current: initial } },
    useEffect: (effect: () => () => void) => { const index = cursor++; if (!(index in values)) { values[index] = true; cleanups.push(effect()) } },
  }
  const require = createRequire(import.meta.url)
  const mocks: Record<string, unknown> = {
    react, 'react-dom': { createPortal: (node: ReactNode) => node }, '../store/index.js': { useStore },
    '../lib/session-scope.js': scope, '../lib/i18n.js': { useI18n: () => {}, t: (key: string) => key },
    './MotionPresence.js': { MotionSurface: 'surface' }, './Icon.js': { Icon: 'icon' }, './Toast.css': {},
  }
  const exports: { default?: () => ReactNode; toast?: (...args: unknown[]) => void } = {}
  new Function('require', 'exports', 'window', 'document', 'requestAnimationFrame', compile('components/Toast.tsx'))(
    (id: string) => id in mocks ? mocks[id] : require(id), exports,
    { setTimeout: () => 1, clearTimeout: () => { cleared++ } }, { body: {} }, (callback: () => void) => callback(),
  )
  const render = (): Element[] => { cursor = 0; return elements(exports.default!()) }
  let undo = 0
  try {
    render()
    const original = scope.captureSessionScope()
    exports.toast!('A disabled', 'default', async () => { undo++ }, undefined, original)
    const staleButton = render().find(item => item.props.className === 'toast-action')!
    assert.ok(staleButton)
    const previous = { ...state }
    state.currentUser = { id: 'B' }; state.activeSpace = { spaceId: 'official', generation: 2 }
    for (const listener of subscribers) listener(state, previous)
    assert.equal(render().filter(item => item.props.className === 'toast-action').length, 0)
    ;(staleButton.props.onClick as () => void)()
    await Promise.resolve()
    assert.equal(undo, 0)
    exports.toast!('A request finished late', 'default', async () => { undo++ }, undefined, original)
    assert.equal(render().filter(item => item.props.className === 'toast-action').length, 0)
    exports.toast!('B disabled', 'default', async () => { undo++ })
    const currentButton = render().find(item => item.props.className === 'toast-action')!
    ;(currentButton.props.onClick as () => void)()
    await Promise.resolve()
    assert.equal(undo, 1)
    assert.ok(cleared > 0)
  } finally { for (const dispose of cleanups) dispose() }
})
