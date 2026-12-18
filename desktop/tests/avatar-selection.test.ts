import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import type { LocalSkill } from '../src/store/index.ts'
import type { LibraryEntryList } from '../src/lib/library-sync.ts'
import { avatarDisplayKey, avatarSelectionKey, avatarSelectionTarget, preferAvatarSelection, readAvatarHistoryResponse, readAvatarSelection } from '../src/lib/avatar-selection.ts'
import { spaceCapabilities } from '../src/lib/space-capabilities.ts'
import type { ApiHealth } from '../src/lib/api.ts'
import * as targeting from '../src/lib/avatar-selection.ts'
import type { CustomAvatarImage } from '../src/lib/api.ts'
import type * as operations from '../src/lib/skill-avatar-operations.ts'

const own = {
  id: 'managed', acquisitionSource: 'local', libraryAccountId: 'owner', libraryEntryId: 'entry',
} as LocalSkill
const library: LibraryEntryList = { userId: 'owner', entries: [{
  entryId: 'entry', name: 'sample', displayName: 'Sample', revision: 3, sourceKind: 'local', deleted: false, localSkillId: null,
}] }
const historyCapability = 'skills.avatar-history.v1'
const historyItems = [
  { id: '00000000-0000-4000-8000-000000000001', url: 'https://example.test/current.png', current: true },
  { id: '00000000-0000-4000-8000-000000000002', url: null, current: false },
]

test('an undownloaded personal entry has its own target and cannot be matched by an old name or binding', () => {
  assert.deepEqual(avatarSelectionTarget(own, 'owner', library), {
    type: 'libraryEntry', entryId: 'entry', authorSkillId: null, entryRevision: 3,
  })
  assert.equal(avatarSelectionTarget(own, 'other', library), null)
  assert.equal(avatarSelectionTarget(own, 'owner', { ...library, entries: [] }), null)
  assert.equal(avatarSelectionTarget(own, 'owner', { ...library, entries: [{ ...library.entries[0]!, deleted: true }] }), null)
  assert.equal(avatarSelectionTarget({ ...own, serverId: 'old' }, 'owner', library), null)
  assert.equal(avatarSelectionTarget({ ...own, acquisitionSource: 'team' }, 'owner', library), null)
  assert.equal(avatarDisplayKey({ ...own, catalogOrigin: 'store' }, 'owner'), null)
  assert.equal(avatarDisplayKey(own, 'other'), null)
})

test('a bound library entry and its confirmed team projection address the same author avatar', () => {
  const skill = { ...own, serverId: 'author-id', serverAccessValidatedForUserId: 'owner' }
  const entry = { ...library.entries[0]!, serverSkillId: 'author-id', authorSkillId: 'author-id' }
  const target = avatarSelectionTarget(skill, 'owner', { ...library, entries: [entry] })
  assert.ok(target)
  assert.equal(avatarSelectionKey(target), avatarDisplayKey(skill, 'owner', { ...library, entries: [entry] }))
  assert.equal(avatarSelectionKey(target), avatarDisplayKey({ ...skill, teamSharedFrom: 'team' }, 'owner'))
})

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const square = (image: string): CustomAvatarImage => ({ mimeType: 'image/png', dataBase64: image })
const avatarSource = readFileSync(new URL('../src/lib/skill-avatar-operations.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(avatarSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function bridge() {
  const sent: { id: string; type: string; historyId?: string; expectedRevision: number | null; imageBase64?: string }[] = []
  const cancelled: string[] = []
  const first = deferred<void>()
  const baseline = deferred<unknown>()
  let reads = 0
  let historyReads = 0
  let historySupported = true
  const historyResponse = deferred<unknown>()
  let generation = 1
  let cleanup: void | (() => void)
  let jobs: unknown[] = []
  const persisted = new Map<string, string>()
  const space = { spaceId: 'official', generation: 1 }
  const state = { activeSpace: space, authSpace: space, spacePending: false, currentUser: { id: 'owner' }, libraryEntries: library }
  const store = Object.assign((select: (state: unknown) => unknown) => select(state), { getState: () => state })
  const refresh = (): void => {
    // Native does not dispatch null revisions, but still lists the retained file.
    jobs = sent.map((item, sequence) => ({
      clientOperationId: item.id, sequence, phase: item.expectedRevision === null ? 'needsAttention' : 'pending',
      attentionReason: item.expectedRevision === null ? 'selectionRevisionRequired' : null,
      intent: { type: 'setAvatar', target: { type: 'libraryEntry', entryId: 'entry' }, expectedRevision: item.expectedRevision },
    })).filter(job => !cancelled.includes(job.clientOperationId))
  }
  const imports: Record<string, unknown> = {
    react: { useEffect: (effect: () => (() => void)) => { cleanup?.(); cleanup = effect() }, useSyncExternalStore: (_: unknown, snapshot: () => unknown) => snapshot() },
    '@tauri-apps/api/core': { invoke: async (_: string, args: { clientOperationId: string }) => ({
      mimeType: 'image/png', imageBase64: persisted.get(args.clientOperationId),
    }) },
    '../store/index.js': { useStore: store },
    '../components/Toast.js': { toast: () => {} },
    './api.js': {
      apiGetAvatarSelection: () => { reads++; return baseline.promise },
      apiGetAvatarHistory: () => { historyReads++; return historyResponse.promise },
    },
    './avatar-selection.js': targeting,
    './operation-runner.js': {
      async enqueueOperation(_: unknown, id: string, intent: { type: string; historyId?: string; expectedRevision: number | null }, payload?: { imageBase64?: string }) {
        sent.push({ id, type: intent.type, historyId: intent.historyId, expectedRevision: intent.expectedRevision, imageBase64: payload?.imageBase64 })
        if (sent.length === 1) await first.promise
        if (payload?.imageBase64) persisted.set(id, payload.imageBase64)
      },
      async cancelOperation(_: unknown, id: string) { cancelled.push(id) },
    },
    './use-operation-jobs.js': { refreshOperationJobs: refresh, useOperationJobs: () => jobs },
    './session-scope.js': {
      captureSessionScope: () => ({ accountId: state.currentUser.id, epoch: generation, space }),
      sessionScopeMatches: (scope: { epoch: number }) => scope.epoch === generation,
      requireSessionSpace: async () => space,
    },
    './skill-avatars.js': { cacheConfirmedAvatarSelection: () => {} },
    './i18n.js': { t: (message: string) => message },
    './space-capabilities.js': { spaceCapabilities: () => ({ avatarHistory: historySupported }) },
  }
  const api = {} as typeof operations
  new Function('require', 'exports', compiled)((name: string) => imports[name], api)
  return { api, sent, cancelled, first, baseline, reads: () => reads, historyReads: () => historyReads, historyResponse,
    disableHistory: () => { historySupported = false },
    switchSession: () => { generation++ }, display: () => api.useSkillAvatarDisplay(own, true),
    setJobs: (entries: unknown[]) => { jobs = entries },
    update: () => api.useSkillAvatarOperations(true) }
}

test('unknown revisions preview immediately, persist offline, and A/B enqueue in confirmation order', async () => {
  const flow = bridge()
  const a = flow.api.saveAvatarSelection(own, square('A'))
  assert.equal(flow.display().previewUrl, 'data:image/png;base64,A')
  const b = flow.api.saveAvatarSelection(own, square('B'))
  assert.equal(flow.display().previewUrl, 'data:image/png;base64,B')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(flow.sent.map(item => [item.imageBase64, item.expectedRevision]), [['A', null]])
  assert.equal(flow.reads(), 0)
  flow.first.resolve()
  await Promise.all([a, b])
  assert.deepEqual(flow.sent.map(item => [item.imageBase64, item.expectedRevision]), [['A', null], ['B', null]])
  flow.update()
  assert.equal(flow.display().review?.id, flow.sent[1]?.id)
  assert.equal(flow.display().previewUrl, 'data:image/png;base64,B')
  assert.equal(flow.api.useSkillAvatarDisplay(own, false).previewUrl, undefined)
})

test('a conflict restores the authority’s image and keeps the original crop for explicit reapplication', async () => {
  const flow = bridge()
  flow.first.resolve()
  await flow.api.saveAvatarSelection({ ...own, avatarSelectionRevision: 2, avatarAccountUserId: 'owner' }, square('chosen'))
  const id = flow.sent[0]!.id
  const current = { avatarUrl: 'https://example.test/new.png', avatarStatus: 'ready', avatarSource: 'custom', selectionRevision: 3, restorePending: false }
  flow.setJobs([{ clientOperationId: id, sequence: 1, phase: 'needsAttention', attentionReason: 'conflict',
    intent: { type: 'setAvatar', target: { type: 'libraryEntry', entryId: 'entry' }, expectedRevision: 2 },
    receipt: { clientOperationId: id, result: { current } } }])
  flow.update()
  const display = flow.display()
  assert.equal(display.previewUrl, undefined)
  assert.equal(display.avatarUrl, current.avatarUrl)
  assert.ok(display.review)
  flow.baseline.resolve(current)
  const explicit = await flow.api.readAvatarReview(own, display.review, new AbortController().signal)
  await flow.api.saveAvatarSelection(own, undefined, explicit)
  assert.equal(flow.sent[1]?.expectedRevision, 3)
  assert.equal(flow.sent[1]?.imageBase64, 'chosen')
  assert.notEqual(flow.sent[1]?.id, id)
  assert.deepEqual(flow.cancelled, [])
})

test('a late review response cannot replace a newer draft; a fresh session reloads the retained image', async () => {
  const flow = bridge()
  flow.first.resolve()
  await flow.api.saveAvatarSelection(own, square('A'))
  flow.update()
  const original = flow.display().review
  assert.ok(original)
  const read = flow.api.readAvatarReview(own, original, new AbortController().signal)
  await flow.api.saveAvatarSelection(own, square('B'))
  flow.update()
  flow.baseline.resolve({ avatarUrl: null, avatarStatus: 'none', avatarSource: 'generated', selectionRevision: 7, restorePending: false })
  await assert.rejects(read)
  assert.equal(flow.display().previewUrl, 'data:image/png;base64,B')
  flow.switchSession()
  assert.equal(flow.display().previewUrl, undefined)
  flow.update()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(flow.display().previewUrl, 'data:image/png;base64,B')
  const latest = flow.display().review
  assert.ok(latest)
  const reviewed = await flow.api.readAvatarReview(own, latest, new AbortController().signal)
  await flow.api.saveAvatarSelection(own, undefined, reviewed)
  assert.deepEqual(flow.sent.at(-1)?.expectedRevision, 7)
  assert.deepEqual(flow.sent.at(-1)?.imageBase64, 'B')
  assert.ok(flow.cancelled.includes(latest.id))
})

test('a late list or receipt cannot replace a higher revision or undo a settled restore', () => {
  const pending = readAvatarSelection({
    avatarUrl: 'https://example.test/custom.png', avatarStatus: 'ready', avatarSource: 'custom', selectionRevision: 8, restorePending: true,
  })
  const cleared = readAvatarSelection({
    avatarUrl: null, avatarStatus: 'none', avatarSource: 'generated', selectionRevision: 8, restorePending: false,
  })
  assert.ok(pending && cleared)
  assert.equal(preferAvatarSelection(pending, cleared), cleared)
  assert.equal(preferAvatarSelection(cleared, pending), cleared)
  assert.equal(preferAvatarSelection(cleared, { ...cleared, avatarUrl: pending.avatarUrl, selectionRevision: 7 }), cleared)
  assert.equal(readAvatarSelection({ ...cleared, selectionRevision: -1 }), null)
  assert.equal(readAvatarSelection({ ...cleared, avatarUrl: undefined }), null)
})

test('the old authenticated avatar path works on official and self-hosted instances lacking either outbox capability', () => {
  const old = ['media.picem.v1', 'skills.avatars.v1']
  const selection = 'skills.avatar-selection.v1'
  const receipt = 'operations.receipts.v1'
  for (const spaceId of ['official', 'selfhost-fixture']) {
    const caps = (...capabilities: string[]) => spaceCapabilities({ spaceId, generation: 1 }, { capabilities } as ApiHealth)
    assert.equal(caps(...old).avatarUpload, true)
    assert.equal(caps(...old).avatarSelection, false)
    assert.equal(caps(...old, selection).avatarSelection, false)
    assert.equal(caps(...old, receipt).avatarSelection, false)
    assert.equal(caps(...old, selection, receipt).avatarSelection, true)
    assert.equal(caps(...old, selection, receipt).avatarHistory, false)
    assert.equal(caps(...old, historyCapability, receipt).avatarHistory, false)
    assert.equal(caps(...old, selection, receipt, historyCapability).avatarHistory, true)
  }
  assert.equal(spaceCapabilities({ spaceId: 'local', generation: 1 }, { capabilities: [...old, selection, receipt] } as ApiHealth).avatarSelection, false)
})

test('history accepts the current-first account snapshot and rejects ambiguous revisions or rows', () => {
  const history = { selectionRevision: 8, items: historyItems }
  assert.deepEqual(readAvatarHistoryResponse(history), history)
  assert.deepEqual(readAvatarHistoryResponse({ selectionRevision: 0, items: [] }), { selectionRevision: 0, items: [] })
  assert.equal(readAvatarHistoryResponse({ ...history, selectionRevision: -1 }), null)
  assert.equal(readAvatarHistoryResponse({ ...history, items: [...historyItems].reverse() }), null)
  assert.equal(readAvatarHistoryResponse({ ...history, items: [historyItems[0], { ...historyItems[1], id: historyItems[0].id }] }), null)
})

test('default history selection uses its exact read revision and ID without an image payload or reset', async () => {
  const flow = bridge()
  flow.first.resolve()
  flow.historyResponse.resolve({ selectionRevision: 8, items: historyItems })
  const skill = { ...own, avatarUrl: historyItems[0].url, avatarSelectionRevision: 7, avatarAccountUserId: 'owner' }
  const history = await flow.api.readAvatarHistory(skill, new AbortController().signal)
  assert.ok(history)
  await flow.api.saveAvatarSelection(skill, undefined, undefined, { history, historyId: historyItems[0].id })
  assert.equal(flow.sent.length, 0)
  await flow.api.saveAvatarSelection(skill, undefined, undefined, { history, historyId: historyItems[1].id })
  assert.deepEqual(flow.sent.map(({ id: _id, ...operation }) => operation), [{
    type: 'selectAvatarHistory', expectedRevision: 8, historyId: historyItems[1].id, imageBase64: undefined,
  }])
  assert.equal(flow.api.useSkillAvatarDisplay(skill, true).avatarUrl, null)
  assert.equal(flow.api.useSkillAvatarDisplay(skill, false).avatarUrl, historyItems[0].url)
})

test('history has no read on an older server and rejects old reads and confirms after switching accounts', async () => {
  const flow = bridge()
  const signal = new AbortController().signal
  const response = { selectionRevision: 8, items: historyItems }
  flow.historyResponse.resolve(response)
  const visible = await flow.api.readAvatarHistory(own, signal)
  assert.ok(visible)
  const inflight = flow.api.readAvatarHistory(own, signal)
  await Promise.resolve()
  flow.switchSession()
  assert.equal(await inflight, null)
  await assert.rejects(flow.api.saveAvatarSelection(own, undefined, undefined, { history: visible, historyId: historyItems[1].id }))
  flow.disableHistory()
  assert.equal(await flow.api.readAvatarHistory(own, signal), null)
  assert.equal(flow.historyReads(), 2)
  assert.equal(flow.sent.length, 0)
})
