import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

const InspectorActive = createContext(true)

/** Portals belong to the inspector too: dismiss them before the exit is painted. */
export function useInspectorDismiss(onClose: () => void): boolean {
  const active = useContext(InspectorActive)
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => { if (!active) close.current() }, [active])
  return active
}

export default function InspectorPresence({ open, children, resizer }: { open: boolean; children: ReactNode; resizer: ReactNode }) {
  const retained = useRef<ReactNode>(null)
  const container = useRef<HTMLDivElement>(null)
  const [finished, setFinished] = useState(!open)
  const [entry, setEntry] = useState({ open, generation: 0 })
  if (entry.open !== open) {
    setEntry({ open, generation: entry.generation + (open ? 1 : 0) })
    if (open) setFinished(false)
  }
  const remove = (): void => { retained.current = null; setFinished(true) }
  useLayoutEffect(() => { if (open) retained.current = children }, [open, children])
  useLayoutEffect(() => {
    const element = container.current
    if (!element) return
    element.inert = !open
    if (open) return
    if (element.contains(document.activeElement)) document.getElementById('main-content')?.focus({ preventScroll: true })
    // transitionend may not fire (reduced motion, interrupted transition, hidden window).
    const timer = window.setTimeout(remove, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 80 : 220)
    return () => window.clearTimeout(timer)
  }, [open])
  return <div
    ref={container}
    className={`inspector-wrap${open ? ' open' : ''}`}
    aria-hidden={!open}
    onTransitionEnd={(event) => {
      if (!open && event.target === event.currentTarget && event.propertyName === 'transform') remove()
    }}
  >
    {open && resizer}
    <InspectorActive.Provider key={entry.generation} value={open}>
      {open ? children : !finished ? retained.current : null}
    </InspectorActive.Provider>
  </div>
}
