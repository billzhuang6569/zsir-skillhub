import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { consumePendingDeepLinks } from '../src/lib/deep-link-consumer.ts'

const tick = async (): Promise<void> => { await new Promise(resolve => setImmediate(resolve)) }
const link = 'skillhub://marketplace/22222222-2222-4222-8222-222222222222?action=install'

for (const failure of ['reject', 'timeout'] as const) {
  test(`one ${failure} in a native batch still consumes every following link`, async () => {
    const received: string[] = []
    let delivered = false
    const stop = consumePendingDeepLinks({
      listen: async () => () => {}, take: async () => { if (delivered) return []; delivered = true; return ['one', 'two', 'three'] },
      capture: () => 1, matches: () => true, ready: () => true, sessionReady: () => true, subscribe: () => () => {},
      consume: async (value, current) => {
        if (value === 'one') { if (failure === 'reject') throw Error('bad link'); await new Promise(resolve => setTimeout(resolve, 25)) }
        if (current()) received.push(value)
      }, timeoutMs: 5,
    })
    await new Promise(resolve => setTimeout(resolve, 45))
    assert.deepEqual(received, ['two', 'three'])
    stop()
  })
}

test('a late timed-out take is delivered without another notification and never crosses a session', async () => {
  for (const switchSession of [false, true]) {
    let epoch = 1, change: () => void = () => {}, resolve!: (links: string[]) => void
    const received: string[] = []
    let takes = 0
    const stop = consumePendingDeepLinks({
      listen: async () => () => {}, take: async () => { if (++takes > 1) return []; return new Promise<string[]>(done => { resolve = done }) },
      capture: () => epoch, matches: expected => epoch === expected, ready: () => true, sessionReady: () => true,
      subscribe: callback => { change = callback; return () => {} }, consume: async value => { received.push(value) }, timeoutMs: 5,
    })
    await new Promise(done => setTimeout(done, 15))
    if (switchSession) { epoch++; change() }
    resolve(['one', 'two']); await tick(); await tick()
    assert.deepEqual(received, switchSession ? [] : ['one', 'two'])
    stop()
  }
})

test('marketplace session refresh probes health as well as preparing catalog media, allowing B queued links', async () => {
  const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('    const refresh = (): void => {', source.indexOf('const mediaSpaceKey'))
  const end = source.indexOf('\n    refresh()', start)
  const body = source.slice(start, end)
  let health = 0, media = 0
  const state = { serverInfo: null as unknown, activeSpace: { spaceId: 'official', generation: 2 } }
  const compiled = ts.transpileModule(`${body}\nrefresh()`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('spacePending', 'activeSpace', 'view', 'prepareCatalogMedia', 'spaceProfile', 'apiHealth', 'cancelled', 'sameSpace', 'useStore', compiled)(
    false, state.activeSpace, 'marketplace', async () => { media++ }, () => 'official', async () => { health++; return { ok: true } },
    false, () => true, { getState: () => state, setState: (patch: Partial<typeof state>) => Object.assign(state, patch) },
  )
  await tick()
  assert.equal(media, 1); assert.equal(health, 1); assert.ok(state.serverInfo)
  const received: string[] = []
  const stop = consumePendingDeepLinks({ listen: async () => () => {}, take: async () => ['B'], capture: () => 2, matches: expected => expected === 2,
    ready: () => Boolean(state.serverInfo), sessionReady: () => true, subscribe: () => () => {}, consume: async value => { received.push(value) } })
  await tick(); assert.deepEqual(received, ['B']); stop()
})

test('duplicate wakes coalesce and a never-returning take does not block a later wake', async () => {
  let notify: () => void = () => {}, takes = 0
  const received: string[] = []
  const stop = consumePendingDeepLinks({
    listen: async callback => { notify = callback; return () => {} },
    take: async () => { if (++takes === 1) return new Promise(() => {}); return takes === 2 ? [link, 'second'] : [] },
    capture: () => 1, matches: () => true, ready: () => true, sessionReady: () => true,
    subscribe: () => () => {}, consume: async value => { received.push(value) }, timeoutMs: 5,
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  for (let index = 0; index < 100; index++) notify()
  await tick()
  assert.equal(takes, 3) // Retry the lost claim, then pull newer queued clicks.
  assert.deepEqual(received, [link, 'second'])
  stop()
})

for (const replayEmpty of [true, false]) test(`late empty take cannot consume the only wake (empty replay=${replayEmpty})`, async () => {
  let wake!: () => void
  const attempts: Array<{ id: string; resolve: (links: string[]) => void }> = []
  const received: string[] = []
  const stop = consumePendingDeepLinks({
    listen: async callback => { wake = callback; return () => {} },
    take: async (_scope, _allow, id) => new Promise(resolve => { attempts.push({ id, resolve }) }),
    capture: () => 1, matches: () => true, ready: () => true, sessionReady: () => true,
    subscribe: () => () => {}, consume: async value => { received.push(value) }, timeoutMs: 10,
  })
  await tick()
  await new Promise(resolve => setTimeout(resolve, 25))
  wake(); await tick()
  assert.equal(attempts[0].id, attempts[1].id)
  attempts[0].resolve([]); await tick()
  attempts[1].resolve(replayEmpty ? [] : ['new']); await tick()
  attempts[2]?.resolve(replayEmpty ? ['new'] : []); await tick()
  stop()
  assert.deepEqual(received, ['new'])
  assert.notEqual(attempts[2]?.id, attempts[0].id)
})

test('a failed first claim preserves cold-start attribution until its successful retry', async () => {
  let notify = (): void => {}, calls = 0
  const allowed: boolean[] = [], ids: string[] = [], received: string[] = []
  const stop = consumePendingDeepLinks({
    listen: async callback => { notify = callback; return () => {} },
    take: async (_scope, allowUnbound, requestId) => {
      allowed.push(allowUnbound); ids.push(requestId)
      if (++calls === 1) throw Error('IPC unavailable before dequeue')
      return calls === 2 ? ['cold'] : []
    }, capture: () => 1, matches: () => true, ready: () => true, sessionReady: () => true,
    subscribe: () => () => {}, consume: async value => { received.push(value) },
  })
  await tick(); notify(); await tick()
  assert.deepEqual(allowed, [true, true, false])
  assert.equal(ids[0], ids[1]); assert.notEqual(ids[1], ids[2])
  assert.deepEqual(received, ['cold']); stop()
})

test('timed-out claim replays before newer work and its late response never duplicates delivery', async () => {
  let notify = (): void => {}, release!: (links: string[]) => void, firstId = ''
  const received: string[] = [], ids: string[] = []
  const stop = consumePendingDeepLinks({
    listen: async callback => { notify = callback; return () => {} },
    take: async (_scope, _allow, id) => {
      ids.push(id)
      if (!firstId) { firstId = id; return new Promise<string[]>(resolve => { release = resolve }) }
      if (id === firstId) return ['old'] // Actual native claim replay.
      return ids.length === 3 ? ['new'] : []
    }, capture: () => 1, matches: () => true, ready: () => true, sessionReady: () => true,
    subscribe: () => () => {}, consume: async value => { received.push(value) }, timeoutMs: 5,
  })
  await new Promise(resolve => setTimeout(resolve, 15)); notify(); await tick()
  assert.deepEqual(received, ['old', 'new'])
  release(['old']); await tick()
  assert.deepEqual(received, ['old', 'new']); assert.equal(ids[0], ids[1]); stop()
})

test('ready resumes cached siblings and also takes links notified while unavailable', async () => {
  let ready = true, notify = (): void => {}, changed = (): void => {}, calls = 0
  const received: string[] = []
  const stop = consumePendingDeepLinks({
    listen: async callback => { notify = callback; return () => {} },
    take: async () => ++calls === 1 ? ['one', 'cached'] : calls === 2 ? ['new'] : [],
    capture: () => 1, matches: () => true, ready: () => ready, sessionReady: () => true,
    subscribe: callback => { changed = callback; return () => {} },
    consume: async value => { received.push(value); if (value === 'one') { ready = false; changed() } },
  })
  await tick(); notify(); await tick()
  assert.deepEqual(received, ['one'])
  ready = true; changed(); await tick()
  assert.deepEqual(received, ['one', 'cached', 'new']); stop()
})

function fixture(cold: string[] = []) {
  let queue = cold.map(url => ({ url, owner: 1 }))
  let epoch = 1
  let ready = true
  let notify: () => void = () => {}
  const subscribers = new Set<() => void>()
  const received: string[] = []
  let pause: Promise<void> | undefined
  let takePause: Promise<void> | undefined
  let takes = 0
  const mount = (): (() => void) => consumePendingDeepLinks({
    listen: async callback => { notify = callback; return () => { notify = () => {} } },
    take: async expected => { takes++; const links = queue.filter(item => item.owner === expected).map(item => item.url); queue = queue.filter(item => item.owner > expected); await takePause; return links },
    capture: () => epoch, matches: expected => expected === epoch,
    ready: () => ready, sessionReady: () => true,
    subscribe: callback => { subscribers.add(callback); return () => { subscribers.delete(callback) } },
    consume: async (value, current) => { await pause; if (current()) received.push(`${epoch}:${value}`) },
  })
  return {
    mount, received,
    click: () => { queue.push({ url: link, owner: epoch }); notify() },
    takes: () => takes,
    refresh: () => { for (const callback of subscribers) callback() },
    switch: () => { epoch++; for (const callback of subscribers) callback() },
    setReady: (value: boolean) => { ready = value },
    pause: (value: Promise<void>) => { pause = value },
    pauseTake: (value: Promise<void>) => { takePause = value },
  }
}

test('cold startup and live notification each consume once, refresh and re-subscribe never replay', async () => {
  const state = fixture([link])
  let stop = state.mount()
  await tick()
  assert.equal(state.received.length, 1)
  state.refresh(); await tick()
  stop(); stop = state.mount(); await tick()
  assert.equal(state.received.length, 1)
  state.click(); await tick()
  assert.equal(state.received.length, 2)
  state.refresh(); await tick()
  stop(); stop = state.mount(); await tick()
  assert.equal(state.received.length, 2)
  // An explicit second click after completion is a new native dispatch.
  state.click(); await tick()
  assert.equal(state.received.length, 3)
  stop()
})

test('App keeps its cold queue through the first pending space until the initial session is stable', async () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const body = app.match(/sessionReady: \(\) => \{([\s\S]*?)\n    \},/)
  assert.ok(body)
  const state: { activeSpace: { spaceId: string; generation: number } | null; spacePending: boolean; authStatus: string; authIdentityPending: boolean } = {
    activeSpace: null, spacePending: false, authStatus: 'guest', authIdentityPending: false,
  }
  const sessionReady = (): boolean => new Function('useStore', body[1])({ getState: () => state }) as boolean
  let epoch = 0, notify: () => void = () => {}, changed: () => void = () => {}
  let queue = [link]
  const received: string[] = []
  const stop = consumePendingDeepLinks({
    listen: async callback => { notify = callback; return () => {} },
    take: async () => { const links = queue; queue = []; return links },
    capture: () => epoch, matches: expected => expected === epoch && !state.spacePending,
    sessionReady, ready: () => !state.spacePending && sessionReady(),
    subscribe: callback => { changed = callback; return () => {} },
    consume: async value => { received.push(value) },
  })
  await tick()
  state.activeSpace = { spaceId: 'local', generation: 1 }; state.spacePending = true; epoch++; changed()
  await tick()
  assert.deepEqual(received, [])
  state.spacePending = false; epoch++; changed()
  await tick()
  assert.deepEqual(received, [link])
  changed(); await tick()
  assert.deepEqual(received, [link])
  queue.push(link); notify(); await tick()
  assert.deepEqual(received, [link, link])
  stop()
})

test('switch discards A queued work while unavailable and accepts a new B click', async () => {
  const state = fixture()
  const stop = state.mount(); await tick()
  state.setReady(false)
  state.click()
  state.switch()
  state.setReady(true); state.refresh(); await tick()
  assert.deepEqual(state.received, [])
  state.click(); await tick()
  assert.deepEqual(state.received, [`2:${link}`])
  stop()
})

for (const boundary of ['take', 'parse'] as const) test(`switch invalidates A across asynchronous ${boundary}, including A to B to A`, async () => {
  const state = fixture()
  const stop = state.mount(); await tick()
  let release!: () => void
  const paused = new Promise<void>(resolve => { release = resolve })
  if (boundary === 'take') state.pauseTake(paused)
  else state.pause(paused)
  state.click(); await tick()
  state.switch(); state.switch()
  release(); await tick()
  assert.deepEqual(state.received, [])
  state.click(); await tick()
  assert.deepEqual(state.received, [`3:${link}`])
  stop()
})

test('Marketplace pending-intent fetch cannot join, open, or clear a new session after switching', async () => {
  const source = readFileSync(new URL('../src/pages/MarketplacePage.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('  useEffect(() => {\n    if (!pendingMarketplaceIntent) return')
  const effect = source.slice(start, source.indexOf('\n\n  const executeMineAction', start))
  let resolve!: (value: unknown) => void
  const response = new Promise<unknown>(done => { resolve = done })
  let epoch = 1, joins = 0, opened = 0, cleared = 0
  const intent = { listingId: 'A', action: 'install' }
  const state = { pendingMarketplaceIntent: intent }
  const dependencies = {
    useEffect: (run: () => unknown) => run(), pendingMarketplaceIntent: intent,
    mode: 'catalog', setMode: () => {}, captureSessionScope: () => epoch,
    acquisitionBusy: { current: false }, acquisitionRevision: 0, requireSessionSpace: async () => ({ spaceId: 'official', generation: 1 }),
    sessionScopeMatches: (expected: number) => epoch === expected,
    sessionSpaceMatches: async (expected: number) => epoch === expected,
    apiGetMarketplaceSkill: () => response, getLocalSkills: async () => [],
    useStore: { getState: () => state }, mergeMarketplaceSkill: () => ({}), catalogLocals: () => [],
    setMarketplaceSkills: () => { throw Error('stale update') }, joinMySkills: () => { joins++ },
    openSkillSheet: () => { opened++ }, setPendingMarketplaceIntent: () => { cleared++ },
    toast: () => { throw Error('stale toast') }, t: String, messageOf: String,
  }
  const compiled = ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText
  new Function(...Object.keys(dependencies), compiled)(...Object.values(dependencies))
  epoch++
  state.pendingMarketplaceIntent = { listingId: 'B', action: 'install' }
  resolve({ id: 'A' }); await tick()
  assert.deepEqual([joins, opened, cleared], [0, 0, 0])
})

test('session scope rejects a returned A identity after an intervening B session', () => {
  let state = { activeSpace: { spaceId: 'official', generation: 1 }, currentUser: { id: 'A' }, spacePending: false }
  let changed: (next: typeof state, previous: typeof state) => void = () => {}
  const useStore = { getState: () => state, subscribe: (listener: typeof changed) => { changed = listener } }
  const exports: { captureSessionScope?: () => unknown; sessionScopeMatches?: (scope: unknown) => boolean } = {}
  const source = readFileSync(new URL('../src/lib/session-scope.ts', import.meta.url), 'utf8')
  new Function('require', 'exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(() => ({ useStore }), exports)
  const original = exports.captureSessionScope!()
  for (const id of ['B', 'A']) { const previous = state; state = { ...state, currentUser: { id } }; changed(state, previous) }
  assert.equal(exports.sessionScopeMatches!(original), false)
})

test('an unresolved A take never discards B new clicks and 100 unrelated updates do zero IPC', async () => {
  let epoch = 1, notify: () => void = () => {}, changed: () => void = () => {}
  let queue: Array<{ url: string; owner: number }> = []
  const waiting: Array<() => void> = []
  const received: string[] = []
  let inFlight = 0, maximum = 0
  const stop = consumePendingDeepLinks({
    listen: async callback => { notify = callback; return () => {} },
    take: expected => {
      maximum = Math.max(maximum, ++inFlight)
      const links = queue.filter(item => item.owner === expected).map(item => item.url)
      queue = queue.filter(item => item.owner > expected)
      return new Promise<string[]>(resolve => { waiting.push(() => { inFlight--; resolve(links) }) })
    },
    capture: () => epoch, matches: expected => expected === epoch,
    ready: () => true, sessionReady: () => true,
    subscribe: callback => { changed = callback; return () => {} },
    consume: async value => { received.push(`${epoch}:${value}`) },
  })
  await tick()
  queue = [{ url: 'A request', owner: 1 }]
  notify()
  epoch++
  changed()
  queue.push({ url: 'B request', owner: 2 }); notify()
  await tick()
  assert.equal(waiting.length, 1)
  for (let index = 0; index < 4; index++) {
    waiting.shift()?.()
    await tick()
  }
  assert.deepEqual(received, ['2:B request'])
  assert.equal(maximum, 1)
  for (let index = 0; index < 100; index++) changed()
  await tick()
  assert.equal(waiting.length, 0)
  queue = [{ url: 'B again', owner: 2 }]; notify(); await tick()
  waiting.shift()?.(); await tick()
  assert.deepEqual(received, ['2:B request', '2:B again'])
  stop()
})
