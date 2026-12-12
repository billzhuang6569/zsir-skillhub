import { t, useI18n } from '../lib/i18n.js'
import { useLayoutEffect, useId, useRef, useState } from 'react'
import { useStore, type View } from '../store/index.js'
import { nextTourTarget, tourCardPosition } from '../lib/onboarding.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import FocusTrapDialog from './FocusTrapDialog.js'

const STOPS: Array<{ id: string; view: View; title: string; text: string }> = [
  { id: 'skills', view: 'skills', get title() { return t("My Skills") }, get text() { return t("Organize, import, and view your Skills here.") } },
  { id: 'install', view: 'skills', get title() { return t("Install to an Agent") }, get text() { return t("Use the tool button on a Skill to install it, or choose a tool in its details.") } },
  { id: 'marketplace', view: 'marketplace', get title() { return t("Skill Store") }, get text() { return t("Browse the official store and install Skills that suit you.") } },
  { id: 'keys', view: 'keys', get title() { return t("Teams and Keys") }, get text() { return t("Enter a personal key once to share it across Skills. Where teams are supported, create a team and share Skills.") } },
]

export default function FeatureTour({ onDone }: { onDone: () => void }) {
  useI18n()
  const [index, setIndex] = useState(0)
  const [rects, setRects] = useState<DOMRect[]>([])
  const [position, setPosition] = useState<ReturnType<typeof tourCardPosition>>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const onDoneRef = useRef(onDone)
  onDoneRef.current = onDone
  const direction = useRef<1 | -1>(1)
  const maskId = `tour-${useId().replace(/:/g, '')}`
  const caps = useSpaceCapabilities()
  const stop = STOPS[index]
  const move = (delta: 1 | -1): void => {
    direction.current = delta
    const next = index + delta
    if (next >= STOPS.length) onDone()
    else if (next >= 0) setIndex(next)
  }
  // Each stop starts on its primary action, so Enter advances instead of skipping the tour.
  useLayoutEffect(() => {
    cardRef.current?.querySelector<HTMLButtonElement>('.btn-primary')?.focus({ preventScroll: true })
  }, [index])
  useLayoutEffect(() => {
    setRects([])
    setPosition(null)
    useStore.getState().setView(stop.view)
    let frame = 0
    let timeout: ReturnType<typeof setTimeout> | undefined
    const present = (): boolean => Boolean(document.querySelector<HTMLElement>(`[data-tour="${stop.id}"]`)?.getClientRects().length)
    const waitForTarget = (): void => {
      if (timeout !== undefined) return
      timeout = setTimeout(() => {
        timeout = undefined
        // A hidden or occluded WebView pauses animation frames; a present target is
        // measured directly instead of being skipped.
        if (present()) { measure(); return }
        cancelAnimationFrame(frame)
        const next = nextTourTarget(STOPS.map(item => item.id), index, direction.current, () => true)
        if (next === null) onDoneRef.current(); else setIndex(next)
      }, 1500)
    }
    waitForTarget()
    let previousTarget: HTMLElement | null = null
    let previousGeometry = ''
    let scrollAttempts = 0
    const measure = (): void => {
      // Keep the deadline independent of layout/scroll APIs and the animation frame loop.
      frame = requestAnimationFrame(measure)
      try {
        const target = document.querySelector<HTMLElement>(`[data-tour="${stop.id}"]`)
        if (!target || target.getClientRects().length === 0) {
          setRects(current => current.length ? [] : current)
          setPosition(null)
          previousGeometry = ''
          waitForTarget()
          return
        }
        if (target !== previousTarget) scrollAttempts = 0
        const box = target.getBoundingClientRect()
        // Pages may restore their own scroll after mounting; retry for a few frames.
        // `.app-main` scrolls smoothly, so jump instantly to measure the final position now.
        if ((box.top < 0 || box.bottom > window.innerHeight) && scrollAttempts < 10) {
          scrollAttempts += 1
          try { target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }) }
          catch { /* Scrolling is optional; WebView failures must not block the tour. */ }
        }
        previousTarget = target
        const team = stop.id === 'keys' && caps.teams ? document.querySelector<HTMLElement>('[data-tour="teams"]') : null
        const measured = [target.getBoundingClientRect(), ...(team?.getClientRects().length ? [team.getBoundingClientRect()] : [])]
        const card = cardRef.current?.getBoundingClientRect()
        const nextPosition = card ? tourCardPosition(measured[0], card, { width: window.innerWidth, height: window.innerHeight }) : null
        if (!nextPosition) {
          setRects(current => current.length ? [] : current)
          setPosition(null)
          previousGeometry = ''
          waitForTarget()
          return
        }
        clearTimeout(timeout)
        timeout = undefined
        const geometry = JSON.stringify([measured.map(r => [r.left, r.top, r.width, r.height]), card?.width, card?.height, window.innerWidth, window.innerHeight])
        if (geometry !== previousGeometry && card) {
          previousGeometry = geometry
          setRects(measured)
          setPosition(nextPosition)
        }
      } catch {
        setRects(current => current.length ? [] : current)
        setPosition(null)
        previousGeometry = ''
        waitForTarget()
      }
    }
    frame = requestAnimationFrame(measure)
    return () => { cancelAnimationFrame(frame); clearTimeout(timeout) }
  }, [index, caps.teams])
  return <FocusTrapDialog className="modal-layer onboarding-tour" label={stop.title} onEscape={onDone}>
    <svg className="tour-scrim" aria-hidden="true"><defs><mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="100%" height="100%" style={{ maskType: 'luminance' }}><rect width="100%" height="100%" fill="white" />{rects.map((rect, i) => <rect key={i} x={rect.left} y={rect.top} width={rect.width} height={rect.height} rx="10" fill="black" />)}</mask></defs><rect width="100%" height="100%" fill="var(--color-overlay)" mask={`url(#${maskId})`} /></svg>
    {rects.map((rect, i) => <div key={i} className="tour-highlight" aria-hidden="true" style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }} />)}
    <div ref={cardRef} className="modal-card tour-card" style={position ?? { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }} onKeyDown={event => {
      if (event.nativeEvent.isComposing || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
      event.preventDefault(); move(event.key === 'ArrowRight' ? 1 : -1)
    }}>
      <div className="modal-head"><div><span className="eyebrow">{t("Feature tour ·")} {index + 1} / {STOPS.length}</span><h2>{stop.id === 'keys' && !caps.teams ? t("Keys") : stop.title}</h2></div></div>
      <p className="modal-copy">{stop.text}</p>
      <div className="modal-actions"><button className="btn btn-ghost" onClick={onDone}>{t("Skip tour")}</button><button className="btn btn-ghost" disabled={index === 0} onClick={() => move(-1)}>{t("Back")}</button><button className="btn btn-primary" onClick={() => move(1)}>{index === STOPS.length - 1 ? t("Finish tour") : t("Next")}</button></div>
    </div>
  </FocusTrapDialog>
}
