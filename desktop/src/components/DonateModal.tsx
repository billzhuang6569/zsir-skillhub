import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { openUrl } from '@tauri-apps/plugin-opener'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import { donationCreateOrder, donationGetOrder, type DonationOrderDto } from '../lib/tauri.js'
import { DONATION_PAGE_URL } from '../lib/official-endpoints.js'
import './DonateModal.css'

const PRESETS = [
  { amt: 5, get label() { return t("Coffee") } },
  { amt: 20, get label() { return t("Tokens") } },
  { amt: 50, get label() { return t("Sprint") } },
  { amt: 100, get label() { return t("Patron") } },
] as const

const SESSION_KEY = 'donation-session'
const OPERATION_KEY = 'donation-operation'
const POLL_MS = 4000

type PendingOperation = {
  amountYuan: number
  clientOperationId: string
  orderId?: string
}

function getOrCreateSessionId(): string {
  try {
    const existing = localStorage.getItem(SESSION_KEY)
    if (existing && /^[a-f0-9]{32}$/.test(existing)) return existing
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const next = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    localStorage.setItem(SESSION_KEY, next)
    return next
  } catch {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  }
}

function readOperation(): PendingOperation | null {
  try {
    const raw = localStorage.getItem(OPERATION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PendingOperation>
    if (typeof parsed.amountYuan === 'number' && typeof parsed.clientOperationId === 'string') {
      return {
        amountYuan: parsed.amountYuan,
        clientOperationId: parsed.clientOperationId,
        orderId: typeof parsed.orderId === 'string' ? parsed.orderId : undefined,
      }
    }
    return null
  } catch {
    return null
  }
}

function saveOperation(operation: PendingOperation | null): void {
  try {
    if (operation) localStorage.setItem(OPERATION_KEY, JSON.stringify(operation))
    else localStorage.removeItem(OPERATION_KEY)
  } catch { /* Ignore storage unavailability in restricted WebViews. */ }
}

function friendlyDonationError(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, '').trim()
  if (text.startsWith('503')) return t("Alipay support orders are temporarily unavailable. You can open the support page in your browser.")
  if (text.startsWith('429')) return t("Too many requests. Please wait a moment and try again.")
  if (text.startsWith('409')) return t("Previous order amount is still pending. Retry with the same amount or reset.")
  return text || t("Could not reach the support service. Try again or open in browser.")
}

export default function DonateModal({ onClose }: { onClose: () => void }) {
  useI18n()
  const [amountInput, setAmountInput] = useState<string>(() => String(readOperation()?.amountYuan ?? 20))
  const [status, setStatus] = useState<'idle' | 'creating' | 'pending' | 'paid'>('idle')
  const [order, setOrder] = useState<DonationOrderDto | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pollWarning, setPollWarning] = useState<string | null>(null)
  const operationRef = useRef<PendingOperation | null>(readOperation())
  const sessionRef = useRef<string>(getOrCreateSessionId())
  const pollTimer = useRef<number | undefined>()
  const activeRef = useRef(true)

  const parsedAmount = Number.parseInt(amountInput, 10)
  const amountValid = Number.isInteger(parsedAmount) && parsedAmount >= 1 && parsedAmount <= 10_000

  const stopPolling = (): void => {
    window.clearTimeout(pollTimer.current)
    pollTimer.current = undefined
  }

  const pollOrder = (orderId: string): void => {
    stopPolling()
    pollTimer.current = window.setTimeout(async () => {
      if (!activeRef.current) return
      try {
        const latest = await donationGetOrder(sessionRef.current, orderId)
        if (!activeRef.current) return
        setOrder(latest)
        setPollWarning(null)
        if (latest.status === 'paid') {
          operationRef.current = null
          saveOperation(null)
          setStatus('paid')
          toast(t("Support ¥{amountYuan} received", { amountYuan: latest.amountYuan }), 'ok')
        } else if (latest.status === 'failed') {
          operationRef.current = null
          saveOperation(null)
          setStatus('idle')
          setError(t("Payment order did not complete. Please try again."))
        } else {
          pollOrder(orderId)
        }
      } catch {
        if (!activeRef.current) return
        setPollWarning(t("Checking payment status… Do not pay twice."))
        pollOrder(orderId)
      }
    }, POLL_MS)
  }

  useEffect(() => {
    activeRef.current = true
    const existing = operationRef.current
    if (existing?.orderId) {
      setStatus('pending')
      setOrder({ id: existing.orderId, amountYuan: existing.amountYuan, status: 'pending', payUrl: null, qrUrl: null })
      void donationGetOrder(sessionRef.current, existing.orderId).then((latest) => {
        if (!activeRef.current) return
        setOrder(latest)
        if (latest.status === 'paid') {
          operationRef.current = null
          saveOperation(null)
          setStatus('paid')
        } else if (latest.status === 'failed') {
          operationRef.current = null
          saveOperation(null)
          setStatus('idle')
        } else {
          pollOrder(latest.id)
        }
      }).catch(() => {
        if (activeRef.current && existing.orderId) pollOrder(existing.orderId)
      })
    }
    return () => {
      activeRef.current = false
      stopPolling()
    }
  }, [])

  const submitOrder = async (): Promise<void> => {
    if (!amountValid) {
      setError(t("Enter a whole number between 1 and 10,000 CNY."))
      return
    }
    if (operationRef.current && operationRef.current.amountYuan !== parsedAmount) {
      operationRef.current = null
      saveOperation(null)
    }
    const op: PendingOperation = operationRef.current ?? {
      amountYuan: parsedAmount,
      clientOperationId: crypto.randomUUID(),
    }
    operationRef.current = op
    saveOperation(op)
    setStatus('creating')
    setError(null)
    setPollWarning(null)
    try {
      const created = await donationCreateOrder(sessionRef.current, parsedAmount, op.clientOperationId)
      if (!activeRef.current) return
      op.orderId = created.id
      saveOperation(op)
      setOrder(created)
      if (created.status === 'paid') {
        operationRef.current = null
        saveOperation(null)
        setStatus('paid')
        toast(t("Support ¥{amountYuan} received", { amountYuan: created.amountYuan }), 'ok')
      } else {
        setStatus('pending')
        toast(t("Alipay order created · ¥{amountYuan}", { amountYuan: created.amountYuan }), 'iris')
        pollOrder(created.id)
      }
    } catch (reason: unknown) {
      if (!activeRef.current) return
      const text = reason instanceof Error ? reason.message : String(reason)
      if (text.startsWith('502')) {
        operationRef.current = null
        saveOperation(null)
      }
      setStatus('idle')
      setError(friendlyDonationError(reason))
    }
  }

  const resetOrder = (): void => {
    stopPolling()
    operationRef.current = null
    saveOperation(null)
    setOrder(null)
    setStatus('idle')
    setError(null)
    setPollWarning(null)
  }

  const openBrowserFallback = (targetUrl?: string | null): void => {
    const url = targetUrl || DONATION_PAGE_URL
    void openUrl(url).catch(() => toast(t("Could not open payment page in browser"), 'error'))
  }

  const busy = status === 'creating'

  return (
    <FocusTrapDialog
      className="modal-layer"
      label={t("Support SkillHub")}
      onEscape={() => !busy && onClose()}
      escapeDisabled={busy}
      closeOnBackdrop
    >
      <div className="modal-card donate-modal-card pop-in">
        <div className="modal-head">
          <div>
            <span className="eyebrow">{t("Buy me Tokens")}</span>
            <h2>{t("Support SkillHub")}</h2>
          </div>
          <button type="button" className="ico-btn" aria-label={t("Close")} disabled={busy} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </div>

        {status === 'pending' && order ? (
          <>
            <div className="donate-pending insp-swap">
              <div className="donate-order-meta">
                <span className="chip chip-iris mono">{t("Order #")}{order.id.slice(0, 8)}</span>
                <span className="chip mono">¥{order.amountYuan} {t("· Alipay")}</span>
              </div>
              {order.qrUrl ? (
                <div className="donate-qr-box">
                  <img src={order.qrUrl} alt={t("Alipay payment QR code")} referrerPolicy="no-referrer" />
                </div>
              ) : (
                <div className="donate-qr-fallback">
                  <Icon name="external-link" size={22} />
                  <span>{t("Continue payment in your browser")}</span>
                </div>
              )}
              <div className="donate-poll-line" role="status" aria-live="polite">
                <span className="donate-live-dot" aria-hidden="true" />
                <span>{pollWarning ?? t("Scan with Alipay · Status updates automatically")}</span>
              </div>
              <button type="button" className="btn btn-white donate-full-btn" onClick={() => openBrowserFallback(order.payUrl)}>
                <Icon name="external-link" size={14} />{t("Open Alipay Payment Page")}
              </button>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={resetOrder}>{t("Back")}</button>
              <button type="button" className="btn btn-obsidian" onClick={onClose}>{t("Close")}</button>
            </div>
          </>
        ) : status === 'paid' && order ? (
          <>
            <div className="donate-paid insp-swap">
              <div className="donate-paid-badge" aria-hidden="true">
                <Icon name="check-circle" size={24} />
              </div>
              <div>
                <b className="donate-paid-title">{t("Thank you for your support!")}</b>
                <span className="donate-paid-sub">{t("Received ¥")}{order.amountYuan} {t("via Alipay · Just now")}</span>
              </div>
              <span className="chip chip-ok mono">{t("Receipt #")}{order.id.slice(0, 8)}</span>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn btn-white" onClick={resetOrder}>
                <Icon name="heart" size={13} />{t("Support Again")}
              </button>
              <button type="button" className="btn btn-obsidian" onClick={onClose}>{t("Done")}</button>
            </div>
          </>
        ) : (
          <>
            <div className="donate-aura-hero">
              <span className="donate-emblem" aria-hidden="true"><Icon name="heart" size={20} /></span>
              <div className="donate-hero-copy">
                <b>{t("Support SkillHub Development")}</b>
                <span>{t("Keep SkillHub fast, signed & independent.")}</span>
              </div>
            </div>

            <div className="donate-tier-row" role="group" aria-label={t("Preset support amounts")}>
              {PRESETS.map((preset) => (
                <button
                  key={preset.amt}
                  type="button"
                  className={`donate-tier-btn${parsedAmount === preset.amt ? ' active' : ''}`}
                  disabled={busy}
                  onClick={() => { setAmountInput(String(preset.amt)); setError(null) }}
                >
                  <b className="mono">¥{preset.amt}</b>
                  <span>{preset.label}</span>
                </button>
              ))}
            </div>

            <label className="donate-amount-box">
              <span className="mono donate-currency" aria-hidden="true">¥</span>
              <input
                className="mono"
                type="number"
                min={1}
                max={10000}
                step={1}
                aria-label={t("Custom amount in CNY")}
                value={amountInput}
                disabled={busy}
                onChange={(event) => { setAmountInput(event.target.value); setError(null) }}
                onKeyDown={(event) => { if (event.key === 'Enter') void submitOrder() }}
              />
              <span className="donate-range-hint">{t("1 – 10,000 CNY")}</span>
            </label>

            <div className="donate-disclaimer">
              <Icon name="info" size={14} />
              <span>{t("Voluntary support only — does not purchase AI/fal credits or unlock features.")}</span>
            </div>

            {error && (
              <div className="banner banner-error donate-error" role="alert">
                <span>{error}</span>
                <button type="button" className="link-button" onClick={() => openBrowserFallback(null)}>{t("Open in Browser")}</button>
              </div>
            )}

            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>{t("Later")}</button>
              <button type="button" className="btn btn-obsidian" disabled={busy || !amountValid} onClick={() => void submitOrder()}>
                {busy
                  ? <><Icon name="loader-2" size={14} className="spin" />{t("Creating order…")}</>
                  : <><Icon name="heart" size={14} />{t("Support ¥")}{amountValid ? parsedAmount : 0} {t("with Alipay")}</>}
              </button>
            </div>
          </>
        )}
      </div>
    </FocusTrapDialog>
  )
}
