import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { CATEGORY_DRAG_PX, HOLD_REVEAL_MS, HOLD_TOTAL_MS, mergeCategoryOrder, readCategoryOrder, writeCategoryOrder } from '../lib/category-order.js'
import type { useTaxonomy } from '../lib/use-taxonomy.js'
import { taxonomyName, taxonomyNameKey, validTaxonomyName, taxonomyLabel, type TaxonomyCategoryDto } from '../lib/taxonomy.js'
import { ApiError } from '../lib/api.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { Icon } from './Icon.js'
import MotionPresence from './MotionPresence.js'
import ConfirmModal from './ConfirmModal.js'
import TaxonomyManager from './TaxonomyManager.js'
import AnchoredPopover from './AnchoredPopover.js'
import { toast } from './Toast.js'
import './Taxonomy.css'

export function taxonomySaveMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'TAXONOMY_NAME_CONFLICT') return t('That name already exists. Edit the draft and try again.')
    if (error.code === 'TAXONOMY_CONFLICT') return t('Rules changed elsewhere. Review the latest rules and save again.')
    if (error.code === 'LAST_CATEGORY_REQUIRED') return t('At least one category is required. Create a replacement first.')
  }
  return t('Could not save. Your draft is kept; try again.')
}
type Props = { model: ReturnType<typeof useTaxonomy>; selected: string; onSelect: (id: string) => void; batch: boolean; counts: Record<string, number>; allCount?: number; extraCategories?: { id: string; name: string; count: number }[] }
export default function TaxonomyBar({ model, selected, onSelect, batch, counts, allCount, extraCategories = [] }: Props) {
  useI18n()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<{ id: string; name: string; create: boolean; initialName?: string } | null>(null)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const [manager, setManager] = useState(false)
  const [categoryMenu, setCategoryMenu] = useState(false)
  const menuAnchor = useRef<HTMLButtonElement | null>(null)
  const [remove, setRemove] = useState<TaxonomyCategoryDto | null>(null)
  const [holding, setHolding] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [order, setOrder] = useState<{ key: string; ids: string[] } | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null), viewport = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const revealTimer = useRef<ReturnType<typeof setTimeout>>()
  const press = useRef<{ id: number; category: string; x: number; y: number; revealed: boolean } | null>(null)
  const positions = useRef(new Map<string, number>())
  const orderRef = useRef<string[]>([])
  const suppressClick = useRef(false), composing = useRef(false), discard = useRef(false), lock = useRef(false), dragged = useRef<string | null>(null)
  const clearHold = (): void => { clearTimeout(timer.current); clearTimeout(revealTimer.current); setHolding(null) }
  const cancelHold = (): void => { clearHold(); press.current = null }
  const cancelGesture = (): void => { cancelHold(); dragged.current = null; setDragging(null) }
  const cancelDraft = (): void => { discard.current = true; draftRef.current = null; setDraft(null); input.current?.blur() }
  useEffect(() => { if (draft) { input.current?.focus({ preventScroll: true }); input.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) } }, [draft?.id])
  useEffect(() => {
    cancelGesture()
    setEditing(false); setCategoryMenu(false); discard.current = true; setDraft(null); setRemove(null); setManager(false)
    const cancel = (): void => cancelGesture()
    const secondary = (event: globalThis.PointerEvent): void => { if (press.current && event.pointerId !== press.current.id) cancelGesture() }
    window.addEventListener('blur', cancel)
    document.addEventListener('pointerdown', secondary, true)
    return () => { clearTimeout(timer.current); clearTimeout(revealTimer.current); window.removeEventListener('blur', cancel); document.removeEventListener('pointerdown', secondary, true) }
  }, [batch, model.key])
  const commit = async (): Promise<void> => {
    const draft = draftRef.current
    if (!draft || discard.current || composing.current || lock.current) return
    const name = taxonomyName(draft.name)
    if (!name) { setDraft(null); return }
    if (!draft.create && name === draft.initialName) { draftRef.current = null; setDraft(null); return }
    if (!validTaxonomyName(name)) { toast(t('Use 1–32 characters.'), 'error'); input.current?.focus(); return }
    if (model.taxonomy?.categories.some(item => item.id !== draft.id && taxonomyNameKey(item.name) === taxonomyNameKey(name))) { toast(t('That name already exists. Edit the draft and try again.'), 'error'); input.current?.focus(); return }
    lock.current = true; setBusy(true)
    try {
      await model.patch([draft.create ? { type: 'createCategory', id: draft.id, name } : { type: 'renameCategory', id: draft.id, name }], draft.create ? draft.id : crypto.randomUUID())
      draftRef.current = null; setDraft(null)
    } catch (error: unknown) { toast(taxonomySaveMessage(error), 'error'); input.current?.focus() }
    finally { lock.current = false; setBusy(false) }
  }
  const start = (event: PointerEvent, id: string): void => {
    if (event.button !== 0 || !event.isPrimary || press.current) { cancelHold(); return }
    if (batch) return
    suppressClick.current = false
    press.current = { id: event.pointerId, category: id, x: event.clientX, y: event.clientY, revealed: false }
    if (editing || !model.canEdit) return
    revealTimer.current = setTimeout(() => { if (press.current) { press.current.revealed = true; setHolding(id) } }, HOLD_REVEAL_MS)
    timer.current = setTimeout(() => { suppressClick.current = true; clearHold(); setEditing(true); navigator.vibrate?.(8) }, HOLD_TOTAL_MS)
  }
  const reorder = async (ids: string[]): Promise<void> => {
    setOrder({ key: model.orderKey, ids }); writeCategoryOrder(model.orderKey, ids)
    if (!model.canEdit || navigator.onLine === false) return
    try { await model.patch([{ type: 'reorderCategories', orderedIds: ids }]) }
    catch { toast(t('Order saved on this device. Cloud sync could not finish.'), 'warn') }
  }
  const categories = model.taxonomy?.categories ?? []
  const ordered = mergeCategoryOrder(categories, order?.key === model.orderKey ? order.ids : readCategoryOrder(model.orderKey))
  orderRef.current = ordered.map(item => item.id)
  useEffect(() => {
    if (categories.length) writeCategoryOrder(model.orderKey, orderRef.current)
  }, [model.orderKey, categories])
  useLayoutEffect(() => {
    const next = new Map<string, number>()
    viewport.current?.querySelectorAll<HTMLElement>('[data-category-id]').forEach(node => {
      const id = node.dataset.categoryId!, left = node.offsetLeft, previous = positions.current.get(id)
      next.set(id, left)
      if (previous !== undefined && previous !== left && id !== dragging && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) node.animate([{ transform: `translateX(${previous - left}px)` }, { transform: 'translateX(0)' }], { duration: 180, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' })
    })
    positions.current = next
  }, [ordered.map(item => item.id).join('|'), dragging])
  const move = (event: PointerEvent): void => {
    const down = press.current
    if (!down || event.pointerId !== down.id) return
    if (!dragged.current && Math.abs(event.clientX - down.x) > CATEGORY_DRAG_PX) {
      clearHold(); dragged.current = down.category; setDragging(down.category); suppressClick.current = true
      viewport.current?.setPointerCapture?.(event.pointerId)
    }
    if (!dragged.current) { if (Math.abs(event.clientY - down.y) > CATEGORY_DRAG_PX) { suppressClick.current = true; cancelHold() } return }
    event.preventDefault()
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-category-id]')
    const id = target?.dataset.categoryId
    if (id && id !== dragged.current && target) {
      const ids = [...orderRef.current], from = ids.indexOf(dragged.current), to = ids.indexOf(id), rect = target.getBoundingClientRect()
      if (from >= 0 && to >= 0 && (to > from ? event.clientX >= rect.left + rect.width / 2 : event.clientX <= rect.left + rect.width / 2)) {
        ids.splice(from, 1); ids.splice(to, 0, dragged.current); orderRef.current = ids; setOrder({ key: model.orderKey, ids })
      }
    }
    if (viewport.current) { const rect = viewport.current.getBoundingClientRect(); if (event.clientX > rect.right - 24) viewport.current.scrollLeft += 12; if (event.clientX < rect.left + 24) viewport.current.scrollLeft -= 12 }
  }
  const finish = (): void => {
    if (dragged.current) void reorder(orderRef.current)
    if (press.current?.revealed) suppressClick.current = true
    cancelGesture()
  }
  return <div className={`cat-slot-layer${editing ? ' is-editing' : ''}`} {...(batch ? { inert: '' } : {})} aria-hidden={batch || undefined} onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); cancelGesture(); cancelDraft(); setEditing(false) }
  }}>
    <div className="cat-scroll-viewport" ref={viewport} onPointerMove={move} onPointerUp={finish} onPointerCancel={cancelGesture} onLostPointerCapture={cancelGesture} onPointerLeave={() => { if (!dragged.current && press.current?.revealed) { suppressClick.current = true; cancelHold() } }} onScroll={() => { if (!dragged.current) cancelHold() }}><div className="cat-track">
      <button type="button" className={`cat-pill is-all${selected === 'All' ? ' active' : ''}`} aria-pressed={selected === 'All'} onClick={() => onSelect('All')}>{t('All')}{allCount !== undefined && <span className="cat-cnt">{allCount}</span>}</button>
      {ordered.map(category => draft?.id === category.id ? <span className="cat-inline-add-pill" key={category.id}>{renderInput()}</span> : <span key={category.id} data-category-id={category.id} className={`cat-pill${selected === category.id ? ' active' : ''}${holding === category.id ? ' holding-reveal' : ''}${editing ? ' is-wiggling' : ''}${dragging === category.id ? ' is-dragging' : ''}`}>
        <button type="button" className="cat-label" aria-pressed={selected === category.id} aria-label={editing ? `${t('Rename category')}: ${taxonomyLabel(category, currentLanguage())}` : taxonomyLabel(category, currentLanguage())}
          onPointerDown={event => start(event, category.id)} onPointerLeave={event => { if (!dragged.current && press.current) { move(event); if (!dragged.current) { if (press.current?.revealed) suppressClick.current = true; cancelHold() } } }} onBlur={cancelHold}
          onContextMenu={event => { event.preventDefault(); cancelHold(); if (model.canEdit) { menuAnchor.current = event.currentTarget; setCategoryMenu(true) } }}
          onKeyDown={event => {
            if (event.key === 'F2' && model.canEdit) { event.preventDefault(); setEditing(true) }
            if (model.canEdit && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) { event.preventDefault(); menuAnchor.current = event.currentTarget; setCategoryMenu(true) }
            if (event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) { event.preventDefault(); const ids = [...orderRef.current], index = ids.indexOf(category.id), next = index + (event.key === 'ArrowLeft' ? -1 : 1); if (next >= 0 && next < ids.length) { [ids[index], ids[next]] = [ids[next], ids[index]]; void reorder(ids) } }
          }} onClick={() => { if (suppressClick.current) { suppressClick.current = false; return } if (editing) { discard.current = false; const name = taxonomyLabel(category, currentLanguage()); setDraft({ id: category.id, name, initialName: name, create: false }) } else onSelect(category.id) }}>{taxonomyLabel(category, currentLanguage())}<span className="cat-cnt">{counts[category.id] ?? 0}</span></button>
        <svg className="cat-hold-svg" aria-hidden="true"><rect className="cat-hold-rect" x="1" y="1" width="calc(100% - 2px)" height="calc(100% - 2px)" rx="15" pathLength="100" /></svg>
        {editing && <button className="cat-del-badge" type="button" aria-label={t('Remove category {name}', { name: category.name })} onClick={() => categories.length <= 1 ? toast(t('At least one category is required. Create a replacement first.'), 'warn') : setRemove(category)}><Icon name="x" size={9} /></button>}
      </span>)}
      {extraCategories.map(category => <button key={category.id} type="button" className={`cat-pill${selected === category.id ? ' active' : ''}`} aria-pressed={selected === category.id} onClick={() => onSelect(category.id)}>{category.name}<span className="cat-cnt">{category.count}</span></button>)}
      {draft?.create && <span className="cat-inline-add-pill">{renderInput()}</span>}
    </div></div>
    <div className="cat-trailing-acts">
      <button type="button" className="cat-add-btn" aria-label={t('Add category')} disabled={busy || !model.taxonomy || !model.canEdit || categories.length >= 64} onClick={() => { discard.current = false; setDraft({ id: crypto.randomUUID(), name: '', create: true }) }}><Icon name="plus" size={14} /></button>
      <button type="button" className="cat-settings-btn" aria-label={t('Manage tags and AI')} title={t('Manage tags and AI')} onClick={() => setManager(true)}><Icon name="sliders-horizontal" size={14} /></button>
      {editing && <button className="cat-done-btn" onClick={() => setEditing(false)}>{t('Done')}</button>}
    </div>
    <MotionPresence>{remove && <ConfirmModal title={t('Remove category {name}', { name: remove.name })} description={t('Remove category “{name}”? {count} Skills keep their content and will be reclassified.', { name: remove.name, count: counts[remove.id] ?? 0 })} confirmLabel={t('Delete')} destructive busy={busy} onCancel={() => setRemove(null)} onConfirm={() => {
      if (lock.current) return; lock.current = true; setBusy(true)
      void model.patch([{ type: 'retireCategory', id: remove.id }]).then(() => { if (selected === remove.id) onSelect('All'); setRemove(null) }).catch((error: unknown) => toast(taxonomySaveMessage(error), 'error')).finally(() => { lock.current = false; setBusy(false) })
    }} />}</MotionPresence>
    <MotionPresence>{manager && <TaxonomyManager model={model} onClose={() => setManager(false)} />}</MotionPresence>
    <MotionPresence>{categoryMenu && <AnchoredPopover anchor={menuAnchor} className="taxonomy-popover" onClose={() => setCategoryMenu(false)}><div role="menu"><button type="button" role="menuitem" autoFocus onClick={() => { setCategoryMenu(false); setEditing(true); menuAnchor.current?.focus() }}><Icon name="pencil" size={13} />{t('Edit categories')}</button></div></AnchoredPopover>}</MotionPresence>
  </div>
  function renderInput() {
    return <input ref={input} aria-label={t('Category name')} placeholder={t('Category name')} value={draft?.name ?? ''} disabled={busy} onChange={event => setDraft(value => value && ({ ...value, name: event.target.value }))} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} onBlur={() => void commit()} onKeyDown={event => {
      if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return
      if (event.key === 'Enter') { event.preventDefault(); void commit() }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelDraft() }
    }} />
  }
}
