import { useEffect, useRef, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { useTaxonomy } from '../lib/use-taxonomy.js'
import { ApiError, apiGetClassification, apiPatchClassification } from '../lib/api.js'
import { classificationPending, taxonomyName, taxonomyNameKey, validTaxonomyName, taxonomyLabel, type ClassificationPatchRequest, type SkillClassificationDto } from '../lib/taxonomy.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { taxonomySaveMessage } from './TaxonomyBar.js'
import { Icon } from './Icon.js'
import { Tooltip } from './Tooltip.js'
import AnchoredPopover from './AnchoredPopover.js'
import MotionPresence from './MotionPresence.js'
import { toast } from './Toast.js'
import './Taxonomy.css'

export default function SkillClassification({ skill, context }: { skill: LocalSkill; context: 'personal' | 'team' }) {
  useI18n()
  const teamId = context === 'team' ? skill.teamSharedFrom : undefined
  const id = context === 'team' ? skill.serverId : skill.libraryEntryId
  const model = useTaxonomy(teamId, Boolean(id && (context === 'personal' || teamId)))
  const [menu, setMenu] = useState<'category' | 'tags' | null>(null)
  const [newTag, setNewTag] = useState(''), [busy, setBusy] = useState(false)
  const categoryAnchor = useRef<HTMLButtonElement>(null), tagAnchor = useRef<HTMLButtonElement>(null), lock = useRef(false)
  const currentKey = useRef(model.key); currentKey.current = model.key
  const classification = id ? model.items[id] ?? (context === 'team' ? skill.teamClassification : undefined) : undefined
  useEffect(() => {
    if (!model.supported || !id) return
    let cancelled = false, attempt = 0, timer: ReturnType<typeof setTimeout> | undefined
    const key = model.key
    const load = async (): Promise<void> => {
      if (cancelled || document.hidden) return
      try {
        const result = await apiGetClassification(id, teamId, model.space)
        if (cancelled || currentKey.current !== key) return
        model.setClassification(id, result.classification)
        if (classificationPending(result.classification) && attempt < 8) timer = setTimeout(() => { attempt++; void load() }, Math.min(30000, 2000 * 2 ** attempt))
      } catch { /* display cache remains available offline */ }
    }
    const resume = (): void => { clearTimeout(timer); if (!document.hidden) { attempt = 0; void load() } }
    setMenu(null); void load()
    document.addEventListener('visibilitychange', resume)
    return () => { cancelled = true; clearTimeout(timer); document.removeEventListener('visibilitychange', resume) }
  }, [id, teamId, model.key, model.supported])
  const save = async (patch: Pick<ClassificationPatchRequest, 'category' | 'tags'>): Promise<boolean> => {
    if (!id || !classification || !model.canEdit || lock.current) return false
    lock.current = true; setBusy(true)
    try {
      const result = await apiPatchClassification(id, { baseManualRevision: classification.manualRevision, baseResultRevision: classification.resultRevision, ...patch }, teamId, model.space)
      model.setClassification(id, result.classification); setMenu(null)
      if (menu) (menu === 'category' ? categoryAnchor : tagAnchor).current?.focus({ preventScroll: true })
      return true
    } catch (error: unknown) {
      if (error instanceof ApiError && error.code === 'CLASSIFICATION_CONFLICT' && error.payload && typeof error.payload === 'object' && 'classification' in error.payload) model.setClassification(id, error.payload.classification as SkillClassificationDto)
      toast(error instanceof ApiError && error.code === 'CLASSIFICATION_CONFLICT' ? t('Rules changed elsewhere. Review the latest rules and save again.') : taxonomySaveMessage(error), 'error')
      return false
    } finally { lock.current = false; setBusy(false) }
  }
  const addTag = async (): Promise<void> => {
    const name = taxonomyName(newTag)
    if (!model.taxonomy || !classification || !validTaxonomyName(name) || classification.tags.length >= 8) return
    const existing = model.taxonomy.tags.find(tag => taxonomyNameKey(tag.name) === taxonomyNameKey(name))
    if (existing) { if (!classification.tags.some(tag => tag.id === existing.id) && await save({ tags: { mode: 'manual', ids: [...classification.tags.map(tag => tag.id), existing.id] } })) setNewTag(''); return }
    // Team dictionaries are edited atomically in Team Management.
    if (teamId) return
    try { const tagId = crypto.randomUUID(); await model.patch([{ type: 'createTag', id: tagId, name }]); if (await save({ tags: { mode: 'manual', ids: [...classification.tags.map(tag => tag.id), tagId] } })) setNewTag('') }
    catch (error: unknown) { toast(taxonomySaveMessage(error), 'error') }
  }
  if (!model.supported || !id || !model.taxonomy) return null
  return <section className="insp-sec" data-classification-context={context} data-entry-id={context === 'personal' ? id : undefined} data-team-id={teamId}>
    <div className="insp-sec-title"><span>{context === 'personal' ? t('My categories and tags') : t('Team categories and tags')}</span>
      {model.canEdit && <Tooltip content={t('AI classify / Restore automatic')}><button type="button" className="tax-ai-badge is-icon" aria-label={t('AI classify / Restore automatic')} disabled={busy || !classification} onClick={() => void save({ category: { mode: 'auto' }, tags: { mode: 'auto' } })}><Icon name="sparkles" size={13} /></button></Tooltip>}
    </div>
    <div className="tax-block"><div className="tax-row"><span className="tax-lbl">{t('Category')}</span><button type="button" ref={categoryAnchor} className={`tax-cat-pill${model.canEdit ? '' : ' is-readonly'}`} disabled={!model.canEdit || busy || !classification} aria-expanded={menu === 'category'} onClick={() => setMenu(menu === 'category' ? null : 'category')}>{classification?.category ? taxonomyLabel(classification.category, currentLanguage()) : t('Unclassified')}{model.canEdit && <Icon name="chevron-down" size={10} />}</button></div>
      <div className="tax-row is-stacked"><span className="tax-lbl">{t('Tags')}</span><div className="tax-tags-wrap">{classification?.tags.map(tag => <span className="tax-tag-chip" key={tag.id}>{taxonomyLabel(tag, currentLanguage())}{model.canEdit && <button className="tax-tag-del" type="button" aria-label={t('Remove tag {name}', { name: taxonomyLabel(tag, currentLanguage()) })} disabled={busy} onClick={() => void save({ tags: { mode: 'manual', ids: classification.tags.filter(item => item.id !== tag.id).map(item => item.id) } })}><Icon name="x" size={10} /></button>}</span>)}
        {model.canEdit && <button type="button" ref={tagAnchor} className="tax-tag-add-btn" disabled={busy || !classification || classification.tags.length >= 8} onClick={() => setMenu(menu === 'tags' ? null : 'tags')} aria-expanded={menu === 'tags'}><Icon name="plus" size={11} />{t('Add')}</button>}
      </div></div>
      {classificationPending(classification) && <span className="taxonomy-pending" role="status" title={t('Reclassifying')}><span />{t('Reclassifying')}</span>}
    </div>
    <MotionPresence>{menu && <AnchoredPopover anchor={menu === 'category' ? categoryAnchor : tagAnchor} className="taxonomy-popover" onClose={() => setMenu(null)}><div role="menu" aria-label={menu === 'category' ? t('Category') : t('Tags')} onKeyDown={event => {
      if (event.target instanceof HTMLInputElement) return
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')); const index = items.indexOf(document.activeElement as HTMLButtonElement); items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus() }
    }}>
      {(menu === 'category' ? model.taxonomy.categories : model.taxonomy.tags).map((item, index) => <button type="button" autoFocus={index === 0} role={menu === 'tags' ? 'menuitemcheckbox' : 'menuitemradio'} aria-checked={menu === 'category' ? classification?.category?.id === item.id : classification?.tags.some(tag => tag.id === item.id)} disabled={busy || menu === 'tags' && (classification?.tags.length ?? 0) >= 8 && !classification?.tags.some(tag => tag.id === item.id)} key={item.id} onClick={() => {
        if (!classification) return
        if (menu === 'category') void save({ category: { mode: 'manual', id: item.id } })
        else { const ids = classification.tags.map(tag => tag.id); void save({ tags: { mode: 'manual', ids: ids.includes(item.id) ? ids.filter(id => id !== item.id) : [...ids, item.id] } }) }
      }}>{taxonomyLabel(item, currentLanguage())}</button>)}
      {menu === 'tags' && !teamId && <div className="taxonomy-add-row"><input aria-label={t('Tag name')} value={newTag} onChange={event => setNewTag(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void addTag() } }} /><button className="ico-btn" aria-label={t('Add tag')} disabled={busy} onClick={() => void addTag()}><Icon name="plus" size={12} /></button></div>}
      <button type="button" onClick={() => void save(menu === 'category' ? { category: { mode: 'auto' } } : { tags: { mode: 'auto' } })} disabled={busy}><Icon name="sparkles" size={12} />{t('AI classify / Restore automatic')}</button>
    </div></AnchoredPopover>}</MotionPresence>
  </section>
}
