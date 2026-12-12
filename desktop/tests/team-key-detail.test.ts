import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Children, isValidElement, type ReactNode, type ReactElement } from 'react'
import ts from 'typescript'
import type { ApiTeamKey } from '../src/lib/api.ts'

type Element = ReactElement<Record<string, unknown>>
function elements(node: ReactNode): Element[] { return Children.toArray(node).flatMap(child => isValidElement<Record<string, unknown>>(child) ? [child, ...elements(child.props.children as ReactNode)] : []) }
function harness() {
  const require = createRequire(import.meta.url), values: unknown[] = [], deps: unknown[][] = []
  const effects: Array<() => void> = []
  let cursor = 0, reply: ApiTeamKey[] = [], fail = false, release: (() => void) | undefined
  let wait: Promise<void> | undefined
  const team = { id: 'T', name: 'Team', ownerId: 'other', credentialCount: 3, members: [], description: '', role: 'member' }
  const space = { spaceId: 'official', generation: 1 }
  const calls: unknown[] = []
  const state = { teams: [team], currentUser: { id: 'me' }, skills: [], activeTeamId: 'T', skillTitlePreference: 'displayName',
    setTeams: () => {}, setNotifications: () => {}, setActiveTeam: () => {}, closeSheet: () => calls.push('close'),
    setView: (view: string) => calls.push(view), setKeysPageIntent: (intent: unknown) => calls.push(intent) }
  const useStore = Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
    getState: () => state,
    setState: (patch: (s: typeof state) => Partial<typeof state>) => Object.assign(state, patch(state)),
  })
  const changed = (index: number, next: unknown[]): boolean => !deps[index] || next.some((value, i) => value !== deps[index][i])
  const effect = (run: () => void, next: unknown[]): void => { const index = cursor++; if (changed(index, next)) { deps[index] = next; effects.push(run) } }
  const memo = (run: () => unknown, next: unknown[]): unknown => { const index = cursor++; if (changed(index, next)) { deps[index] = next; values[index] = run() } return values[index] }
  const mocks: Record<string, unknown> = {
    react: { useState: (initial: unknown) => { const index = cursor++; if (!(index in values)) values[index] = initial; return [values[index], (value: unknown) => { values[index] = typeof value === 'function' ? value(values[index]) : value }] }, useEffect: effect, useLayoutEffect: effect, useRef: (value: unknown) => memo(() => ({ current: value }), []), useCallback: (run: () => unknown, next: unknown[]) => memo(() => run, next) },
    'react-dom': { createPortal: (node: unknown) => node }, 'zustand/react/shallow': { useShallow: (value: unknown) => value },
    '../store/index.js': { useStore, readAuthSpace: () => space },
    '../lib/i18n.js': { useI18n: () => {}, t: (key: string, args: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(args[name])) },
    '../lib/media.js': { useMediaUrl: () => null },
    '../lib/api.js': { sameSpace: (a: unknown, b: unknown) => a === b, apiGetTeam: async () => team, apiGetTeamSkills: async () => [], apiGetTeamKeys: async () => { if (wait) await wait; if (fail) throw new Error('offline'); return { teamId: 'T', total: reply.length, keys: reply } } },
    '../lib/ui-helpers.js': { settledCollection: () => ({ items: [] }), teamErrorMessage: (error: unknown) => String(error) },
    '../lib/state-copy.js': { loadFailedMessage: (_: string, error: string) => error, LOADING_COPY: {}, EMPTY_COPY: { teamDetailSkillsNone: { title: 'No skills', hint: '' } } },
    './SegmentedControl.js': { SegmentedControl: 'tabs' }, './Icon.js': { Icon: 'icon' }, './StateViews.js': { SkeletonBlock: 'skeleton', LoadError: 'load-error' },
    './MotionPresence.js': { default: 'presence', MotionSurface: 'surface' }, './MotionPanel.js': { default: 'panel' }, './UserChip.js': { UserChip: 'user-chip' },
  }
  const source = readFileSync(new URL('../src/components/TeamDetailSheet.tsx', import.meta.url), 'utf8')
  const exports: { default?: (props: Record<string, unknown>) => ReactNode } = {}
  new Function('require', 'exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText)(
    (id: string) => id === 'react/jsx-runtime' ? require(id) : mocks[id] ?? { default: 'fixture' }, exports,
  )
  const render = (): Element[] => { cursor = 0; return elements(exports.default!({ teamId: 'T', mode: 'workspace' })) }
  const flush = async (): Promise<void> => { for (const run of effects.splice(0)) run(); await new Promise<void>(done => setImmediate(done)) }
  const keysTab = async (): Promise<Element[]> => { let tree = render(); await flush(); tree = render(); (tree.find(node => node.type === 'tabs')!.props.onChange as (tab: string) => void)('keys'); render(); await flush(); return render() }
  return { state, calls, render, flush, keysTab, rows: (rows: ApiTeamKey[]) => { reply = rows }, failure: () => { fail = true }, pause: () => { wait = new Promise<void>(done => { release = done }); return () => release?.() } }
}

test('team detail renders unified and unmigrated rows and publishes the same count to the list', async () => {
  const h = harness()
  h.rows(['unified', 'unified', 'legacy'].map((kind, i) => ({ kind, id: String(i), envName: `API_${i}`, note: 'Team use', status: 'active', owner: { id: 'provider', displayName: 'Provider' } }) as ApiTeamKey))
  const tree = await h.keysTab()
  assert.equal(tree.filter(node => node.props.className === 'team-key-row').length, 3)
  assert.equal(h.state.teams[0].credentialCount, 3)
  const tab = tree.find(node => node.type === 'tabs')!.props.options as Array<{ value: string; count?: number }>
  assert.equal(tab.find(option => option.value === 'keys')?.count, 3)
  const manage = tree.find(node => node.type === 'button' && Children.toArray(node.props.children as ReactNode).includes('Manage in Keys'))!
  ;(manage.props.onClick as () => void)()
  assert.deepEqual(h.calls, [{ tab: 'team', teamId: 'T' }, 'keys', 'close'])
})

test('loading and failed team snapshots retain the server count and expose retry without an empty state', async () => {
  for (const mode of ['loading', 'error']) {
    const h = harness()
    if (mode === 'loading') h.pause(); else h.failure()
    const tree = await h.keysTab()
    assert.equal(h.state.teams[0].credentialCount, 3)
    assert.equal(tree.filter(node => node.props.className === 'team-detail-empty').length, 0)
    const options = tree.find(node => node.type === 'tabs')!.props.options as Array<{ value: string; count?: number }>
    assert.equal(options.find(option => option.value === 'keys')?.count, 3)
    assert.ok(tree.some(node => node.type === (mode === 'loading' ? 'skeleton' : 'load-error')))
    if (mode === 'error') assert.equal(typeof tree.find(node => node.type === 'load-error')!.props.onRetry, 'function')
  }
})
