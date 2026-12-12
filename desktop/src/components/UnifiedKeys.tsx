import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useShallow } from 'zustand/react/shallow'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useStore, type LocalSkill, type EnvDep } from '../store/index.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import ConfirmModal from './ConfirmModal.js'
import InfoRows from './InfoRows.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import { apiGetTeamMembers } from '../lib/api.js'
import { SERVER_UPDATE_MEMBER_HINT } from '../lib/server-update.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { syncUnifiedKeys, createUnifiedKey, updateUnifiedKey, shareUnifiedKey, unshareUnifiedKey, deleteUnifiedKey, selectSkillKey, useSkillKey as applySkillKey, unifiedKeyUsage, type UnifiedKey, type UnifiedKeyContext, type KeyResolution, type KeyCandidate, type KeyUsage } from '../lib/tauri.js'
import { keyError, keyErrorNeedsSync, keyNavigation, keySourceLabels, RESOLUTION_LABELS, resolutionKeyId, KEY_USAGE_SCOPE, type KeySkillRef } from '../lib/unified-keys.js'
import './UnifiedKeys.css'
import { MenuButton, type MenuItem } from './KeyCard.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import { TeamAvatar } from './TeamSwitcher.js'
import { setUnifiedKeyTags } from '../lib/tauri.js'

export function ServerUpgradeAction({ instanceId }: { instanceId?: string | null }) {
  useI18n()
  const state = useStore(useShallow(s => ({ currentUser: s.currentUser, activeSpace: s.activeSpace, openInstanceServerUpdate: s.openInstanceServerUpdate })))
  const admin = state.currentUser?.marketplaceRole === 'admin' && state.activeSpace?.spaceId.startsWith('selfhost-')
  return <div className="banner banner-warn"><Icon name="warn" size={16} /><span>{admin ? t("The server needs an update. Your local data is preserved.") : SERVER_UPDATE_MEMBER_HINT}</span>{admin && instanceId && <button type="button" className="btn btn-soft" onClick={() => { if (state.openInstanceServerUpdate(instanceId) !== 'opened') toast(t("The instance or your permissions have changed. Reconnect to the server."), 'error') }}>{t("Update server")}</button>}</div>
}

export function KeyDialog({ title, description, busy, error, onClose, children, actions }: { title: string; description: string; busy: boolean; error?: string | null; onClose: () => void; children: ReactNode; actions: ReactNode }) {
  useI18n()
  return <FocusTrapDialog className="modal-layer above-sheet" label={title} onEscape={onClose} escapeDisabled={busy}>
    <div className="modal-card compact"><div className="modal-head"><div><span className="eyebrow">{t("Keys")}</span><h2>{title}</h2></div><button type="button" className="ico-btn" disabled={busy} onClick={onClose} title={t("Close dialog")} aria-label={t("Close key dialog")}><Icon name="x" size={16} /></button></div>
      {description && <div className="modal-copy">{description}</div>}{children}{error && <div className="banner banner-error" role="alert">{error}</div>}<div className="modal-actions">{actions}</div>
    </div>
  </FocusTrapDialog>
}

export function openKeySkill(ref: KeySkillRef): void {
  const state = useStore.getState()
  const target = keyNavigation(ref, state.skills, state.teams)
  if (target.kind === 'error') { toast(target.message, 'error'); return }
  if (target.kind === 'team') {
    state.setActiveTeam(target.teamId)
    state.setView('team-skills')
    state.setPendingCommentNavigation({ teamId: target.teamId, serverSkillId: target.serverId, teamVersionId: target.versionId, tab: 'environment', focus: 'env' })
  } else {
    state.setView('skills'); state.setSkillTab('skillhub'); state.openSkillSheet(target.skillId, 'environment', 'env')
  }
}

export function KeyValueDialog({ context, current, unavailable = false, envName = '', skillId, teamId, affected = [], onClose, onDone, onRefresh }: { context: UnifiedKeyContext; current?: UnifiedKey; unavailable?: boolean; envName?: string; skillId?: string; teamId?: string; affected?: KeySkillRef[]; onClose: () => void; onDone: () => void; onRefresh: () => void }) {
  useI18n()
  const [name, setName] = useState(current?.envName ?? envName)
  const [note, setNote] = useState(current?.note ?? '')
  const [value, setValue] = useState('')
  const [revision, setRevision] = useState(current?.revision ?? 0)
  const [operationId] = useState(() => crypto.randomUUID())
  const [created, setCreated] = useState<UnifiedKey | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const flight = useRef(false)
  const teams = useStore(s => s.teams)
  const submit = async (): Promise<void> => {
    if (flight.current || unavailable) return
    flight.current = true; setBusy(true); setError(null)
    try {
      let key = created
      if (current) await updateUnifiedKey(context.space, context.accountUserId, current.keyId, { expectedRevision: revision, note, value })
      else if (!key) { key = await createUnifiedKey(context.space, context.accountUserId, { operationId, envName: name.trim(), note, value }); setCreated(key); setValue('') }
      if (key && teamId) await shareUnifiedKey(context.space, context.accountUserId, key.keyId, { teamId })
      if (key && skillId) await selectSkillKey(context.space, context.accountUserId, skillId, key.envName, key.keyId)
      setValue(''); notifyEnvReadinessChanged(); onDone()
    } catch (e: unknown) {
      let message = keyError(e)
      if (current && keyErrorNeedsSync(e)) {
        try { await syncUnifiedKeys(context.space, context.accountUserId) }
        catch { message += t("  Unable to load the latest revision. Connect to the internet and retry syncing; your input is preserved.") }
      }
      setError(message); onRefresh()
    }
    finally { flight.current = false; setBusy(false) }
  }
  return <KeyDialog title={current ? t("Update {envName} value", { envName: current.envName }) : t("Add key")} description={current ? t("Update this key. Skills that select it will use the new value on their next run.") : teamId ? t("Created by you and shared with “{value}”. Recipients can use it with Skills they can run that declare a matching variable.", { value: teams.find(t => t.id === teamId)?.name ?? 'this team' }) : t("Create a separate key. Keys with the same name are not overwritten; each variable is saved and updated independently.")} busy={busy} error={unavailable ? t("This key has been deleted") : error} onClose={onClose} actions={<><button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>{t("Cancel")}</button><button type="submit" form="unified-key-value" className="btn btn-primary" disabled={busy || unavailable || !created && (!name.trim() || !value)}>{busy ? t("Processing…") : created ? t("Continue") : current ? t("Update value") : skillId ? t("Add and select for this Skill") : teamId ? t("Add and share") : t("Add key")}</button></>}>
    <form id="unified-key-value" className="form-stack" onSubmit={event => { event.preventDefault(); void submit() }}>
      <label>{t("Variable name")}<input autoFocus required value={name} readOnly={Boolean(current || envName || created)} disabled={busy} onChange={e => setName(e.target.value)} spellCheck={false} /></label>
      <label>{t("Note (optional)")}<input value={note} disabled={busy || Boolean(created)} onChange={e => setNote(e.target.value)} maxLength={500} /></label>
      {!created && <label>{t("Key value")}<input type="password" required value={value} autoComplete="new-password" disabled={busy} onChange={e => setValue(e.target.value)} /></label>}
    </form>
    {current && <InfoRows rows={[{ label: t("Affected Skills"), value: affected.length ? affected.map(s => s.name).join(', ') : t("No known selections") }, { label: t("Shared with"), value: current.grants.length ? keySourceLabels(current).slice(1).join(', ') : t("Only me") }]} />}
    {created && <div className="banner banner-info">{t("Key created. Retrying will continue sharing or selecting it without creating another.")}</div>}
    {current && current.revision !== revision && <div className="banner banner-warn">{t("The revision has changed. Your password input is preserved.")}<button type="button" className="btn btn-soft" disabled={busy} onClick={() => setRevision(current.revision)}>{t("Use latest revision and save")}</button></div>}
  </KeyDialog>
}

export function KeySelectionDialog({ context, skillId, row, initialKeyId = '', onClose, onDone }: { context: UnifiedKeyContext; skillId: string; row: KeyResolution; initialKeyId?: string; onClose: () => void; onDone: () => void }) {
  useI18n()
  const candidates: KeyCandidate[] = row.availableCandidates ?? (row.state === 'needs_choice' ? row.candidates : context.keys.filter(k => k.envName === row.envName).map(k => ({ keyId: k.keyId, envName: k.envName, revision: k.revision, source: k.isOwner ? 'owner' : t("shared"), owner: k.isOwner, valueReady: k.valueReady })))
  const [id, setId] = useState(initialKeyId)
  const [permission, setPermission] = useState<'select' | 'once' | 'always'>('select')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (): Promise<void> => {
    if (!id || busy) return
    setBusy(true); setError(null)
    try { if (permission === 'select') await selectSkillKey(context.space, context.accountUserId, skillId, row.envName, id); else await applySkillKey(context.space, context.accountUserId, skillId, row.envName, id, permission); onDone() }
    catch (e: unknown) { setError(keyError(e)) } finally { setBusy(false) }
  }
  return <KeyDialog title={t("Select a key for {envName}", { envName: row.envName })} description={t("Only this Skill’s selection changes. Permission applies only to the selected key and this Skill; the value and other Skills are unchanged.")} busy={busy} error={error} onClose={onClose} actions={<><button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>{t("Cancel")}</button><button type="submit" form="unified-key-choice" className="btn btn-primary" disabled={busy || !id}>{busy ? t("Processing…") : permission === 'select' ? t("Select this key") : t("Use this key")}</button></>}>
    <form id="unified-key-choice" className="form-stack" onSubmit={e => { e.preventDefault(); void submit() }}>
      <label>{t("Key")}<select autoFocus value={id} onChange={e => setId(e.target.value)} disabled={busy}><option value="">{t("Select a key; no source is chosen automatically")}</option>{candidates.map(c => { const k = context.keys.find(k => k.keyId === c.keyId); return <option key={c.keyId} value={c.keyId}>{k?.note || c.envName} · {k?.isOwner ? t("Created by me") : k?.owner.displayName || (c.source === 'legacy_team' ? t("Legacy team share") : t("Shared key"))} · {c.keyId.slice(-8)}</option> })}</select></label>
      <label>{t("Permission")}<select value={permission} onChange={e => setPermission(e.target.value as 'select' | 'once' | 'always')} disabled={busy}><option value="always">{t("Select and allow this Skill (remember on this device)")}</option><option value="once">{t("Select and allow once (for 10 minutes on this device)")}</option><option value="select">{t("Select only; allow use later")}</option></select></label>
    </form>
  </KeyDialog>
}

export function KeyShareDialog({ context, item, unavailable = false, onClose, onDone }: { context: UnifiedKeyContext; item: UnifiedKey; unavailable?: boolean; onClose: () => void; onDone: () => void }) {
  useI18n()
  const teams = useStore(s => s.teams)
  const [people, setPeople] = useState<Array<{ id: string; displayName: string }>>([])
  const [target, setTarget] = useState('')
  const [directUserId, setDirectUserId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [grantPage, setGrantPage] = useState(0)
  useEffect(() => setGrantPage(page => Math.min(page, Math.max(0, Math.ceil(item.grants.length / 8) - 1))), [item.grants.length])
  const [stopping, setStopping] = useState<UnifiedKey['grants'][number] | null>(null)
  useEffect(() => { let active = true; void Promise.allSettled(teams.map(t => apiGetTeamMembers(t.id))).then(results => { if (active) setPeople([...new Map(results.flatMap(r => r.status === 'fulfilled' ? r.value.filter(m => m.userId !== context.accountUserId).map(m => [m.userId, { id: m.userId, displayName: m.user.displayName }] as const) : [])).values()]) }); return () => { active = false } }, [teams, context.accountUserId])
  const change = async (grantId?: string): Promise<void> => {
    if (busy || unavailable) return
    setBusy(true); setError(null)
    try { if (grantId) await unshareUnifiedKey(context.space, context.accountUserId, item.keyId, grantId); else { const [kind, id] = target.split(':'); const selectedId = id === 'manual' ? directUserId.trim() : id; if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(selectedId)) throw new Error(t("Enter the person’s full user ID on this instance. Email addresses cannot identify accounts.")); await shareUnifiedKey(context.space, context.accountUserId, item.keyId, kind === 'team' ? { teamId: selectedId } : { userId: selectedId }) }; notifyEnvReadinessChanged(); setStopping(null); onDone() }
    catch (e: unknown) { setError(keyError(e)) } finally { setBusy(false) }
  }
  return <><KeyDialog title={t("Share {envName}", { envName: item.envName })} description={t("Recipients can use this key with Skills they can run that declare a matching variable. They cannot update or reshare it. Unsharing does not delete the key; other access grants remain valid.")} busy={busy} error={unavailable ? t("This key has been deleted") : error} onClose={onClose} actions={<><button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>{t("Close")}</button><button type="button" className="btn btn-primary" disabled={busy || unavailable || !target} onClick={() => void change()}>{busy ? t("Processing…") : t("Share with selected")}</button></>}>
    <div className="form-stack"><label>{t("Share with")}<select autoFocus value={target} disabled={busy} onChange={e => setTarget(e.target.value)}><option value="">{t("Select a user or team")}</option><option value="user:manual">{t("Another user (exact user ID)")}</option><optgroup label={t("Team")}>{teams.map(t => <option key={t.id} value={`team:${t.id}`}>{t.name}</option>)}</optgroup><optgroup label={t("Team members")}>{people.map(p => <option key={p.id} value={`user:${p.id}`}>{p.displayName || t("Unnamed user")} · {p.id.slice(-8)}</option>)}</optgroup></select></label>{target === 'user:manual' && <label>{t("User ID on this instance")}<input value={directUserId} disabled={busy} placeholder={t("Enter their full user ID")} onChange={e => setDirectUserId(e.target.value)} spellCheck={false} /></label>}</div>
    <div className="unified-grants">{item.grants.length ? item.grants.slice(grantPage * 8, grantPage * 8 + 8).map(g => <div className="unified-record" key={g.id}><span>{g.team ? t("Team · {name}", { name: g.team.name }) : g.user?.displayName}</span><button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setStopping(g)}>{t("Unshare")}</button></div>) : <div className="banner banner-info">{t("Only you can use this key by default.")}</div>}{item.grants.length > 8 && <div className="unified-actions"><button type="button" className="btn btn-soft" disabled={busy || grantPage === 0} onClick={() => setGrantPage(grantPage - 1)}>{t("Previous")}</button><button type="button" className="btn btn-soft" disabled={busy || (grantPage + 1) * 8 >= item.grants.length} onClick={() => setGrantPage(grantPage + 1)}>{t("Next")}</button></div>}</div>
  </KeyDialog><MotionPresence>{stopping && <ConfirmModal eyebrow={t("Key sharing")} title={t("Remove this share?")} description={t("This access grant will be removed; other valid grants remain. The key will not be deleted or replaced for recipients.")} confirmLabel={t("Unshare")} destructive busy={busy} onCancel={() => setStopping(null)} onConfirm={() => void change(stopping.id)} />}</MotionPresence></>
}

export function KeyUsageSection({ context, item, refs }: { context: UnifiedKeyContext; item: UnifiedKey; refs: KeySkillRef[] }) {
  useI18n()
  const [reload, setReload] = useState(0)
  const [days, setDays] = useState(30)
  const [data, setData] = useState<KeyUsage | null>(null)
  const [cursor, setCursor] = useState<string | undefined>()
  const [trail, setTrail] = useState<Array<string | undefined>>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  useEffect(() => { let active = true; setLoading(true); setError(null); setData(null); void unifiedKeyUsage(context.space, context.accountUserId, item.keyId, days, cursor).then(d => { if (active) setData(d) }).catch((e: unknown) => { if (active) setError(keyError(e)) }).finally(() => { if (active) setLoading(false) }); return () => { active = false } }, [context.space.spaceId, context.space.generation, context.accountUserId, item.keyId, days, cursor, reload])
  return <section className="unified-usage" aria-label={t("Usage history")} aria-busy={loading}><h3>{t("Usage history")}</h3><div className="banner banner-info">{t(KEY_USAGE_SCOPE)}</div><label>{t("Past days (1–90)")}<input type="number" min={1} max={90} step={1} value={days} onChange={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1 && n <= 90) { setDays(n); setCursor(undefined); setTrail([]) } }} /></label>{error && <div className="banner banner-error" role="alert">{error}<button type="button" className="btn btn-soft" disabled={loading} onClick={() => setReload(v => v + 1)}>{t("Retry")}</button></div>}{loading ? <div role="status">{t("Loading usage history…")}</div> : data?.usage.length ? data.usage.map((r, i) => <div className="unified-record" key={i}><span>{r.actor?.displayName ?? t("Hidden user")}</span><span>{'hidden' in r.skill ? t("Hidden Skill") : 'localSkill' in r.skill ? t("Local Skill") : <UsageSkillLink skill={r.skill} refs={refs} />}</span><span>{r.count} {t("uses")}</span><time>{r.lastAt ? new Date(r.lastAt).toLocaleString() : t("No timestamp")}</time></div>) : <div className="banner banner-info">{t("No server authorization records in this period.")}</div>}<div className="unified-actions"><button type="button" className="btn btn-soft" disabled={loading || !trail.length} onClick={() => { setCursor(trail[trail.length - 1]); setTrail(trail.slice(0, -1)) }}>{t("Previous")}</button><button type="button" className="btn btn-soft" disabled={loading || !data?.nextCursor} onClick={() => { setTrail([...trail, cursor]); setCursor(data?.nextCursor ?? undefined) }}>{t("Next")}</button></div></section>
}

function UsageSkillLink({ skill, refs }: { skill: { id: string; name: string; versionId: string | null }; refs: KeySkillRef[] }) {
  useI18n()
  const matches = refs.filter(ref => (ref.serverId === skill.id || ref.libraryEntryId === skill.id) && (!skill.versionId || ref.versionId === skill.versionId))
  return matches.length === 1 ? <button type="button" className="link-button" onClick={() => openKeySkill(matches[0])}>{skill.name || t("Skill")}</button> : <span title={t("No unique source and version available")}>{skill.name || t("Skill")}</span>
}

export function KeyLabels({ item }: { item: UnifiedKey }) {
  useI18n()
  const team = item.sources.some(source => source.kind === 'team') || item.grants.some(grant => grant.team)
  return <div className="unified-key-labels"><span className={`chip${team ? ' chip-accent' : ''}`}>{team ? t("Team shared") : item.isOwner ? t("Personal") : t("Shared with me")}</span>{item.syncState !== 'synced' && <span className="chip">{t("Local only")}</span>}{item.tags?.map(tag => <span key={tag} className="chip chip-ok">{tag}</span>)}</div>
}
export function KeyProvider({ item }: { item: UnifiedKey }) {
  useI18n()
  const memberships = useStore(state => state.teams)
  const teams = [...new Map([...item.sources.flatMap(source => source.kind === 'team' ? [[source.teamId, { id: source.teamId, name: source.teamName }] as const] : []), ...item.grants.flatMap(grant => grant.team ? [[grant.team.id, grant.team] as const] : [])]).values()]
  return teams.length || !item.isOwner ? <div className="unified-key-provider">{teams.map(source => {
    const team = memberships.find(member => member.id === source.id)
    return <span className="key-team-source" key={source.id}>{team ? <TeamAvatar team={team} /> : <span className="team-shared-team-mark"><Icon name="users" size={11} /></span>}{source.name}</span>
  })}<span>{item.isOwner ? t("Me") : item.owner.displayName || t("Unnamed provider")}</span></div> : null
}
export function KeyTagsDialog({ context, item, onClose, onSaved }: { context: UnifiedKeyContext; item: UnifiedKey; onClose: () => void; onSaved?: () => void }) {
  useI18n()
  const [tags, setTags] = useState((item.tags ?? []).join(', '))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async (): Promise<void> => {
    const values = tags.split(/[,\uff0c]/u).map(tag => tag.trim()).filter(Boolean)
    if (values.length > 3 || values.some(tag => [...tag].length > 6) || new Set(values).size !== values.length) { setError(t("Use up to three unique tags, each no longer than six characters")); return }
    setBusy(true); setError(null)
    try { await setUnifiedKeyTags(context.space, context.accountUserId, item.keyId, values); onSaved?.(); onClose() }
    catch (e: unknown) { setError(keyError(e)) } finally { setBusy(false) }
  }
  return <KeyDialog title={t("Custom tags")} description={t("Visible only on this device for this account. Tags are not shared and do not affect matching.")} busy={busy} error={error} onClose={onClose} actions={<><button className="btn btn-ghost" disabled={busy} onClick={onClose}>{t("Cancel")}</button><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{t("Save tags")}</button></>}><label className="form-stack">{t("Tags (comma-separated, up to three)")}<input autoFocus value={tags} disabled={busy} onChange={e => setTags(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void save() }} /></label></KeyDialog>
}
export function UnifiedKeyTag({ item, context, refs, onUpdate, onShare, onDelete, domId, onRefresh }: { onRefresh?: () => void; item: UnifiedKey; context: UnifiedKeyContext; refs: KeySkillRef[]; onUpdate: () => void; onShare: () => void; onDelete: () => void; domId?: string }) {
  useI18n()
  const [usage, setUsage] = useState(false)
  const [tagging, setTagging] = useState(false)
  const strip = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  useEffect(() => {
    const node = strip.current
    if (!node) return
    const measure = (): void => setOverflow(node.scrollWidth > node.clientWidth)
    measure(); const observer = new ResizeObserver(measure); observer.observe(node)
    return () => observer.disconnect()
  }, [refs])
  const items: MenuItem[] = [{ id: 'tags', label: t("Custom tags"), icon: 'tag', onSelect: () => setTagging(true) }]
  if (item.isOwner) items.push({ id: 'update', label: t("Update value"), onSelect: onUpdate }, ...(!context.local && item.syncState === 'synced' ? [{ id: 'share', label: t("Share with…"), onSelect: onShare }] : []), { id: 'usage', label: t("Usage history"), onSelect: () => setUsage(!usage) }, { id: 'delete', label: t("Delete this value"), danger: true, onSelect: onDelete })
  return <article className="unified-key-tag" id={domId ?? `key-${item.keyId}`} tabIndex={-1} aria-label={`${item.envName}, ${item.note || t("No note")}`} onContextMenu={event => { event.preventDefault(); event.currentTarget.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.click() }}>
    <div className="unified-key-title"><Icon name="key-round" size={20} /><code>{item.envName}</code><MenuButton label={t("{envName} actions", { envName: item.envName })} title={t("Key actions")} items={items}><Icon name="more" size={16} /></MenuButton></div>
    <div className="unified-key-note">{item.note || t("No note")}</div><KeyLabels item={item} /><div className="unified-provider-slot"><KeyProvider item={item} /></div>
    <section className="unified-key-skills" aria-label={t("Used by")}><span className="unified-muted">{t("Used by")}</span><div ref={strip} className="unified-skill-strip" tabIndex={0} aria-label={t("Skills using this key")} onKeyDown={event => { if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); event.currentTarget.scrollBy({ left: (event.key === 'ArrowRight' ? 1 : -1) * event.currentTarget.clientWidth }) } }}>{refs.filter(ref => ref.selected).map(ref => <button type="button" key={ref.id} title={ref.name} onFocus={event => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })} onClick={() => openKeySkill(ref)}><SkillAvatarIcon avatarUrl={ref.avatarUrl} size={20} /><span>{ref.name}</span></button>)}{!refs.some(ref => ref.selected) && <span className="unified-muted">{t("Not used by any Skill yet")}</span>}</div>{overflow && <button type="button" className="ico-btn" title={t("Next Skills")} aria-label={t("Next Skills")} onClick={() => strip.current?.scrollBy({ left: strip.current.clientWidth })}>›</button>}</section>
    <MotionPresence>{tagging && <KeyTagsDialog context={context} item={item} onSaved={onRefresh} onClose={() => setTagging(false)} />}</MotionPresence>
    {usage && item.isOwner && (item.syncState === 'synced' && !context.local ? <KeyUsageSection context={context} item={item} refs={refs} /> : <div className="banner banner-info">{t("No server usage records for this key.")}</div>)}
  </article>
}

export function KeyDeleteDialog({ context, item, refs, unavailable = false, onClose, onDone }: { context: UnifiedKeyContext; item: UnifiedKey; refs: KeySkillRef[]; unavailable?: boolean; onClose: () => void; onDone: () => void }) {
  useI18n()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const remove = async (): Promise<void> => { if (busy || unavailable) return; setBusy(true); setError(null); try { await deleteUnifiedKey(context.space, context.accountUserId, item.keyId); notifyEnvReadinessChanged(); onDone() } catch (e: unknown) { setError(keyError(e)) } finally { setBusy(false) } }
  return <ConfirmModal eyebrow={t("Keys")} title={t("Delete {envName}?", { envName: item.envName })} description={t("Delete this key and all its shares. Existing selections will stop working; Skills will not switch to another key. Values already obtained cannot be recalled.")} confirmLabel={t("Delete key")} destructive busy={busy} confirmDisabled={unavailable} onCancel={onClose} onConfirm={() => void remove()}><InfoRows rows={[{ label: t("Note"), value: item.note || t("None") }, { label: t("Affected selections"), value: refs.filter(r => r.selected).map(r => r.name).join(', ') || t("No known selections") }, { label: t("Affected shares"), value: keySourceLabels(item).slice(1).join(', ') || t("Only me") }]} />{(unavailable || error) && <div className="banner banner-error" role="alert">{unavailable ? t("This key has been deleted") : error}</div>}</ConfirmModal>
}

export function SkillKeyConnection({ context, skill, dependency, row, loading, error, reload, compact = false, onBusyChange }: { compact?: boolean; onBusyChange?: (busy: boolean) => void; context: UnifiedKeyContext; skill: LocalSkill; dependency: EnvDep; row?: KeyResolution; loading: boolean; error: string | null; reload: () => void }) {
  useI18n()
  const [dialog, setDialog] = useState<'add' | 'choose' | 'update' | null>(null)
  const [editing, setEditing] = useState<UnifiedKey | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const info = useStore(s => s.serverInfo)
  const user = useStore(s => s.currentUser)
  const skillId = skill.marketplaceLocalId ?? skill.id
  const key = context.keys.find(k => k.keyId === resolutionKeyId(row))
  const canAdd = context.local || Boolean(user)
  if (!skill.localPath) return <li className="unified-connection"><strong>{skill.displayName}</strong><code>{dependency.key}</code><span className="chip chip-warn">{t("Not installed locally")}</span><div className="banner banner-info">{t("After installation, available keys will be checked without changes. Then select a key and permission. Install from the top of the details page.")}</div></li>
  const done = (): void => { setDialog(null); reload() }
  const allow = async (): Promise<void> => { const id = resolutionKeyId(row); if (!id || busy) return; setBusy(true); onBusyChange?.(true); setFailure(null); try { await applySkillKey(context.space, context.accountUserId, skillId, dependency.key, id, 'always'); reload() } catch (e: unknown) { setFailure(keyError(e)) } finally { setBusy(false); onBusyChange?.(false) } }
  return <li className={`unified-connection${compact ? ' guide' : ''}`} data-state={row?.state ?? 'syncing'}>
    <div className="unified-connection-node"><span className="eyebrow">{t("Skill")}</span><strong>{skill.displayName}</strong></div><span className="unified-connector" aria-hidden="true">→</span>
    <div className="unified-connection-node"><code>{dependency.key}</code>{dependency.description && <span className="unified-muted">{dependency.description}</span>}</div><span className="unified-connector" aria-hidden="true">→</span>
    <div className="unified-connection-node"><span className={`chip ${row?.state === 'configured' ? 'chip-ok' : row?.state === 'selection_invalid' ? 'chip-danger' : 'chip-warn'}`}>{loading && !row ? t("Checking…") : error ? t("Failed to load") : row ? RESOLUTION_LABELS[row.state] : t("Waiting to load")}</span>{key && <><strong>{key.note || key.envName}</strong><span>{key.isOwner ? t("Created by me") : key.owner.displayName}</span></>}{row?.state === 'selection_invalid' || row?.state === 'needs_online' ? <span>{row.reason}</span> : row && <span className="unified-muted">{row.nextAction}</span>}</div>
    <div className="unified-actions">{error || row?.state === 'needs_online' || row?.state === 'syncing' ? <><button type="button" className="btn btn-soft" disabled={loading} onClick={reload}>{t("Retry")}</button>{!user && !context.local && <button type="button" className="btn btn-primary" onClick={() => useStore.getState().promptForAuth({ reason: t("Sign in to confirm shared key permissions") })}>{t("Sign in")}</button>}</> : row?.state === 'needs_consent' || row?.state === 'configured' && !row.selectedKeyId ? <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void allow()}>{busy ? t("Processing…") : row?.selectedKeyId ? t("Allow use") : t("Use this key")}</button> : null}
      {row && row.state !== 'syncing' && (row.availableCandidates?.length || row.state === 'selection_invalid' || row.state === 'needs_choice') ? <button type="button" className={row.state === 'needs_choice' || row.state === 'selection_invalid' ? 'btn btn-primary' : 'btn btn-soft'} onClick={() => setDialog('choose')}>{row.state === 'selection_invalid' ? t("Choose again") : row.state === 'configured' ? t("Change key") : t("Select key")}</button> : null}
      <button type="button" className={row?.state === 'missing' ? 'btn btn-primary' : 'btn btn-soft'} disabled={!canAdd} onClick={() => setDialog('add')}>{t("Add key")}</button>{key?.isOwner && <button type="button" className="btn btn-ghost" onClick={() => { setEditing(key); setDialog('update') }}>{t("Update this value")}</button>}
    </div>{(error || failure) && <div className="banner banner-error" role="alert">{error || failure}</div>}{row?.reasonCode === 'SERVER_UPGRADE_REQUIRED' && <ServerUpgradeAction instanceId={info?.instance?.id ?? context.instanceId} />}
    <MotionPresence>{dialog === 'add' && <KeyValueDialog context={context} envName={dependency.key} skillId={skillId} onClose={() => setDialog(null)} onDone={done} onRefresh={reload} />}</MotionPresence>
    <MotionPresence>{dialog === 'choose' && row && <KeySelectionDialog context={context} skillId={skillId} row={row} onClose={() => setDialog(null)} onDone={done} />}</MotionPresence>
    <MotionPresence>{dialog === 'update' && editing?.isOwner && <KeyValueDialog context={context} current={context.keys.find(k => k.keyId === editing.keyId) ?? editing} unavailable={!context.keys.some(k => k.keyId === editing.keyId)} onClose={() => setDialog(null)} onDone={done} onRefresh={reload} />}</MotionPresence>
  </li>
}
