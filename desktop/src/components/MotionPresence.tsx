import { cloneElement, createContext, useContext, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'

const Presence = createContext(true)
export const useMotionPresence = (): boolean => useContext(Presence)

/** Retain the real React subtree through exit; reopening cancels pending removal. */
export default function MotionPresence({ children, duration = 200 }: { children: ReactNode; duration?: number }) {
  const parentPresent = useMotionPresence()
  const present = parentPresent && children !== null && children !== undefined && children !== false && children !== '' && children !== 0
  const retained = useRef<ReactNode>(null)
  const [finished, setFinished] = useState(!present)
  useLayoutEffect(() => {
    if (present) { retained.current = children; setFinished(false); return }
    const timer = window.setTimeout(() => { retained.current = null; setFinished(true) }, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 80 : duration)
    return () => window.clearTimeout(timer)
  }, [present, children, duration])
  return <Presence.Provider value={present}>{present ? children : finished ? null : retained.current}</Presence.Provider>
}

/** Attach lifecycle to a portal's existing root, without a layout wrapper or DOM copy. */
export function MotionSurface({ children }: { children: ReactElement<{ 'aria-hidden'?: boolean; 'data-motion-presence'?: string; inert?: string }> }) {
  const present = useMotionPresence()
  return cloneElement(children, { 'data-motion-presence': present ? 'open' : 'exiting', ...(!present ? { inert: '', 'aria-hidden': true } : {}) })
}
