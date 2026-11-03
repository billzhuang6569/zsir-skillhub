import assert from 'node:assert/strict'
import test from 'node:test'
import type { ApiSkill, ApiTeam } from '../src/lib/api.ts'
import {
  cacheUpdatedLabel, clearTeamSharedCache, nextTeamSharedCache, readTeamSharedCache, teamSharedCacheKey,
  writeTeamSharedCache, type CacheStorage,
} from '../src/lib/team-shared-cache.ts'

function memoryStorage(): CacheStorage & { items: Map<string, string> } {
  const items = new Map<string, string>()
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => { items.set(key, value) },
    removeItem: (key) => { items.delete(key) },
  }
}

const team = (id: string): ApiTeam => ({ id, name: `团队 ${id}`, color: '#336', role: 'member', memberCount: 2, sharedCount: 1 })
const skill = (id: string): ApiSkill => ({
  id, name: id, displayName: id, labels: [], triggerScenarios: [], compatibleAgents: [], currentVersion: '0.1.0',
  installCount: 0, authorId: 'author', visibility: 'team', marketplaceStatus: 'none', createdAt: '2026-10-01', updatedAt: '2026-10-01',
})

test('team shared cache round-trips per space and account', () => {
  const storage = memoryStorage()
  writeTeamSharedCache(storage, 'official', 'user-a', { savedAt: 100, teams: [team('t1')], teamSkills: { t1: [skill('s1')] } })
  const cache = readTeamSharedCache(storage, 'official', 'user-a')
  assert.equal(cache?.savedAt, 100)
  assert.deepEqual(cache?.teamSkills.t1?.map(item => item.id), ['s1'])
  assert.equal(readTeamSharedCache(storage, 'official', 'user-b'), null)
  assert.equal(readTeamSharedCache(storage, 'selfhost-1', 'user-a'), null)
})

test('team shared cache drops lists of teams no longer in the membership', () => {
  const storage = memoryStorage()
  writeTeamSharedCache(storage, 'official', 'user-a', { savedAt: 1, teams: [team('t1')], teamSkills: { t1: [skill('s1')], gone: [skill('s2')] } })
  assert.deepEqual(Object.keys(readTeamSharedCache(storage, 'official', 'user-a')?.teamSkills ?? {}), ['t1'])
})

test('team shared cache rejects other versions and malformed data', () => {
  const storage = memoryStorage()
  const key = teamSharedCacheKey('official', 'user-a')
  storage.setItem(key, JSON.stringify({ version: 2, savedAt: 1, teams: [], teamSkills: {} }))
  assert.equal(readTeamSharedCache(storage, 'official', 'user-a'), null)
  storage.setItem(key, JSON.stringify({ version: 1, savedAt: 1, teams: [team('t1')], teamSkills: { t1: [{ id: 's1' }] } }))
  assert.equal(readTeamSharedCache(storage, 'official', 'user-a'), null)
  storage.setItem(key, '{not json')
  assert.equal(readTeamSharedCache(storage, 'official', 'user-a'), null)
  assert.equal(readTeamSharedCache(null, 'official', 'user-a'), null)
})

test('clearing the cache removes only that account', () => {
  const storage = memoryStorage()
  writeTeamSharedCache(storage, 'official', 'user-a', { savedAt: 1, teams: [team('t1')], teamSkills: {} })
  writeTeamSharedCache(storage, 'official', 'user-b', { savedAt: 1, teams: [team('t1')], teamSkills: {} })
  clearTeamSharedCache(storage, 'official', 'user-a')
  assert.equal(readTeamSharedCache(storage, 'official', 'user-a'), null)
  assert.notEqual(readTeamSharedCache(storage, 'official', 'user-b'), null)
})

test('next cache keeps unreachable teams, empties revoked ones and advances time only when complete', () => {
  const previous = { version: 1 as const, savedAt: 50, teams: [team('t1'), team('t2'), team('t3')],
    teamSkills: { t1: [skill('old')], t2: [skill('kept')], t3: [skill('revoked')] } }
  const partial = nextTeamSharedCache(previous, [team('t1'), team('t2'), team('t3')], { t1: [skill('fresh')], t2: 'failed', t3: 'revoked' }, 200)
  assert.deepEqual(partial.teamSkills.t1?.map(item => item.id), ['fresh'])
  assert.deepEqual(partial.teamSkills.t2?.map(item => item.id), ['kept'])
  assert.deepEqual(partial.teamSkills.t3, [])
  assert.equal(partial.savedAt, 50)
  const complete = nextTeamSharedCache(previous, [team('t1')], { t1: [skill('fresh')] }, 200)
  assert.equal(complete.savedAt, 200)
  assert.deepEqual(Object.keys(complete.teamSkills), ['t1'])
})

test('updated label shows time today and date otherwise', () => {
  const now = new Date(2026, 9, 31, 18, 0).getTime()
  assert.equal(cacheUpdatedLabel(new Date(2026, 9, 31, 9, 5).getTime(), now), '09:05')
  assert.equal(cacheUpdatedLabel(new Date(2026, 9, 30, 21, 40).getTime(), now), '10月30日 21:40')
})

test('cache keeps display fields only', () => {
  const storage = memoryStorage()
  const withEmail = { ...skill('s1'), author: { id: 'a', displayName: '作者', email: 'a@example.com' }, futureField: 'x' }
  writeTeamSharedCache(storage, 'official', 'user-a', { savedAt: 1, teams: [team('t1')], teamSkills: { t1: [withEmail] } })
  const raw = storage.items.get(teamSharedCacheKey('official', 'user-a')) ?? ''
  assert.ok(!raw.includes('a@example.com'))
  assert.ok(!raw.includes('futureField'))
  assert.equal(readTeamSharedCache(storage, 'official', 'user-a')?.teamSkills.t1?.[0]?.author?.displayName, '作者')
})

test('a failed save removes the older cache instead of keeping it', () => {
  const storage = memoryStorage()
  writeTeamSharedCache(storage, 'official', 'user-a', { savedAt: 1, teams: [team('t1')], teamSkills: { t1: [skill('revoked')] } })
  const full: CacheStorage = { ...storage, setItem: () => { throw new Error('QuotaExceededError') } }
  writeTeamSharedCache(full, 'official', 'user-a', { savedAt: 2, teams: [team('t1')], teamSkills: { t1: [] } })
  assert.equal(readTeamSharedCache(storage, 'official', 'user-a'), null)
})
