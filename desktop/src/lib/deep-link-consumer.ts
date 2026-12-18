/** Native queue entries own session attribution. Store updates only wake on
 * readiness/session edges; notifications carry no replayable payload. */
export function consumePendingDeepLinks<Scope>(dependencies: {
  listen: (notify: () => void) => Promise<() => void>
  take: (scope: Scope, allowUnbound: boolean, requestId: string) => Promise<string[]>
  capture: () => Scope
  matches: (scope: Scope) => boolean
  ready: () => boolean
  sessionReady: () => boolean
  subscribe: (changed: () => void) => () => void
  consume: (link: string, current: () => boolean) => Promise<void>
  timeoutMs?: number
}): () => void {
  let active = true, listening = false, requested = false, running = false
  let dispose: (() => void) | undefined
  let scope = dependencies.capture()
  let wasReady = dependencies.ready()
  let allowUnbound = true
  let started = dependencies.sessionReady()
  let pending: Array<{ scope: Scope; link: string }> = []
  // Retry the same native claim after an IPC timeout. Native replay makes a
  // lost response recoverable without allowing a newer dequeue to overtake it.
  let claim: { scope: Scope; id: string; settled: boolean; attempts: number } | undefined
  const bounded = async <T>(operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Deep link delivery timed out')), dependencies.timeoutMs ?? 15000)
      })])
    } finally { clearTimeout(timer) }
  }
  const drain = (): void => {
    if (!active || !listening) return
    requested = true
    if (!dependencies.ready()) return
    if (running) return
    running = true
    queueMicrotask(() => { void (async (): Promise<void> => {
      try {
        while (active && requested && dependencies.ready()) {
          requested = false
          const expected = dependencies.capture()
          let taking = true
          try {
            {
              const acceptUnbound = allowUnbound
              const currentClaim = claim ??= { scope: expected, id: crypto.randomUUID(), settled: false, attempts: 0 }
              const attempt = ++currentClaim.attempts
              await bounded(dependencies.take(currentClaim.scope, acceptUnbound, currentClaim.id).then(links => {
                if (!active || currentClaim.settled || !dependencies.matches(currentClaim.scope)) return
                // Only the latest empty replay can advance the claim. The
                // wake that triggered a retry also needs a fresh dequeue.
                if (!links.length && attempt !== currentClaim.attempts) {
                  drain()
                  return
                }
                currentClaim.settled = links.length > 0
                allowUnbound = false
                if (claim === currentClaim) claim = undefined
                if (currentClaim.attempts > 1) drain()
                pending.push(...links.map(link => ({ scope: expected, link })))
                // A timed-out native take may already have removed its batch.
                // Keep its late result only in the original live session.
                if (!taking && links.length) drain()
              }))
            }
          } catch { /* A late take is retained by the handler above. */ }
          finally { taking = false }
          while (active && dependencies.ready() && pending.length) {
            const item = pending.shift()!
            if (!dependencies.matches(item.scope)) continue
            let delivering = true
            const current = (): boolean => delivering && active && dependencies.ready() && dependencies.matches(item.scope)
            try { await bounded(dependencies.consume(item.link, current)) }
            catch { /* One failed or timed-out item cannot discard its siblings. */ }
            finally { delivering = false }
          }
        }
      } finally { running = false }
    })() })
  }
  const unsubscribe = dependencies.subscribe(() => {
    const ready = dependencies.ready()
    const changed = !dependencies.matches(scope)
    if (changed) {
      pending = []
      claim = undefined
      if (started) allowUnbound = false
      scope = dependencies.capture()
    }
    if (dependencies.sessionReady()) started = true
    if (ready && (!wasReady || changed)) drain()
    wasReady = ready
  })
  void dependencies.listen(() => drain()).then(unlisten => {
    if (!active) { unlisten(); return }
    dispose = unlisten
    listening = true
    drain()
  }).catch(() => undefined)
  return () => { active = false; pending = []; unsubscribe(); dispose?.() }
}
