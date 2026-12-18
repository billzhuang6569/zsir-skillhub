import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
    for (const extension of ['.ts', '.tsx']) {
      const url = new URL(specifier.replace(/\.js$/, extension), context.parentURL)
      if (existsSync(fileURLToPath(url))) return next(url.href, context)
    }
  }
  return next(specifier, context)
}, load(url, context, next) {
  if (/\.(css|png)$/.test(url)) return { format: 'module', source: 'export default "fixture"', shortCircuit: true }
  if (url.endsWith('.tsx')) return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText }
  return next(url, context)
} })
const { deploymentBatchScope, filteredDeployments, acceptDeployments } = await import('../src/lib/deployments.ts')
const { useStore } = await import('../src/store/index.ts')
const { DefaultAgentsCard } = await import('../src/components/DefaultAgents.tsx')
const { default: AgentsPage } = await import('../src/pages/AgentsPage.tsx')
const { default: SkillLibraryList } = await import('../src/components/SkillLibraryList.tsx')
const { ProfileTab } = await import('../src/components/SkillDetailSheet.tsx')
const { withDeploymentStates, deploymentIndex, skillDeploymentRows } = await import('../src/lib/deployment-skills.ts')
const { sharedSessionRead, readEnvPolicy } = await import('../src/lib/shared-reads.ts')
import type { LocalSkill } from '../src/store/index.ts'
import type { DeploymentRow, DeploymentSnapshot } from '../src/lib/deployments.ts'

const row = (skillId: string, state: DeploymentRow['state'] = 'off', agentKey = 'claude'): DeploymentRow => ({ assetKey: `entry:${skillId}`, skillId, slot: skillId, agentKey, intent: state === 'off' ? 'disabled' : 'enabled', state, error: null })

test('marketplace FIFO deduplicates, retains its selected head, and clears completely on every session reset', () => {
  const initial = useStore.getState()
  const space = { spaceId: 'official', generation: 1 }
  const user = { id: 'A', displayName: 'A' } as NonNullable<typeof initial.currentUser>
  try {
    for (const reset of ['resetSpace', 'setAuthSession', 'clearAuthSession', 'setAuthGuest'] as const) {
      useStore.getState().setAuthSession(user, space)
      for (const listingId of ['one', 'two', 'two', 'three']) useStore.getState().setPendingMarketplaceIntent({ listingId, action: 'install' })
      assert.deepEqual(useStore.getState().pendingMarketplaceIntents.map(item => item.listingId), ['one', 'two', 'three'])
      const head = useStore.getState().pendingMarketplaceIntent
      useStore.getState().setAuthSession(user, space)
      assert.equal(useStore.getState().pendingMarketplaceIntent, head)
      useStore.getState().setPendingMarketplaceIntent(null)
      assert.equal(useStore.getState().pendingMarketplaceIntent?.listingId, 'two')
      if (reset === 'resetSpace') useStore.getState().resetSpace({ ...space, generation: 2 }, false)
      else if (reset === 'setAuthSession') useStore.getState().setAuthSession({ ...user, id: 'B' }, { ...space, generation: 2 })
      else useStore.getState()[reset]()
      assert.equal(useStore.getState().pendingMarketplaceIntent, null)
      assert.deepEqual(useStore.getState().pendingMarketplaceIntents, [])
    }
  } finally { useStore.setState(initial) }
})

test('deployment index scales with rows, preserves unchanged references and prioritizes account entries', () => {
  let rowReads = 0
  const rows = Array.from({ length: 2000 }, (_, index) => ({ ...row(`s${index}`), get skillId() { rowReads++; return `s${index}` } }))
  const data: DeploymentSnapshot = { generation: 1, rows, devicePolicy: { autoEnableMode: 'library_only', defaultAgents: [] } }
  const skills = rows.map((_, index) => ({ id: `s${index}`, libraryEntryId: `s${index}`, agents: { claude: 'off' as const } }))
  assert.strictEqual(withDeploymentStates(skills, data), skills)
  assert.strictEqual(deploymentIndex(data), deploymentIndex(data))
  withDeploymentStates(skills, data)
  assert.ok(rowReads < rows.length * 10, `indexed row reads: ${rowReads}`)
  const changed: DeploymentSnapshot = { ...data, rows: [...rows, { ...row('s0', 'active'), assetKey: 'local:s0' }] }
  assert.equal(skillDeploymentRows(skills[0], changed)[0].state, 'off')
  assert.strictEqual(withDeploymentStates(skills, changed), skills)
  const next: DeploymentSnapshot = { ...data, rows: [{ ...row('s0', 'active') }, ...rows.slice(1)] }
  const updated = withDeploymentStates(skills, next)
  assert.notStrictEqual(updated[0], skills[0])
  assert.strictEqual(updated[1], skills[1])
  assert.equal(updated[0].agents.claude, 'on')
})

test('acknowledged notification reads survive single/all read races and are reset on account change', () => {
  const initial = useStore.getState()
  try {
    const a = { id: 'A', displayName: 'A' } as NonNullable<typeof initial.currentUser>
    useStore.getState().setAuthSession(a, { spaceId: 'official', generation: 1 })
    const notice = { id: 'one', read: false, type: 'team' } as typeof initial.notifications[number]
    useStore.getState().setNotifications([notice, { ...notice, id: 'two' }])
    useStore.getState().setNotifications([{ ...notice, read: true }, { ...notice, id: 'two' }])
    useStore.getState().setNotifications([notice, { ...notice, id: 'two' }])
    assert.equal(useStore.getState().notifications[0].read, true)
    useStore.getState().setNotifications(useStore.getState().notifications.map(item => ({ ...item, read: true })))
    useStore.getState().setNotifications([])
    useStore.getState().setNotifications([notice, { ...notice, id: 'two' }])
    assert.ok(useStore.getState().notifications.every(item => item.read))
    useStore.getState().setAuthSession({ ...a, id: 'B' }, { spaceId: 'official', generation: 2 })
    useStore.getState().setNotifications([notice])
    assert.equal(useStore.getState().notifications[0].read, false)
  } finally { useStore.setState(initial, true) }
})

test('session shared reads join pending work and discard it on membership/account changes', async () => {
  const initial = useStore.getState()
  try {
    useStore.setState({ activeSpace: { spaceId: 'official', generation: 1 }, spacePending: false, currentUser: { id: 'A' } as NonNullable<typeof initial.currentUser>, teams: [] })
    let resolve: (value: string) => void = () => {}
    const first = sharedSessionRead('team:test', () => new Promise<string>(done => { resolve = done }))
    assert.strictEqual(sharedSessionRead('team:test', async () => 'duplicate'), first)
    const discarded = assert.rejects(first, /membership changed/)
    await Promise.resolve()
    useStore.setState({ teams: [{ id: 'team', role: 'member', memberCount: 2 }] as typeof initial.teams })
    resolve('obsolete permission metadata')
    await discarded
    assert.equal(await sharedSessionRead('team:test', async () => 'fresh'), 'fresh')
    const old = sharedSessionRead('account:test', async () => 'old account')
    const oldRejected = assert.rejects(old, /membership changed/)
    useStore.setState({ currentUser: { id: 'B' } as NonNullable<typeof initial.currentUser>, activeSpace: { spaceId: 'official', generation: 2 } })
    await oldRejected
    assert.equal(await sharedSessionRead('account:test', async () => 'B'), 'B')
  } finally { useStore.setState(initial, true) }
})

test('guest key reads keep the native guest UUID distinct from the absent signed-in account', async () => {
  const initial = useStore.getState()
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const calls: Array<{ command: string; accountUserId?: string }> = []
  const space = { spaceId: 'local', generation: 2 }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: { invoke: async (command: string, args: { accountUserId?: string } = {}) => { calls.push({ command, ...args }); return command === 'current_space' ? space : [] } } } })
  try {
    useStore.setState({ activeSpace: space, currentUser: null, spacePending: false, teams: [] })
    assert.deepEqual(await readEnvPolicy('local-skill', 'native-guest-uuid'), [])
    assert.equal(calls.find(call => call.command === 'get_skill_env_source_policy')?.accountUserId, 'native-guest-uuid')
  } finally {
    useStore.setState(initial, true)
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
const snapshot = (rows: DeploymentRow[]): DeploymentSnapshot => ({ generation: 2, devicePolicy: { autoEnableMode: 'default_agents', defaultAgents: ['claude'] }, rows })

test('list icons and actual inspector active count/switch share deployment observations', () => {
  const agents = [{ key: 'claude', name: 'Claude Code', detected: true, dir: '/fixture', detectionSource: 'cli' as const, skillsStatus: 'ready' as const }]
  const raw: LocalSkill = { id: 'demo', name: 'demo', displayName: 'Demo', description: '', version: '1', localPath: '/fixture/demo', agents: { claude: 'on', codex: 'off' }, envDeps: [], sharedTo: {}, versions: [], labels: [], sources: [], installed: true, isOwn: false, acquisitionSource: 'local', installCount: 0 }
  const initial = { ...useStore.getInitialState() }
  try {
    for (const enabled of [false, true]) {
      const skill = withDeploymentStates([raw], snapshot([{ ...row('demo', enabled ? 'active' : 'off'), assetKey: 'local:demo' }]))[0]
      Object.assign(useStore.getInitialState(), { ...useStore.getState(), currentUser: null, authStatus: 'guest', activeSpace: { spaceId: 'local', generation: 2 }, agentCapabilities: agents, skills: [skill] })
      const list = renderToStaticMarkup(createElement(SkillLibraryList, { skills: [skill] }))
      const detail = renderToStaticMarkup(createElement(ProfileTab, { skill, installedAgents: agents, agentsLoading: false, keyAttention: 0, onOpenKeys: () => {}, replaceSkill: () => {}, onRefresh: async () => {}, onRepairAgent: () => {}, onSync: async () => null, onRequestSync: () => {}, syncBusy: false, onDelete: () => {}, showDiscussion: false }))
      assert.equal((list.match(/data-row-agent="claude"/g) ?? []).length, enabled ? 1 : 0)
      assert.match(detail, new RegExp(`${enabled ? 1 : 0} active`))
      assert.match(detail, new RegExp(`aria-checked="${enabled}"`))
    }
  } finally { Object.assign(useStore.getInitialState(), initial) }
})

test('any subset and filtered batches exclude hidden selections, other Agents and off-filter rows', () => {
  const all = [row('visible-a'), row('visible-b'), row('hidden'), row('visible-c', 'active', 'codex')]
  const visible = filteredDeployments(all, 'claude', 'All', 'visible')
  assert.deepEqual(deploymentBatchScope(visible, new Set(['entry:visible-b', 'entry:hidden'])), ['visible-b'])
  assert.deepEqual(deploymentBatchScope(visible, new Set()), ['visible-a', 'visible-b'])
  assert.deepEqual(deploymentBatchScope(visible, new Set(['entry:hidden'])), ['visible-a', 'visible-b'])
  assert.deepEqual(deploymentBatchScope([], new Set(['entry:hidden'])), [])
})

test('deployment filters distinguish intent from observed health', () => {
  const all = [row('active', 'active'), row('missing', 'missing_link'), row('wait', 'waiting_for_agent'), row('off'), row('conflict', 'unmanaged_conflict')]
  assert.deepEqual(filteredDeployments(all, 'claude', 'Enabled', '').map(row => row.skillId), ['active', 'missing', 'wait', 'conflict'])
  assert.deepEqual(filteredDeployments(all, 'claude', 'Attention', '').map(row => row.skillId), ['missing', 'conflict'])
  assert.deepEqual(filteredDeployments(all, 'claude', 'Off', '').map(row => row.skillId), ['off'])
})

test('empty Agent matrix explains the asset boundary and offers the existing import route', () => {
  useStore.setState({ deployments: snapshot([]), agentCapabilities: [{ key:'claude', name:'Claude Code', detected:true, dir:'fixture', detectionSource:'cli', skillsStatus:'ready' }] })
  const initial = { ...useStore.getInitialState() }
  Object.assign(useStore.getInitialState(), useStore.getState())
  let html: string
  try { html = renderToStaticMarkup(createElement(AgentsPage)) } finally { Object.assign(useStore.getInitialState(), initial) }
  assert.match(html, /No skills in this workspace/)
  assert.match(html, /Browse Unmanaged Skills/)
  assert.match(html, /0 active \/ 0 desired/)
  assert.doesNotMatch(html, /Unmanaged skills are not included\.<\/p>/)
  assert.match(html, /agent-matrix-toolbar/)
  assert.match(html, /placeholder="Filter Claude Code skills…"/)
  assert.doesNotMatch(html, /Unmanaged on this device/)
  assert.match(html, /disabled=""[^>]*>(<svg.*?<\/svg> )?Enable Filtered \(0\)/)
  assert.doesNotMatch(html, /No matching skills/)
})

test('off managed assets remain visible and count separately from requested deployments', () => {
  useStore.setState({ deployments: snapshot([row('kept-off')]) })
  const initial = { ...useStore.getInitialState() }
  Object.assign(useStore.getInitialState(), useStore.getState())
  let html: string
  try { html = renderToStaticMarkup(createElement(AgentsPage)) } finally { Object.assign(useStore.getInitialState(), initial) }
  assert.match(html, /kept-off/)
  assert.match(html, /0 active \/ 0 desired/)
  assert.match(html, /0\/0/)
  assert.doesNotMatch(html, /No skills in this workspace/)
  assert.doesNotMatch(html, /<button[^>]*>Manually disabled<\/button>/)
})

test('initial deployment read shows loading instead of an empty library claim', () => {
  useStore.setState({ deployments: null })
  const initial = { ...useStore.getInitialState() }
  Object.assign(useStore.getInitialState(), useStore.getState())
  let html: string
  try { html = renderToStaticMarkup(createElement(AgentsPage)) } finally { Object.assign(useStore.getInitialState(), initial) }
  assert.match(html, /Loading skills…/)
  assert.match(html, /aria-busy="true"/)
  assert.doesNotMatch(html, /No skills in this workspace/)
})

test('shared native snapshot updates My Skills and My Agents atomically and rejects late account replies', () => {
  const space = { spaceId: 'official', generation: 2 }
  useStore.setState({ activeSpace: space, spacePending: false, skills: [{ id: 'demo', agents: { claude: 'off' } }] as ReturnType<typeof useStore.getState>['skills'] })
  const next = snapshot([row('demo', 'active')])
  acceptDeployments(next, space)
  assert.equal(useStore.getState().deployments, next)
  assert.equal(useStore.getState().skills[0].agents.claude, 'on')
  acceptDeployments(snapshot([row('demo')]), { spaceId: 'official', generation: 1 })
  assert.equal(useStore.getState().skills[0].agents.claude, 'on')
  useStore.getState().resetSpace({ spaceId: 'other', generation: 3 }, false)
  assert.equal(useStore.getState().deployments, null)
  acceptDeployments(next, space)
  assert.equal(useStore.getState().deployments, null)
})

test('Default Agents uses the shared device policy and detected Agent switches', () => {
  useStore.setState({ deployments: snapshot([]), agentCapabilities: [{ key:'claude', name:'Claude', detected:true, dir:'fixture', detectionSource:'cli', skillsStatus:'ready' }, { key:'codex', name:'Codex', detected:false, dir:'fixture', detectionSource:'none', skillsStatus:'missing' }] })
  const markup = renderToStaticMarkup(createElement(DefaultAgentsCard, { policy: useStore.getState().deployments?.devicePolicy, agents: useStore.getState().agentCapabilities }))
  assert.match(markup, /Default Agents · This Device/)
  assert.match(markup, /Library only/)
  assert.match(markup, /Auto-enable/)
  assert.match(markup, /aria-label="Default on sync: Claude"[^>]*aria-checked="true"|aria-checked="true"[^>]*aria-label="Default on sync: Claude"/)
  assert.doesNotMatch(markup, /Default on sync: Codex/)
  assert.match(markup, /Manually disabled skills will not be re-enabled by future sync/)
})

test('new UI remains English, token-based, semantic and uses existing Portal dialogs', () => {
  for (const path of ['pages/AgentsPage.tsx', 'components/DefaultAgents.tsx', 'components/AgentDeploymentDialog.tsx', 'pages/AgentsPage.css']) {
    const source = readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /[\u3400-\u9fff]/, path)
    assert.doesNotMatch(source, /#[\da-f]{3,8}\b|transition\s*:\s*all/i, path)
    assert.doesNotMatch(source, /<button(?![^>]*type="button")/g, path)
  }
  const dialog = readFileSync(new URL('../src/components/AgentDeploymentDialog.tsx', import.meta.url), 'utf8')
  assert.match(dialog, /FocusTrapDialog/)
  const focus = readFileSync(new URL('../src/components/FocusTrapDialog.tsx', import.meta.url), 'utf8')
  assert.match(focus, /createPortal/)
  assert.match(focus, /role="dialog"/)
  assert.match(focus, /aria-modal="true"/)
})

test.after(() => hooks.deregister())
