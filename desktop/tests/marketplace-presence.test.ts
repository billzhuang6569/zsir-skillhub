import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { marketplaceManagedListingIds, marketplacePresenceBatches } from '../src/lib/marketplace-presence-state.ts'
import type { LocalSkill } from '../src/store/index.js'

function skill(overrides: Partial<LocalSkill>): LocalSkill {
  return {
    id: 'local', name: 'demo', displayName: 'Demo', labels: [], version: '1.0.0', latestVersion: '1.0.0',
    installCount: 0, sources: [], agents: {}, installed: false, isOwn: true, acquisitionSource: 'local', envDeps: [],
    sharedTo: {}, versions: [], compatibleAgents: [], ...overrides,
  }
}

describe('Marketplace managed presence', () => {
  it('reports only Skills actually acquired from the Store', () => {
    assert.deepEqual(marketplaceManagedListingIds([
      skill({ id: 'own', serverId: 'listing-own', localPath: '/managed/own', acquisitionSource: 'local' }),
      skill({ id: 'store', serverId: 'listing-store', localPath: '/managed/store', acquisitionSource: 'marketplace' }),
      skill({ id: 'team', serverId: 'listing-team', localPath: '/managed/team', acquisitionSource: 'team' }),
      skill({ id: 'remote-only', serverId: 'listing-remote' }),
    ]), ['listing-store'])
  })
  it('only splits large reports when delta is explicitly supported', () => {
    const ids = Array.from({ length: 1201 }, (_, index) => `listing-${index}`)
    assert.deepEqual(marketplacePresenceBatches(ids, false), [])
    assert.deepEqual(marketplacePresenceBatches(ids, true).map(batch => batch.length), [500, 500, 201])
    assert.deepEqual(marketplacePresenceBatches([], false), [[]])
    assert.deepEqual(marketplacePresenceBatches(ids.slice(0, 500), false), [ids.slice(0, 500)])
  })
})
