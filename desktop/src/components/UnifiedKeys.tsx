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
import { syncUnifiedKeys, createUnifiedKey, updateUnifiedKey, shareUnifiedKey, unshareUnifiedKey, deleteUnifiedKey, selectSkillKey, useSkillKey, unifiedKeyUsage, type UnifiedKey, type UnifiedKeyContext, type KeyResolution, type KeyCandidate, type KeyUsage } from '../lib/tauri.js'
import { keyError, keyErrorNeedsSync, keyNavigation, keySourceLabels, RESOLUTION_LABELS, resolutionKeyId, KEY_USAGE_SCOPE, type KeySkillRef } from '../lib/unified-keys.js'
import './UnifiedKeys.css'
import { MenuButton, type MenuItem } from './KeyCard.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import { setUnifiedKeyTags } from '../lib/tauri.js'

export function ServerUpgradeAction({ instanceId }: { instanceId?: string | null }) {
  const state = useStore()
  const admin = state.currentUser?.marketplaceRole === 'admin' && state.activeSpace?.spaceId.startsWith('selfhost-')
  return <div className="banner banner-warn"><Icon name="warn" size={16} /><span>{admin ? '服务器需升级，现有本机数据仍保留。' : SERVER_UPDATE_MEMBER_HINT}</span>{admin && instanceId && <button type="button" className="btn btn-soft" onClick={() => { if (state.openInstanceServerUpdate(instanceId) !== 'opened') toast('当前实例或权限已变化，请重新连接服务器。', 'error') }}>前往 Server 更新</button>}</div>
}

export function KeyDialog({ title, description, busy, error, onClose, children, actions }: { title: string; description: string; busy: boolean; error?: string | null; onClose: () => void; children: ReactNode; actions: ReactNode }) {
  return <FocusTrapDialog className="modal-layer above-sheet" label={title} onEscape={onClose} escapeDisabled={busy}>
    <div className="modal-card compact"><div className="modal-head"><div><span className="eyebrow">钥匙</span><h2>{title}</h2></div><button type="button" className="ico-btn" disabled={busy} onClick={onClose} title="关闭对话框" aria-label="关闭钥匙对话框"><Icon name="x" size={16} /></button></div>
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
        catch { message += ' 当前无法读取新修订，请联网后重试同步；输入仍保留。' }
      }
      setError(message); onRefresh()
    }
    finally { flight.current = false; setBusy(false) }
  }
  return <KeyDialog title={current ? `更新 ${current.envName} 的值` : '添加钥匙'} description={current ? '更新同一把钥匙。选用它的 Skill 在下一次运行时使用新值，不会改用另一把。' : teamId ? `由你创建并共享给「${teams.find(t => t.id === teamId)?.name ?? '此团队'}」。接收者可用于其有权运行且声明匹配的 Skill。` : '创建独立的一把钥匙，同名不会覆盖。不同变量名的钥匙独立保存和更新。'} busy={busy} error={unavailable ? '这把钥匙已被删除' : error} onClose={onClose} actions={<><button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>取消</button><button type="submit" form="unified-key-value" className="btn btn-primary" disabled={busy || unavailable || !created && (!name.trim() || !value)}>{busy ? '处理中…' : created ? '继续完成' : current ? '更新值' : skillId ? '添加并选给此 Skill' : teamId ? '添加并共享' : '添加钥匙'}</button></>}>
    <form id="unified-key-value" className="form-stack" onSubmit={event => { event.preventDefault(); void submit() }}>
      <label>变量名<input autoFocus required value={name} readOnly={Boolean(current || envName || created)} disabled={busy} onChange={e => setName(e.target.value)} spellCheck={false} /></label>
      <label>备注（选填）<input value={note} disabled={busy || Boolean(created)} onChange={e => setNote(e.target.value)} maxLength={500} /></label>
      {!created && <label>钥匙值<input type="password" required value={value} autoComplete="new-password" disabled={busy} onChange={e => setValue(e.target.value)} /></label>}
    </form>
    {current && <InfoRows rows={[{ label: '影响的 Skill', value: affected.length ? affected.map(s => s.name).join('、') : '当前没有已知选择' }, { label: '共享范围', value: current.grants.length ? keySourceLabels(current).slice(1).join('、') : '仅本人' }]} />}
    {created && <div className="banner banner-info">钥匙已创建；重试只继续共享或选择，不再新建。</div>}
    {current && current.revision !== revision && <div className="banner banner-warn">当前修订有变化；密码框内容仍保留。<button type="button" className="btn btn-soft" disabled={busy} onClick={() => setRevision(current.revision)}>已核对，使用新修订保存</button></div>}
  </KeyDialog>
}

export function KeySelectionDialog({ context, skillId, row, initialKeyId = '', onClose, onDone }: { context: UnifiedKeyContext; skillId: string; row: KeyResolution; initialKeyId?: string; onClose: () => void; onDone: () => void }) {
  const candidates: KeyCandidate[] = row.availableCandidates ?? (row.state === 'needs_choice' ? row.candidates : context.keys.filter(k => k.envName === row.envName).map(k => ({ keyId: k.keyId, envName: k.envName, revision: k.revision, source: k.isOwner ? 'owner' : 'shared', owner: k.isOwner, valueReady: k.valueReady })))
  const [id, setId] = useState(initialKeyId)
  const [permission, setPermission] = useState<'select' | 'once' | 'always'>('select')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (): Promise<void> => {
    if (!id || busy) return
    setBusy(true); setError(null)
    try { if (permission === 'select') await selectSkillKey(context.space, context.accountUserId, skillId, row.envName, id); else await useSkillKey(context.space, context.accountUserId, skillId, row.envName, id, permission); onDone() }
    catch (e: unknown) { setError(keyError(e)) } finally { setBusy(false) }
  }
  return <KeyDialog title={`为 ${row.envName} 选择钥匙`} description="只改变此 Skill 的选择。允许使用仅适用于所选钥匙与此 Skill，不更改值，也不允许其他 Skill。" busy={busy} error={error} onClose={onClose} actions={<><button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>取消</button><button type="submit" form="unified-key-choice" className="btn btn-primary" disabled={busy || !id}>{busy ? '处理中…' : permission === 'select' ? '选用这把钥匙' : '使用这把钥匙'}</button></>}>
    <form id="unified-key-choice" className="form-stack" onSubmit={e => { e.preventDefault(); void submit() }}>
      <label>具体钥匙<select autoFocus value={id} onChange={e => setId(e.target.value)} disabled={busy}><option value="">请选择，不自动挑选来源</option>{candidates.map(c => { const k = context.keys.find(k => k.keyId === c.keyId); return <option key={c.keyId} value={c.keyId}>{k?.note || c.envName} · {k?.isOwner ? '我创建的' : k?.owner.displayName || (c.source === 'legacy_team' ? '旧团队共享' : '共享钥匙')} · {c.keyId.slice(-8)}</option> })}</select></label>
      <label>使用范围<select value={permission} onChange={e => setPermission(e.target.value as 'select' | 'once' | 'always')} disabled={busy}><option value="always">选择并允许此 Skill 使用（本机记住）</option><option value="once">选择并仅允许这次（本机十分钟内）</option><option value="select">只选择，稍后再允许使用</option></select></label>
    </form>
  </KeyDialog>
}

export function KeyShareDialog({ context, item, unavailable = false, onClose, onDone }: { context: UnifiedKeyContext; item: UnifiedKey; unavailable?: boolean; onClose: () => void; onDone: () => void }) {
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
    try { if (grantId) await unshareUnifiedKey(context.space, context.accountUserId, item.keyId, grantId); else { const [kind, id] = target.split(':'); const selectedId = id === 'manual' ? directUserId.trim() : id; if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(selectedId)) throw new Error('请填写对方在当前实例中的完整用户 ID，不使用邮箱猜测账号。'); await shareUnifiedKey(context.space, context.accountUserId, item.keyId, kind === 'team' ? { teamId: selectedId } : { userId: selectedId }) }; notifyEnvReadinessChanged(); setStopping(null); onDone() }
    catch (e: unknown) { setError(keyError(e)) } finally { setBusy(false) }
  }
  return <><KeyDialog title={`共享 ${item.envName}`} description="接收者可用于其有权运行且声明匹配的 Skill，不能更新或再次共享原钥匙。取消共享不删除钥匙；仍有其他授权路径的人可以继续使用。" busy={busy} error={unavailable ? '这把钥匙已被删除' : error} onClose={onClose} actions={<><button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>关闭</button><button type="button" className="btn btn-primary" disabled={busy || unavailable || !target} onClick={() => void change()}>{busy ? '处理中…' : '共享给所选对象'}</button></>}>
    <div className="form-stack"><label>共享给<select autoFocus value={target} disabled={busy} onChange={e => setTarget(e.target.value)}><option value="">选择用户或团队</option><option value="user:manual">其他用户（精确用户 ID）</option><optgroup label="团队">{teams.map(t => <option key={t.id} value={`team:${t.id}`}>{t.name}</option>)}</optgroup><optgroup label="同团队用户">{people.map(p => <option key={p.id} value={`user:${p.id}`}>{p.displayName || '未命名用户'} · {p.id.slice(-8)}</option>)}</optgroup></select></label>{target === 'user:manual' && <label>当前实例用户 ID<input value={directUserId} disabled={busy} placeholder="由对方提供完整用户 ID" onChange={e => setDirectUserId(e.target.value)} spellCheck={false} /></label>}</div>
    <div className="unified-grants">{item.grants.length ? item.grants.slice(grantPage * 8, grantPage * 8 + 8).map(g => <div className="unified-record" key={g.id}><span>{g.team ? `团队 · ${g.team.name}` : g.user?.displayName}</span><button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setStopping(g)}>取消共享</button></div>) : <div className="banner banner-info">默认只有你可以使用。</div>}{item.grants.length > 8 && <div className="unified-actions"><button type="button" className="btn btn-soft" disabled={busy || grantPage === 0} onClick={() => setGrantPage(grantPage - 1)}>上一页</button><button type="button" className="btn btn-soft" disabled={busy || (grantPage + 1) * 8 >= item.grants.length} onClick={() => setGrantPage(grantPage + 1)}>下一页</button></div>}</div>
  </KeyDialog>{stopping && <ConfirmModal eyebrow="钥匙共享" title="取消这项共享？" description="取消后该路径不再提供访问；其他有效路径仍保留。不删除原钥匙，不替接收者选择另一把。" confirmLabel="取消共享" destructive busy={busy} onCancel={() => setStopping(null)} onConfirm={() => void change(stopping.id)} />}</>
}

export function KeyUsageSection({ context, item, refs }: { context: UnifiedKeyContext; item: UnifiedKey; refs: KeySkillRef[] }) {
  const [reload, setReload] = useState(0)
  const [days, setDays] = useState(30)
  const [data, setData] = useState<KeyUsage | null>(null)
  const [cursor, setCursor] = useState<string | undefined>()
  const [trail, setTrail] = useState<Array<string | undefined>>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  useEffect(() => { let active = true; setLoading(true); setError(null); setData(null); void unifiedKeyUsage(context.space, context.accountUserId, item.keyId, days, cursor).then(d => { if (active) setData(d) }).catch((e: unknown) => { if (active) setError(keyError(e)) }).finally(() => { if (active) setLoading(false) }); return () => { active = false } }, [context.space.spaceId, context.space.generation, context.accountUserId, item.keyId, days, cursor, reload])
  return <section className="unified-usage" aria-label="使用记录" aria-busy={loading}><h3>使用记录</h3><div className="banner banner-info">{KEY_USAGE_SCOPE}</div><label>最近天数（1–90）<input type="number" min={1} max={90} step={1} value={days} onChange={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1 && n <= 90) { setDays(n); setCursor(undefined); setTrail([]) } }} /></label>{error && <div className="banner banner-error" role="alert">{error}<button type="button" className="btn btn-soft" disabled={loading} onClick={() => setReload(v => v + 1)}>重试</button></div>}{loading ? <div role="status">正在读取使用记录…</div> : data?.usage.length ? data.usage.map((r, i) => <div className="unified-record" key={i}><span>{r.actor?.displayName ?? '不可查看的用户'}</span><span>{'hidden' in r.skill ? '不可查看的 Skill' : 'localSkill' in r.skill ? '本机 Skill' : <UsageSkillLink skill={r.skill} refs={refs} />}</span><span>{r.count} 次</span><time>{r.lastAt ? new Date(r.lastAt).toLocaleString() : '暂无时间'}</time></div>) : <div className="banner banner-info">这个范围内暂无服务端授权记录。</div>}<div className="unified-actions"><button type="button" className="btn btn-soft" disabled={loading || !trail.length} onClick={() => { setCursor(trail[trail.length - 1]); setTrail(trail.slice(0, -1)) }}>上一页</button><button type="button" className="btn btn-soft" disabled={loading || !data?.nextCursor} onClick={() => { setTrail([...trail, cursor]); setCursor(data?.nextCursor ?? undefined) }}>下一页</button></div></section>
}

function UsageSkillLink({ skill, refs }: { skill: { id: string; name: string; versionId: string | null }; refs: KeySkillRef[] }) {
  const matches = refs.filter(ref => (ref.serverId === skill.id || ref.libraryEntryId === skill.id) && (!skill.versionId || ref.versionId === skill.versionId))
  return matches.length === 1 ? <button type="button" className="link-button" onClick={() => openKeySkill(matches[0])}>{skill.name || 'Skill'}</button> : <span title="当前没有唯一可定位的来源与版本">{skill.name || 'Skill'}</span>
}

export function KeyLabels({ item }: { item: UnifiedKey }) {
  const team = item.sources.some(source => source.kind === 'team') || item.grants.some(grant => grant.team)
  return <div className="unified-key-labels"><span className={`chip${team ? ' chip-accent' : ''}`}>{team ? '团队共享' : item.isOwner ? '个人' : '共享给我'}</span>{item.syncState !== 'synced' && <span className="chip">仅本机</span>}{item.tags?.map(tag => <span key={tag} className="chip chip-ok">{tag}</span>)}</div>
}
export function KeyProvider({ item }: { item: UnifiedKey }) {
  const teams = [...new Set([...item.sources.flatMap(s => s.kind === 'team' ? [s.teamName] : []), ...item.grants.flatMap(g => g.team ? [g.team.name] : [])])]
  return teams.length || !item.isOwner ? <div className="unified-key-provider">{teams.length > 0 && <>{teams.join('、')} · </>}<span>{item.isOwner ? '我' : item.owner.displayName || '未命名提供者'}</span></div> : null
}
export function KeyTagsDialog({ context, item, onClose, onSaved }: { context: UnifiedKeyContext; item: UnifiedKey; onClose: () => void; onSaved?: () => void }) {
  const [tags, setTags] = useState((item.tags ?? []).join('，'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async (): Promise<void> => {
    const values = tags.split(/[,，]/u).map(tag => tag.trim()).filter(Boolean)
    if (values.length > 3 || values.some(tag => [...tag].length > 6) || new Set(values).size !== values.length) { setError('最多三个不重复的标签，每个不超过六个字'); return }
    setBusy(true); setError(null)
    try { await setUnifiedKeyTags(context.space, context.accountUserId, item.keyId, values); onSaved?.(); onClose() }
    catch (e: unknown) { setError(keyError(e)) } finally { setBusy(false) }
  }
  return <KeyDialog title="自定义标签" description="仅在本账号的这台电脑显示，不共享，也不影响匹配。" busy={busy} error={error} onClose={onClose} actions={<><button className="btn btn-ghost" disabled={busy} onClick={onClose}>取消</button><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>保存标签</button></>}><label className="form-stack">标签（用逗号分隔，最多三个）<input autoFocus value={tags} disabled={busy} onChange={e => setTags(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void save() }} /></label></KeyDialog>
}
export function UnifiedKeyTag({ item, context, refs, onUpdate, onShare, onDelete, domId, onRefresh }: { onRefresh?: () => void; item: UnifiedKey; context: UnifiedKeyContext; refs: KeySkillRef[]; onUpdate: () => void; onShare: () => void; onDelete: () => void; domId?: string }) {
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
  const items: MenuItem[] = [{ id: 'tags', label: '自定义标签', icon: 'tag', onSelect: () => setTagging(true) }]
  if (item.isOwner) items.push({ id: 'update', label: '更新值', onSelect: onUpdate }, ...(!context.local && item.syncState === 'synced' ? [{ id: 'share', label: '共享给…', onSelect: onShare }] : []), { id: 'usage', label: '使用记录', onSelect: () => setUsage(!usage) }, { id: 'delete', label: '删除这个值', danger: true, onSelect: onDelete })
  return <article className="unified-key-tag" id={domId ?? `key-${item.keyId}`} tabIndex={-1} aria-label={`${item.envName}，${item.note || '无备注'}`} onContextMenu={event => { event.preventDefault(); event.currentTarget.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.click() }}>
    <div className="unified-key-title"><Icon name="key-round" size={20} /><code>{item.envName}</code><MenuButton label={`${item.envName} 的操作`} title="钥匙操作" items={items}><Icon name="more" size={16} /></MenuButton></div>
    <div className="unified-key-note">{item.note || '无备注'}</div><KeyLabels item={item} /><div className="unified-provider-slot"><KeyProvider item={item} /></div>
    <section className="unified-key-skills" aria-label="用在"><span className="unified-muted">用在</span><div ref={strip} className="unified-skill-strip" tabIndex={0} aria-label="使用这把钥匙的 Skill" onKeyDown={event => { if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); event.currentTarget.scrollBy({ left: (event.key === 'ArrowRight' ? 1 : -1) * event.currentTarget.clientWidth }) } }}>{refs.filter(ref => ref.selected).map(ref => <button type="button" key={ref.id} title={ref.name} onFocus={event => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })} onClick={() => openKeySkill(ref)}><SkillAvatarIcon avatarUrl={ref.avatarUrl} size={20} /><span>{ref.name}</span></button>)}{!refs.some(ref => ref.selected) && <span className="unified-muted">暂未被 Skill 使用</span>}</div>{overflow && <button type="button" className="ico-btn" title="下一屏 Skill" aria-label="下一屏 Skill" onClick={() => strip.current?.scrollBy({ left: strip.current.clientWidth })}>›</button>}</section>
    {tagging && <KeyTagsDialog context={context} item={item} onSaved={onRefresh} onClose={() => setTagging(false)} />}
    {usage && item.isOwner && (item.syncState === 'synced' && !context.local ? <KeyUsageSection context={context} item={item} refs={refs} /> : <div className="banner banner-info">此钥匙暂无服务端使用记录。</div>)}
  </article>
}

export function KeyDeleteDialog({ context, item, refs, unavailable = false, onClose, onDone }: { context: UnifiedKeyContext; item: UnifiedKey; refs: KeySkillRef[]; unavailable?: boolean; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const remove = async (): Promise<void> => { if (busy || unavailable) return; setBusy(true); setError(null); try { await deleteUnifiedKey(context.space, context.accountUserId, item.keyId); notifyEnvReadinessChanged(); onDone() } catch (e: unknown) { setError(keyError(e)) } finally { setBusy(false) } }
  return <ConfirmModal eyebrow="钥匙" title={`删除 ${item.envName}？`} description="删除整把钥匙及其全部共享。原选择将失效，不会替任何 Skill 换用另一把；已经取得的值无法收回。" confirmLabel="删除钥匙" destructive busy={busy} confirmDisabled={unavailable} onCancel={onClose} onConfirm={() => void remove()}><InfoRows rows={[{ label: '备注', value: item.note || '无' }, { label: '已知选择影响', value: refs.filter(r => r.selected).map(r => r.name).join('、') || '暂无已知选择' }, { label: '共享影响', value: keySourceLabels(item).slice(1).join('、') || '仅本人' }]} />{(unavailable || error) && <div className="banner banner-error" role="alert">{unavailable ? '这把钥匙已被删除' : error}</div>}</ConfirmModal>
}

export function SkillKeyConnection({ context, skill, dependency, row, loading, error, reload, compact = false, onBusyChange }: { compact?: boolean; onBusyChange?: (busy: boolean) => void; context: UnifiedKeyContext; skill: LocalSkill; dependency: EnvDep; row?: KeyResolution; loading: boolean; error: string | null; reload: () => void }) {
  const [dialog, setDialog] = useState<'add' | 'choose' | 'update' | null>(null)
  const [editing, setEditing] = useState<UnifiedKey | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const info = useStore(s => s.serverInfo)
  const user = useStore(s => s.currentUser)
  const skillId = skill.marketplaceLocalId ?? skill.id
  const key = context.keys.find(k => k.keyId === resolutionKeyId(row))
  const canAdd = context.local || Boolean(user)
  if (!skill.localPath) return <li className="unified-connection"><strong>{skill.displayName}</strong><code>{dependency.key}</code><span className="chip chip-warn">尚未安装到本机</span><div className="banner banner-info">安装后会只读检查完整候选，再选择具体钥匙与使用范围；请使用详情顶部的安装入口。</div></li>
  const done = (): void => { setDialog(null); reload() }
  const allow = async (): Promise<void> => { const id = resolutionKeyId(row); if (!id || busy) return; setBusy(true); onBusyChange?.(true); setFailure(null); try { await useSkillKey(context.space, context.accountUserId, skillId, dependency.key, id, 'always'); reload() } catch (e: unknown) { setFailure(keyError(e)) } finally { setBusy(false); onBusyChange?.(false) } }
  return <li className={`unified-connection${compact ? ' guide' : ''}`} data-state={row?.state ?? 'syncing'}>
    <div className="unified-connection-node"><span className="eyebrow">Skill</span><strong>{skill.displayName}</strong></div><span className="unified-connector" aria-hidden="true">→</span>
    <div className="unified-connection-node"><code>{dependency.key}</code>{dependency.description && <span className="unified-muted">{dependency.description}</span>}</div><span className="unified-connector" aria-hidden="true">→</span>
    <div className="unified-connection-node"><span className={`chip ${row?.state === 'configured' ? 'chip-ok' : row?.state === 'selection_invalid' ? 'chip-danger' : 'chip-warn'}`}>{loading && !row ? '检查中…' : error ? '读取失败' : row ? RESOLUTION_LABELS[row.state] : '等待读取'}</span>{key && <><strong>{key.note || key.envName}</strong><span>{key.isOwner ? '我创建的' : key.owner.displayName}</span></>}{row?.state === 'selection_invalid' || row?.state === 'needs_online' ? <span>{row.reason}</span> : row && <span className="unified-muted">{row.nextAction}</span>}</div>
    <div className="unified-actions">{error || row?.state === 'needs_online' || row?.state === 'syncing' ? <><button type="button" className="btn btn-soft" disabled={loading} onClick={reload}>重试</button>{!user && !context.local && <button type="button" className="btn btn-primary" onClick={() => useStore.getState().promptForAuth({ reason: '请登录后确认共享钥匙权限' })}>登录</button>}</> : row?.state === 'needs_consent' || row?.state === 'configured' && !row.selectedKeyId ? <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void allow()}>{busy ? '处理中…' : row?.selectedKeyId ? '允许使用' : '使用这把钥匙'}</button> : null}
      {row && row.state !== 'syncing' && (row.availableCandidates?.length || row.state === 'selection_invalid' || row.state === 'needs_choice') ? <button type="button" className={row.state === 'needs_choice' || row.state === 'selection_invalid' ? 'btn btn-primary' : 'btn btn-soft'} onClick={() => setDialog('choose')}>{row.state === 'selection_invalid' ? '重新选择' : row.state === 'configured' ? '更换钥匙' : '选择钥匙'}</button> : null}
      <button type="button" className={row?.state === 'missing' ? 'btn btn-primary' : 'btn btn-soft'} disabled={!canAdd} onClick={() => setDialog('add')}>添加钥匙</button>{key?.isOwner && <button type="button" className="btn btn-ghost" onClick={() => { setEditing(key); setDialog('update') }}>更新这把的值</button>}
    </div>{(error || failure) && <div className="banner banner-error" role="alert">{error || failure}</div>}{row?.reasonCode === 'SERVER_UPGRADE_REQUIRED' && <ServerUpgradeAction instanceId={info?.instance?.id ?? context.instanceId} />}
    {dialog === 'add' && <KeyValueDialog context={context} envName={dependency.key} skillId={skillId} onClose={() => setDialog(null)} onDone={done} onRefresh={reload} />}
    {dialog === 'choose' && row && <KeySelectionDialog context={context} skillId={skillId} row={row} onClose={() => setDialog(null)} onDone={done} />}
    {dialog === 'update' && editing?.isOwner && <KeyValueDialog context={context} current={context.keys.find(k => k.keyId === editing.keyId) ?? editing} unavailable={!context.keys.some(k => k.keyId === editing.keyId)} onClose={() => setDialog(null)} onDone={done} onRefresh={reload} />}
  </li>
}
