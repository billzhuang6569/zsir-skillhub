import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { Children, isValidElement, type ReactNode, type ReactElement } from 'react'
import ts from 'typescript'
import { agentToggleState } from '../src/lib/agent-toggle-state.ts'
import { matchesDeploymentAgents } from '../src/lib/deployment-skills.ts'
import { computePopoverPosition } from '../src/lib/popover-position.ts'
import { en, zhCN } from '../src/lib/i18n-dictionary.ts'
import type { LocalSkill } from '../src/store/index.ts'
import type { DeploymentSnapshot } from '../src/lib/deployments.ts'

type Element = ReactElement<Record<string, unknown>>
const source = (name: string): string => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
const skill = (id: string, on = false): LocalSkill => ({ id, libraryEntryId: id, localPath: `/skills/${id}`, agents: { claude: on ? 'on' : 'off' } } as LocalSkill)
const snapshot = (state: DeploymentSnapshot['rows'][number]['state'], intent: 'enabled' | 'disabled' = 'enabled'): DeploymentSnapshot => ({ generation: 1, devicePolicy: { autoEnableMode: 'library_only', defaultAgents: [] }, rows: [{ assetKey: 'entry:a', skillId: 'native-a', agentKey: 'claude', slot: 'a', state, intent, error: null }] })
const elements = (node: ReactNode): Element[] => Children.toArray(node).flatMap(child => isValidElement<Record<string, unknown>>(child) ? [child, ...elements(child.props.children as ReactNode)] : [])

/** Runs the actual component handlers; native deployment and child rendering are boundaries. */
function componentHarness(name: string, initial: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const values: unknown[] = []
  let cursor = 0
  const state = initial
  const calls: Array<{ ids: string[]; agents: string[]; enabled: boolean }> = []
  const require = createRequire(import.meta.url)
  const mocks: Record<string, unknown> = {
    react: {
      useState: (initialValue: unknown) => { const i = cursor++; if (!(i in values)) values[i] = initialValue; return [values[i], (value: unknown) => { values[i] = value }] },
      useRef: (initialValue: unknown) => { const i = cursor++; return values[i] ??= { current: initialValue } },
    },
    '../store/index.js': { useStore: (selector: (state: Record<string, unknown>) => unknown) => selector(state) },
    '../lib/i18n.js': { useI18n: () => undefined, t: (key: string, values?: Record<string, string>) => key.replace(/\{(\w+)\}/g, (_, k: string) => values?.[k] ?? '') },
    '../lib/agent-toggle-state.js': { agentToggleState },
    '../lib/deployments.js': { batchDeployments: async (ids: string[], agents: string[], enabled: boolean) => { calls.push({ ids, agents, enabled }); const next = snapshot(enabled ? 'active' : 'off', enabled ? 'enabled' : 'disabled'); next.rows[0].agentKey = agents[0]; state.deployments = next; return next } },
    '../lib/user-message.js': { userMessage: String },
    './Toast.js': { toast: () => undefined },
    './AgentBrandIcon.js': { default: 'agent-logo' },
    './FocusTrapDialog.js': { default: 'dialog' },
    './Switch.js': { Switch: 'switch' },
    './Tooltip.js': { Tooltip: 'tooltip' },
    './Icon.js': { Icon: 'icon' },
    './AnchoredPopover.js': { default: 'popover' },
    './MotionPresence.js': { default: 'motion-presence' },
    ...extra,
  }
  const compiled = ts.transpileModule(source(`components/${name}.tsx`), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText
  const exports: { default?: () => ReactNode } = {}
  new Function('require', 'exports', compiled)((id: string) => id === 'react/jsx-runtime' ? require(id) : mocks[id], exports)
  return { calls, state, render: (props: Record<string, unknown> = {}): Element[] => { cursor = 0; return elements((exports.default as (props: Record<string, unknown>) => ReactNode)(props)) } }
}

test('R8 overlay scale and portals are shared by tooltip, toast, menus and notification peek', () => {
  const css = source('styles/global.css')
  for (const [name, value] of Object.entries({ popover: 120, peek: 121, menu: 130, toast: 200 })) assert.match(css, new RegExp(`--z-${name}: ${value};`))
  const portal = source('components/AnchoredPopover.tsx')
  assert.match(portal, /createPortal\([^]*document\.body/)
  assert.match(portal, /position: 'fixed'/)
  assert.match(portal, /ResizeObserver\(position\)/)
  assert.match(source('components/Tooltip.tsx'), /<AnchoredPopover anchor=\{anchor\}/)
  assert.match(source('components/Toast.tsx'), /return createPortal\([^]*document\.body/)
  assert.match(source('components/Tooltip.css'), /z-index: var\(--z-popover\)/)
  assert.match(source('components/Toast.css'), /z-index: var\(--z-toast\)/)
  assert.match(source('components/SkillLibraryList.css'), /@media \(prefers-color-scheme: dark\)[^]*?:root:not\(\[data-theme="light"\]\) \.skill-av\.shared::after/)
})

test('R8 centered bubbles flip above the lower edge and clamp at either horizontal edge', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerWidth: 1000, innerHeight: 700 } })
  try {
    const rect = { left: 950, right: 980, top: 650, bottom: 680 } as DOMRect
    assert.deepEqual(computePopoverPosition(rect, { width: 300, height: 100 }, { align: 'center', margin: 8 }), { left: 692, top: 544 })
    assert.deepEqual(computePopoverPosition({ ...rect, left: 0, right: 20, top: 5, bottom: 25 } as DOMRect, { width: 300, height: 100 }, { align: 'center', preferredSide: 'top', margin: 8 }), { left: 8, top: 31 })
  } finally { if (previous) Object.defineProperty(globalThis, 'window', previous); else Reflect.deleteProperty(globalThis, 'window') }
})

test('R8 Agent filter and quick state follow entry ledger identity, active observation and conflicts', () => {
  const a = skill('a'), b = skill('b')
  assert.equal(matchesDeploymentAgents(a, ['claude'], snapshot('waiting_for_agent')), false)
  assert.equal(matchesDeploymentAgents({ ...a, agents: { claude: 'on' } }, ['claude'], snapshot('off', 'disabled')), false)
  assert.deepEqual(agentToggleState([a, b], 'claude', snapshot('active')), { checked: false, mixed: true, blocked: false })
  assert.deepEqual(agentToggleState([a], 'claude', snapshot('active')), { checked: true, mixed: false, blocked: false })
  for (const state of ['unmanaged_conflict', 'projection_broken', 'disabled_residual'] as const) assert.equal(agentToggleState([a], 'claude', snapshot(state)).blocked, true)
  assert.equal(agentToggleState([{ ...a, agents: { claude: 'broken' } }], 'claude', null).blocked, true)
  assert.equal(agentToggleState([{ ...a, agents: { claude: 'broken' } }], 'claude', snapshot('active')).blocked, false)
  assert.equal(agentToggleState([{ ...a, cloudDownload: {} as LocalSkill['cloudDownload'] }], 'claude', null).blocked, true)
  assert.match(source('pages/SkillsPage.tsx'), /agentFilter\.length > 0 && !agentHasSkills \? EMPTY_COPY\.skillsAgentScope/)
  assert.match(source('pages/SkillsPage.tsx'), /agentFilter\.includes\(agent\.key\) && <span>\{agent\.name\}/)
})

test('R8 merged Agent panel toggles several rows without closing and blocks conflicting rows', async () => {
  let closed = false
  const h = componentHarness('AgentSwitchPanel', { agentCapabilities: [{ key: 'claude', name: 'Claude Code', detected: true }, { key: 'codex', name: 'Codex', detected: true }], activeSpace: {}, deployments: null })
  const props = { skills: [skill('a')], onClose: () => { closed = true } }
  let tree = h.render(props)
  let switches = tree.filter(node => node.type === 'switch')
  await (switches[0].props.onChange as (enabled: boolean) => Promise<void>)(true)
  tree = h.render(props); switches = tree.filter(node => node.type === 'switch')
  assert.equal(switches[0].props.checked, true)
  await (switches[1].props.onChange as (enabled: boolean) => Promise<void>)(true)
  assert.deepEqual(h.calls.map(call => call.agents), [['claude'], ['codex']])
  assert.equal(closed, false)
  h.state.deployments = snapshot('unmanaged_conflict')
  assert.equal(h.render(props).find(node => node.type === 'switch')?.props.disabled, true)
  const list = source('components/SkillLibraryList.tsx')
  assert.match(list, /t\("Switch in Agents…"\)/)
  assert.doesNotMatch(list, /t\("Enable on Agents…"\)|t\("Disable on Agents…"\)/)
})

test('R8 quick enable renders three installed Agents plus overflow and toggles the selected IDs', async () => {
  const agents = ['claude', 'codex', 'gemini', 'trae'].map(key => ({ key, name: key, detected: true }))
  const h = componentHarness('BatchQuickAgents', { agentCapabilities: [...agents, { key: 'absent', detected: false }], deployments: null })
  const props = { skills: [skill('a'), skill('b')] }
  let tree = h.render(props)
  assert.equal(tree.filter(node => String(node.props.className).startsWith('agent-quick-btn ')).length, 3)
  const more = tree.find(node => node.props.className === 'agent-quick-more')!
  assert.deepEqual(more.props.children, ['+', 1])
  ;(more.props.onClick as () => void)()
  tree = h.render(props)
  assert.equal(tree.filter(node => String(node.props.className).startsWith('agent-quick-btn ')).length, 4)
  const first = tree.find(node => String(node.props.className).startsWith('agent-quick-btn '))!
  await (first.props.onClick as () => Promise<void>)()
  assert.deepEqual(h.calls, [{ ids: ['a', 'b'], agents: ['claude'], enabled: true }])
  h.state.deployments = snapshot('active')
  const one = { skills: [skill('a')] }
  tree = h.render(one)
  const on = tree.find(node => node.props.className === 'agent-quick-btn is-on')!
  assert.equal(on.props['aria-pressed'], true)
  await (on.props.onClick as () => Promise<void>)()
  assert.equal(h.calls.at(-1)?.enabled, false)
})

test('R8 bell shows unread dot, peeks only three newest entries, and View all opens the existing inbox', () => {
  let view = ''
  const entries = [1, 2, 3, 4].map(id => ({ id: String(id), unread: id === 1 }))
  const h = componentHarness('NotificationPeek', { setView: (next: string) => { view = next } }, {
    './NotificationCenter.js': { default: 'notification-center', useNotificationEntries: () => entries },
    '../lib/notification-center.js': { unreadNotificationCount: () => 1 },
  })
  let tree = h.render()
  assert.ok(tree.some(node => node.props.className === 'notification-unread-dot'))
  ;(tree.find(node => node.type === 'button')!.props.onClick as () => void)()
  tree = h.render()
  assert.deepEqual(tree.find(node => node.type === 'notification-center')!.props.entries, entries.slice(0, 3))
  ;(tree.find(node => node.props.className === 'notification-view-all')!.props.onClick as () => void)()
  assert.equal(view, 'notifications')
  assert.equal(h.render().some(node => node.type === 'notification-center'), false)
})

test('R8 Chinese terminology and reset action stay translated while English Keys stays unchanged', () => {
  assert.equal(en.Keys, 'Keys')
  assert.equal(zhCN.Keys, '钥匙')
  assert.equal(zhCN['Reset Filters'], '重置筛选')
  assert.equal(zhCN['Switch in Agents…'], '在 Agent 中切换…')
  for (const value of Object.values(zhCN)) assert.doesNotMatch(value, /密钥(?!匙)/)
})
