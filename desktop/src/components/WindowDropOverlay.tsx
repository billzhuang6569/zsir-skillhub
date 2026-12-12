import { t, useI18n } from '../lib/i18n.js'
import { MotionSurface } from './MotionPresence.js'
import { Icon } from './Icon.js'
import './ShortcutsModal.css'

export default function WindowDropOverlay({ onCancel }: { onCancel: () => void }) {
  useI18n()
  return (
    <MotionSurface><div className="window-drop-overlay pop-in" role="region" aria-label={t("Drop to import skill")} onClick={onCancel}>
      <div className="window-drop-frame">
        <span className="window-drop-icon" aria-hidden="true">
          <Icon name="upload" size={24} />
        </span>
        <h2>{t("Drop folder or .zip to Import")}</h2>
        <p>{t("SkillHub will inspect SKILL.md and check for naming conflicts.")}</p>
      </div>
    </div></MotionSurface>
  )
}
