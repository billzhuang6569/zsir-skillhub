import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from './helpers/english-ui-source.ts'
import ts from 'typescript'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { categoryOrderKey, mergeCategoryOrder, readCategoryOrder, writeCategoryOrder, HOLD_REVEAL_MS, HOLD_TOTAL_MS, CATEGORY_DRAG_PX } from '../src/lib/category-order.ts'
import { linkedStoreKeys } from '../src/lib/store-key-sharing.ts'
import type { SkillEnvSourcePolicyRow, VaultKey } from '../src/lib/tauri.ts'

const read = (file: string): string => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
const bar = read('components/TaxonomyBar.tsx')
const ast = ts.createSourceFile('bar.tsx', bar, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const component = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'TaxonomyBar') as ts.FunctionDeclaration

function gesture() {
  const current = <T>(value: T): { current: T } => ({ current: value })
  const state = { holding: null as string | null, editing: false, dragging: null as string | null, order: ['a', 'b'], calls: [] as unknown[] }
  const target = { dataset: { categoryId: 'b' }, getBoundingClientRect: () => ({ left: 30, width: 20 }) }
  const context = {
    timer: current<unknown>(null), revealTimer: current<unknown>(null), press: current<unknown>(null), dragged: current<string | null>(null), suppressClick: current(false), orderRef: current(['a', 'b']),
    viewport: current(null), editing: false, batch: false,
    setHolding: (id: string | null) => { state.holding = id }, setEditing: (value: boolean) => { state.editing = value }, setDragging: (id: string | null) => { state.dragging = id },
    setOrder: (order: { ids: string[] }) => { state.order = order.ids }, model: { orderKey: 'test', canEdit: true, patch: async (ops: unknown) => { state.calls.push(ops) } },
    navigator: { onLine: true }, document: { elementFromPoint: () => ({ closest: () => target }) }, toast: () => {},
    writeCategoryOrder, HOLD_REVEAL_MS, HOLD_TOTAL_MS, CATEGORY_DRAG_PX,
  }
  const names = ['clearHold', 'cancelHold', 'cancelGesture', 'start', 'reorder', 'move', 'finish']
  const declarations = component.body!.statements.filter(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => names.includes(declaration.name.getText(ast)))).map(node => node.getText(ast)).join('\n')
  const output = ts.transpileModule(declarations + '\nreturn { start, move, finish }', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handlers = new Function(...Object.keys(context), output)(...Object.values(context)) as { start: (event: unknown, id: string) => void; move: (event: unknown) => void; finish: () => void }
  const event = { button: 0, isPrimary: true, pointerId: 1, clientX: 5, clientY: 10, currentTarget: { setPointerCapture: () => {} }, preventDefault: () => {} }
  return { state, ...handlers, event, suppressed: context.suppressClick }
}

test('category hold stays silent through 299ms, reveals at 300ms and enters editing at 800ms', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const ui = gesture()
  ui.start(ui.event, 'a')
  assert.equal(ui.state.holding, null)
  context.mock.timers.tick(299); assert.equal(ui.state.holding, null)
  context.mock.timers.tick(1); assert.equal(ui.state.holding, 'a')
  context.mock.timers.tick(499); assert.equal(ui.state.editing, false)
  context.mock.timers.tick(1); assert.equal(ui.state.editing, true)
  assert.equal(ui.suppressed.current, true)
})

test('short release never paints a ring; release during growth cancels editing and click', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  for (const elapsed of [120, 420]) {
    const ui = gesture(); ui.start(ui.event, 'a'); context.mock.timers.tick(elapsed); ui.finish(); context.mock.timers.tick(1000)
    assert.equal(ui.state.holding, null); assert.equal(ui.state.editing, false)
    assert.equal(ui.suppressed.current, elapsed > 300)
  }
})

test('direct pointer drag crosses 6px, cancels long press, reorders locally and syncs on release', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const ui = gesture(); ui.start(ui.event, 'a'); context.mock.timers.tick(100)
  ui.move({ ...ui.event, clientX: 50 })
  assert.equal(ui.state.dragging, 'a'); assert.deepEqual(ui.state.order, ['b', 'a'])
  context.mock.timers.tick(1000)
  assert.equal(ui.state.editing, false); assert.equal(ui.state.holding, null)
  ui.finish(); assert.equal(ui.state.calls.length, 1); assert.equal(ui.suppressed.current, true)
})

test('local category order survives reload, appends new IDs, prunes deleted IDs and isolates every identity', () => {
  const memory = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) } })
  try {
    const keys = [categoryOrderKey('s', 'u', 'personal'), categoryOrderKey('s', 'u', 'team:1'), categoryOrderKey('s', 'u', 'team:2'), categoryOrderKey('other', 'u', 'personal'), categoryOrderKey('s', 'other', 'personal')]
    assert.equal(new Set(keys).size, keys.length)
    writeCategoryOrder(keys[0], ['b', 'removed', 'b', 'a'])
    const categories = [{ id: 'a' }, { id: 'b' }, { id: 'new' }]
    assert.deepEqual(mergeCategoryOrder(categories, readCategoryOrder(keys[0])).map(item => item.id), ['b', 'a', 'new'])
    assert.deepEqual(mergeCategoryOrder(categories, readCategoryOrder(keys[1])), categories)
    memory.set(keys[0], '{bad'); assert.deepEqual(mergeCategoryOrder(categories, readCategoryOrder(keys[0])), categories)
  } finally { if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else Reflect.deleteProperty(globalThis, 'localStorage') }
})

const vault = [{ keyId: 'owned', key: 'API_KEY', aliases: ['ALIAS'], variant: 'V1', label: 'Work' }] as VaultKey[]
test('store sharing requires an effective personal binding, not a declaration, missing value or team key', () => {
  const row = { key: 'ALIAS', resolution: { state: 'configured', keyId: 'owned' } } as SkillEnvSourcePolicyRow
  assert.equal(linkedStoreKeys([], vault).length, 0)
  assert.equal(linkedStoreKeys([row], []).length, 0)
  assert.deepEqual(linkedStoreKeys([row], vault), [{ id: 'owned', key: 'API_KEY', env: 'ALIAS', variant: 'V1', label: 'Work' }])
  for (const resolution of [{ state: 'configured', keyId: 'team-key' }, { state: 'missing' }, { state: 'needs_choice' }, { state: 'selection_invalid', previousKeyId: 'owned' }]) assert.equal(linkedStoreKeys([{ ...row, resolution } as SkillEnvSourcePolicyRow], vault).length, 0)
  assert.equal(linkedStoreKeys([row, row], vault).length, 1)
})

function renderFunction(file: string, name: string, values: Record<string, unknown>, props: unknown): string {
  const source = read(file), tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const fn = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)!
  const code = fn.getText(tree).replace(/^export default |^export /, '')
  const output = ts.transpileModule(code + `\nreturn ${name}`, { compilerOptions: { jsx: ts.JsxEmit.React, jsxFactory: 'createElement', target: ts.ScriptTarget.ES2022 } }).outputText
  const component = new Function('React', 'createElement', ...Object.keys(values), output)(React, createElement, ...Object.values(values))
  return renderToStaticMarkup(component(props))
}
const hooks = { useEffect: () => {}, useRef: (value: unknown) => ({ current: value }), useState: (value: unknown) => [value, () => {}] }
const pass = ({ children }: { children: React.ReactNode }) => children
const icon = () => null
const switchControl = (props: { checked: boolean; disabled: boolean }) => createElement('button', { role: 'switch', 'aria-checked': props.checked, disabled: props.disabled })

test('store dialog renders linked sharing only with personal bindings and a team, with no privacy banner or native version select', () => {
  const linked = linkedStoreKeys([{ key: 'API_KEY', resolution: { state: 'configured', keyId: 'owned' } } as SkillEnvSourcePolicyRow], vault)
  for (const [keys, teams, expected] of [[linked, [{ id: 'team', name: 'Design' }], true], [[], [{ id: 'team', name: 'Design' }], false], [linked, [], false]] as const) {
    let index = 0
    const html = renderFunction('components/StoreSubmissionDialog.tsx', 'StoreSubmissionDialog', {
      ...hooks, useState: (initial: unknown) => [index++ === 0 ? keys : initial, () => {}], useStore: (select: (state: unknown) => unknown) => select({ teams, currentUser: { id: 'u' }, activeSpace: { spaceId: 's', generation: 1 } }),
      FocusTrapDialog: pass, MotionPresence: pass, AnchoredPopover: pass, Icon: icon, SkillAvatarIcon: icon, Switch: switchControl,
    }, { skill: { id: 'skill', name: 'writer', displayName: 'Writer', version: '1.0.0', envDeps: [] }, versions: [{ id: 'v', version: '1.0.0' }], selectedVersionId: 'v', note: '', busy: false, error: null, onClose: () => {} })
    assert.equal(html.includes('Also share linked keys with a team'), expected)
    assert.doesNotMatch(html, /ss-privacy-banner|marketplace-disclosure|<select/)
    assert.match(html, /ss-ver-trigger/); assert.match(html, /0\/300/)
  }
})

test('Settings Agent card renders detection and defaults once; missing Agent stays collapsed and policy drives the switch', () => {
  const html = renderFunction('pages/SettingsPage.tsx', 'AgentToolsPanel', { ...hooks, useStore: (select: (state: unknown) => unknown) => select({ deployments: { devicePolicy: { autoEnableMode: 'default_agents', defaultAgents: ['claude'] } } }), AgentBrandIcon: icon, AgentDetailTip: icon, Icon: icon, Switch: switchControl, agentAcceptsSkillWrites: () => true, agentStateLabel: () => 'CLI detected', Collapse: ({ collapsed, children }: { collapsed: boolean; children: React.ReactNode }) => collapsed ? null : children }, { agents: [{ key: 'claude', name: 'Claude Code', detected: true, dir: '/cli' }, { key: 'cursor', name: 'Cursor', detected: false, dir: '/cursor' }], status: 'success' })
  assert.match(html, /agents-unified-card/); assert.match(html, /1 detected · 1 default/)
  assert.equal((html.match(/role="switch"/g) ?? []).length, 1)
  assert.match(html, /aria-checked="true"/); assert.match(html, /Not detected \(1\)/); assert.doesNotMatch(html, />Cursor</)
})

test('store result survives team key sharing failure, with explicit feedback and no sharing before successful submission', async () => {
  const source = read('components/StoreSubmissionDialog.tsx'), tree = ts.createSourceFile('dialog.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const fn = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'StoreSubmissionDialog') as ts.FunctionDeclaration
  const declaration = fn.body!.statements.find(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(item => item.name.getText(tree) === 'submit'))!
  const output = ts.transpileModule(declaration.getText(tree) + '\nreturn submit', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  for (const success of [false, true]) {
    const events: string[] = [], notices: string[] = []
    const values = { submitting: { current: false }, locked: false, identityCurrent: () => true, setSharing: () => {}, onSubmit: async () => { events.push('store'); return success }, share: true, hasKeys: true, targetTeam: { id: 'team' }, keys: [{ id: 'owned', key: 'API_KEY', env: 'API_KEY', variant: 'V1' }], selected: ['owned'], userId: 'user', useStore: { getState: () => ({ teams: [{ id: 'team' }] }) }, putTeamKey: async () => { events.push('team'); throw new Error('Permission denied') }, userMessage: String, toast: (message: string) => notices.push(message), onClose: () => events.push('close') }
    const submit = new Function(...Object.keys(values), output)(...Object.values(values)) as () => Promise<void>
    await submit()
    assert.deepEqual(events, success ? ['store', 'team', 'close'] : ['store'])
    assert.equal(notices.length, success ? 1 : 0)
    if (success) assert.match(notices[0], /Store submission succeeded.*API_KEY.*Permission denied/)
  }
})

test('About renders one surface with a horizontal brand, real version, copyright and working legal actions', () => {
  const source = read('pages/SettingsPage.tsx'), start = source.indexOf('<div className="settings-group about-card">'), end = source.indexOf('\n      </div>', start) + '\n      </div>'.length
  const output = ts.transpileModule('return (' + source.slice(start, end) + ')', { compilerOptions: { jsx: ts.JsxEmit.React, jsxFactory: 'createElement', target: ts.ScriptTarget.ES2022 } }).outputText
  const values = { React, createElement, RuntimeCliPathNotice: icon, runtimeCliStatus: { pathGuidance: null }, runtimeCliReady: true, cliStorageBusy: false, cliStorage: { currentBytes: 1, reclaimableBytes: 0, warnings: [] }, cliStorageError: null, cliCleanupWarnings: [], formatBytes: String, Icon: icon, runtimeCliChecking: false, DocHelp: icon, appUpdate: { phase: 'latest' }, supportsAppUpdates: () => false, BrandMark: ({ size }: { size: number }) => createElement('img', { width: size, height: size, alt: '' }), appVersion: '1.2.3', LEGAL_LINKS: [{ url: 'privacy', label: 'Privacy' }, { url: 'terms', label: 'Terms' }] }
  const html = renderToStaticMarkup(new Function(...Object.keys(values), output)(...Object.values(values)))
  assert.match(html, /about-brand-row/); assert.match(html, /width="34"/); assert.match(html, /v1.2.3/)
  assert.match(html, /Copyright Reserved by @一探究竟的小庄Sir &amp; 北京超光子文化传媒有限公司/)
  assert.match(html, /Privacy<\/button>.*Terms<\/button>/)
  assert.doesNotMatch(html, /agent-runtime-notice|cli-storage-notice/)
})
