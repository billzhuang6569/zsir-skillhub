import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { marketplaceManagedListingIds, marketplacePresenceBatches } from '../src/lib/marketplace-presence-state.ts'

function presenceHarness(delta: boolean, fullReply: boolean) {
  const state = { activeSpace: { spaceId: 'official', generation: 1 }, currentUser: { id: 'A' }, serverInfo: { capabilities: delta ? ['marketplace.presence-delta.v1'] : [] } }
  const storage = new Map<string, string>()
  const server = new Set<string>()
  const calls: Array<{ ids: string[]; mode?: string; removed?: string[] }> = []
  let local = Array.from({ length: 1001 }, (_, index) => `listing-${index}`)
  const captureSessionScope = () => ({ space: state.activeSpace, accountId: state.currentUser.id })
  const sameSpace = (a: typeof state.activeSpace, b: typeof state.activeSpace) => a.spaceId === b.spaceId && a.generation === b.generation
  const mocks: Record<string, unknown> = {
    './api.js': { sameSpace, apiSyncMarketplacePresence: async (_device: string, ids: string[], options: { mode?: string; removedListingIds?: string[] }) => {
      calls.push({ ids, mode: options.mode, removed: options.removedListingIds })
      if (!options.mode) server.clear()
      for (const id of ids) server.add(id)
      for (const id of options.removedListingIds ?? []) server.delete(id)
      return { activeListingIds: fullReply ? [...server] : ids, syncedAt: '' }
    } },
    './tauri.js': { currentSpace: async () => state.activeSpace, getLocalSkills: async () => local.map(serverId => ({ localPath: `/managed/${serverId}`, acquisitionSource: 'marketplace', serverId })) },
    './marketplace-presence-state.js': { marketplaceManagedListingIds, marketplacePresenceBatches },
    '../store/index.js': { useStore: { getState: () => state } },
    './session-scope.js': { captureSessionScope, requireSessionSpace: async (scope: ReturnType<typeof captureSessionScope>) => { assert.deepEqual(scope.space, state.activeSpace); return scope.space }, sessionScopeMatches: (scope: ReturnType<typeof captureSessionScope>) => sameSpace(scope.space, state.activeSpace) && scope.accountId === state.currentUser.id },
  }
  const source = readFileSync(new URL('../src/lib/marketplace-presence.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const exports: { syncMarketplaceManagedPresence?: () => Promise<string[]> } = {}
  new Function('require', 'exports', 'window', 'crypto', compiled)((id: string) => mocks[id], exports,
    { localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } },
    { randomUUID: () => 'device' },
  )
  return { calls, server, sync: exports.syncMarketplaceManagedPresence!, setLocal: (ids: string[]) => { local = ids } }
}

test('legacy servers never receive a truncated snapshot for a large library', async () => {
  const h = presenceHarness(false, false)
  await h.sync()
  assert.equal(h.calls.length, 0)
  h.setLocal(['small'])
  await h.sync()
  assert.equal(h.calls[0].mode, undefined)
  assert.deepEqual([...h.server], ['small'])
})

test('delta presence splits safely and removes explicit IDs from full-set replies', async () => {
  const h = presenceHarness(true, true)
  await h.sync()
  assert.deepEqual(h.calls.map(call => call.ids.length), [500, 500, 1])
  assert.equal(h.server.size, 1001)
  const next = Array.from({ length: 600 }, (_, index) => `listing-${index + 401}`)
  h.setLocal(next)
  await h.sync()
  assert.ok(h.calls.every(call => call.mode === 'delta' && call.ids.length <= 500 && (call.removed?.length ?? 0) <= 500))
  assert.deepEqual([...h.server].sort(), next.sort())
})
