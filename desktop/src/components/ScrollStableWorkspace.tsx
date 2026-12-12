import { Component, createRef, type HTMLAttributes } from 'react'
import { captureScrollAnchor, restoreScrollAnchor, type ScrollAnchor } from '../lib/scroll-anchor.js'

type Props = HTMLAttributes<HTMLDivElement> & { layoutKey: string; selectedSkillId?: string }

/** React's pre-mutation snapshot covers pointer, keyboard and programmatic Inspector changes. */
export default class ScrollStableWorkspace extends Component<Props> {
  private root = createRef<HTMLDivElement>()
  private preferredRow: HTMLElement | null = null
  private frame = 0

  getSnapshotBeforeUpdate(previous: Props): ScrollAnchor | null {
    if (!this.root.current || (previous.layoutKey === this.props.layoutKey && previous.selectedSkillId === this.props.selectedSkillId)) return null
    return captureScrollAnchor(this.root.current, this.props.selectedSkillId ?? previous.selectedSkillId, this.preferredRow)
  }

  componentDidUpdate(_previous: Props, _state: unknown, snapshot: ScrollAnchor | null): void {
    if (snapshot) {
      cancelAnimationFrame(this.frame)
      restoreScrollAnchor(snapshot)
      const expectedScroll = snapshot.scroller.scrollTop
      // Keep one pre-paint safeguard for a follow-up layout, without fighting
      // a subsequent user scroll.
      this.frame = requestAnimationFrame(() => {
        if (snapshot.scroller.scrollTop === expectedScroll) restoreScrollAnchor(snapshot)
      })
    }
    this.preferredRow = null
  }

  componentWillUnmount(): void { cancelAnimationFrame(this.frame) }

  render() {
    const { layoutKey: _layoutKey, selectedSkillId: _selectedSkillId, ...props } = this.props
    return <div {...props} ref={this.root} onPointerDownCapture={event => {
      this.preferredRow = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-skill-id], [data-scroll-anchor]') : null
    }} onKeyDownCapture={event => {
      this.preferredRow = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-skill-id], [data-scroll-anchor]') : null
    }} />
  }
}
