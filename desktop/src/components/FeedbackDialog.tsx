import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import { getVersion } from '@tauri-apps/api/app'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import communityGroupQr from '../assets/community-group-qr.png'
import './FeedbackDialog.css'

type Props = { onClose: () => void; defaultContact?: string }

function platformLabel(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  if (/Windows/i.test(ua)) return 'Windows'
  if (/Mac/i.test(ua)) return 'macOS'
  return 'Desktop'
}

/**
 * Community & Feedback modal (Design System v2 · v14):
 * Displays the scannable Feishu User Group QR (src/assets/community-group-qr.png,
 * pre-cropped with native center emblem — no overlapping logo layer) + 1-click
 * diagnostics copy with copy -> check morph.
 */
export default function FeedbackDialog({ onClose }: Props) {
  useI18n()
  const [version, setVersion] = useState('0.35.1')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let active = true
    void getVersion().then((v) => { if (active && v) setVersion(v) }).catch(() => undefined)
    return () => { active = false }
  }, [])

  const diagnostics = t("SkillHub Desktop v{version} · {value2}", { version: version, value2: platformLabel() })

  const copyDiagnostics = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(diagnostics)
      setCopied(true)
      toast(t("Copied diagnostics"), 'ok')
      window.setTimeout(() => setCopied(false), 1200)
    } catch {
      toast(t("Could not copy diagnostics"), 'error')
    }
  }

  return (
    <FocusTrapDialog
      className="modal-layer"
      label={t("Join User Group")}
      onEscape={onClose}
      closeOnBackdrop
    >
      <div className="modal-card feedback-modal-card pop-in">
        <div className="modal-head">
          <div>
            <span className="eyebrow">{t("Community & Feedback")}</span>
            <h2>{t("Join User Group")}</h2>
          </div>
          <button type="button" className="ico-btn" aria-label={t("Close")} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </div>

        <div className="feedback-qr-hero">
          <div className="feedback-qr-box">
            <img className="feedback-qr-image" src={communityGroupQr} alt={t("SkillHub User Group QR code")} />
          </div>
          <div className="feedback-qr-copy">
            <b>{t("Scan to Join SkillHub Group")}</b>
            <span>{t("Bug reports, feature ideas & release notes")}</span>
          </div>
        </div>

        <div className="modal-foot feedback-modal-foot">
          <button
            type="button"
            className={`btn btn-white btn-sm${copied ? ' copied' : ''}`}
            onClick={() => void copyDiagnostics()}
          >
            <Icon name={copied ? 'check' : 'copy'} size={13} />
            {copied ? t("Copied") : t("Copy Version")}
          </button>
          <button type="button" className="btn btn-obsidian" onClick={onClose}>{t("Done")}</button>
        </div>
      </div>
    </FocusTrapDialog>
  )
}
