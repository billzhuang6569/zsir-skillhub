import { useEffect, useLayoutEffect, useRef, type HTMLAttributes } from 'react'
import { STAGGER_LIMIT, staggerDelay } from '../lib/motion.js'
import { useTabEntry } from './MotionPanel.js'

const useClientLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

/** Animate only the first screen, once per filter. No scroll observer or row remount. */
export default function MotionList({ resetKey = '', index = 0, className = '', children, ...props }: HTMLAttributes<HTMLDivElement> & { resetKey?: string; index?: number }) {
  const entry = useTabEntry(index)
  const root = useRef<HTMLDivElement>(null)
  const seen = useRef(new WeakSet<Element>())
  const previous = useRef(resetKey)
  const generation = useRef(false)
  useClientLayoutEffect(() => {
    if (previous.current !== resetKey) {
      previous.current = resetKey
      seen.current = new WeakSet()
      generation.current = !generation.current
    }
    const container = root.current
    if (!container) return
    // Batch reads before writes. Never measure the tail of a large library.
    const rows = Array.from(container.children).slice(0, STAGGER_LIMIT).filter((row): row is HTMLElement => row instanceof HTMLElement)
    const candidates = rows.filter(row => !seen.current.has(row))
    if (candidates.length === 0) return
    const bounds = container.closest('.list-scroll, .agent-matrix-body, .v2-page')?.getBoundingClientRect()
    const fresh = candidates.map(row => ({ row, rect: row.getBoundingClientRect() }))
    fresh.forEach(({ row, rect }, index) => {
      seen.current.add(row)
      if (!rect.height || rect.bottom <= (bounds?.top ?? 0) || rect.top >= Math.min(bounds?.bottom ?? window.innerHeight, window.innerHeight)) return
      row.style.setProperty('--row-delay', `${staggerDelay(index)}ms`)
      row.classList.remove('row-enter', 'row-enter-alt')
      row.classList.add(generation.current ? 'row-enter-alt' : 'row-enter')
    })
  }, [children, resetKey])
  return <div {...props} className={`${className} ${entry.className}`} data-motion-phase={entry.phase} ref={root}>{children}</div>
}
