import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { declareSkillEnv, type UnifiedKey, type UnifiedKeyContext, type KeyResolution, type EnvDeclarationSnapshot } from '../lib/tauri.js'
import { graphConnectionKeyId, graphKeys, graphHasMissing } from '../lib/key-graph.js'
import { keyError, keySkillRefs, RESOLUTION_LABELS } from '../lib/unified-keys.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { KeyShareDialog, KeyDeleteDialog, KeySelectionDialog } from './UnifiedKeys.js'
import { KeyValueRow, KeyVariableCard, KeySkillCard, KeySkillColumn, KeyLines, KeyHandleHint, useKeyHandleHint, useKeyConnections, useGraphConnections, KeyPurpose, keyContextCurrent, KeyNewVariableCard } from './KeyValuePanel.js'
import { Icon } from './Icon.js'


export function SkillKeyGraph({ context, skill, rows, snapshot, declarationStale, canManage, loading, error, reload, replaceSkill, focusEnvName }: { context: UnifiedKeyContext; skill: LocalSkill; rows: KeyResolution[]; snapshot: EnvDeclarationSnapshot | null; declarationStale: boolean; canManage: boolean; loading: boolean; error: string | null; reload: () => Promise<boolean>; replaceSkill: (skill: LocalSkill) => void; focusEnvName?: string }) {
  const [drafts, setDrafts] = useState<string[]>([])
  const [newVariables, setNewVariables] = useState<string[]>([])
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [purposeSaving, setPurposeSaving] = useState(false)
  const flight = useRef(false)
  const [dialog, setDialog] = useState<{ action: 'share' | 'delete'; key: UnifiedKey } | null>(null)
  const [consent, setConsent] = useState<{ row: KeyResolution; keyId: string } | null>(null)
  const area = useRef<HTMLDivElement>(null)
  const column = useRef<HTMLDivElement>(null)
  const skillColumn = useRef<HTMLDivElement>(null)
  const pendingNewKeyCard = useRef<string | null>(focusEnvName ?? null)
  const skillId = skill.marketplaceLocalId ?? skill.id
  const envs = (snapshot?.entries ?? skill.envDeps.filter(dep => !dep.pending)).map(dep => dep.key)
  const keys = useMemo(() => graphKeys(context.keys, rows), [context.keys, rows])
  const signature = JSON.stringify([envs.map(env => [env, graphHasMissing([env], rows, keys)]), keys.map(key => key.keyId), drafts, newVariables])
  const disabled = !skill.localPath || busy
  const targets = [{ skill, envNames: envs, rows, loading }]
  const connections = useGraphConnections(targets, keys)
  const connection = useKeyConnections({ context, keys, targets, mode: 'switch', disabled, onChanged: reload, onError: setFailure, onConsent: (_, row, keyId) => setConsent({ row, keyId }) })
  const rowDisabled = disabled || connection.busy
  const { hint, showHint, hideHint } = useKeyHandleHint(area)
  useEffect(() => { pendingNewKeyCard.current = focusEnvName ?? null }, [focusEnvName])
  useEffect(() => {
    const envName = pendingNewKeyCard.current
    if (!envName) return
    const card = Array.from(column.current?.querySelectorAll<HTMLElement>('[data-variable]') ?? []).find(card => card.dataset.variable === envName)
    if (card) { card.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); pendingNewKeyCard.current = null }
  }, [signature, focusEnvName])
  const addDraft = (envName: string): void => {
    const input = Array.from(column.current?.querySelectorAll<HTMLElement>('[data-new-key-row]') ?? []).find(row => row.dataset.newKeyRow === envName)?.querySelector<HTMLInputElement>('input')
    if (input) { input.focus(); input.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); return }
    setDrafts(current => current.includes(envName) ? current : [...current, envName])
  }
  const savePurpose = async (envName: string, description: string): Promise<boolean> => {
    if (flight.current || rowDisabled || purposeSaving || declarationStale || !canManage || !snapshot) {
      throw new Error(!canManage ? '用途由作者维护' : !skill.localPath ? '安装到本机后可编辑' : !snapshot || declarationStale ? '声明尚未读取完成，请稍后重试' : '正在处理其他操作，请稍后重试')
    }
    flight.current = true; setBusy(true); setPurposeSaving(true); setFailure(null)
    let saved = false
    let saveError: Error | null = null
    try {
      const updated = await declareSkillEnv(skillId, snapshot.entries.map(entry => entry.key === envName ? { ...entry, description } : entry), snapshot.contentSha256)
      if (keyContextCurrent(context)) { replaceSkill(updated); notifyEnvReadinessChanged(); saved = true }
    } catch (e: unknown) { saveError = new Error(keyError(e)) }
    finally { flight.current = false; setBusy(false) }
    try {
      if (!await reload()) { saved = false; saveError ??= new Error('声明未能重新读取，请重试') }
    } catch (e: unknown) { saved = false; saveError ??= new Error(keyError(e)) }
    finally { setPurposeSaving(false) }
    if (saveError) throw saveError
    return saved
  }
  const current = dialog ? context.keys.find(key => key.keyId === dialog.key.keyId) ?? dialog.key : null
  const missing = graphHasMissing(envs, rows, keys)
  return <section className="skill-key-graph" id="skill-detail-env" aria-label={`${skill.name} 的钥匙`} aria-busy={loading || busy || connection.busy}>
    {(error || failure) && <div className="banner banner-error" role="alert">{error || failure}<button type="button" className="btn btn-soft" onClick={reload}>重新读取</button></div>}
    <div className="key-graph-columns" ref={area}>
      <div className="key-column-heading">钥匙值</div><div className="key-column-heading">Skill</div>
      <KeyLines area={area} column={column} skillColumn={skillColumn} connections={connections} signature={signature} drag={connection.drag} />
      {hint && !connection.drag && !rowDisabled && !loading && keys.some(key => key.keyId === hint.keyId) && graphConnectionKeyId(rows.find(row => row.envName === hint.envName)) !== hint.keyId && <KeyHandleHint point={hint}>切换到这个值</KeyHandleHint>}
      <div className="key-value-column" ref={column} onScroll={hideHint}>
        {envs.map(envName => {
          const row = rows.find(row => row.envName === envName)
          const candidates = keys.filter(key => key.envName === envName)
          const activeId = graphConnectionKeyId(row)
          const hasActive = candidates.some(key => key.keyId === activeId)
          const purpose = snapshot?.entries.find(entry => entry.key === envName)?.description ?? skill.envDeps.find(dep => dep.key === envName)?.description ?? ''
          const chooseDisabled = rowDisabled || loading || row?.state === 'syncing'
          return <KeyVariableCard key={envName} envName={envName} missing={!hasActive} disabled={rowDisabled} ariaLabel={`${envName}，${RESOLUTION_LABELS[row?.state ?? 'missing']}`} onAdd={() => addDraft(envName)} purpose={<KeyPurpose envName={envName} purpose={purpose} disabled={!canManage || rowDisabled || !snapshot || declarationStale || purposeSaving} title={!canManage ? '由作者维护' : !skill.localPath ? '安装到本机后可编辑' : !snapshot || declarationStale ? '正在读取用途…' : busy || connection.busy || purposeSaving ? '处理中…' : '双击编辑用途'} onSave={description => savePurpose(envName, description)} />}>
            {[...candidates, ...(!hasActive || drafts.includes(envName) ? [undefined] : [])].map(item => <KeyValueRow key={item?.keyId ?? 'draft'} context={context} item={item} envName={envName} active={Boolean(item && item.keyId === activeId)} missing={!hasActive} awaitingConsent={Boolean(item && row?.state === 'needs_consent' && row.keyId === item.keyId)} disabled={rowDisabled} chooseDisabled={chooseDisabled} draft={drafts.includes(envName) && !item} skillId={skillId} onConsent={(row, keyId) => setConsent({ row, keyId })} onDone={() => { setDrafts(d => d.filter(env => env !== envName)); reload() }} onRefresh={reload} onCancel={() => setDrafts(d => d.filter(env => env !== envName))} onAction={(action, key) => setDialog({ action, key })} onSelect={keyboard => { if (item) connection.choose(item.keyId, keyboard) }} onHint={point => { if (item && !connection.drag && item.keyId !== activeId && !chooseDisabled) showHint(point, item); else hideHint() }} onDrag={event => { hideHint(); if (item) connection.startDrag(event, item.keyId) }} />)}
          </KeyVariableCard>
        })}
        {newVariables.map(id => <KeyNewVariableCard key={id} context={context} skill={skill} canManage={canManage} disabled={rowDisabled} onCancel={() => setNewVariables(current => current.filter(item => item !== id))} onDone={(key, updated) => { if (!updated || updated.id === skill.id) pendingNewKeyCard.current = key.envName; if (updated && updated.id === skill.id) replaceSkill(updated); setNewVariables(current => current.filter(item => item !== id)); void reload() }} />)}
        <button type="button" className="key-add-card" disabled={rowDisabled || skill.isSystem} title={!skill.localPath ? '安装到本机后添加' : undefined} onClick={() => setNewVariables(current => [...current, crypto.randomUUID()])}><Icon name="plus" size={14} />添加新钥匙</button>
      </div>
      <KeySkillColumn column={skillColumn} signature={signature}><KeySkillCard target={targets[0]} missing={missing} /></KeySkillColumn>
    </div>

    {consent && <KeySelectionDialog context={context} skillId={skillId} row={consent.row} initialKeyId={consent.keyId} onClose={() => setConsent(null)} onDone={() => { setConsent(null); reload() }} />}
    {dialog?.action === 'share' && current?.isOwner && <KeyShareDialog context={context} item={current} onClose={() => setDialog(null)} onDone={reload} />}
    {dialog?.action === 'delete' && current?.isOwner && <KeyDeleteDialog context={context} item={current} refs={keySkillRefs(current, [skill, ...useStore.getState().skills.filter(item => item.id !== skill.id)], useStore.getState().teams, useStore.getState().teamSkills, { [skillId]: rows })} onClose={() => setDialog(null)} onDone={() => { setDialog(null); reload() }} />}
  </section>
}
