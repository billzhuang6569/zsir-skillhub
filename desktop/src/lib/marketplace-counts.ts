import { createReadPool } from './read-pool.ts'

const counts = createReadPool(1)
const categories = createReadPool(4)

export function loadMarketplaceCategoryCounts(names: string[], readAll: () => Promise<{ categories: Array<{ name: string; count: number }> }>, readOne: (name: string) => Promise<{ total: number }>): Promise<Record<string, number>> {
  return counts.read(JSON.stringify([...names].sort()), async () => {
    try {
      const result = await readAll()
      return Object.fromEntries(result.categories.map(item => [item.name, item.count]))
    } catch {
      // Old servers have no aggregation route. Bound the fallback and share
      // pending category reads across home reloads.
      const results = await Promise.allSettled([...new Set(names)].map(name => categories.read(name, async () => [name, (await readOne(name)).total] as const)))
      return Object.fromEntries(results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []))
    }
  })
}
