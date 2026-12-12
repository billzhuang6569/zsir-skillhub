import { t, useI18n } from '../lib/i18n.js'
import './EditorialLabels.css'

export function EditorialLabels({ featured = false, labels = [], limit = 3 }: { featured?: boolean; labels?: string[]; limit?: number }) {
  useI18n()
  const items = [...(featured ? [t("Featured")] : []), ...labels]
  if (!items.length) return null
  const visible = limit > 0 ? items.slice(0, limit) : items
  return <span className={`editorial-labels${limit === 0 ? ' expanded' : limit === 2 ? ' list-labels' : ''}`}>
    <span className="editorial-label-line">
      {visible.map((label, index) => <span key={`${index}:${label}`} className={`editorial-chip${featured && index === 0 ? ' featured' : ''}${index > 0 ? ' extra' : ''}`}>{label}</span>)}
      {limit > 0 && <>
        {items.length > limit && <span className="editorial-chip editorial-more wide" aria-label={t("{value} more labels; open details to view", { value: items.length - limit })}>+{items.length - limit}</span>}
        {items.length > 1 && <span className="editorial-chip editorial-more narrow" aria-label={t("{value} more labels; open details to view", { value: items.length - 1 })}>+{items.length - 1}</span>}
      </>}
    </span>
  </span>
}
