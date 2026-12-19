import { t, useI18n } from '../lib/i18n.js'
import './VersionChange.css'

export default function VersionChange({ current, next, push = false }: { current: string; next: string; push?: boolean }) {
  useI18n()
  return <div className="version-change" aria-label={t(push ? "Current version {current}, version to push {next}" : "Current release {current}, releasing {next}", { current, next })}>
    <div><span>{t(push ? "Current version" : "Current release")}</span><code>{current}</code></div>
    <span className="version-change-arrow" aria-hidden="true">→</span>
    <div className="next"><span>{t(push ? "Version to push" : "Releasing")}</span><code>{next}</code></div>
  </div>
}
