import { t, useI18n } from '../../lib/i18n.js'
// Shared store primitives for the Skills library cards and the Skill detail sheet: icon, tag and badges.
import type { ReactNode } from 'react'
import { Icon, type IconName } from '../Icon.js'
import { STORE_BADGE_VIEW } from '../../lib/store-home.js'
import type { MarketplaceBadge } from '../../lib/api.js'
import './StoreUI.css'

const STROKE = 1.75

export function StoreIcon({ name, size = 16 }: { name: IconName; size?: number }) {
  useI18n()
  return <Icon name={name} size={size} strokeWidth={STROKE} className="tsh-icon" />
}

export type TagTone = 'neutral' | 'brand' | 'warning' | 'success' | 'outline'

/** 24px pill: category (neutral), a store badge, or API key required (warning + key-round). */
export function StoreTag({ tone = 'neutral', icon, children, title }: { tone?: TagTone; icon?: IconName; children: ReactNode; title?: string }) {
  useI18n()
  return <span className={`tsh-tag${tone === 'neutral' ? '' : ` tsh-tag-${tone}`}`} title={title}>{icon && <StoreIcon name={icon} size={13} />}{children}</span>
}

const BADGE_LABEL_EN: Record<MarketplaceBadge, string> = {
  featured: 'Featured',
  original: 'Original',
  hot: 'Hot',
  new: 'New',
}

/** The four store badges in the server's (normalised) order; each with icon and word, wrapping, never "+N". */
export function StoreBadges({ badges }: { badges?: readonly MarketplaceBadge[] }) {
  useI18n()
  if (!badges?.length) return null
  return <span className="tsh-badges" aria-label={t("Store badges")}>
    {badges.map((badge) => <StoreTag key={badge} tone={STORE_BADGE_VIEW[badge].tone} icon={STORE_BADGE_VIEW[badge].icon}>{BADGE_LABEL_EN[badge]}</StoreTag>)}
  </span>
}
