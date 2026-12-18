import { MotionSurface } from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { Icon, type IconName } from './Icon.js'
import './Toast.css'
import { createPortal } from 'react-dom'
import { useStore } from '../store/index.js'
import { captureSessionScope, sessionScopeMatches, type SessionScope } from '../lib/session-scope.js'

export type ToastKind = 'default' | 'ok' | 'warn' | 'error' | 'iris'

export type ToastItem = {
  id: string
  message: string
  kind?: ToastKind
  icon?: IconName
  undo?: () => Promise<void>
  scope?: SessionScope
  durationMs: number
  /** Controls CSS transition enter/exit (interruptible, never blocking @keyframes). */
  visible?: boolean
}

/** Keep mounted until the board's 220ms transform exit finishes. */
export const TOAST_EXIT_MS = 220
const MAX_VISIBLE_TOASTS = 3

type ToastController = {
  push: (item: ToastItem) => void
}

let _controller: ToastController | null = null

export function toast(message: string, kind: ToastKind = 'default', undo?: () => Promise<void>, icon?: IconName, scope?: SessionScope) {
  const boundScope = scope ?? captureSessionScope()
  if ((undo || scope) && !sessionScopeMatches(boundScope)) return
  const id = Math.random().toString(36).slice(2)
  _controller?.push({ id, message, kind, icon, undo, scope: boundScope, durationMs: undo ? 9000 : 4200, visible: false })
}

function toastIconName(item: ToastItem): IconName {
  if (item.icon) return item.icon
  if (item.kind === 'error') return 'x-circle'
  if (item.kind === 'warn') return 'alert-circle'
  if (item.kind === 'iris') return 'sparkles'
  return 'check-circle'
}

export default function ToastContainer() {
  useI18n()
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const timers = useRef(new Map<string, { timer: number; remaining: number; startedAt: number }>())

  const dismiss = (id: string): void => {
    const entry = timers.current.get(id)
    if (entry) {
      window.clearTimeout(entry.timer)
      timers.current.delete(id)
    }
    setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, visible: false } : t)))
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, TOAST_EXIT_MS)
  }

  const schedule = (id: string, ms: number): void => {
    const existing = timers.current.get(id)
    if (existing) window.clearTimeout(existing.timer)
    const timer = window.setTimeout(() => dismiss(id), ms)
    timers.current.set(id, { timer, remaining: ms, startedAt: Date.now() })
  }

  const pause = (id: string): void => {
    const entry = timers.current.get(id)
    if (!entry) return
    window.clearTimeout(entry.timer)
    const elapsed = Date.now() - entry.startedAt
    timers.current.set(id, { ...entry, remaining: Math.max(400, entry.remaining - elapsed) })
  }

  const resume = (id: string): void => {
    const entry = timers.current.get(id)
    if (!entry) return
    schedule(id, entry.remaining)
  }

  useEffect(() => {
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (state.activeSpace?.spaceId === previous.activeSpace?.spaceId
        && state.activeSpace?.generation === previous.activeSpace?.generation
        && state.currentUser?.id === previous.currentUser?.id && state.spacePending === previous.spacePending) return
      setToasts(previous => previous.filter(item => {
        if (!item.undo || (item.scope && sessionScopeMatches(item.scope))) return true
        const entry = timers.current.get(item.id)
        if (entry) window.clearTimeout(entry.timer)
        timers.current.delete(item.id)
        return false
      }))
    })
    _controller = {
      push: (item) => {
        setToasts((prev) => [...prev.slice(-(MAX_VISIBLE_TOASTS - 1)), item])
        requestAnimationFrame(() => {
          setToasts((prev) => prev.map((t) => (t.id === item.id ? { ...t, visible: true } : t)))
        })
        schedule(item.id, item.durationMs)
      },
    }
    return () => {
      unsubscribe()
      _controller = null
      for (const entry of timers.current.values()) window.clearTimeout(entry.timer)
      timers.current.clear()
    }
  }, [])

  return createPortal(
    <MotionSurface><div className="toast-container">
      {toasts.map((item) => (
        <div
          key={item.id}
          className={`toast toast-${item.kind ?? 'default'}${item.visible ? ' open' : ''}`}
          role={item.kind === 'error' ? 'alert' : 'status'}
          onMouseEnter={() => pause(item.id)}
          onMouseLeave={() => resume(item.id)}
        >
          <span className="toast-icon" aria-hidden="true"><Icon name={toastIconName(item)} size={15} /></span>
          <span className="toast-message">{item.message}</span>
          {item.undo && (
            <button
              type="button"
              className="toast-action"
              onClick={() => {
                const action = item.undo
                dismiss(item.id)
                if (item.scope && sessionScopeMatches(item.scope)) void action?.().catch(() => toast(t("Could not undo action"), 'error', undefined, undefined, item.scope))
              }}
            >
              {t("Undo")}
            </button>
          )}
        </div>
      ))}
    </div></MotionSurface>, document.body,
  )
}
