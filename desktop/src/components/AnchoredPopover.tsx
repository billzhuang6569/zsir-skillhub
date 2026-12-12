import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { computePopoverPosition } from '../lib/popover-position.js'
import { MotionSurface, useMotionPresence } from './MotionPresence.js'

export default function AnchoredPopover({ anchor, children, className, placement = 'bottom', align = 'start', onClose }: { anchor: RefObject<HTMLElement>; children: ReactNode; className: string; placement?: 'top' | 'bottom'; align?: 'start' | 'center' | 'end'; onClose?: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const present = useMotionPresence()
  useLayoutEffect(() => {
    if (!present) return
    const position = (): void => {
      if (!ref.current || !anchor.current) return
      const next = computePopoverPosition(anchor.current.getBoundingClientRect(), { width: ref.current.offsetWidth, height: ref.current.offsetHeight }, { preferredSide: placement, align, margin: 8 })
      Object.assign(ref.current.style, { left: `${next.left}px`, top: `${next.top}px` })
      const trigger = anchor.current.getBoundingClientRect()
      const originX = Math.max(0, Math.min(ref.current.offsetWidth, (trigger.left + trigger.right) / 2 - next.left))
      ref.current.style.transformOrigin = `${originX}px ${next.top >= trigger.bottom ? 'top' : 'bottom'}`
    }
    const outside = (event: PointerEvent): void => { if (event.target instanceof Node && !ref.current?.contains(event.target) && !anchor.current?.contains(event.target)) onClose?.() }
    const key = (event: KeyboardEvent): void => { if (event.key === 'Escape') { onClose?.(); anchor.current?.focus() } }
    position()
    const observer = new ResizeObserver(position)
    if (ref.current) observer.observe(ref.current)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', key)
    return () => { observer.disconnect(); window.removeEventListener('resize', position); window.removeEventListener('scroll', position, true); document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', key) }
  }, [anchor, placement, align, onClose, present])
  return createPortal(<MotionSurface><div ref={ref} className={className} style={{ position: 'fixed' }} data-anchored-popover data-overlay-root data-nested-popover onClick={event => event.stopPropagation()}>{children}</div></MotionSurface>, document.body)
}
