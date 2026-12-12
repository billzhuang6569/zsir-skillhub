import MotionList from '../MotionList.js'
import { t, useI18n } from '../../lib/i18n.js'
// 全部技能 lazy list (design-system InfiniteList): the sentinel prefetches 600px early,
// up to 5 pages load automatically, then 「Load more」; skeletons while loading, never a
// spinner; a failed page keeps the loaded rows and offers 重试; the end says how many.
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  CATALOG_PREFETCH_MARGIN, FeedController, feedAutoLoads,
  type FeedSnapshot, type FetchFeedPage,
} from '../../lib/store-catalog.js'
import { formatStoreCount } from '../../lib/store-home.js'
import { CLEAR_FILTERS_LABEL, EMPTY_COPY, LOAD_FAILED_TITLE, RETRY_LABEL } from '../../lib/state-copy.js'
import { Icon } from '../Icon.js'
import { StoreSkeleton } from './StoreBoard.js'

/** The element that actually scrolls (the app's main pane), so rootMargin prefetch works inside it. */
function scrollRoot(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return node
  }
  return null
}

export type StoreFilterDef = { id: string; label: string; value: string; options: ReadonlyArray<{ value: string; label: string }> }

type StoreFeedProps<T> = {
  /** Changes whenever sort / filters / query change: the list clears and in-flight pages are dropped. */
  resetKey: string
  fetchPage: FetchFeedPage<T>
  keyOf: (item: T) => string
  view: 'card' | 'list'
  renderItem: (item: T, view: 'card' | 'list') => ReactNode
  onSnapshot?: (snapshot: FeedSnapshot<T>) => void
  onClearFilters?: () => void
}

export function StoreFeed<T>({ resetKey, fetchPage, keyOf, view, renderItem, onSnapshot, onClearFilters }: StoreFeedProps<T>) {
  useI18n()
  const [snapshot, setSnapshot] = useState<FeedSnapshot<T>>({ items: [], status: 'loading', pagesLoaded: 0, total: null })
  const fetchRef = useRef(fetchPage)
  fetchRef.current = fetchPage
  const snapshotRef = useRef(onSnapshot)
  snapshotRef.current = onSnapshot
  const controller = useRef<FeedController<T> | null>(null)
  if (!controller.current) controller.current = new FeedController<T>(keyOf, (next) => { setSnapshot(next); snapshotRef.current?.(next) })
  const sentinel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const feed = controller.current
    if (!feed) return
    feed.reset((page) => fetchRef.current(page))
    return () => feed.dispose()
  }, [resetKey])

  const auto = feedAutoLoads(snapshot)
  useEffect(() => {
    const target = sentinel.current
    if (!target || !auto || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) controller.current?.loadNext()
    }, { root: scrollRoot(target), rootMargin: t("{CATALOG_PREFETCH_MARGIN}px 0px", { CATALOG_PREFETCH_MARGIN: CATALOG_PREFETCH_MARGIN }) })
    observer.observe(target)
    return () => observer.disconnect()
  }, [auto, snapshot.items.length])

  const loading = snapshot.status === 'loading'
  const empty = snapshot.status === 'done' && snapshot.items.length === 0
  const grid = view === 'card'
  const skeletons = loading
    ? Array.from({ length: grid ? 6 : 4 }, (_, index) => <StoreSkeleton key={`skeleton-${index}`} variant={grid ? 'card' : 'row'} />)
    : null
  return <div className="sb-feed">
    {empty
      ? <div className="sb-empty"><strong>{EMPTY_COPY.storeNoResults.title}</strong>{EMPTY_COPY.storeNoResults.hint}{onClearFilters && <div className="sb-empty-actions"><button type="button" className="btn btn-white btn-sm" onClick={onClearFilters}>{CLEAR_FILTERS_LABEL}</button></div>}</div>
      : <MotionList role="feed" aria-busy={loading} aria-label={t("Skills list")} className={grid ? 'store-grid-2' : 'list-stack'} resetKey={resetKey + view}>
        {/* Store cards and rows are <article> elements, as role="feed" expects. */}
        {snapshot.items.map((item) => <Fragment key={keyOf(item)}>{renderItem(item, view)}</Fragment>)}
        {skeletons}
      </MotionList>}
    <div ref={sentinel} className="sb-sentinel" aria-hidden="true" />
    {snapshot.status === 'error' && <div className="sb-feed-note is-error" role="alert">{LOAD_FAILED_TITLE}<button type="button" className="btn btn-white btn-sm" onClick={() => controller.current?.loadNext()}><Icon name="refresh" size={13} strokeWidth={1.75} />{RETRY_LABEL}</button></div>}
    {snapshot.status === 'idle' && !auto && <div className="sb-feed-note"><button type="button" className="btn btn-white btn-sm" onClick={() => controller.current?.loadNext()}>{t("Load More")}</button></div>}
    {snapshot.status === 'done' && !empty && <div className="sb-feed-note"><span>{t("Showing all")} <span className="tabular">{formatStoreCount(snapshot.items.length)}</span> {t("results")}</span></div>}
    <span className="sb-sr" aria-live="polite">{loading ? t("Loading") : snapshot.status === 'error' ? LOAD_FAILED_TITLE : ''}</span>
  </div>
}
