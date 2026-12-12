import { t, useI18n } from '../lib/i18n.js'
import type { ReactNode } from 'react'
import { parseVersionNote } from '../lib/versioning.js'

export default function VersionTimeline({ version, versioned = true, current, note, metadata, actions }: {
  version: string; versioned?: boolean; current: boolean; note?: string; metadata: ReactNode; actions: ReactNode
}): JSX.Element {
  useI18n()
  const parsed = parseVersionNote(note)
  const [rawTitle, ...legacyLines] = parsed.title.split('\n')
  const title = rawTitle?.startsWith(`${version} `) ? rawTitle.slice(version.length).replace(/^\s*[·:\uff1a-]?\s*/, '') : rawTitle
  const groups = parsed.changes && [
    [t("Added"), parsed.changes.feature], ['Improved', parsed.changes.improve], ['Fixed', parsed.changes.fix],
  ] as const
  return <article className="version-timeline-row">
    <div className="version-timeline-rail">{versioned
      ? <span className={`version-timeline-pill${current ? ' current' : ''}`}>{version}{current && <span className="sr-only"> {t("(current)")}</span>}</span>
      : <span className="version-timeline-dot" aria-label={version} />}</div>
    <div className="version-timeline-content">
      <div className="version-timeline-head">
        <p className="version-timeline-title">{title || t("Version snapshot")}</p>
        <div className="version-timeline-actions">{actions}</div>
      </div>
      {!parsed.changes && legacyLines.length > 0 && <div className="version-timeline-legacy">{legacyLines.join('\n')}</div>}
      {groups && groups.map(([label, items]) => items.length > 0 && <div key={label} className="version-timeline-group"><span>{label}</span><ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul></div>)}
      <div className="version-timeline-meta">{metadata}</div>
    </div>
  </article>
}
