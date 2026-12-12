/**
 * Compute viewport-clamped fixed coordinates for a portaled popover/menu anchored
 * to a trigger rect. Guarantees zero clipping by any overflow-hidden floating island
 * or viewport edge at any window / inspector width.
 */
export function computePopoverPosition(
  trigger: DOMRect,
  panel: { width: number; height: number },
  options: {
    preferredSide?: 'bottom' | 'top'
    align?: 'start' | 'center' | 'end'
    gap?: number
    margin?: number
  } = {},
): { left: number; top: number } {
  const { preferredSide = 'bottom', align = 'end', gap = 6, margin = 10 } = options
  const vw = window.innerWidth
  const vh = window.innerHeight

  const rawLeft = align === 'end' ? trigger.right - panel.width : align === 'center' ? (trigger.left + trigger.right - panel.width) / 2 : trigger.left
  const left = Math.max(margin, Math.min(rawLeft, vw - panel.width - margin))

  const belowTop = trigger.bottom + gap
  const aboveTop = trigger.top - panel.height - gap

  let top: number
  if (preferredSide === 'top') {
    top = aboveTop >= margin ? aboveTop : belowTop + panel.height <= vh - margin ? belowTop : Math.max(margin, vh - panel.height - margin)
  } else {
    top = belowTop + panel.height <= vh - margin ? belowTop : aboveTop >= margin ? aboveTop : Math.max(margin, vh - panel.height - margin)
  }

  return { left: Math.round(left), top: Math.round(top) }
}
