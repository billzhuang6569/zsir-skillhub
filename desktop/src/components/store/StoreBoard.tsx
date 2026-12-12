import MotionPresence from '../MotionPresence.js'
import AnchoredPopover from '../AnchoredPopover.js'
import { t, useI18n } from '../../lib/i18n.js'
// Store building blocks in the design board's structure (docs/design-system: store-hero,
// stat-tile, topic-card, store-card, skill-row, Rising panel). Every figure comes from the
// merged LocalSkill / marketplace payloads handed in by MarketplacePage; nothing is invented.
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { Icon, type IconName } from '../Icon.js'
import AgentBrandIcon from '../AgentBrandIcon.js'
import { SegmentedControl } from '../SegmentedControl.js'
import { Skeleton } from '../StateViews.js'
import { useCatalogOffline } from '../../lib/use-catalog-offline.js'
import { CATALOG_INSTALL_OFFLINE } from '../../lib/catalog-cache.js'
import { marketplaceAction } from '../../lib/marketplace-state.js'
import { skillListText } from '../../lib/skill-title.js'
import {
  formatStoreCount, needsApiKey, runInstallClick, storeInstallState, type RankedItem, type HeroTile, type TopicCover,
} from '../../lib/store-home.js'
import type { ApiMarketplaceTopic, MarketplaceBadge } from '../../lib/api.js'
import { useStore, type LocalSkill } from '../../store/index.js'
import './StoreBoard.css'

const ICON_STROKE = 1.75
const MAX_AGENT_ICONS = 5
const BADGE_CHIP: Record<MarketplaceBadge, { label: string; tone: string }> = {
  get featured() { return { label: t("Featured"), tone: 'chip-iris' } },
  get original() { return { label: t("Original"), tone: 'chip-iris' } },
  get hot() { return { label: t("Hot"), tone: 'chip-warn' } },
  get new() { return { label: t("New"), tone: 'chip-ok' } },
}

function BoardIcon({ name, size = 12 }: { name: IconName; size?: number }) {
  useI18n()
  return <Icon name={name} size={size} strokeWidth={ICON_STROKE} />
}

/** Store badges as board chips, in the server's order. `limit` keeps a card header to one chip. */
export function BoardBadges({ badges, limit }: { badges?: readonly MarketplaceBadge[]; limit?: number }) {
  useI18n()
  const shown = (badges ?? []).slice(0, limit)
  return <>{shown.map((badge) => <span key={badge} className={`chip ${BADGE_CHIP[badge].tone}`}>{BADGE_CHIP[badge].label}</span>)}</>
}

/** The Install / Installed / Update chip; a real button wired to the page's join / update flow. */
export function InstallChip({ skill, busy, onInstall, title }: { skill: LocalSkill; busy: boolean; onInstall: () => void; title: string }) {
  useI18n()
  const offlineAt = useCatalogOffline()
  const state = storeInstallState(marketplaceAction(skill), busy)
  const tone = state.kind === 'joined' ? 'chip-ok' : state.kind === 'update' ? 'chip-iris' : 'chip-obsidian'
  const label = state.kind === 'joined' ? t("Installed") : state.kind === 'update' ? t("Update") : t("Install")
  return <button type="button" className={`chip chip-button sb-action ${tone}`} disabled={state.disabled || Boolean(offlineAt)}
    title={offlineAt ? CATALOG_INSTALL_OFFLINE : undefined}
    aria-label={state.kind === 'joined' ? t("{title} is installed", { title: title }) : `${label} ${title}`}
    onClick={(event) => runInstallClick(event, onInstall)}>
    {state.kind === 'joined' && <BoardIcon name="check" size={11} />}
    {state.kind === 'update' && <BoardIcon name="arrow-up" size={11} />}
    {label}
  </button>
}

/** Overlapping agent icons for the platform agents a Skill is compatible with. */
export function AgentStack({ keys }: { keys: readonly string[] }) {
  useI18n()
  const agents = useStore((state) => state.agentCapabilities)
  const known = keys.flatMap((key) => { const agent = agents.find((candidate) => candidate.key === key); return agent ? [agent] : [] })
  if (known.length === 0) return <span className="sb-agents" aria-hidden="true" />
  const shown = known.slice(0, MAX_AGENT_ICONS)
  return <span className="sb-agents" role="img" aria-label={t("Works with {value}", { value: known.map((agent) => agent.name).join(', ') })}>
    {shown.map((agent) => <span key={agent.key} className="sb-agent"><AgentBrandIcon agent={agent} size={17} /></span>)}
    {known.length > shown.length && <span className="sb-agent sb-agent-more">+{known.length - shown.length}</span>}
  </span>
}

type SkillItemProps = { skill: LocalSkill; busy: boolean; onOpen: () => void; onInstall: () => void }

function useTitle(skill: Pick<LocalSkill, 'name' | 'displayName'>): { primary: string; secondary: string | null; mono: boolean } {
  const preference = useStore((state) => state.skillTitlePreference)
  return { ...skillListText(skill, preference), mono: preference === 'skill-name' }
}

const uploader = (skill: LocalSkill): string => skill.authorName || t("SkillHub")

/** Featured card: name + badge, category · installs (+ key), agent stack and the install chip. */
export function StoreCard({ skill, busy, onOpen, onInstall }: SkillItemProps) {
  useI18n()
  const title = useTitle(skill)
  return <article className={`store-card${busy ? ' is-busy' : ''}`} title={skill.description || undefined}>
    <button type="button" className="sb-open" aria-label={t("Inspect {primary}", { primary: title.primary })} disabled={busy} onClick={onOpen} />
    <div className="sb-card-top">
      <b className={`sb-name${title.mono ? ' mono' : ''}`} title={title.primary}>{title.primary}</b>
      <BoardBadges badges={skill.marketplaceBadges} limit={1} />
    </div>
    <div className="sb-card-sub tabular">
      <span className="sb-ellipsis">{[skill.category, t("{value} installs", { value: formatStoreCount(skill.installCount) })].filter(Boolean).join(' · ')}</span>
      {needsApiKey(skill.envDeps) && <span className="sb-key" title={t("Needs an API key")}><BoardIcon name="key-round" size={11} /><span className="sb-sr">{t("Needs an API key")}</span></span>}
    </div>
    <div className="sb-card-foot">
      <AgentStack keys={skill.compatibleAgents} />
      <InstallChip skill={skill} busy={busy} onInstall={onInstall} title={title.primary} />
    </div>
  </article>
}

/** List row: name, version, badges, key; category · uploader · users; installs and the action stay in fixed columns. */
export function StoreRow({ skill, busy, onOpen, onInstall }: SkillItemProps) {
  useI18n()
  const title = useTitle(skill)
  const users = skill.marketplaceUserCount ?? 0
  return <article className={`sb-row${busy ? ' is-busy' : ''}`} title={skill.description || undefined}>
    <button type="button" className="sb-open" aria-label={t("Inspect {primary}", { primary: title.primary })} disabled={busy} onClick={onOpen} />
    <div className="sb-row-main">
      <div className="sb-row-top">
        <b className={`sb-name${title.mono ? ' mono' : ''}`} title={title.primary}>{title.primary}</b>
        {skill.version && <span className="chip mono">{skill.version}</span>}
        <BoardBadges badges={skill.marketplaceBadges} />
        {needsApiKey(skill.envDeps) && <span className="chip chip-warn" title={t("Needs an API key")}><BoardIcon name="key-round" size={11} /><span className="sb-sr">{t("Needs an API key")}</span></span>}
      </div>
      <div className="sb-row-sub" title={uploader(skill)}>{[skill.category, uploader(skill), t("{value} users", { value: formatStoreCount(users) })].filter(Boolean).join(' · ')}</div>
    </div>
    <span className="sb-row-installs tabular" title={t("{value} installs", { value: skill.installCount.toLocaleString('en-US') })}><BoardIcon name="download" size={12} />{formatStoreCount(skill.installCount)}</span>
    <InstallChip skill={skill} busy={busy} onInstall={onInstall} title={title.primary} />
  </article>
}

/** Compact All Skills card: name, version, badge and key on line one; category · installs · users on line two; the action right. */
export function CatalogCard({ skill, busy, onOpen, onInstall }: SkillItemProps) {
  useI18n()
  const title = useTitle(skill)
  const users = skill.marketplaceUserCount ?? 0
  const meta = [skill.category, t("{value} installs", { value: formatStoreCount(skill.installCount) }), users > 0 ? t("{value} users", { value: formatStoreCount(users) }) : ''].filter(Boolean).join(' · ')
  return <article className={`store-card is-catalog${busy ? ' is-busy' : ''}`} title={skill.description || undefined}>
    <button type="button" className="sb-open" aria-label={t("Inspect {primary}", { primary: title.primary })} disabled={busy} onClick={onOpen} />
    <div className="sb-row-main">
      <div className="sb-row-top">
        <b className={`sb-name${title.mono ? ' mono' : ''}`} title={title.primary}>{title.primary}</b>
        {skill.version && <span className="chip mono">{skill.version}</span>}
        <BoardBadges badges={skill.marketplaceBadges} limit={1} />
        {needsApiKey(skill.envDeps) && <span className="chip chip-warn" title={t("Needs an API key")}><BoardIcon name="key-round" size={11} /><span className="sb-sr">{t("Needs an API key")}</span></span>}
      </div>
      <div className="sb-row-sub tabular">{meta}</div>
    </div>
    <InstallChip skill={skill} busy={busy} onInstall={onInstall} title={title.primary} />
  </article>
}

/** Compact filter popover beside the search bar: the same real filters, one menu instead of a second row. */
export function CatalogFilterButton({ filters, onChange, activeCount }: {
  filters: ReadonlyArray<{ id: string; label: string; value: string; options: ReadonlyArray<{ value: string; label: string }> }>
  onChange: (id: string, value: string) => void
  activeCount: number
}) {
  useI18n()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent): void => { if (!root.current?.contains(event.target as Node) && !(event.target instanceof Element && event.target.closest('[data-overlay-root]'))) setOpen(false) }
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('pointerdown', onPointer); document.removeEventListener('keydown', onKey) }
  }, [open])
  return <div className="sb-pop" ref={root}>
    <button type="button" className="sb-filter-btn" aria-expanded={open} aria-haspopup="true" onClick={() => setOpen((value) => !value)}>
      <BoardIcon name="funnel" size={12} />{t("Filter")}
      {activeCount > 0 && <span className="sb-filter-count tabular" aria-label={t("{activeCount} filters active", { activeCount: activeCount })}>{activeCount}</span>}
    </button>
    <MotionPresence>{open && <AnchoredPopover anchor={root} className="overlay-menu" align="end" onClose={() => setOpen(false)}><div className="sb-pop-panel" role="group" aria-label={t("Filters")}>
      {filters.map((filter) => <label key={filter.id} className="sb-pop-field">
        <span>{filter.label}</span>
        <select aria-label={filter.label} value={filter.value} onChange={(event) => onChange(filter.id, event.target.value)}>
          {filter.options.map((option) => <option key={option.value || 'all'} value={option.value}>{option.label}</option>)}
        </select>
      </label>)}
    </div></AnchoredPopover>}</MotionPresence>
  </div>
}

export function StoreSkeleton({ variant }: { variant: 'card' | 'row' }) {
  useI18n()
  return <div className={variant === 'card' ? 'store-card sb-skel' : 'sb-row sb-skel'} aria-hidden="true">
    <Skeleton width="55%" height={14} />
    <Skeleton width="80%" height={11} style={{ marginTop: 8 }} />
  </div>
}

/** One hero stat tile: big number, optional accent icon colour (growth), caption. */
export function BoardStatTile({ tile }: { tile: HeroTile }) {
  useI18n()
  return <div className="stat-tile">
    <div className="stat-tile-top"><b>{tile.value}</b><span className="stat-tile-ico" style={tile.good ? { color: 'var(--color-success)' } : undefined}><BoardIcon name={tile.icon} size={14} /></span></div>
    <span>{tile.label}</span>
  </div>
}

/** Dark or pearl cover card. Clickable on Discover; static (larger) on the topic page. */
export function TopicCard({ title, body, count, cover, onOpen, large }: { title: string; body?: string | null; count: number; cover: TopicCover; onOpen?: () => void; large?: boolean }) {
  useI18n()
  const content = <>
    <span className="topic-badge">{count} {count === 1 ? t("Skill") : t("Skills")}</span>
    <b className="topic-title">{title}</b>
    {body && <span className="topic-body">{body}</span>}
  </>
  const className = `topic-card ${cover}${large ? ' is-large' : ''}`
  return onOpen
    ? <button type="button" className={className} onClick={onOpen}>{content}</button>
    : <div className={className}>{content}</div>
}

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  useI18n()
  return <div className="sb-section-head"><b>{children}</b>{action}</div>
}

const RANGES = [{ value: 'day', get label() { return t("Today") } }, { value: 'week', get label() { return t("Week") } }] as const

/** Rising / Popular: ranked slugs with the server's growth (or install count when only popularity exists). */
export function RisingPanel({ title, items, loading, range, onRangeChange, showRange, onOpen, onMore }: {
  title: string
  items: RankedItem<LocalSkill>[]
  loading: boolean
  range: 'day' | 'week'
  onRangeChange: (range: 'day' | 'week') => void
  showRange: boolean
  onOpen: (skill: LocalSkill) => void
  onMore: () => void
}) {
  useI18n()
  const preference = useStore((state) => state.skillTitlePreference)
  return <section className="sb-rising" aria-label={title} aria-busy={loading}>
    <div className="sb-rising-head">
      <b>{title}</b>
      {showRange && <SegmentedControl size="sm" aria-label={t("Rising range")} value={range} onChange={onRangeChange} options={RANGES} />}
    </div>
    {loading && items.length === 0
      ? Array.from({ length: 4 }, (_, index) => <div key={index} className="sb-rising-row" aria-hidden="true"><Skeleton width="70%" height={13} /></div>)
      : items.length === 0 ? <p className="sb-muted">{t("Nothing ranked yet.")}</p> : items.map((item, index) => {
        const text = skillListText(item.skill, preference)
        return <button key={item.skill.id} type="button" className="sb-rising-row" onClick={() => onOpen(item.skill)}>
          <span className="sb-rising-l"><span className="mono sb-rank">{index + 1}</span><b className={`sb-name${preference === 'skill-name' ? ' mono' : ''}`} title={text.primary}>{text.primary}</b></span>
          {item.growth
            ? <span className="chip chip-ok mono">{item.growth}</span>
            : item.metric && <span className="chip mono" title={item.metric.title}>{item.metric.value}</span>}
        </button>
      })}
    <button type="button" className="btn btn-ghost btn-sm sb-ghost sb-rising-more" onClick={onMore}>{t("See all")}<BoardIcon name="arrow-right" /></button>
  </section>
}

export type SearchBoxProps = { value: string; onChange: (value: string) => void }

/** All Skills search: clear button, Esc clears. */
export function CatalogSearch({ value, onChange }: SearchBoxProps) {
  useI18n()
  return <label className="sb-search">
    <BoardIcon name="search" size={14} />
    <input type="text" aria-label={t("Search Skill Store")} placeholder={t("Search store catalog…")} value={value} onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => { if (event.key === 'Escape' && value) { event.preventDefault(); onChange('') } }} />
    {value && <button type="button" className="sb-search-clear" aria-label={t("Clear search")} onClick={(event: MouseEvent<HTMLButtonElement>) => { onChange(''); event.currentTarget.parentElement?.querySelector('input')?.focus() }}><BoardIcon name="x" size={10} /></button>}
  </label>
}
