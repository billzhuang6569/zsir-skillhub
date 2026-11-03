import { useEffect, useState, type ReactNode } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { PageHeading } from '../components/PageHeading.js'
import { SegmentedControl } from '../components/SegmentedControl.js'
import { EmptyState, LoadError, SkeletonBlock } from '../components/StateViews.js'
import { KeyDeleteDialog, KeyDialog, KeyShareDialog, KeyValueDialog, ServerUpgradeAction, UnifiedKeyTag, openKeySkill } from '../components/UnifiedKeys.js'
import { BlankDragSpacer } from '../components/WindowDragRegion.js'
import { KeysGraph } from '../components/KeysGraph.js'
import { VaultKeyReplaceForm } from '../components/SkillKeys.js'
import InfoRows from '../components/InfoRows.js'
import { Icon } from '../components/Icon.js'
import { apiGetTeamSkills } from '../lib/api.js'
import { mergeApiSkill } from '../lib/skills.js'
import { getSkillEnvSourcePolicy, readSkillEnvDeclaration, listTeamKeys, syncUnifiedKeys, type TeamKey, type KeyResolution, type UnifiedKey, type UnifiedKeyContext, type VaultKey } from '../lib/tauri.js'
import { canReadKeyRelations, declaredGraphVariables, emptyKeyRelationError, graphSkillId, type KeyGraphTarget } from '../lib/key-graph.js'
import { useUnifiedKeys } from '../lib/use-unified-keys.js'
import { matchesKeyFilter, affectedKeySkills, keyError, keyErrorCode, keyRelationsRevision, keysForTeam, keySkillRefs, uniqueKeys } from '../lib/unified-keys.js'
import { envReadinessSignature } from '../lib/env-readiness.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { LOADING_COPY, RETRY_LABEL } from '../lib/state-copy.js'
import '../components/UnifiedKeys.css'

type KeysPageProps = { keys: readonly VaultKey[]; autoAllow: boolean; reload: () => Promise<void>; notice?: ReactNode; busy?: boolean; loading?: boolean }

export default function KeysPage(props: KeysPageProps) {
  const vault = useUnifiedKeys()
  if (vault.context?.enabled) return <UnifiedKeysPage key={`${vault.context.space.spaceId}:${vault.context.accountUserId}`} context={vault.context} refresh={vault.reload} contextError={vault.error} />
  return <><PageHeading title="钥匙" /><div className="page-body">{vault.error && <LoadError message={vault.error} onRetry={vault.reload} />}{vault.context ? <LegacyKeys {...props} reason={vault.context.migrationError} /> : !vault.error && <SkeletonBlock layout="cards" count={3} label={LOADING_COPY.keys} />}</div></>

}

function LegacyKeys({ keys, notice, reload, reason }: KeysPageProps & { reason: string | null }) {
  const [updating, setUpdating] = useState<VaultKey | null>(null)
  const [updatingBusy, setUpdatingBusy] = useState(false)
  return <><div className="banner banner-info">旧数据尚未完成迁移。保留现有值与使用关系；完成迁移前不再创建别名、默认值或变体。</div><div className="unified-key-page">{notice}{reason && <div className="banner banner-warn">{keyError(reason)} 请处理后重试；现有运行仍使用旧读取路径。</div>}<button type="button" className="btn btn-soft" onClick={() => void reload()}>重新读取</button>{!keys.length && <EmptyState copy={{ title: '暂无旧钥匙', hint: '运行或同步时会安全重试迁移；现有恢复资料会保留。' }} />}{keys.map(key => <article className="unified-key-tag" key={key.keyId ?? `${key.key}:${key.variant ?? ''}`}><code>{key.key}</code><span>{key.label || '原本机钥匙'}</span><button type="button" className="btn btn-soft" onClick={() => setUpdating(key)}>更新现有值</button></article>)}</div>{updating && <KeyDialog title="更新现有钥匙值" description="只更新这把现有钥匙，不新增旧模型资产。" busy={updatingBusy} onClose={() => setUpdating(null)} actions={null}><VaultKeyReplaceForm id="legacy-key-update" onBusyChange={setUpdatingBusy} keyName={updating.key} variant={updating.variant ?? null} label={updating.label ?? null} onCancel={() => setUpdating(null)} onDone={() => { setUpdating(null); void reload() }} /></KeyDialog>}</>
}

export async function loadKeyGraphTarget(skill: LocalSkill, account: string): Promise<KeyGraphTarget | null> {
  if (!canReadKeyRelations(skill, account)) return null
  let envNames = declaredGraphVariables(skill)
  // Skills without declarations still show, so a value can be wired to them; system Skills stay out.
  const undeclared = skill.isSystem ? null : { skill, envNames: [], rows: [] }
  try {
    const snapshot = await readSkillEnvDeclaration(graphSkillId(skill))
    if (snapshot.state === 'invalid') return null
    if (snapshot.state !== 'declared' || !snapshot.entries.length) return undeclared
    envNames = snapshot.entries.map(entry => entry.key)
    skill = { ...skill, envDeps: snapshot.entries.map(entry => ({ ...entry, configured: false, sharePolicy: 'none' as const, origin: 'declared' as const })) }
    const policies = await getSkillEnvSourcePolicy(graphSkillId(skill), account)
    return { skill, envNames, rows: policies.flatMap(policy => policy.resolution ? [policy.resolution] : []) }
  } catch (error: unknown) {
    if (emptyKeyRelationError(error)) return keyErrorCode(error) === 'ENV_UNDECLARED' ? undeclared : null
    return { skill, envNames, rows: [], error: keyError(error) }
  }
}

export function UnifiedKeysPage({ context, refresh, contextError }: { context: UnifiedKeyContext; refresh: () => void; contextError: string | null }) {
  const state = useStore()
  const [view, setView] = useState<'all' | 'team'>(() => state.keysPageIntent?.tab === 'team' ? 'team' : 'all')
  const [search, setSearch] = useState('')
  const [source, setSource] = useState('all')
  const [selectedTeam, setSelectedTeam] = useState('all')
  const [dialog, setDialog] = useState<{ kind: 'team-add' | 'update' | 'share' | 'delete'; keyId?: string; teamId?: string; item?: UnifiedKey } | null>(null)
  const [newVariables, setNewVariables] = useState<string[]>([])
  const addVariable = (): void => { setView('all'); setSearch(''); setSource('all'); setNewVariables(current => [...current, crypto.randomUUID()]) }
  const [error, setError] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [resolutions, setResolutions] = useState<Record<string, KeyResolution[]>>({})
  const [relationsLoading, setRelationsLoading] = useState(true)
  const [relationFailure, setRelationFailure] = useState(false)
  const [targets, setTargets] = useState<KeyGraphTarget[]>([])
  const [teamSkillsError, setTeamSkillsError] = useState<string | null>(null)
  const [unavailableKey, setUnavailableKey] = useState<string | null>(null)
  const [focusKeyId, setFocusKeyId] = useState<string | null>(null)
  const [deletedKey, setDeletedKey] = useState<string | null>(null)
  const [teamSkills, setTeamSkills] = useState<Record<string, LocalSkill[]>>({})
  const [legacyTeams, setLegacyTeams] = useState<Record<string, TeamKey[]>>({})
  const [legacyError, setLegacyError] = useState<string | null>(null)
  const [relationRetry, setRelationRetry] = useState(0)
  const [teamRetry, setTeamRetry] = useState(0)
  const instance = state.serverInfo?.instance?.id ?? context.instanceId ?? ''
  const capable = Boolean(state.serverInfo?.capabilities?.includes('keys.unified.v1'))
  const canAdd = context.local || Boolean(state.currentUser)
  const all = uniqueKeys(context.keys)
  const current = all.find(k => k.keyId === dialog?.keyId) ?? dialog?.item
  const unavailable = Boolean(dialog?.keyId && !all.some(k => k.keyId === dialog.keyId))
  const relationRevision = keyRelationsRevision(context)
  const localSkills = [...new Map([...state.skills, ...Object.values(state.teamSkills).flat()].filter(skill => canReadKeyRelations(skill, context.accountUserId)).map(skill => [graphSkillId(skill), skill])).values()]
  const skillInventory = JSON.stringify(localSkills.map(s => [graphSkillId(s), s.sourceVersionId, s.teamVersionId, s.workingCopyHash, envReadinessSignature(s)]).sort())
  const teamInventory = JSON.stringify(state.teams.map(t => t.id).sort())
  const refSkills = [...new Map([...state.skills, ...targets.map(target => target.skill)].map(skill => [graphSkillId(skill), skill])).values()]
  const currentRefs = current ? keySkillRefs(current, refSkills, state.teams, teamSkills, resolutions) : []
  const reloadRelations = (): void => { refresh(); setRelationRetry(value => value + 1) }
  const matches = (key: UnifiedKey): boolean => matchesKeyFilter(key, search, view === 'team' ? 'all' : source)
  const sync = async (): Promise<void> => { if (syncing) return; setSyncing(true); setError(null); try { await syncUnifiedKeys(context.space, context.accountUserId); reloadRelations() } catch (e: unknown) { setError(keyError(e)); reloadRelations() } finally { setSyncing(false) } }
  useEffect(() => {
    let active = true
    setRelationsLoading(true)
    setRelationFailure(false)
    setTargets(previous => previous.map(target => ({ ...target, loading: true })))
    void Promise.allSettled(localSkills.map(skill => loadKeyGraphTarget(skill, context.accountUserId))).then(results => {
      if (!active) return
      const next = results.flatMap((result, index): KeyGraphTarget[] => result.status === 'fulfilled' ? result.value ? [result.value] : [] : [{ skill: localSkills[index], envNames: declaredGraphVariables(localSkills[index]), rows: [], error: keyError(result.reason) }])
      setTargets(next); setResolutions(Object.fromEntries(next.map(target => [graphSkillId(target.skill), target.rows])))
      if (next.some(target => target.rows.some(row => row.state === 'selection_invalid' && ['KEY_ACCESS_LOST', 'KEY_REVOKED', 'KEY_DELETED'].includes(row.causeCode ?? '') && context.keys.some(key => key.keyId === row.previousKeyId)))) refresh()
    }).catch((e: unknown) => { if (active) { setRelationFailure(true); setTargets(previous => previous.map(target => ({ ...target, loading: false, error: keyError(e) }))) } }).finally(() => { if (active) setRelationsLoading(false) })
    return () => { active = false }
  }, [relationRevision, skillInventory, relationRetry, context.accountUserId])
  useEffect(() => { if (deletedKey && !all.some(k => k.keyId === deletedKey)) { document.getElementById('unified-add-key')?.focus(); setDeletedKey(null) } }, [all, deletedKey])
  useEffect(() => {
    if (context.local || !state.currentUser) return
    let active = true
    void Promise.allSettled(state.teams.map(async (team): Promise<[string, LocalSkill[]]> => { const skills = await apiGetTeamSkills(team.id, context.space); return [team.id, skills.map(remote => mergeApiSkill(remote, undefined, team.id, context.accountUserId))] })).then(results => { if (active) { setTeamSkills(Object.fromEntries(results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []))); setTeamSkillsError(results.some(r => r.status === 'rejected') ? '部分团队 Skill 暂不可读取，可用于标签可能不完整。请重试。' : null) } })
    void Promise.allSettled(state.teams.map(async (team): Promise<[string, TeamKey[]]> => [team.id, (await listTeamKeys(team.id, context.accountUserId)).credentials])).then(results => { if (active) { setLegacyTeams(Object.fromEntries(results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []))); setLegacyError(results.some(r => r.status === 'rejected') ? '部分旧团队凭据暂不可读取，不能据此判断已经没有旧数据。' : null) } })
    return () => { active = false }
  }, [context.space.spaceId, context.space.generation, context.local, context.accountUserId, teamInventory, Boolean(state.currentUser), teamRetry])
  useEffect(() => {
    const intent = state.keysPageIntent
    if (!intent) return
    setView(intent.tab === 'team' ? 'team' : 'all')
    if (intent.key && all.some(k => k.keyId === intent.key)) { setView('all'); setSearch(''); setSource('all'); setFocusKeyId(intent.key); setUnavailableKey(null) }
    else if (intent.key) setUnavailableKey(intent.key)
    state.setKeysPageIntent(null)
  }, [state.keysPageIntent, state.setKeysPageIntent])
  useEffect(() => {
    if (!focusKeyId || view !== 'all' || search || source !== 'all') return
    const element = document.getElementById(`key-${focusKeyId}`)
    if (element) { element.focus(); element.scrollIntoView?.({ block: 'nearest' }); setFocusKeyId(null) }
    else if (!all.some(k => k.keyId === focusKeyId)) { setUnavailableKey(focusKeyId); setFocusKeyId(null) }
  }, [focusKeyId, view, search, source, all])
  const tag = (key: UnifiedKey, teamId?: string): ReactNode => <UnifiedKeyTag onRefresh={refresh} key={key.keyId} domId={teamId ? `key-${teamId}-${key.keyId}` : undefined} item={key} context={context} refs={keySkillRefs(key, state.skills, state.teams, teamSkills, resolutions)} onUpdate={() => setDialog({ kind: 'update', keyId: key.keyId, item: key })} onShare={() => setDialog({ kind: 'share', keyId: key.keyId, item: key })} onDelete={() => setDialog({ kind: 'delete', keyId: key.keyId, item: key })} />
  return <><PageHeading title="钥匙" subtitle="所有变量、值和 Skill 的连线关系；把值拖到 Skill 上即可改用" actions={<><BlankDragSpacer />
    <SegmentedControl aria-label="钥匙视图" value={view} onChange={setView} options={[{ value: 'all', label: '全部钥匙', icon: 'key-round', count: all.length }, { value: 'team', label: '按团队', icon: 'team', count: state.teams.length }]} />
    <button type="button" className={`ico-btn header-refresh${syncing ? ' refreshing' : ''}`} title="刷新钥匙" aria-label="刷新钥匙" aria-busy={syncing} disabled={syncing} onClick={() => { if (context.local) reloadRelations(); else void sync() }}><Icon name="refresh" size={15} /></button>
    <button type="button" id="unified-add-key" className="btn btn-primary" disabled={!canAdd} onClick={addVariable}><Icon name="plus" size={14} />添加钥匙</button>
  </>}>
    <div className="toolbar skills-filter-row"><label className="search-bar"><Icon name="search" size={14} /><input aria-label={view === 'all' ? '搜索 Skill' : '搜索钥匙'} placeholder={view === 'all' ? '搜索 Skill' : '搜索变量名、备注或标签'} value={search} onChange={event => setSearch(event.target.value)} /></label>
      <div className="category-scroll" aria-label={view === 'all' ? '钥匙来源' : '团队筛选'}>{(view === 'all' ? [{ id: 'all', name: '全部' }, { id: 'owner', name: '我创建的' }, { id: 'shared', name: '共享给我' }, { id: 'team', name: '团队共享' }, { id: 'local', name: '仅本机' }] : [{ id: 'all', name: '全部团队' }, ...state.teams]).map(filter => <button type="button" className={`filter-btn${(view === 'all' ? source : selectedTeam) === filter.id ? ' active' : ''}`} key={filter.id} aria-pressed={(view === 'all' ? source : selectedTeam) === filter.id} onClick={() => view === 'all' ? setSource(filter.id) : setSelectedTeam(filter.id)}>{filter.name}</button>)}</div>
    </div>
  </PageHeading><div className="page-body unified-key-page">
    {view === 'team' && (relationFailure || targets.some(target => target.error)) && <div className="banner banner-info" role="status">部分 Skill 的钥匙关系暂不可读取，使用关系可能不完整。<button type="button" className="link-button" disabled={relationsLoading} onClick={() => setRelationRetry(value => value + 1)}>{RETRY_LABEL}</button></div>}
    {contextError && <LoadError message={contextError} onRetry={refresh} />}
    {context.migrationError && <div className="banner banner-warn">{keyError(context.migrationError)}。现有恢复资料仍保留；请重试同步，或检查钥匙备份。</div>}
    {!context.local && state.serverInfo && !capable && <ServerUpgradeAction instanceId={instance} />}{!context.local && !state.serverInfo && <div className="banner banner-info">当前尚未确认服务器能力，已有本机钥匙仍保留。请登录或联网后重试同步。</div>}{error && <LoadError message={error} onRetry={() => void sync()} retrying={syncing} />}{view === 'team' && teamSkillsError && <LoadError message={teamSkillsError} onRetry={() => setTeamRetry(v => v + 1)} />}
    {unavailableKey && <section className="banner banner-warn" aria-label="原钥匙需要处理"><div>原钥匙当前不可访问；不会自动更换为同名钥匙。{relationsLoading ? '正在查找受影响的选择…' : '请打开相关 Skill，在原变量位置重新选择。'}</div><div className="unified-actions">{!relationsLoading && affectedKeySkills(unavailableKey, [...state.skills, ...Object.values(state.teamSkills).flat()], resolutions).map(ref => <button type="button" className="btn btn-soft" key={ref.id} onClick={() => openKeySkill(ref)}>{ref.name} · 钥匙</button>)}{!relationsLoading && !affectedKeySkills(unavailableKey, [...state.skills, ...Object.values(state.teamSkills).flat()], resolutions).length && <span>当前没有可定位的本机选择；请在我的 Skills 或团队共享中打开 Skill 的钥匙页。</span>}</div></section>}
    {view === 'all' ? <KeysGraph context={context} targets={targets} search={search} source={source} disabled={!canAdd || syncing} onRefresh={reloadRelations} onRetry={() => setRelationRetry(value => value + 1)} onAdd={addVariable} newVariables={newVariables} onRemoveNew={id => setNewVariables(current => current.filter(item => item !== id))} onAction={(kind, item) => setDialog({ kind, keyId: item.keyId, item })} /> : state.teams.filter(t => selectedTeam === 'all' || t.id === selectedTeam).map(team => <section key={team.id} className="unified-team-group"><div className="unified-actions"><h2>{team.name}</h2><span className="chip">{keysForTeam(all, team.id).length} 把钥匙</span><button type="button" className="btn btn-soft" disabled={!canAdd || !capable} onClick={() => setDialog({ kind: 'team-add', teamId: team.id })}>添加并共享给此团队</button></div><div className="unified-key-grid">{keysForTeam(all, team.id).filter(matches).map(key => tag(key, team.id))}{!keysForTeam(all, team.id).filter(matches).length && <EmptyState compact copy={{ title: '这个团队暂无共享钥匙', hint: canAdd ? '从这里添加的钥匙由你拥有，并共享给此团队。' : '当前不能添加账号钥匙，请登录或联系管理员升级服务器。' }} />}</div></section>)}
    {view === 'team' && !state.teams.length && <EmptyState copy={{ title: '尚未加入团队', hint: '本人钥匙仍可在「全部钥匙」中管理。' }} />}
    {legacyError && <LoadError message={legacyError} onRetry={() => setTeamRetry(v => v + 1)} />}
    {state.teams.filter(team => (view === 'all' || selectedTeam === 'all' || selectedTeam === team.id) && legacyTeams[team.id]?.length).map(team => <section className="unified-team-group" key={`legacy-${team.id}`}><h2>{team.name} · 尚未切换的旧团队凭据</h2><div className="banner banner-info">以下仅供查看，仍按原团队范围核权；不创建旧模型资产。更新或共享需要服务器支持安全接口，请联系原提供者处理或升级。</div><div className="unified-key-grid">{legacyTeams[team.id].filter(k => `${k.key} ${k.holder.displayName}`.toLocaleLowerCase().includes(search.toLocaleLowerCase())).map(k => <article className="unified-key-tag" key={`${team.id}:${k.key}`}><code>{k.key}</code><span className="chip chip-warn">旧团队凭据 · 只读</span><InfoRows rows={[{ label: '原提供者', value: k.holder.displayName || '未命名提供者' }, { label: '变量名', value: [k.key, ...k.aliases].join('、') }]} /><button type="button" className="btn btn-soft" onClick={() => state.openTeamSheet(team.id)}>查看原团队</button></article>)}</div></section>)}
  </div>
    {dialog?.kind === 'team-add' && <KeyValueDialog context={context} teamId={dialog.teamId} onClose={() => setDialog(null)} onDone={() => { setDialog(null); refresh() }} onRefresh={refresh} />}
    {current && dialog?.kind === 'update' && <KeyValueDialog context={context} unavailable={unavailable} current={current} affected={currentRefs.filter(r => r.selected)} onClose={() => setDialog(null)} onDone={() => { setDialog(null); refresh() }} onRefresh={refresh} />}
    {current && dialog?.kind === 'share' && <KeyShareDialog context={context} unavailable={unavailable} item={current} onClose={() => setDialog(null)} onDone={refresh} />}
    {current && dialog?.kind === 'delete' && <KeyDeleteDialog context={context} unavailable={unavailable} item={current} refs={currentRefs} onClose={() => setDialog(null)} onDone={() => { setDeletedKey(current.keyId); setDialog(null); refresh() }} />}
  </>
}
