import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import * as tasks from '../src/lib/version-create-task.ts'
import { acquireMarketplaceSkill } from '../src/lib/marketplace-acquisition.ts'
import { parseMarketplaceDeepLink } from '../src/lib/marketplace-deep-link.ts'
import type { SpaceHandle } from '../src/lib/tauri.ts'
import type { SessionScope } from '../src/lib/session-scope.ts'

const tick = async (): Promise<void> => { await new Promise(resolve => setImmediate(resolve)) }
const noop = (): void => {}
const a = { spaceId: 'official', generation: 1 }, b = { spaceId: 'official', generation: 2 }
const first = '22222222-2222-4222-8222-222222222222'
const second = '33333333-3333-4333-8333-333333333333'
const third = '44444444-4444-4444-8444-444444444444'
const source = readFileSync(new URL('../src/pages/MarketplacePage.tsx', import.meta.url), 'utf8')
const join = source.slice(source.indexOf('  const joinMySkills = async'), source.indexOf('\n\n  /**', source.indexOf('  const joinMySkills = async')))
const effect = source.slice(source.indexOf('  useEffect(() => {\n    if (!pendingMarketplaceIntent)'), source.indexOf('\n\n  const executeMineAction', source.indexOf('  useEffect(() => {\n    if (!pendingMarketplaceIntent)')))
function evaluate(code: string, dependencies: Record<string, unknown>): unknown {
  const compiled = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  return new Function(...Object.keys(dependencies), compiled)(...Object.values(dependencies))
}

type Intent = { listingId: string; action: 'install' }
function fixture(afterDetail?: () => void) {
  let native: SpaceHandle = a
  let state = { activeSpace: a, currentUser: { id: 'A' }, spacePending: false,
    activeMarketplaceIntent: null as Intent | null, setActiveMarketplaceIntent: (intent: Intent | null): void => { set({ activeMarketplaceIntent: intent }) },
    pendingMarketplaceIntent: null as Intent | null, pendingMarketplaceIntents: [] as Intent[], marketplaceSkills: [] as unknown[], skills: [] as unknown[], setSkills: noop }
  const subscribers: Array<(next: typeof state, previous: typeof state) => void> = []
  const store = { getState: () => state, subscribe: (callback: typeof subscribers[number]) => { subscribers.push(callback) } }
  const scopes: { captureSessionScope?: () => SessionScope; sessionScopeMatches?: (scope: SessionScope) => boolean; requireSessionSpace?: (scope: SessionScope) => Promise<SpaceHandle> } = {}
  const scopeSource = readFileSync(new URL('../src/lib/session-scope.ts', import.meta.url), 'utf8')
  evaluate(scopeSource, { exports: scopes, require: (name: string) => name.includes('tauri') ? { currentSpace: async () => native } : { useStore: store } })
  const set = (patch: Partial<typeof state>): void => {
    const previous = state; state = { ...state, ...patch }
    for (const callback of subscribers) callback(state, previous)
  }
  const storeSource = readFileSync(new URL('../src/store/index.ts', import.meta.url), 'utf8')
  const setter = storeSource.match(/setPendingMarketplaceIntent: (\(intent\) => set\(state => \{[\s\S]*?\n  \}\)),/)![1]
  const enqueue = evaluate(`return ${setter}`, { set: (update: (value: typeof state) => Partial<typeof state>) => { set(update(state)); queueMicrotask(render) } }) as (intent: Intent | null) => void
  const operations: Array<{ kind: string; id: string; space: SpaceHandle }> = []
  const errors: unknown[] = []
  let downloadPause: Promise<void> | undefined
  let cleanup: (() => void) | undefined
  let revision = 0
  let renders = 0
  const busy = { current: false }
  const listing = (id: string): unknown => ({ id, serverId: id, name: id, version: '0.1.0', serverOwnerId: 'author', marketplaceStatus: 'approved', marketplacePackageSha256: 'c'.repeat(64), envDeps: [], labels: [], compatibleAgents: [] })
  const record = (kind: string, id: string, space: SpaceHandle): void => { operations.push({ kind, id, space }); assert.deepEqual(space, a) }
  const dependencies = {
    ...scopes, useStore: store, mode: 'catalog', catalogOfflineAt: () => null,
    marketplaceAction: () => ({ update: false }), acquisitionBusy: busy,
    setOpeningSkillId: noop, setUpdateTarget: noop,
    setAcquisitionRevision: (update: (value: number) => number) => { revision = update(revision); queueMicrotask(render) },
    getLocalSkills: async () => [], mergeMarketplaceSkill: (value: unknown) => value, catalogLocals: (value: unknown) => value,
    setMarketplaceSkills: noop, openSkillSheet: noop, setMode: noop,
    setPendingMarketplaceIntent: enqueue,
    apiGetMarketplaceSkill: async (id: string, space: SpaceHandle) => { record('detail', id, space); afterDetail?.(); return listing(id) },
    apiCreateMarketplaceInstallIntent: async (id: string, _key: string, _source: string, _kind: string, space: SpaceHandle) => { record('register', id, space); return { id: `receipt:${id}` } },
    apiDownloadMarketplacePackage: async (id: string, space: SpaceHandle) => { record('download', id, space); await downloadPause; return { base64: 'fixture', sha256: 'c'.repeat(64), version: '0.1.0' } },
    importSkillPackage: async (input: { serverId: string }, space: SpaceHandle) => { record('import', input.serverId, space); return listing(input.serverId) },
    apiFinishMarketplaceInstallIntent: async (_receipt: string, _status: string, id: string, space: SpaceHandle) => { record('finish', id, space) },
    acquireMarketplaceSkill, syncMarketplaceManagedPresence: async () => {}, requestLibrarySync: noop,
    toast: noop, t: String, messageOf: (error: unknown) => { errors.push(error); return String(error) }, offerKeyInstallGuide: noop,
  }
  const joinMySkills = evaluate(`${join}\nreturn joinMySkills`, dependencies) as (skill: unknown) => Promise<boolean>
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const handler = app.slice(app.indexOf('  const considerDeepLink = useCallback'), app.indexOf('\n\n  const considerDeepLinkRef'))
  const receiveLink = evaluate(`${handler}\nreturn considerDeepLink`, { ...dependencies,
    useCallback: (value: unknown) => value, parseTeamSkillLink: async () => null, parseMarketplaceDeepLink,
    setView: noop, considerTeamInvite: noop, updatePendingTeamSkillLink: noop,
  }) as (raw: string, current: () => boolean) => Promise<void>
  const sheet = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
  const install = sheet.slice(sheet.indexOf('  const executeInstall = async'), sheet.indexOf('\n  const remove = async'))
  const executeDetailInstall = evaluate(`${install}\nreturn executeInstall`, { ...dependencies,
    skill: { ...listing(first) as object, localPath: '' }, selectedAgents: ['codex'],
    isMarketplaceCatalogSource: () => true, setInstallStep: noop, setActionError: noop,
    ensureMarketplaceInstallIntent: async () => { record('register', first, native); return 'receipt' },
  }) as () => Promise<void>
  function render(): void {
    if (++renders > 30) throw Error('intent effect replayed indefinitely')
    cleanup?.()
    evaluate(effect, { ...dependencies, acquisitionRevision: revision, pendingMarketplaceIntent: state.pendingMarketplaceIntent, joinMySkills,
      useEffect: (run: () => (() => void) | undefined) => { cleanup = run() } })
  }
  return {
    operations, errors, receiveLink, executeDetailInstall, join: (id: string) => joinMySkills(listing(id)),
    click: (listingId: string) => { enqueue({ listingId, action: 'install' }) },
    pending: () => state.pendingMarketplaceIntent,
    native: (value: SpaceHandle) => { native = value },
    session: (id: string, space: SpaceHandle) => { native = space; set({ activeSpace: space, currentUser: { id }, pendingMarketplaceIntent: null, pendingMarketplaceIntents: [], activeMarketplaceIntent: null }); render() },
    pauseDownload: () => { let release!: () => void; downloadPause = new Promise(resolve => { release = resolve }); return release },
  }
}

test('native B ahead of frontend A blocks both direct join and pending intent before registration or import', async () => {
  const vm = fixture()
  vm.native(b)
  await assert.rejects(vm.receiveLink(`skillhub://marketplace/${first}?action=install`, () => true), /switched/)
  assert.equal(vm.pending(), null)
  assert.equal(await vm.join(first), false)
  await vm.executeDetailInstall()
  vm.click(second); await tick()
  assert.deepEqual(vm.operations, [])
  assert.equal(vm.pending(), null)
})

for (const change of ['native-2', 'native-3', 'ABA']) {
  test(`marketplace/join/${change} stops after detail before registering a receipt`, async () => {
    const vm = fixture(() => {
      if (change === 'ABA') { vm.session('B', b); vm.session('A', a) }
      else vm.native(change === 'native-2' ? b : { ...a, generation: 3 })
    })
    assert.equal(await vm.join(first), false)
    assert.deepEqual(vm.operations.map(item => item.kind), ['detail'])
    assert.deepEqual(vm.errors, [])
  })
}

test('same-session flow threads A through details, receipt, download, import and completion', async () => {
  const vm = fixture()
  assert.equal(await vm.join(first), true, String(vm.errors))
  assert.deepEqual(vm.operations.map(item => item.kind), ['detail', 'register', 'download', 'import', 'finish'])
  assert.ok(vm.operations.every(item => item.space === a))
})

test('a second link waits for the first download and a third click still works', async () => {
  const vm = fixture(), release = vm.pauseDownload()
  vm.click(first); await tick()
  vm.click(second); await tick()
  assert.equal(vm.pending()?.listingId, second)
  assert.deepEqual(vm.operations.filter(item => item.kind === 'register').map(item => item.id), [first])
  release(); await tick(); await tick()
  assert.deepEqual(vm.operations.filter(item => item.kind === 'import').map(item => item.id), [first, second])
  assert.equal(vm.pending(), null)
  vm.click(third); await tick(); await tick()
  assert.deepEqual(vm.operations.filter(item => item.kind === 'import').map(item => item.id), [first, second, third])
})

test('switch clears waiting intents and A to B to A invalidates the in-flight download', async () => {
  const vm = fixture(), release = vm.pauseDownload()
  vm.click(first); await tick(); vm.click(second); await tick()
  vm.session('B', b); vm.session('A', { ...a, generation: 3 })
  release(); await tick(); await tick()
  assert.equal(vm.pending(), null)
  assert.deepEqual(vm.operations.filter(item => item.kind === 'import'), [])
})

test('three different pending installs stay FIFO while the first download is paused, with duplicate deduplication', async () => {
  const vm = fixture(), release = vm.pauseDownload()
  vm.click(first); await tick()
  vm.click(second); await tick()
  vm.click(second); vm.click(third); await tick()
  assert.equal(vm.pending()?.listingId, second)
  release(); await tick(); await tick(); await tick()
  assert.deepEqual(vm.operations.filter(item => item.kind === 'import').map(item => item.id), [first, second, third])
  assert.equal(vm.pending(), null)
  assert.deepEqual(vm.errors, [])
})

test('switch clears the whole FIFO including its third waiting intent', async () => {
  const vm = fixture(), release = vm.pauseDownload()
  vm.click(first); await tick(); vm.click(second); vm.click(third); await tick()
  vm.session('B', b); release(); await tick(); await tick()
  assert.equal(vm.pending(), null)
  assert.deepEqual(vm.operations.filter(item => item.kind === 'import'), [])
})

test('an active download deduplicates its own clicks and accepts a new click after completion', async () => {
  const vm = fixture(), release = vm.pauseDownload()
  vm.click(first); await tick()
  vm.click(first); vm.click(second); vm.click(third); await tick()
  release(); await tick(); await tick(); await tick()
  assert.deepEqual(vm.operations.filter(item => item.kind === 'import').map(item => item.id), [first, second, third])
  vm.click(first); await tick(); await tick()
  assert.deepEqual(vm.operations.filter(item => item.kind === 'import').map(item => item.id), [first, second, third, first])
  assert.deepEqual(vm.errors, [])
})

for (const generation of [2, 3]) test(`session-bound local refresh rejects delayed native generation ${generation} with frontend still at A`, async () => {
  let native: SpaceHandle = a
  const state = { activeSpace: a, currentUser: { id: 'A' }, spacePending: false }
  let release!: () => void, reached!: () => void
  const paused = new Promise<void>(resolve => { release = resolve })
  const reading = new Promise<void>(resolve => { reached = resolve })
  const handles: SpaceHandle[] = []
  const scopes: Record<string, Function> = {}
  evaluate(readFileSync(new URL('../src/lib/session-scope.ts', import.meta.url), 'utf8'), {
    exports: scopes, require: (name: string) => name.includes('tauri') ? {
      currentSpace: async () => native,
      getLocalSkill: async (_id: string, space: SpaceHandle) => { handles.push(space); reached(); await paused; return { id: 'same', displayName: 'B-only', localPath: '/B/same' } },
    } : { useStore: { getState: () => state, subscribe: () => {} } },
  })
  const scope = scopes.captureSessionScope()
  const operation = scopes.getSessionLocalSkill('same', scope) as Promise<unknown>
  await reading
  native = { ...a, generation }; release()
  await assert.rejects(operation, /switched/)
  assert.deepEqual(handles, [a]); assert.equal(state.currentUser.id, 'A')
  await assert.rejects(scopes.getSessionLocalSkill('same', scope), /switched/)
  assert.equal(handles.length, 1)
})

for (const phase of ['preflight', 'install']) test(`Agent enablement ${phase} cannot update a modal after a native-only switch`, async () => {
  let native: SpaceHandle = a
  const state = { activeSpace: a, currentUser: { id: 'A' }, spacePending: false }
  const scopes: Record<string, unknown> = {}
  evaluate(readFileSync(new URL('../src/lib/session-scope.ts', import.meta.url), 'utf8'), {
    exports: scopes, require: (name: string) => name.includes('tauri') ? { currentSpace: async () => native }
      : { useStore: { getState: () => state, subscribe: noop } },
  })
  let release!: () => void, reached!: () => void
  const paused = new Promise<void>(resolve => { release = resolve })
  const boundary = new Promise<void>(resolve => { reached = resolve })
  const effects: string[] = []
  const record = (name: string) => (): void => { effects.push(name) }
  const modal = readFileSync(new URL('../src/components/AgentEnablementModal.tsx', import.meta.url), 'utf8')
  const body = phase === 'preflight'
    ? modal.slice(modal.indexOf('  useEffect(() => {'), modal.indexOf('  const enable = async'))
    : `${modal.slice(modal.indexOf('  const enable = async'), modal.indexOf('  return <ConfirmModal'))}\nreturn enable()`
  const pause = async (space: SpaceHandle): Promise<{ planDigest: string }> => { assert.deepEqual(space, a); reached(); await paused; return { planDigest: 'plan' } }
  const work = evaluate(body, {
    ...scopes, useEffect: (run: () => unknown) => run(), skillId: 'same', agent: 'codex', plan: { planDigest: 'plan' }, busy: false,
    preflightInstallSkill: (_id: string, _agents: string[], space: SpaceHandle) => pause(space),
    installSkill: (_id: string, _agents: string[], _plan: unknown, space: SpaceHandle) => pause(space),
    setPlan: record('plan'), setBusy: record('busy'), setError: record('error'), onEnabled: record('enabled'), onClose: record('close'), userMessage: String,
  })
  await boundary; effects.length = 0; native = b; release()
  await work; await tick(); await tick()
  assert.deepEqual(effects, [])
})

for (const phase of ['acquire', 'import', 'preflight', 'install', 'local', 'rollback', 'rollbackRefresh']) {
  for (const nativeOnly of [false, true]) {
  for (const returnToA of [false, true]) {
    test(`detail ${phase} ${nativeOnly ? 'native-only switch' : 'frontend switch'} late return after ${returnToA ? 'A to B to A' : 'A to B'} cannot write lists, steps, toast, keys or sync`, async () => {
      const sheet = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
      let state = { activeSpace: a, currentUser: { id: 'A' }, spacePending: false, skills: [] as unknown[], marketplaceSkills: [] as unknown[] }
      let native: SpaceHandle = a
      let changed: (next: typeof state, previous: typeof state) => void = noop
      const store = { getState: () => state, subscribe: (listener: typeof changed) => { changed = listener } }
      const scopes: Record<string, unknown> = {}
      evaluate(readFileSync(new URL('../src/lib/session-scope.ts', import.meta.url), 'utf8'), {
        exports: scopes, require: (name: string) => name.includes('tauri') ? { currentSpace: async () => nativeOnly ? native : state.activeSpace } : { useStore: store },
      })
      let release!: () => void, reached!: () => void
      const waiting = new Promise<void>(resolve => { release = resolve })
      const atBoundary = new Promise<void>(resolve => { reached = resolve })
      const pause = async (name: string): Promise<void> => { if (phase === name) { reached(); await waiting } }
      const effects: string[] = []
      const record = (name: string) => (..._args: unknown[]): void => { effects.push(name) }
      const marketplace = ['import', 'rollback', 'rollbackRefresh'].includes(phase)
      const skill = { id: 'remote', name: 'demo', serverId: 'server', serverOwnerId: 'author', displayName: 'Private A', localPath: '', teamSharedFrom: 'team',
        envDeps: [], sharedTo: {}, version: '1.0.0', installCount: 0, marketplacePackageSha256: 'c'.repeat(64) }
      const asset = { ...skill, id: 'managed-A', localPath: '/A/private', envDeps: [], acquisitionSource: 'team' }
      const deps = {
        ...scopes, useStore: store, skill, currentUser: { id: 'A' }, selectedAgents: ['codex'], managedSkillId: 'managed-A', installPreflight: null,
        isMarketplaceCatalogSource: () => marketplace, catalogOfflineAt: () => false, ensureMarketplaceInstallIntent: async () => undefined,
        acquireTeamSkill: async () => { await pause('acquire'); return asset },
        apiDownloadMarketplacePackage: async () => ({ sha256: 'c'.repeat(64), version: '1.0.0', base64: 'fixture' }),
        importSkillPackage: async () => { await pause('import'); return { ...asset, marketplaceReplacementRecoveryId: 'recovery-A' } },
        remoteManagedSkillId: () => 'managed-A', hydrateDownloadedSkill: () => asset,
        preflightInstallSkill: async () => { await pause('preflight'); return { sources: phase.startsWith('rollback') ? [{}] : [], hasConflicts: false, planDigest: 'plan' } },
        installSkill: async (_id: string, _agents: string[], _options: unknown, space: SpaceHandle) => { assert.deepEqual(space, a); await pause('install') },
        localSkill: async () => { await pause('local'); await pause('rollbackRefresh'); return asset },
        rollbackMarketplaceReplacement: async () => { await pause('rollback') }, sameAgentPreflightState: () => false,
        setSkills: record('skills'), setMarketplaceSkills: record('marketplace'), replaceSkillInStore: record('replace'),
        setInstallStep: record('step'), setActionError: record('error'), setInstallPreflight: record('preflight'),
        refreshTeamSkillKeys: record('keys'), toast: record('toast'), requestLibrarySync: record('sync'), offerKeyInstallGuide: record('guide'),
        apiFinishMarketplaceInstallIntent: async () => { effects.push('receipt') },
        reconcileLocalSkillRefresh: (_current: unknown, refreshed: unknown) => refreshed, OFFICIAL_ENDPOINTS: { catalogOrigin: 'https://catalog.test' },
        t: String, messageOf: String,
      }
      const rollbackSource = sheet.slice(sheet.indexOf('  const restoreMarketplaceStateAfterRollback'), sheet.indexOf('  const reviewInstall'))
      const restoreMarketplaceStateAfterRollback = evaluate(`${rollbackSource}\nreturn restoreMarketplaceStateAfterRollback`, deps)
      const installSource = sheet.slice(sheet.indexOf('  const executeInstall = async'), sheet.indexOf('\n  const remove = async'))
      const execute = evaluate(`${installSource}\nreturn executeInstall`, { ...deps, restoreMarketplaceStateAfterRollback }) as () => Promise<void>
      const work = execute()
      await atBoundary
      const switchTo = (id: string, space: SpaceHandle): void => { const previous = state; state = { ...state, currentUser: { id }, activeSpace: space, skills: [] }; changed(state, previous) }
      if (nativeOnly) { native = returnToA ? { ...a, generation: 3 } : b }
      else {
        switchTo('B', b)
        if (returnToA) switchTo('A', a) // Even handle reuse must fail the epoch check.
      }
      effects.length = 0
      release(); await work
      assert.deepEqual(effects, [])
      assert.deepEqual(state.skills, [])
    })
  }
  }
}

for (const generation of [1, 2, 3]) {
  const moved = { ...a, generation }
  function simulation() {
    let native = a
    const effects: string[] = []
    const record = (effect: string) => (): void => { effects.push(effect) }
    const state = { activeSpace: a, currentUser: { id: 'A' }, spacePending: false, skills: [{ id: 'demo' }], marketplaceSkills: [], replaceSkill: record('refresh') }
    const store = { getState: () => state, subscribe: noop }
    const scopes: Record<string, unknown> = {}
    const tauri = { currentSpace: async () => native, getLocalSkill: async () => ({ id: 'demo' }) }
    evaluate(readFileSync(new URL('../src/lib/session-scope.ts', import.meta.url), 'utf8'), {
      exports: scopes, require: (name: string) => name.includes('tauri') ? tauri : { useStore: store },
    })
    const move = (): void => { native = moved }
    const deps = { ...scopes, useStore: store, ...tauri, currentUser: state.currentUser, readAuthSpace: () => a,
      t: String, messageOf: String, toast: record('toast'), requestLibrarySync: record('sync'), setBusy: noop,
      managedSkillId: 'demo', setRestoreTarget: noop, replaceSkill: state.replaceSkill, reconcileLocalSkillRefresh: String }
    return { effects, record, deps, move }
  }
  test(`version-task/${generation} releases its snapshot and only notifies its original session`, async () => {
    const { effects, record, deps, move } = simulation()
    const runtime = {} as typeof import('../src/lib/version-create-runtime.ts')
    evaluate(readFileSync(new URL('../src/lib/version-create-runtime.ts', import.meta.url), 'utf8'), {
      exports: runtime, require: () => ({ ...deps, ...tasks, ApiError: Error, userMessage: String,
        sameSpace: (x: SpaceHandle, y: SpaceHandle) => x.generation === y.generation,
        freezeSkillVersion: async () => 'fixture', saveFrozenSkillVersion: async () => {},
        getSkillVersions: async () => { move(); return [] }, releaseFrozenSkillVersion: async () => record('release')(),
      }),
    })
    const identity = runtime.versionIdentity('demo')
    await runtime.versionCreateTasks.start({ ...identity, version: '0.1.1', changelog: 'save', allocation: 'auto' })
    await tick()
    assert.equal(runtime.versionCreateTasks.get(tasks.versionTaskKey(identity))?.phase, generation === 1 ? 'succeeded' : 'cancelled')
    assert.deepEqual(effects, generation === 1 ? ['refresh', 'sync', 'toast', 'release'] : ['release'])
  })
  if (generation === 1) {
    for (const event of ['before-freeze', 'between-freeze-and-save', 'versions-lock-io', 'network', 'wrapped']) {
      test(`version-extra/${event} distinguishes native switches from failures`, async () => {
        const { effects, deps, record } = simulation()
        const runtime = {} as typeof import('../src/lib/version-create-runtime.ts')
        const switched = '账号或空间已切换，请通过同步核对已提交的版本'
        evaluate(readFileSync(new URL('../src/lib/version-create-runtime.ts', import.meta.url), 'utf8'), {
          exports: runtime, require: () => ({ ...deps, ...tasks, ApiError: Error, userMessage: String,
            sameSpace: (x: SpaceHandle, y: SpaceHandle) => x.generation === y.generation,
            freezeSkillVersion: async (_id: string, _message: string, _version: string, space: SpaceHandle) => {
              if (event === 'before-freeze' && space?.generation === a.generation) throw 'Space or account switched; previous request discarded.'
              return 'fixture'
            },
            saveFrozenSkillVersion: async () => {
              if (event === 'between-freeze-and-save') throw new Error(switched)
              record('write')()
            },
            getSkillVersions: async () => {
              if (event === 'before-freeze') throw 'Space or account switched; previous request discarded.'
              throw new Error(event === 'wrapped' ? `I/O: ${switched}` : event)
            },
            releaseFrozenSkillVersion: async () => record('release')(),
          }),
        })
        const identity = runtime.versionIdentity('demo')
        await runtime.versionCreateTasks.start({ ...identity, version: '0.1.1', changelog: 'save', allocation: 'auto' })
        await tick()
        const cancelled = event === 'before-freeze' || event === 'between-freeze-and-save'
        assert.equal(runtime.versionCreateTasks.get(tasks.versionTaskKey(identity))?.phase, cancelled ? 'cancelled' : 'failed')
        assert.deepEqual(effects, cancelled ? event === 'before-freeze' ? [] : ['release'] : ['write', 'toast', 'sync'])
      })
    }
    continue
  }
  test(`version_restore/native-${generation} blocks writes and errors`, async () => {
    const { effects, deps, move, record } = simulation()
    const sheet = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
    const body = sheet.slice(sheet.indexOf('  const restore = async (target:'), sheet.indexOf('  const openSnapshot = async'))
    move()
    await evaluate(body + '\nreturn restore({hash:"target"})', { ...deps, restoreSkillVersion: record('write') })
    assert.deepEqual(effects, [])
  })
  for (const action of ['install', 'discuss']) test(`marketplace/native-${generation}-${action} never maintains or opens another workspace`, async () => {
    const { effects, deps, move, record } = simulation()
    const intent = { listingId: first, action }
    evaluate(effect, { ...deps, acquisitionRevision: 0, acquisitionBusy: { current: false }, mode: 'catalog',
      useStore: { getState: () => ({ ...deps.useStore.getState(), pendingMarketplaceIntent: intent }) },
      pendingMarketplaceIntent: intent, setPendingMarketplaceIntent: noop, useEffect: (run: () => void) => run(),
      apiGetMarketplaceSkill: async () => { move(); return { id: first } },
      getLocalSkills: async (space: SpaceHandle) => { if (space !== a) effects.push('writeB'); return [] },
      catalogLocals: () => [], mergeMarketplaceSkill: () => ({ id: first }), setMarketplaceSkills: record('merge'),
      openSkillSheet: record('open'), joinMySkills: record('register'),
    })
    await tick()
    assert.deepEqual(effects, [])
  })
  test(`rollback/${generation}/refresh discards delayed trash from another generation`, async () => {
    const { effects, deps, move, record } = simulation()
    const settings = readFileSync(new URL('../src/pages/SettingsPage.tsx', import.meta.url), 'utf8')
    const body = settings.slice(settings.indexOf('  const refreshTrash = useCallback'), settings.indexOf('  const openTrash = async'))
    await evaluate(body + '\nreturn refreshTrash()', { ...deps, useCallback: (value: unknown) => value, trashGenerationRef: { current: 0 },
      setTrashLoading: noop, setTrashRefreshing: noop, setTrashError: noop, setTrashItems: record('trash'),
      listTrashItems: async () => { move(); return ['B-only'] }, apiGetSkillTrash: async () => [], libraryListEntries: async () => null,
      setLibraryTrashList: record('library'), setAccountTrashItems: record('account'), trashActionError: String,
    })
    assert.deepEqual(effects, [])
  })
}
