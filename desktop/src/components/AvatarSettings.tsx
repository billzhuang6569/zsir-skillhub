import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { Fragment, useEffect, useRef, useState } from 'react'
import DocHelp from './DocHelp.js'
import { openUrl } from '@tauri-apps/plugin-opener'
import {
  apiAvatarStyle, apiAvatarStyles, apiAvatarStylePreview, apiAvatarStyleApply,
  apiInstanceFal, apiInstanceFalTest, apiInstanceFalSave, apiInstanceFalDelete, sameSpace,
  type AvatarStyle, type AvatarStyleSelection, type AvatarStylePreview, type AvatarStyleApply, type InstanceFalSettings,
} from '../lib/api.js'
import type { SpaceHandle } from '../lib/tauri.js'
import { canManageAvatarStyle, canSaveFal, falError, falForm, styleApplyInput, styleConfirmation, styleGallery, styleResultMessage, styleUnavailable } from '../lib/avatar-settings.js'
import { useMediaUrl } from '../lib/media.js'
import { requestLibrarySync, LIBRARY_ENTRIES_CHANGED_EVENT } from '../lib/library-sync.js'
import { AVATAR_SELECTIONS_CHANGED_EVENT } from '../lib/skill-avatars.js'
import { useStore } from '../store/index.js'
import ConfirmModal from './ConfirmModal.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import './InstanceSettings.css'

function StyleImage({ style, onPreview, onUnavailable }: { style: AvatarStyle; onPreview?: () => void; onUnavailable?: () => void }) {
  useI18n()
  const url = useMediaUrl(style.preview.url)
  const [failed, setFailed] = useState(false)
  useEffect(() => { setFailed(false) }, [url])
  const content = url && !failed ? <img src={url} alt={style.name.en} onError={() => { setFailed(true); onUnavailable?.() }} />
    : <span className="avatar-style-placeholder" aria-label={t("No preview available")}><Icon name="image" size={24} /></span>
  return url && !failed && onPreview
    ? <button type="button" className="avatar-style-image" aria-label={t("Preview {en}", { en: style.name.en })} onClick={onPreview}>{content}</button>
    : <div className="avatar-style-image">{content}</div>
}

/** The parent keys this form by space generation, account and role. No draft survives a switch. */
export default function AvatarSettings({ space, admin, selfhost }: { space: SpaceHandle; admin: boolean; selfhost: boolean }) {
  useI18n()
  const userId = useStore(state => state.currentUser?.id)
  const feature = useStore(state => state.serverInfo?.features?.avatars)
  const [fal, setFal] = useState<InstanceFalSettings | null>(null)
  const [form, setForm] = useState(falForm)
  const [editing, setEditing] = useState(false)
  const [tested, setTested] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [selection, setSelection] = useState<AvatarStyleSelection | null>(null)
  const [styles, setStyles] = useState<AvatarStyle[]>([])
  const [expanded, setExpanded] = useState(false)
  const [columns, setColumns] = useState(6)
  const [image, setImage] = useState<AvatarStyle | null>(null)
  const imageUrl = useMediaUrl(image?.preview.url)
  const [preview, setPreview] = useState<{ style: AvatarStyle; value: AvatarStylePreview } | null>(null)
  const [includeCustom, setIncludeCustom] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  const locked = useRef(false)
  const revision = useRef(0)
  const current = (): boolean => mounted.current && sameSpace(space, useStore.getState().activeSpace)
    && useStore.getState().currentUser?.id === userId
    && (!selfhost || (useStore.getState().currentUser?.marketplaceRole === 'admin') === admin)
  const configured = selfhost && admin ? fal?.configured ?? feature : feature
  const manageable = canManageAvatarStyle(selection, selfhost, admin)
  const gallery = styleGallery(styles, selection?.styleId ?? '', expanded, columns)
  const installFal = (value: InstanceFalSettings): void => {
    if (!current()) return
    setFal(value); setForm(falForm()); setTested(false); setEditing(value.source === 'none')
    useStore.setState(state => ({ serverInfo: state.serverInfo?.features ? { ...state.serverInfo,
      features: { ...state.serverInfo.features, avatars: value.configured } } : state.serverInfo }))
  }
  const loadStyle = async (): Promise<void> => {
    try {
      const value = await apiAvatarStyle(space)
      if (!current()) return
      setSelection(value)
      const list = await apiAvatarStyles(space)
      if (current()) setStyles(list)
    } catch (failure: unknown) {
      if (!current()) return
      if (styleUnavailable(failure)) { setSelection(null); setStyles([]) }
      else setError(t("Could not load avatar styles. Please try again."))
    }
  }
  const load = async (includeGallery = true): Promise<void> => {
    setLoading(true); setError('')
    await Promise.all([
      selfhost && admin ? apiInstanceFal(space).then(installFal).catch(() => { if (current()) setError(t("Could not load fal.ai settings. Please try again.")) }) : Promise.resolve(),
      includeGallery && (selfhost || feature === true) ? loadStyle() : Promise.resolve(),
    ])
    if (current()) setLoading(false)
  }
  useEffect(() => {
    mounted.current = true; void load(selfhost)
    return () => { mounted.current = false; revision.current += 1 }
  }, [space.spaceId, space.generation, userId, admin, selfhost])
  useEffect(() => {
    if (!selfhost && feature === true) void loadStyle()
    if (!selfhost && feature === false) { setSelection(null); setStyles([]); setPreview(null) }
  }, [selfhost, feature])
  useEffect(() => {
    const narrow = window.matchMedia?.('(max-width: 480px)')
    const medium = window.matchMedia?.('(max-width: 800px)')
    const resize = (): void => setColumns(narrow?.matches ? 2 : medium?.matches ? 3 : 6)
    resize(); narrow?.addEventListener('change', resize); medium?.addEventListener('change', resize)
    return () => { narrow?.removeEventListener('change', resize); medium?.removeEventListener('change', resize) }
  }, [])
  useEffect(() => {
    if (!form.draftToken) return
    const timer = window.setTimeout(() => {
      if (!current()) return
      setForm(previous => ({ ...previous, draftToken: null, expiresAt: 0 })); setTested(false)
      setError(falError({ code: 'TEST_REQUIRED' }))
    }, Math.max(0, form.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [form.draftToken, form.expiresAt])
  const run = async (action: () => Promise<void>, kind: 'fal' | 'style'): Promise<void> => {
    if (locked.current || !current()) return
    locked.current = true; setBusy(true); setError('')
    try { await action() } catch (failure: unknown) {
      if (!current()) return
      setError(kind === 'fal' ? falError(failure) : t("Could not update the style. Refresh and try again."))
      if (kind === 'fal' && failure && typeof failure === 'object' && 'code' in failure && failure.code === 'ENV_OVERRIDE') {
        setForm(falForm()); setEditing(false)
        setFal(previous => previous ? { ...previous, source: 'env' } : previous)
        await apiInstanceFal(space).then(installFal).catch(() => {})
      }
    } finally { locked.current = false; if (current()) setBusy(false) }
  }
  const test = async (): Promise<void> => {
    if (!admin || fal?.source === 'env') return
    const attempt = ++revision.current
    const startedAt = Date.now()
    setForm(falForm(form.apiKey)); setTested(false)
    const result = await apiInstanceFalTest(form.apiKey, space)
    if (!current() || attempt !== revision.current) return
    setForm({ apiKey: form.apiKey, draftToken: result.draftToken, expiresAt: startedAt + 600_000 }); setTested(true)
  }
  const save = async (): Promise<void> => {
    if (!fal || !admin || !canSaveFal(form, fal.source, false)) return
    const body = { apiKey: form.apiKey, draftToken: form.draftToken! }
    setForm(falForm(form.apiKey)); setTested(false)
    const value = await apiInstanceFalSave(body, space)
    if (current()) { installFal(value); toast(t("fal.ai settings saved")) }
  }
  const prepare = async (style: AvatarStyle): Promise<void> => {
    if (!manageable || style.styleId === selection?.styleId) return
    const value = await apiAvatarStylePreview(style.styleId, space)
    if (current()) { setIncludeCustom(false); setPreview({ style, value }) }
  }
  const apply = async (mode: AvatarStyleApply['mode']): Promise<void> => {
    if (!preview || !manageable || (mode === 'applyExisting' && !configured)) return
    const result = await apiAvatarStyleApply(styleApplyInput(preview.style.styleId, mode, includeCustom), space)
    if (!current()) return
    setPreview(null)
    toast(mode === 'newOnly' ? t("Switched to {en}; existing avatars are unchanged", { en: preview.style.name.en }) : styleResultMessage(result))
    requestLibrarySync(); window.dispatchEvent(new Event(LIBRARY_ENTRIES_CHANGED_EVENT))
    window.dispatchEvent(new Event(AVATAR_SELECTIONS_CHANGED_EVENT))
    await loadStyle()
  }

  return <>
    {selfhost && <div className="settings-row settings-row-stack avatar-settings">
      <div className="settings-row-info"><b>{t("fal.ai API Key")}
        <span className={`inline-status ${configured ? 'online' : 'checking'}`}>
          {fal?.source === 'env' ? t("Set by a server environment variable") : configured === undefined ? t("Status unknown") : configured ? t("Configured") : t("Not configured")}
        </span>
      </b><span>{t("Used to generate Skill avatars.")} <DocHelp topic="fal" variant="inline" label={t("Learn more")} /></span>
        {admin && (fal?.source === 'env' ? <span>{t("Set by a server environment variable and cannot be changed here")}</span>
          : fal?.configured ? <span>{fal.masked} {t("· Last tested:")} {fal.lastTest ? new Date(fal.lastTest.at).toLocaleString() : t("Never")}</span> : null)}
        {!admin && <span>{t("Configured by the instance admin")}</span>}
      </div>
      {selfhost && admin && fal && fal.source !== 'env' && <>
        {!editing && <div className="instance-actions"><button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditing(true)}>{t("Change")}</button></div>}
        {editing && <fieldset className="instance-form" disabled={busy}>
          <input id="instance-fal-key" aria-label={t("fal.ai API Key")} placeholder={t("Paste fal.ai API key")} className="form-input" type="password" autoComplete="off" spellCheck={false} value={form.apiKey} maxLength={512} onChange={event => {
            revision.current += 1; setForm(falForm(event.target.value)); setTested(false); setError('')
          }} />
          <div className="instance-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openUrl('https://fal.ai/dashboard/keys').catch(() => { if (current()) toast(t("Could not open the browser. Please try again"), 'error') })}>{t("Get an API key")}</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy || form.apiKey.length < 16} onClick={() => void run(test, 'fal')}>{t("Test")}</button>
            <button type="button" className="btn btn-primary btn-sm" disabled={!canSaveFal(form, fal.source, busy)} onClick={() => void run(save, 'fal')}>{t("Save")}</button>
          </div>
          <p className="connection-caption">{t("Only verifies the key; no paid images are generated")}</p>
          {tested && <span className="inline-status online">{t("Test passed. Save within 10 minutes")}</span>}
        </fieldset>}
        {fal.configured && <div className="instance-actions"><button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setDeleting(true)}>{t("Delete")}</button></div>}
      </>}
    </div>}
    <div className="settings-row settings-row-stack avatar-settings">
      <div className="settings-row-info"><b>{t("Avatar style")}</b><span>{selfhost ? admin ? t("All instance members use the same style.") : t("The instance admin sets the current style") : t("New Skill avatars use this style; existing avatars stay the same.")}</span></div>
      {!selfhost && feature !== true && <span className="inline-status checking">{feature === undefined ? t("Status unknown") : t("Official avatar service is unavailable")}</span>}
      {loading && <span className="inline-status checking">{t("Loading settings…")}</span>}
      {selection && (selfhost || feature === true) && <>
        <div className="avatar-style-grid">
          {gallery.visible.map(style => <div className="avatar-style-card" key={style.styleId}>
            <StyleImage style={style} onPreview={() => setImage(style)} />
            <div className="settings-row-info"><b title={style.name.en}>{style.name.en}</b><span title={style.description.en}>{style.description.en}</span></div>
            {style.styleId === selection.styleId ? <span className="inline-status online">{t("Current style")}</span>
              : manageable && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(() => prepare(style), 'style')}>{t("Use this style")}</button>}
          </div>)}
        </div>
        {!gallery.total && <p className="connection-caption">{t("No styles available")}</p>}
        {gallery.canExpand && <div className="instance-actions"><button className="btn btn-ghost btn-sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? t("Show less") : t("Show all {total} styles", { total: gallery.total })}</button></div>}
      </>}
      {error && <div className="auth-dialog-alert" role="alert">{error}<button className="btn btn-ghost btn-sm" disabled={busy || loading} onClick={() => void load()}>{t("Refresh")}</button></div>}
    </div>
    <MotionPresence>{deleting && <ConfirmModal title={t("Delete fal.ai settings?")} description={t("No new avatars will be generated. Existing avatars will be kept{value}", { value: error ? `. ${error}` : '' })} confirmLabel={t("Delete")} destructive busy={busy} onCancel={() => setDeleting(false)} onConfirm={() => void run(async () => {
      if (!admin || fal?.source === 'env') return
      await apiInstanceFalDelete(space)
      if (!current()) return
      installFal({ configured: false, source: 'none' }); setDeleting(false); toast(t("fal.ai settings deleted"))
      installFal(await apiInstanceFal(space))
    }, 'fal')} />}</MotionPresence>
    <MotionPresence>{image && imageUrl && <FocusTrapDialog className="modal-layer above-sheet" label={image.name.en} onEscape={() => setImage(null)} closeOnBackdrop>
      <div className="modal-card avatar-style-preview">
        <div className="modal-head"><h2>{image.name.en}</h2><button className="ico-btn" aria-label={t("Close preview")} onClick={() => setImage(null)}><Icon name="x" size={16} /></button></div>
        <StyleImage style={image} onUnavailable={() => setImage(null)} />
        <p className="modal-copy">{image.description.en}</p>
        <p className="connection-caption">{t("License:")} {image.preview.license}</p><p className="connection-caption">{t("Attribution:")} {image.preview.attribution}</p>
      </div>
    </FocusTrapDialog>}</MotionPresence>
    <MotionPresence>{preview && <FocusTrapDialog className="modal-layer above-sheet" label={t("Switch avatars to {en}?", { en: preview.style.name.en })} onEscape={() => setPreview(null)} escapeDisabled={busy} closeOnBackdrop>
      <div className="modal-card compact avatar-style-confirmation">
        <div className="modal-head"><div><span className="eyebrow">{t("Skill avatars")}</span><h2>{t("Switch avatars to")} {preview.style.name.en}?</h2>
          <p className="connection-caption">{preview.value.scope === 'instance' ? t("Counts cover the entire server") : t("Only affects your Skills")}</p>
        </div><button className="ico-btn" aria-label={t("Close confirmation dialog")} disabled={busy} onClick={() => setPreview(null)}><Icon name="x" size={16} /></button></div>
        <div className="selection-box compact">{styleConfirmation(preview.value).map(row => <Fragment key={row.label}><b>{row.label}</b><span>{row.value}</span></Fragment>)}</div>
        {preview.value.customSkipped > 0 && <label className="avatar-style-custom"><input type="checkbox" checked={includeCustom} disabled={busy} onChange={event => setIncludeCustom(event.target.checked)} />{t("Also replace custom avatars")}</label>}
        {includeCustom && preview.value.customSkipped > 0 && <p className="connection-caption">{t("The estimate excludes custom avatars. Replacing them may increase generation and costs; items over quota will not be queued.")}</p>}
        {error && <p className="auth-dialog-alert" role="alert">{error}</p>}
        <div className="modal-actions">
          {!configured && <div className="banner banner-warn" role="status">{t("Configure fal.ai to generate new avatars for existing Skills")}</div>}
          {preview.value.needsGeneration > preview.value.coverable && <div className="banner banner-warn" role="status">{t("Items over quota will not be queued")}</div>}
          <button className="btn btn-ghost" disabled={busy} onClick={() => setPreview(null)}>{t("Cancel")}</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => void run(() => apply('newOnly'), 'style')}>{t("New avatars only")}</button>
          <button className="btn btn-primary" disabled={busy || !configured} onClick={() => void run(() => apply('applyExisting'), 'style')}>{t("Apply to existing")}</button>
        </div>
      </div>
    </FocusTrapDialog>}</MotionPresence>
  </>
}
