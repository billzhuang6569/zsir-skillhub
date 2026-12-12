import { useEffect, useRef, useState } from 'react'
import { ApiError, apiGetTeam, apiManageTeam, apiUpdateTeam, type ApiTeamDetail } from '../lib/api.js'
import { useTaxonomy } from '../lib/use-taxonomy.js'
import type { TaxonomyDefinitionDto } from '../lib/taxonomy.js'
import { t, useI18n } from '../lib/i18n.js'
import AvatarUploader from './AvatarUploader.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { TaxonomyEditor, taxonomyOperations, validTaxonomyDraft } from './TaxonomyManager.js'
import { taxonomySaveMessage } from './TaxonomyBar.js'
import { Icon } from './Icon.js'
import { readAuthSpace, useStore } from '../store/index.js'
import { toast } from './Toast.js'
import './Taxonomy.css'

export default function TeamManagementDialog({ team, onClose, onSaved }: { team: ApiTeamDetail; onClose: () => void; onSaved: () => Promise<void> }) {
  useI18n()
  const model = useTaxonomy(team.id)
  const [name, setName] = useState(team.name), [description, setDescription] = useState(team.description ?? '')
  // Uploads produce an unreferenced media URL. No team mutation happens until Save Changes.
  const [avatarUrl, setAvatarUrl] = useState(team.avatarUrl ?? null)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [baseTeamUpdatedAt, setBaseTeamUpdatedAt] = useState(team.updatedAt)
  const [base, setBase] = useState<TaxonomyDefinitionDto | null>(null), [draft, setDraft] = useState<TaxonomyDefinitionDto | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const lock = useRef(false), owner = useRef({ space: readAuthSpace(), user: useStore.getState().currentUser?.id })
  useEffect(() => { if (!base && model.taxonomy) { setBase(model.taxonomy); setDraft(model.taxonomy) } }, [model.taxonomy, base])
  const save = async (): Promise<void> => {
    if (lock.current || avatarBusy || !name.trim() || model.supported && (!draft || !base || !validTaxonomyDraft(draft))) return
    if (readAuthSpace() !== owner.current.space || useStore.getState().currentUser?.id !== owner.current.user) { onClose(); return }
    lock.current = true; setBusy(true); setError('')
    const profile = { name: name.trim(), description: description.trim() || null, avatarUrl }
    try {
      if (model.supported && base && draft) {
        const result = await apiManageTeam(team.id, { baseTeamUpdatedAt, profile, taxonomy: { baseCatalogRevision: base.catalogRevision, mutationId: crypto.randomUUID(), operations: taxonomyOperations(base, draft) } }, owner.current.space ?? undefined)
        model.accept(result.taxonomy)
      } else await apiUpdateTeam(team.id, { ...profile, description: description.trim() })
      if (readAuthSpace() !== owner.current.space || useStore.getState().currentUser?.id !== owner.current.user) return
      await onSaved(); onClose(); toast(t('Team profile updated'))
    } catch (reason: unknown) {
      setError(reason instanceof ApiError && reason.status === 409 ? t('Team details changed. Review and save again.') : taxonomySaveMessage(reason))
      if (reason instanceof ApiError && reason.code === 'TAXONOMY_CONFLICT' && reason.payload && typeof reason.payload === 'object' && 'taxonomy' in reason.payload) { const latest = reason.payload.taxonomy as TaxonomyDefinitionDto; model.accept(latest); setBase(latest) }
      if (reason instanceof ApiError && reason.status === 409) { try { const latest = await apiGetTeam(team.id); if (readAuthSpace() === owner.current.space) setBaseTeamUpdatedAt(latest.updatedAt) } catch { /* keep the reviewable draft */ } }
    } finally { lock.current = false; setBusy(false) }
  }
  return <FocusTrapDialog className="modal-layer above-sheet" label={t('Team Management')} onEscape={onClose} escapeDisabled={busy}>
    <div className="modal-card taxonomy-modal team-management-modal">
      <div className="modal-head"><h2>{t('Team Management')}</h2><button type="button" className="ico-btn" disabled={busy} onClick={onClose} aria-label={t('Close')}><Icon name="x" size={16} /></button></div>
      <section className="tm-sec"><div className="team-management-profile"><AvatarUploader variant="circle" size="large" avatarUrl={avatarUrl} fallbackText={name} label={t('Team avatar')} fallbackColor={team.color} disabled={busy} onBusyChange={setAvatarBusy} onPersist={async url => { setAvatarUrl(url) }} />
        <div className="form-stack"><label>{t('Team Name')}<input value={name} maxLength={40} disabled={busy} onChange={event => setName(event.target.value)} /></label><label>{t('Description')}<input maxLength={200} value={description} disabled={busy} onChange={event => setDescription(event.target.value)} /></label></div>
      </div></section>
      {model.supported && (draft ? <><TaxonomyEditor draft={draft} onChange={setDraft} disabled={busy} /><p className="taxonomy-note">{t('Rules saved; Skills will be reclassified in the background.')}</p></> : <button className="btn btn-white" onClick={() => void model.refresh()}>{model.error ? t('Retry') : t('Loading…')}</button>)}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="modal-actions"><button className="btn btn-ghost" disabled={busy} onClick={onClose}>{t('Cancel')}</button><button className="btn btn-obsidian" disabled={busy || avatarBusy || !name.trim() || model.supported && (!draft || !validTaxonomyDraft(draft))} onClick={() => void save()}>{busy ? t('Saving…') : t('Save Changes')}</button></div>
    </div>
  </FocusTrapDialog>
}
