import { t, useI18n } from '../lib/i18n.js'
import './VersionChange.css'

export default function VersionChange({ current, next }: { current: string; next: string }) {
  useI18n()
  return <div className="version-change" aria-label={t("Current release {current}, releasing {next}", { current: current, next: next })}>
    <div><span>{t("Current release")}</span><code>{current}</code></div>
    <span className="version-change-arrow" aria-hidden="true">→</span>
    <div className="next"><span>{t("Releasing")}</span><code>{next}</code></div>
  </div>
}
