export type ScrollAnchor = { row: HTMLElement; scroller: HTMLElement; offset: number }

/** Snapshot before React mutates workspace width; never remount the scrollport. */
export function captureScrollAnchor(root: HTMLElement, preferredId?: string, preferredRow?: HTMLElement | null): ScrollAnchor | null {
  const main = root.querySelector<HTMLElement>('.app-main')
  if (!main) return null
  const rows = Array.from(main.querySelectorAll<HTMLElement>('[data-skill-id], [data-scroll-anchor]'))
  const candidates = [preferredRow, ...rows.filter(row => row.dataset.skillId === preferredId), ...rows]
  for (const row of candidates) {
    if (!row || !main.contains(row)) continue
    let scroller = row.parentElement
    while (scroller && scroller !== root && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement
    if (!scroller || scroller === root) continue
    const bounds = scroller.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    if (rect.bottom <= bounds.top || rect.top >= bounds.bottom || !rect.height) continue
    // Keep the viewport position too: a wrapping page heading may move the
    // scrollport itself when the Inspector narrows the main pane.
    return { row, scroller, offset: rect.top }
  }
  return null
}

/** Synchronous container-query compensation, before paint. */
export function restoreScrollAnchor(anchor: ScrollAnchor | null): void {
  if (!anchor?.row.isConnected || !anchor.scroller.isConnected) return
  const nextOffset = anchor.row.getBoundingClientRect().top
  anchor.scroller.scrollTop += nextOffset - anchor.offset
}
