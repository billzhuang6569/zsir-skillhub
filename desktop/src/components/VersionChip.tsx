import { t, useI18n } from '../lib/i18n.js'
import { bareVersion } from '../lib/skill-update-visual.js'
import './VersionChip.css'

/** One chip, new release at rest; its drum returns to new when hover/focus ends. */
export default function VersionChip({ current, next }: { current: string; next?: string }) {
  useI18n()
  const oldVersion = bareVersion(current)
  const newVersion = next ? bareVersion(next) : null
  if (!newVersion) return <span className="chip mono">{oldVersion}</span>
  const label = t("Update available: {current} → {next}", { current: oldVersion, next: newVersion })
  return <span className="chip mono ver-odo" tabIndex={0} aria-label={label} title={label}>
    <span aria-hidden="true">↑</span>
    <span className="ver-odo-window" aria-hidden="true">
      <span className="ver-odo-drum"><span>{newVersion}</span><span className="is-old">{oldVersion}</span><span>{newVersion}</span></span>
    </span>
    <span className="ver-odo-reduced" aria-hidden="true">{oldVersion} → {newVersion}</span>
  </span>
}
