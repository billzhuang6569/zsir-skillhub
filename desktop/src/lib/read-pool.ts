/** Shares only pending reads, never cached permissions or completed values. */
export function createReadPool(limit = 6) {
  let running = 0
  let generation = 0
  const pending = new Map<string, Promise<unknown>>()
  const queue: Array<{ run: () => void; cancel: () => void }> = []
  const drain = (): void => {
    while (running < limit && queue.length) queue.shift()!.run()
  }
  const invalidate = (): void => {
    generation++
    pending.clear()
    for (const entry of queue.splice(0)) entry.cancel()
  }
  const read = <T>(key: string, load: () => Promise<T>, current: () => boolean = () => true): Promise<T> => {
    const existing = pending.get(key)
    if (existing) return existing as Promise<T>
    const started = generation
    const valid = (): boolean => started === generation && current()
    const stale = (): Error => new Error('Workspace or team membership changed. Result discarded.')
    const request = new Promise<T>((resolve, reject) => {
      const run = (): void => {
        if (!valid()) { reject(stale()); return }
        running++
        void Promise.resolve().then(() => {
          if (!valid()) throw stale()
          return load()
        }).then(value => {
          if (valid()) resolve(value)
          else reject(stale())
        }, reject).finally(() => { running--; drain() })
      }
      queue.push({ run, cancel: () => reject(stale()) })
    }).finally(() => { if (pending.get(key) === request) pending.delete(key) })
    pending.set(key, request)
    drain()
    return request
  }
  return { read, invalidate }
}
