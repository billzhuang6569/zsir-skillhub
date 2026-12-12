/** Display order belongs to this device, account, Space and taxonomy scope. */
export function categoryOrderKey(space: string, owner: string, scope: string): string {
  return `skillhub:category-order:v1:${JSON.stringify([space, owner, scope])}`
}

export function mergeCategoryOrder<T extends { id: string }>(categories: readonly T[], cached: unknown): T[] {
  const ids = Array.isArray(cached) ? cached.filter((id): id is string => typeof id === 'string') : []
  const remaining = new Map(categories.map(category => [category.id, category]))
  const ordered: T[] = []
  for (const id of ids) {
    const category = remaining.get(id)
    if (category) { ordered.push(category); remaining.delete(id) }
  }
  return [...ordered, ...remaining.values()]
}

export function readCategoryOrder(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') as unknown } catch { return null }
}

export function writeCategoryOrder(key: string, ids: string[]): void {
  try { localStorage.setItem(key, JSON.stringify(ids)) } catch { /* Sorting still works when storage is unavailable. */ }
}

export const HOLD_REVEAL_MS = 300
export const HOLD_TOTAL_MS = 800
export const CATEGORY_DRAG_PX = 6
