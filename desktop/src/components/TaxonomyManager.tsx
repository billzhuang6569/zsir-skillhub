import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../lib/api.js'
import type { useTaxonomy } from '../lib/use-taxonomy.js'
import { taxonomyName, taxonomyNameKey, validTaxonomyName, taxonomyLabel, type TaxonomyDefinitionDto, type TaxonomyPatchOperation } from '../lib/taxonomy.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { Icon } from './Icon.js'
import { Switch } from './Switch.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { taxonomySaveMessage } from './TaxonomyBar.js'
import './Taxonomy.css'

export function taxonomyOperations(base: TaxonomyDefinitionDto, draft: TaxonomyDefinitionDto): TaxonomyPatchOperation[] {
  const operations: TaxonomyPatchOperation[] = []
  for (const kind of ['categories', 'tags'] as const) {
    const old = base[kind], next = draft[kind]
    for (const item of old) if (!next.some(value => value.id === item.id)) operations.push({ type: kind === 'categories' ? 'retireCategory' : 'retireTag', id: item.id })
    for (const item of next) {
      const previous = old.find(value => value.id === item.id)
      if (!previous) operations.push({ type: kind === 'categories' ? 'createCategory' : 'createTag', id: item.id, name: taxonomyName(item.name) })
      else if (previous.name !== taxonomyName(item.name)) operations.push({ type: kind === 'categories' ? 'renameCategory' : 'renameTag', id: item.id, name: taxonomyName(item.name) })
    }
  }
  if (base.categories.map(item => item.id).join() !== draft.categories.map(item => item.id).join()) operations.push({ type: 'reorderCategories', orderedIds: draft.categories.map(item => item.id) })
  if (base.allowAiNewTags !== draft.allowAiNewTags) operations.push({ type: 'setAllowAiNewTags', value: draft.allowAiNewTags })
  return operations
}
export function validTaxonomyDraft(draft: TaxonomyDefinitionDto): boolean {
  return draft.categories.length > 0 && draft.categories.length <= 64 && draft.tags.length <= 200 && [draft.categories, draft.tags].every(items => items.every(item => validTaxonomyName(item.name)) && new Set(items.map(item => taxonomyNameKey(item.name))).size === items.length)
}
export function TaxonomyEditor({ draft, onChange, categories = true, disabled = false }: { draft: TaxonomyDefinitionDto; onChange: (value: TaxonomyDefinitionDto) => void; categories?: boolean; disabled?: boolean }) {
  useI18n()
  const [newCategory, setNewCategory] = useState(''), [newTag, setNewTag] = useState('')
  const dragged = useRef<string | null>(null)
  const add = (kind: 'categories' | 'tags'): void => {
    const name = taxonomyName(kind === 'categories' ? newCategory : newTag)
    if (!validTaxonomyName(name) || draft[kind].some(item => taxonomyNameKey(item.name) === taxonomyNameKey(name))) return
    onChange({ ...draft, [kind]: [...draft[kind], { id: crypto.randomUUID(), name, origin: 'manual', position: draft[kind].length, presetKey: null }] })
    if (kind === 'categories') setNewCategory(''); else setNewTag('')
  }
  return <fieldset disabled={disabled} className="taxonomy-editor">
    {(['categories', 'tags'] as const).filter(kind => categories || kind === 'tags').map(kind => <section className={categories ? 'tm-sec' : undefined} key={kind}>
      <h3>{kind === 'categories' ? t('Team categories') : categories ? t('Team preset tags') : t('Tags')}</h3>
      <div className={kind === 'categories' ? 'taxonomy-category-rows' : 'taxonomy-tag-rows'}>{draft[kind].map((item, index) => <div className="taxonomy-edit-row" key={item.id} draggable={kind === 'categories'} onDragStart={() => { dragged.current = item.id }} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); const items = [...draft.categories], from = items.findIndex(value => value.id === dragged.current); if (from >= 0) { const [moved] = items.splice(from, 1); items.splice(index, 0, moved); onChange({ ...draft, categories: items }) } dragged.current = null }}>
        {kind === 'categories' && <Icon name="layers" size={12} />}
        <input aria-label={`${kind === 'categories' ? t('Category name') : t('Tag name')} ${index + 1}`} value={taxonomyLabel(item, currentLanguage())} maxLength={64} onChange={event => onChange({ ...draft, [kind]: draft[kind].map(value => value.id === item.id ? { ...value, name: event.target.value } : value) })} />
        {kind === 'categories' && <><button type="button" className="ico-btn sm" aria-label={t('Move category left')} disabled={index === 0} onClick={() => { const items = [...draft.categories]; [items[index - 1], items[index]] = [items[index], items[index - 1]]; onChange({ ...draft, categories: items }) }}><Icon name="arrow-up" size={11} /></button><button type="button" className="ico-btn sm" aria-label={t('Move category right')} disabled={index === draft.categories.length - 1} onClick={() => { const items = [...draft.categories]; [items[index + 1], items[index]] = [items[index], items[index + 1]]; onChange({ ...draft, categories: items }) }}><Icon name="arrow-down" size={11} /></button></>}
        <button type="button" className="ico-btn sm" disabled={kind === 'categories' && draft.categories.length <= 1} title={kind === 'categories' && draft.categories.length <= 1 ? t('At least one category is required. Create a replacement first.') : undefined} aria-label={kind === 'categories' ? t('Remove category {name}', { name: item.name }) : t('Remove tag {name}', { name: item.name })} onClick={() => onChange({ ...draft, [kind]: draft[kind].filter(value => value.id !== item.id) })}><Icon name="x" size={11} /></button>
      </div>)}</div>
      <div className="taxonomy-add-row"><input aria-label={kind === 'categories' ? t('Add category') : t('Add tag')} placeholder={kind === 'categories' ? t('Category name') : t('Tag name')} value={kind === 'categories' ? newCategory : newTag} onChange={event => kind === 'categories' ? setNewCategory(event.target.value) : setNewTag(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); add(kind) } }} /><button type="button" className="btn btn-white btn-sm" disabled={draft[kind].length >= (kind === 'categories' ? 64 : 200)} onClick={() => add(kind)}><Icon name="plus" size={12} />{t('Add')}</button></div>
    </section>)}
    <label className="taxonomy-ai-row"><span>{t('Allow AI to add new tags')}</span><Switch checked={draft.allowAiNewTags} onChange={value => onChange({ ...draft, allowAiNewTags: value })} aria-label={t('Allow AI to add new tags')} /></label>
  </fieldset>
}
export default function TaxonomyManager({ model, onClose }: { model: ReturnType<typeof useTaxonomy>; onClose: () => void }) {
  useI18n()
  const [base, setBase] = useState(model.taxonomy)
  const [draft, setDraft] = useState(model.taxonomy)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const lock = useRef(false)
  useEffect(() => { if (!base && model.taxonomy) { setBase(model.taxonomy); setDraft(model.taxonomy) } }, [base, model.taxonomy])
  const save = async (): Promise<void> => {
    if (!base || !draft || lock.current || !validTaxonomyDraft(draft)) return
    lock.current = true; setBusy(true); setError('')
    try { await model.patch(taxonomyOperations(base, draft), crypto.randomUUID(), base.catalogRevision); onClose() }
    catch (reason: unknown) {
      setError(taxonomySaveMessage(reason))
      if (reason instanceof ApiError && reason.code === 'TAXONOMY_CONFLICT' && reason.payload && typeof reason.payload === 'object' && 'taxonomy' in reason.payload) setBase(reason.payload.taxonomy as TaxonomyDefinitionDto)
    }
    finally { lock.current = false; setBusy(false) }
  }
  return <FocusTrapDialog className="modal-layer above-sheet" label={t('Manage tags and AI')} onEscape={onClose} escapeDisabled={busy}><div className="modal-card taxonomy-modal">
    <div className="modal-head"><h2>{t('Manage tags and AI')}</h2><button className="ico-btn" disabled={busy} onClick={onClose} aria-label={t('Close')}><Icon name="x" size={16} /></button></div>
    {draft ? <TaxonomyEditor draft={draft} onChange={setDraft} categories={false} disabled={busy} /> : <button className="btn btn-white" onClick={() => void model.refresh()}>{t('Retry')}</button>}
    <p className="taxonomy-note">{t('Rules saved; Skills will be reclassified in the background.')}</p>
    {error && <p role="alert" className="form-error">{error}</p>}
    <div className="modal-actions"><button className="btn btn-ghost" onClick={onClose} disabled={busy}>{t('Cancel')}</button><button className="btn btn-obsidian" onClick={() => void save()} disabled={busy || !draft || !validTaxonomyDraft(draft)}>{busy ? t('Saving…') : t('Save Changes')}</button></div>
  </div></FocusTrapDialog>
}
