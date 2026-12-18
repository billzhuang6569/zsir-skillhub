import MotionPresence from '../components/MotionPresence.js'
import { readTeamSkills, readEnvDeclaration as readSkillEnvDeclaration, readEnvPolicy as getSkillEnvSourcePolicy } from '../lib/shared-reads.js'
import { t, useI18n } from '../lib/i18n.js'
import { useShallow } from 'zustand/react/shallow'
import { useEffect, useState, type ReactNode } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { PageHeading } from '../components/PageHeading.js'
import { SegmentedControl } from '../components/SegmentedControl.js'
import { EmptyState, LoadError, SkeletonBlock } from '../components/StateViews.js'
import { KeyDeleteDialog, KeyDialog, KeyShareDialog, KeyValueDialog, ServerUpgradeAction, openKeySkill } from '../components/UnifiedKeys.js'
import { BlankDragSpacer } from '../components/WindowDragRegion.js'
import { KeysVault } from '../components/KeysVault.js'
import { VaultKeyReplaceForm } from '../components/SkillKeys.js'
import { Icon } from '../components/Icon.js'
import { mergeApiSkill } from '../lib/skills.js'
import { syncUnifiedKeys, type KeyResolution, type UnifiedKey, type UnifiedKeyContext, type VaultKey } from '../lib/tauri.js'
import { canReadKeyRelations, declaredGraphVariables, emptyKeyRelationError, graphSkillId, type KeyGraphTarget } from '../lib/key-graph.js'
import { useUnifiedKeys } from '../lib/use-unified-keys.js'
import { matchesKeyFilter, affectedKeySkills, keyError, keyErrorCode, keyRelationsRevision, keySkillRefs, uniqueKeys } from '../lib/unified-keys.js'
import { envReadinessSignature } from '../lib/env-readiness.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { LOADING_COPY, RETRY_LABEL } from '../lib/state-copy.js'
import '../components/UnifiedKeys.css'

type KeysPageProps = { keys: readonly VaultKey[]; autoAllow: boolean; reload: () => Promise<void>; notice?: ReactNode; busy?: boolean; loading?: boolean }

export default function KeysPage(props: KeysPageProps) {
  useI18n()
  const vault = useUnifiedKeys()
  if (vault.context?.enabled) return <UnifiedKeysPage key={`${vault.context.space.spaceId}:${vault.context.accountUserId}`} context={vault.context} refresh={vault.reload} contextError={vault.error} syncError={vault.syncError} cloudSyncing={vault.syncing} />
  return <><PageHeading title={t("Keys")} /><div className="page-body">{vault.error && <LoadError message={vault.error} onRetry={vault.reload} />}{vault.context ? <LegacyKeys {...props} reason={vault.context.migrationError} /> : !vault.error && <SkeletonBlock layout="cards" count={3} label={LOADING_COPY.keys} />}</div></>

}

function LegacyKeys({ keys, notice, reload, reason }: KeysPageProps & { reason: string | null }) {
  useI18n()
  const [updating, setUpdating] = useState<VaultKey | null>(null)
  const [updatingBusy, setUpdatingBusy] = useState(false)
  return <><div className="banner banner-info">{t("Legacy keys have not finished migrating. Existing values and links are preserved.")}</div><div className="unified-key-page">{notice}{reason && <div className="banner banner-warn">{keyError(reason)} {t("Please resolve and retry.")}</div>}<button type="button" className="btn btn-soft" onClick={() => void reload()}>{t("Reload")}</button>{!keys.length && <EmptyState copy={{ title: t("No legacy keys"), hint: t("Migration will safely retry on run or sync.") }} />}{keys.map(key => <article className="unified-key-tag" key={key.keyId ?? `${key.key}:${key.variant ?? ''}`}><code>{key.key}</code><span>{key.label || t("Local key")}</span><button type="button" className="btn btn-soft" onClick={() => setUpdating(key)}>{t("Update Value")}</button></article>)}</div><MotionPresence>{updating && <KeyDialog title={t("Update Key Value")} description={t("Updates this existing key value only.")} busy={updatingBusy} onClose={() => setUpdating(null)} actions={null}><VaultKeyReplaceForm id="legacy-key-update" onBusyChange={setUpdatingBusy} keyName={updating.key} variant={updating.variant ?? null} label={updating.label ?? null} onCancel={() => setUpdating(null)} onDone={() => { setUpdating(null); void reload() }} /></KeyDialog>}</MotionPresence></>
}

export async function loadKeyGraphTarget(skill: LocalSkill, account: string): Promise<KeyGraphTarget | null> {
  if (!canReadKeyRelations(skill, account)) return null
  let envNames = declaredGraphVariables(skill)
  // Skills without declarations still show, so a value can be wired to them; system Skills stay out.
  const undeclared = skill.isSystem ? null : { skill, envNames: [], rows: [] }
  try {
    const snapshot = await readSkillEnvDeclaration(graphSkillId(skill), skill.workingCopyHash)
    if (snapshot.state === 'invalid') return null
    if (snapshot.state !== 'declared' || !snapshot.entries.length) return undeclared
    envNames = snapshot.entries.map(entry => entry.key)
    skill = { ...skill, envDeps: snapshot.entries.map(entry => ({ ...entry, configured: false, sharePolicy: 'none' as const, origin: 'declared' as const })) }
    const policies = await getSkillEnvSourcePolicy(graphSkillId(skill), account, true, skill.workingCopyHash)
    return { skill, envNames, rows: policies.flatMap(policy => policy.resolution ? [policy.resolution] : []) }
  } catch (error: unknown) {
    if (emptyKeyRelationError(error)) return keyErrorCode(error) === 'ENV_UNDECLARED' ? undeclared : null
    return { skill, envNames, rows: [], error: keyError(error) }
  }
}

export function UnifiedKeysPage({ context, refresh, contextError, syncError, cloudSyncing }: { context: UnifiedKeyContext; refresh: () => void; contextError: string | null; syncError?: string | null; cloudSyncing?: boolean }) {
  useI18n()
  const state = useStore(useShallow(s => ({ keysPageIntent: s.keysPageIntent, setKeysPageIntent: s.setKeysPageIntent, serverInfo: s.serverInfo, currentUser: s.currentUser, skills: s.skills, teamSkills: s.teamSkills, teams: s.teams })))
  const [search, setSearch] = useState('')
  const [source, setSource] = useState('all')
  const [selectedTeam, setSelectedTeam] = useState('all')
  const [dialog, setDialog] = useState<{ kind: 'update' | 'share' | 'delete'; keyId?: string; teamId?: string; item?: UnifiedKey } | null>(null)
  const [newVariables, setNewVariables] = useState<string[]>([])
  const addVariable = (): void => { setSearch(''); setSource('all'); setNewVariables(current => [...current, crypto.randomUUID()]) }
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
  const teamInventory = JSON.stringify(state.teams.map(t => [t.id, t.role, t.memberCount]).sort())
  const refSkills = [...new Map([...state.skills, ...targets.map(target => target.skill)].map(skill => [graphSkillId(skill), skill])).values()]
  const currentRefs = current ? keySkillRefs(current, refSkills, state.teams, teamSkills, resolutions) : []
  const reloadRelations = (): void => { refresh(); setRelationRetry(value => value + 1) }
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
  }, [relationRevision, skillInventory, relationRetry, context.accountUserId, teamInventory])
  useEffect(() => { if (deletedKey && !all.some(k => k.keyId === deletedKey)) { document.getElementById('unified-add-key')?.focus(); setDeletedKey(null) } }, [all, deletedKey])
  useEffect(() => {
    if (context.local || !state.currentUser) return
    let active = true
    void Promise.allSettled(state.teams.map(async (team): Promise<[string, LocalSkill[]]> => { const skills = await readTeamSkills(team.id, context.space); return [team.id, skills.map(remote => mergeApiSkill(remote, undefined, team.id, context.accountUserId))] })).then(results => { if (active) { setTeamSkills(Object.fromEntries(results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []))); setTeamSkillsError(results.some(r => r.status === 'rejected') ? t("Some team Skills could not be loaded, so available labels may be incomplete. Please retry.") : null) } })
    return () => { active = false }
  }, [context.space.spaceId, context.space.generation, context.local, context.accountUserId, teamInventory, Boolean(state.currentUser), teamRetry])
  useEffect(() => {
    const intent = state.keysPageIntent
    if (!intent) return
    setSelectedTeam(intent.teamId ?? 'all')
    setSource(intent.tab === 'team' && !intent.teamId ? 'team' : 'all')
    setSearch('')
    if (intent.key && all.some(k => k.keyId === intent.key)) { setSearch(''); setSource('all'); setFocusKeyId(intent.key); setUnavailableKey(null) }
    else if (intent.key) setUnavailableKey(intent.key)
    state.setKeysPageIntent(null)
  }, [state.keysPageIntent, state.setKeysPageIntent])
  useEffect(() => {
    if (!focusKeyId || search || source !== 'all') return
    const element = document.getElementById(`key-${focusKeyId}`)
    if (element) { element.focus(); element.scrollIntoView?.({ block: 'nearest' }); setFocusKeyId(null) }
    else if (!all.some(k => k.keyId === focusKeyId)) { setUnavailableKey(focusKeyId); setFocusKeyId(null) }
  }, [focusKeyId, search, source, all])
  const mineCount = all.filter((k) => k.isOwner).length
  const teamCount = all.filter(k => matchesKeyFilter(k, '', 'team')).length

  return (
    <div className="keys-page-shell">
        <KeysVault
          context={context}
          targets={targets}
          search={search}
          source={source}
          teamId={selectedTeam === 'all' ? undefined : selectedTeam}
          disabled={!canAdd || syncing}
          onRefresh={reloadRelations}
          onRetry={() => setRelationRetry(value => value + 1)}
          onAdd={addVariable}
          newVariables={newVariables}
          onRemoveNew={id => setNewVariables(current => current.filter(item => item !== id))}
          onAction={(kind, item) => setDialog({ kind, keyId: item.keyId, item })}
          headerSlot={
            <>
              <PageHeading
                title={t("Keys")}
                actions={<>
                  <BlankDragSpacer />
                  <div className="head-actions">
                    {cloudSyncing && <span className="chip" role="status">{t("Syncing")}</span>}
                    {selectedTeam !== 'all' && <button type="button" className="btn btn-white btn-sm" onClick={() => setSelectedTeam('all')} aria-label={t("Clear team filter")}>{state.teams.find(team => team.id === selectedTeam)?.name ?? t("Team")}<Icon name="x" size={12} /></button>}
                    <SegmentedControl
                      aria-label={t("Key scope")}
                      value={source}
                      onChange={(next) => { setSource(next) }}
                      options={[
                        { value: 'all', label: t("All"), icon: 'key-round', count: all.length },
                        { value: 'owner', label: t("Mine"), icon: 'user', count: mineCount },
                        { value: 'team', label: t("From Teams"), icon: 'users', count: teamCount },
                      ]}
                    />
                    <button type="button" id="unified-add-key" className="btn btn-obsidian btn-sm" disabled={!canAdd} onClick={addVariable}>
                      <Icon name="plus" size={13} />{t("Add Key")}
                    </button>
                  </div>
                </>}
              />
              <label className="keys-search-bar">
                <Icon name="search" size={14} />
                <input
                  aria-label={t("Search keys, teams, or linked skills")}
                  placeholder={t("Search keys, teams, or linked skills… (Right-click row for quick actions)")}
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                />
                {search && (
                  <button type="button" className="cmd-clear-btn" aria-label={t("Clear search")} onClick={() => setSearch('')}>
                    <Icon name="x" size={10} />
                  </button>
                )}
              </label>
              {teamSkillsError && <LoadError message={teamSkillsError} onRetry={() => setTeamRetry(value => value + 1)} />}
              {(relationFailure || targets.some(target => Boolean(target.error))) && <div className="banner banner-warn" role="status">{t("Some skill key relations could not be loaded; usage counts may be incomplete.")}<button type="button" className="btn btn-white btn-sm" disabled={relationsLoading} onClick={() => setRelationRetry(value => value + 1)}>{RETRY_LABEL}</button></div>}
              {contextError && <LoadError message={contextError} onRetry={refresh} />}
              {syncError && <LoadError message={syncError} onRetry={() => void sync()} retrying={syncing} />}
              {context.migrationError && <div className="banner banner-warn">{keyError(context.migrationError)}</div>}
              {!context.local && state.serverInfo && !capable && <ServerUpgradeAction instanceId={instance} />}
              {error && error !== syncError && <LoadError message={error} onRetry={() => void sync()} retrying={syncing} />}
              {unavailableKey && (
                <section className="banner banner-warn" aria-label={t("Key unavailable")}>
                  <span>{t("Key is no longer accessible. Choose another value in the skill's Keys tab.")}</span>
                  <div className="unified-actions">
                    {!relationsLoading && affectedKeySkills(unavailableKey, [...state.skills, ...Object.values(state.teamSkills).flat()], resolutions).map(ref => (
                      <button type="button" className="btn btn-white btn-sm" key={ref.id} onClick={() => openKeySkill(ref)}>{ref.name} {t("· Keys")}</button>
                    ))}
                  </div>
                </section>
              )}
            </>
          }
        />
      <MotionPresence>{current && dialog?.kind === 'update' && <KeyValueDialog context={context} unavailable={unavailable} current={current} affected={currentRefs.filter(r => r.selected)} onClose={() => setDialog(null)} onDone={() => { setDialog(null); refresh() }} onRefresh={refresh} />}</MotionPresence>
      <MotionPresence>{current && dialog?.kind === 'share' && <KeyShareDialog context={context} unavailable={unavailable} item={current} onClose={() => setDialog(null)} onDone={refresh} />}</MotionPresence>
      <MotionPresence>{current && dialog?.kind === 'delete' && <KeyDeleteDialog context={context} unavailable={unavailable} item={current} refs={currentRefs} onClose={() => setDialog(null)} onDone={() => { setDeletedKey(current.keyId); setDialog(null); refresh() }} />}</MotionPresence>
    </div>
  )
}
