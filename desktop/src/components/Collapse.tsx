import { useLayoutEffect, useRef, type ReactNode } from 'react'

/** Keep the real subtree mounted; hidden controls cannot receive keyboard focus. */
export default function Collapse({ collapsed, children, id, className = '' }: { collapsed: boolean; children: ReactNode; id?: string; className?: string }) {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (root.current) root.current.inert = collapsed
  }, [collapsed])
  return <div ref={root} id={id} className={`motion-collapse ${className}`} data-collapsed={collapsed} aria-hidden={collapsed}>
    <div className="motion-collapse-inner">{children}</div>
  </div>
}
