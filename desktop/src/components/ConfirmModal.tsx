import { t, useI18n } from '../lib/i18n.js'
import { Icon } from './Icon.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import type { ReactNode } from 'react'

type ConfirmModalProps = {
  eyebrow?: string
  title: string
  description: string
  confirmLabel: string
  destructive?: boolean
  busy?: boolean
  confirmDisabled?: boolean
  covered?: boolean // Keep the review trigger mounted for focus return without its backdrop.
  children?: ReactNode
  onCancel: () => void
  onConfirm: () => void
}

export default function ConfirmModal({
  eyebrow = t("Confirm"), title, description, confirmLabel, destructive = false,
  busy = false, confirmDisabled = false, covered = false, children, onCancel, onConfirm,
}: ConfirmModalProps) {
  useI18n()
  return <FocusTrapDialog className="modal-layer above-sheet" label={title} onEscape={onCancel} escapeDisabled={busy}
    ariaHidden={covered}
    style={covered ? { opacity: 0, pointerEvents: 'none' } : undefined}>
    <div className="modal-card compact">
      <div className="modal-head"><div><span className="eyebrow">{eyebrow}</span><h2>{title}</h2></div><button className="ico-btn" onClick={onCancel} disabled={busy} aria-label={t("Close confirmation dialog")}><Icon name="x" size={16} /></button></div>
      <p className="modal-copy">{description}</p>
      {children}
      <div className="modal-actions"><button className="btn btn-ghost" onClick={onCancel} disabled={busy}>{t("Cancel")}</button><button autoFocus className={`btn ${destructive ? 'btn-danger' : 'btn-primary'}`} onClick={onConfirm} disabled={busy || confirmDisabled}>{busy ? t("Working…") : confirmLabel}</button></div>
    </div>
  </FocusTrapDialog>
}
