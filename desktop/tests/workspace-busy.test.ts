import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { configureI18n } from '../src/lib/i18n.ts'
import { isWorkspaceBusy, userMessage } from '../src/lib/user-message.ts'
import { authErrorMessage } from '../src/lib/auth.ts'
import { keyError } from '../src/lib/unified-keys.ts'
import { withDeploymentStates, matchesDeploymentAgents } from '../src/lib/deployment-skills.ts'
import type { DeploymentSnapshot } from '../src/lib/deployments.ts'

function scopeModule(state: { activeSpace: { spaceId: string; generation: number }; spacePending: boolean; currentUser?: { id: string } }) {
  const exports: Record<string, Function> = {}
  const source = readFileSync(new URL('../src/lib/session-scope.ts', import.meta.url), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports, require: () => ({ useStore: { getState: () => state, subscribe: () => () => {} } }),
  })
  return exports
}

test('workspace and deployment contention have accurate bilingual copy in auth and keys', () => {
  let language = 'en'
  configureI18n({ read: () => language as 'en', subscribe: () => () => {} })
  for (const [locale, expected] of [
    ['en', 'Workspace is finishing another operation. Please retry in a moment.'],
    ['zh-CN', '工作区正在完成上一项操作，请稍候重试'],
  ]) {
    language = locale
    for (const error of ['Workspace is busy', new Error('Workspace is busy. Wait for current operations and retry switching.'), 'Deployments busy; try again', 'WORKSPACE_BUSY:session.lock: Workspace is busy', { code: 'WorkspaceBusy', lockName: 'switch.lock' }]) {
      assert.equal(isWorkspaceBusy(error), true)
      assert.equal(userMessage(error), expected)
      assert.equal(authErrorMessage(error), expected)
      assert.equal(keyError(error), expected)
    }
  }
  language = 'en'
  assert.equal(isWorkspaceBusy('disk full'), false)
  assert.equal(userMessage('disk full'), 'disk full')
})

test('concurrent deployment snapshots coalesce per Space; failures preserve cached rows and allow retry', async () => {
  const source = readFileSync(new URL('../src/lib/deployments.ts', import.meta.url), 'utf8')
  const old = { spaceId: 'official', generation: 1 }
  const state = { activeSpace: old, spacePending: false, skills: [], deployments: { generation: 1, rows: ['cached'] } }
  const calls: { resolve: (value: unknown) => void; reject: (reason: unknown) => void }[] = []
  const exports: Record<string, (...args: unknown[]) => Promise<void>> = {}
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  vm.runInNewContext(output, { exports, require: (id: string) => {
    if (id === '@tauri-apps/api/core') return { invoke: () => new Promise((resolve, reject) => calls.push({ resolve, reject })) }
    if (id === '../store/index.js') return { useStore: { getState: () => state, setState: (value: object) => Object.assign(state, value) } }
    if (id === './deployment-skills.js') return { withDeploymentStates: (skills: unknown) => skills }
    if (id === './session-scope.js') return scopeModule(state)
    throw new Error(id)
  } })
  const first = exports.refreshDeployments()
  assert.strictEqual(exports.refreshDeployments(), first)
  assert.equal(calls.length, 1)
  const cached = state.deployments
  calls[0].reject('Deployments busy; try again')
  await assert.rejects(first)
  assert.strictEqual(state.deployments, cached)
  const retry = exports.refreshDeployments()
  state.activeSpace = { spaceId: 'selfhost', generation: 2 }
  const next = exports.refreshDeployments()
  assert.notStrictEqual(next, retry)
  assert.equal(calls.length, 3)
  calls[1].resolve({ generation: 1, rows: ['late'] })
  await retry
  assert.strictEqual(state.deployments, cached)
  calls[2].resolve({ generation: 2, rows: ['new'] })
  await next
  assert.deepEqual(state.deployments.rows, ['new'])
})

test('Local Storage refresh and Agents load keep cached data while exposing busy retry copy', async () => {
  const storage = readFileSync(new URL('../src/components/LocalStorage.tsx', import.meta.url), 'utf8')
  const agents = readFileSync(new URL('../src/pages/AgentsPage.tsx', import.meta.url), 'utf8')
  const cached = { rows: ['cached'] }
  const state = { data: cached, error: null as string | null, loading: false }
  const refreshSource = storage.slice(storage.indexOf('  const refresh = useCallback'), storage.indexOf('  useEffect('))
  const compiled = ts.transpileModule(`${refreshSource}\nreturn refresh`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const refresh = new Function('useCallback', 'generation', 'setLoading', 'setError', 'setData', 'localStorageOverview', 'storageMessage', compiled)(
    (fn: unknown) => fn, { current: 0 }, (value: boolean) => { state.loading = value }, (value: string | null) => { state.error = value }, (value: typeof cached) => { state.data = value },
    async () => { throw new Error('Workspace is busy') }, userMessage,
  ) as () => Promise<void>
  await refresh()
  assert.strictEqual(state.data, cached)
  assert.equal(state.loading, false)
  assert.equal(state.error, 'Workspace is finishing another operation. Please retry in a moment.')

  const effect = agents.slice(agents.indexOf('  useEffect(() => {'), agents.indexOf('  const agent ='))
  const agentCode = ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const space = { spaceId: 'official', generation: 1 }
  new Function('useEffect', 'useStore', 'reload', 'setLoading', 'setError', 'refreshAgentCapabilities', 'refreshAgentCapabilitiesIfStale', 'refreshDeployments', 'userMessage', agentCode)(
    (fn: () => unknown) => fn(), { getState: () => ({ activeSpace: space, deployments: cached }) }, 0,
    (value: boolean) => { state.loading = value }, (value: string | null) => { state.error = value },
    async () => ({ status: 'success' }), async () => ({ status: 'success' }), async () => { throw new Error('Deployments busy; try again') }, userMessage,
  )
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(state.data, cached)
  assert.equal(state.loading, false)
  assert.equal(state.error, 'Workspace is finishing another operation. Please retry in a moment.')
})

test('deployment writes merge targeted state and invalidate a slow pre-write snapshot', async () => {
  const space = { spaceId: 'official', generation: 1 }
  const row = (agentKey: string, state: string) => ({ skillId: 'folder', assetKey: 'entry:e', agentKey, state, intent: state === 'active' ? 'enabled' : 'disabled', slot: 'name', error: null })
  const state = { activeSpace: space, spacePending: false, currentUser: { id: 'owner' }, skills: [{ id: 'remote-card', marketplaceLocalId: 'folder', libraryEntryId: 'e', agents: { claude: 'off', codex: 'on' } }], deployments: { generation: 1, rows: [row('claude', 'off'), row('codex', 'active')] } }
  const calls: { command: string; resolve: (value: unknown) => void }[] = []
  const exports: Record<string, Function> = {}
  const source = readFileSync(new URL('../src/lib/deployments.ts', import.meta.url), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports, require: (id: string) => {
    if (id === '@tauri-apps/api/core') return { invoke: (command: string) => new Promise(resolve => calls.push({ command, resolve })) }
    if (id === '../store/index.js') return { useStore: { getState: () => state, setState: (value: object) => Object.assign(state, value) } }
    if (id === './deployment-skills.js') return { withDeploymentStates }
    if (id === './session-scope.js') return scopeModule(state)
    throw new Error(id)
  } })
  const read = exports.refreshDeployments()
  const write = exports.batchDeployments(['folder'], ['claude'], true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls[1].command, 'deployment_batch')
  calls[1].resolve({ generation: 1, rows: [row('claude', 'active')] })
  await write
  assert.equal(state.skills[0].agents.claude, 'on')
  assert.equal(state.skills[0].agents.codex, 'on')
  assert.equal(matchesDeploymentAgents(state.skills[0] as never, ['claude'], state.deployments as never), true)
  calls[0].resolve({ generation: 1, rows: [row('claude', 'off')] })
  await read
  assert.equal(state.skills[0].agents.claude, 'on')
  const disable = exports.batchDeployments(['folder'], ['claude'], false)
  await new Promise(resolve => setImmediate(resolve))
  calls[2].resolve({ generation: 1, rows: [row('claude', 'off')] })
  await disable
  assert.equal(state.skills[0].agents.claude, 'off')
})

test('old account undo cannot enable the same local ID in the new account', async () => {
  const state = { activeSpace: { spaceId: 'official', generation: 1 }, spacePending: false, currentUser: { id: 'A' }, skills: [{ id: 'same-store-local-id', agents: { claude: 'on' } }], deployments: null as DeploymentSnapshot | null }
  const scopes = scopeModule(state)
  const original = scopes.captureSessionScope()
  const calls: Array<{ space: unknown; enabled: boolean }> = []
  const exports: Record<string, Function> = {}
  const source = readFileSync(new URL('../src/lib/deployments.ts', import.meta.url), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports, require: (id: string) => {
    if (id === '@tauri-apps/api/core') return { invoke: async (_command: string, args: { space: { generation: number }; enabled: boolean }) => { calls.push(args); return { generation: args.space.generation, rows: [] } } }
    if (id === '../store/index.js') return { useStore: { getState: () => state, setState: (value: object) => Object.assign(state, value) } }
    if (id === './deployment-skills.js') return { withDeploymentStates }
    if (id === './session-scope.js') return scopes
    throw new Error(id)
  } })
  await exports.batchDeployments(['same-store-local-id'], ['claude'], false, original)
  state.currentUser = { id: 'B' }
  state.activeSpace = { spaceId: 'official', generation: 2 }
  state.skills = [{ id: 'same-store-local-id', agents: { claude: 'off' } }]
  state.deployments = { generation: 2, devicePolicy: { autoEnableMode: 'library_only', defaultAgents: [] }, rows: [{ skillId: 'same-store-local-id', assetKey: 'local:same-store-local-id', agentKey: 'claude', state: 'off', intent: 'disabled', slot: 'same-store-local-id', error: null }] }
  const beforeUndo = state.deployments
  await assert.rejects(exports.batchDeployments(['same-store-local-id'], ['claude'], true, original), /Workspace changed/)
  assert.equal(calls.length, 1)
  assert.strictEqual(state.deployments, beforeUndo)
  assert.equal(state.skills[0].agents.claude, 'off')
  assert.equal(state.deployments.rows[0].state, 'off')
  assert.equal(scopes.sessionScopeMatches(original), false)
})
