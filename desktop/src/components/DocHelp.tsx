import { t, useI18n } from '../lib/i18n.js'
import { openUrl } from '@tauri-apps/plugin-opener'
import { DOC_LINKS } from '../lib/docs.js'
import { Icon } from './Icon.js'
import './DocHelp.css'
import { toast } from './Toast.js'

export default function DocHelp({ topic, label, className = t("btn btn-ghost btn-sm"), variant }: { topic: keyof typeof DOC_LINKS; label: string; className?: string; variant?: 'section' | 'inline' }) {
  useI18n()
  return <button type="button" className={variant ? 'doc-link' : className} aria-label={label}
    onClick={() => void openUrl(DOC_LINKS[topic]).catch(() => toast(t("Could not open your browser. Please try again."), 'error'))}>{variant === 'section' && <Icon name="doc" size={13} />}{label}</button>
}
