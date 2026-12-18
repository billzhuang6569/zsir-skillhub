import assert from 'node:assert/strict'
import test from 'node:test'
import { createReadPool } from '../src/lib/read-pool.ts'
import { loadMarketplaceCategoryCounts } from '../src/lib/marketplace-counts.ts'

const tick = async (): Promise<void> => { await new Promise(resolve => setImmediate(resolve)) }

test('shared reads cap concurrency, deduplicate pending reads and never cache completed values', async () => {
  const pool = createReadPool(3)
  const finish: Array<() => void> = []
  let calls = 0
  let active = 0
  let maximum = 0
  const load = async (): Promise<number> => {
    calls++; active++; maximum = Math.max(maximum, active)
    await new Promise<void>(resolve => finish.push(resolve))
    active--
    return calls
  }
  const first = pool.read('space:1:A:team1', load)
  assert.strictEqual(pool.read('space:1:A:team1', load), first)
  const reads = [first, ...Array.from({ length: 9 }, (_, i) => pool.read(`space:1:A:team${i + 2}`, load))]
  await tick()
  assert.equal(calls, 3)
  while (finish.length || active) { for (const done of finish.splice(0)) done(); await tick() }
  await Promise.all(reads)
  assert.equal(calls, 10)
  assert.equal(maximum, 3)
  const fresh = pool.read('space:1:A:team1', load)
  await tick(); finish.shift()!(); await fresh
  assert.equal(calls, 11)
})

test('identity or membership invalidation cancels queued reads and discards active results', async () => {
  const pool = createReadPool(1)
  let release: (value: string) => void = () => {}
  let queuedCalls = 0
  const old = pool.read('space:1:A:team', () => new Promise<string>(resolve => { release = resolve }))
  const queued = pool.read('space:1:A:other-team', async () => { queuedCalls++; return 'old' })
  const oldRejected = assert.rejects(old, /membership changed/)
  const queuedRejected = assert.rejects(queued, /membership changed/)
  await tick()
  pool.invalidate()
  release('private old account result')
  await Promise.all([oldRejected, queuedRejected])
  assert.equal(queuedCalls, 0)
  assert.equal(await pool.read('space:2:B:team', async () => 'fresh'), 'fresh')
})

test('one team failure does not hide successful teams or prevent a fresh retry', async () => {
  const pool = createReadPool(2)
  const results = await Promise.allSettled([pool.read('team1', async () => { throw new Error('offline') }), pool.read('team2', async () => ['skill'])])
  assert.equal(results[0].status, 'rejected')
  assert.deepEqual(results[1], { status: 'fulfilled', value: ['skill'] })
  assert.deepEqual(await pool.read('team1', async () => ['recovered']), ['recovered'])
})

test('category counts share one aggregate request with no per-category calls', async () => {
  let aggregate = 0
  let fallback = 0
  const all = async () => { aggregate++; return { categories: [{ name: 'Code', count: 9 }] } }
  const one = async () => { fallback++; return { total: 0 } }
  const first = loadMarketplaceCategoryCounts(['Code'], all, one)
  assert.strictEqual(loadMarketplaceCategoryCounts(['Code'], all, one), first)
  assert.deepEqual(await first, { Code: 9 })
  assert.equal(aggregate, 1)
  assert.equal(fallback, 0)
})

test('old category endpoints use bounded parallel fallback and retain healthy counts', async () => {
  let active = 0
  let maximum = 0
  const result = await loadMarketplaceCategoryCounts(Array.from({ length: 12 }, (_, i) => String(i)), async () => { throw new Error('404') }, async name => {
    active++; maximum = Math.max(maximum, active)
    await tick(); active--
    if (name === '3') throw new Error('offline')
    return { total: Number(name) }
  })
  assert.equal(maximum, 4)
  assert.equal(result['2'], 2)
  assert.equal(result['3'], undefined)
  assert.equal(Object.keys(result).length, 11)
})
