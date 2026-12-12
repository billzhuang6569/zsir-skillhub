import { t, useI18n } from '../lib/i18n.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import './ShortcutsModal.css'

const SHORTCUTS = [
  { keys: ['⌘', 'K'], get desc() { return t("Open Command Palette") } },
  { keys: ['⌘', '\\'], get desc() { return t("Toggle Left Sidebar") } },
  { keys: ['1–8'], get desc() { return t("Switch Primary Views") } },
  { keys: ['2'], get desc() { return t("My Agents") } },
  { keys: ['↑', '↓'], get desc() { return t("Step List Rows") } },
  { keys: ['?'], get desc() { return t("Keyboard Shortcuts") } },
  { get keys() { return [t("Esc")] }, get desc() { return t("Close Topmost Overlay") } },
] as const

export default function ShortcutsModal({ onClose }: { onClose: () => void }) {
  useI18n()
  return (
    <FocusTrapDialog className="modal-layer" label={t("Keyboard Shortcuts")} onEscape={onClose} closeOnBackdrop>
      <div className="modal-card shortcuts-modal-card pop-in">
        <div className="modal-head">
          <div>
            <span className="eyebrow">{t("Power UX")}</span>
            <h2>{t("Keyboard Shortcuts")}</h2>
          </div>
          <button type="button" className="ico-btn" aria-label={t("Close")} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </div>

        <ul className="shortcuts-list">
          {SHORTCUTS.map((entry) => (
            <li key={entry.desc} className="shortcuts-row">
              <span>{entry.desc}</span>
              <span className="shortcuts-keys">
                {entry.keys.map((key) => <kbd key={key} className="cmdk-kbd">{key}</kbd>)}
              </span>
            </li>
          ))}
        </ul>

        <div className="modal-foot">
          <button type="button" className="btn btn-obsidian" onClick={onClose}>{t("Done")}</button>
        </div>
      </div>
    </FocusTrapDialog>
  )
}
