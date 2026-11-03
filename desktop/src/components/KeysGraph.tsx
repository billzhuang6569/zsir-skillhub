import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store/index.js'
import { declareSkillEnv, readSkillEnvDeclaration, selectSkillKey, type UnifiedKeyContext, type UnifiedKey, type KeyResolution } from '../lib/tauri.js'
import { canManageKeyPurpose, graphPurpose, eligibleKeyTarget, graphHasMissing, graphKeys, graphSkillId, graphSkillRef, groupKeyValues, missingKeyTargets, type KeyGraphTarget } from '../lib/key-graph.js'
import { keyError } from '../lib/unified-keys.js'
import { KeySelectionDialog, openKeySkill } from './UnifiedKeys.js'
import { KeyPurpose, keyContextCurrent, KeyNewVariableCard, KeyValueRow, KeyVariableCard, KeySkillCard, KeySkillColumn, KeyLines, KeyHandleHint, useKeyConnections, useKeyHandleHint, useGraphConnections } from './KeyValuePanel.js'
import { EmptyState } from './StateViews.js'
import { Icon } from './Icon.js'

export function KeysGraph({ context, targets, search, source, disabled, onRefresh, onRetry, onAdd, onAction, newVariables = [], onRemoveNew }: { context: UnifiedKeyContext; targets: KeyGraphTarget[]; search: string; source: string; disabled: boolean; onRefresh: () => void; onRetry: () => void; onAdd: () => void; newVariables?: string[]; onRemoveNew?: (id: string) => void; onAction: (action: 'share' | 'delete', key: UnifiedKey) => void }) {
  const area = useRef<HTMLDivElement>(null), column = useRef<HTMLDivElement>(null), skillColumn = useRef<HTMLDivElement>(null)
  const [drafts, setDrafts] = useState<string[]>([])
  const [error, setError] = useState('')
  const [consents, setConsents] = useState<Array<{ skillId: string; row: KeyResolution; keyId: string; key?: UnifiedKey }>>([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [purposeBusy, setPurposeBusy] = useState(false)
  const [purposeNotes, setPurposeNotes] = useState<Record<string, string>>({})
  const purposeFlight = useRef(false)
  const purposeProgress = useRef(new Map<string, { description: string; saved: Set<string> }>())
  const [announcement, setAnnouncement] = useState('')
  const batchFlight = useRef(false), consentPending = useRef(false)
  const retry = useRef<(() => Promise<void>) | null>(null)
  const restoreKey = useRef<string | null>(null), focusFrame = useRef(0)
  const [hoverEnv, setHoverEnv] = useState<string | null>(null)
  const [keyboardEnv, setKeyboardEnv] = useState<string | null>(null)
  const [edits, setEdits] = useState<Array<{ id: string; envName: string }>>([])
  const rightHovered = useRef(false), leaveTimer = useRef<number | undefined>()
  const keepHover = (): void => { window.clearTimeout(leaveTimer.current) }
  const leave = (): void => {
    keepHover()
    if (!rightHovered.current) leaveTimer.current = window.setTimeout(() => setHoverEnv(null), 250)
  }
  useEffect(() => () => window.clearTimeout(leaveTimer.current), [])
  const [pendingKeys, setPendingKeys] = useState<UnifiedKey[]>([])
  useEffect(() => { setPendingKeys(current => current.filter(key => !context.keys.some(item => item.keyId === key.keyId))) }, [context.keys])
  const keys = graphKeys([...context.keys, ...pendingKeys.filter(key => !context.keys.some(item => item.keyId === key.keyId))], targets.flatMap(target => target.rows))
  const groups = groupKeyValues(keys, targets.flatMap(target => target.envNames), search, source)
  const visibleKeys = groups.flatMap(group => group.values)
  const connections = useGraphConnections(targets, keys)
  const enqueueConsent = (items: typeof consents): void => { if (items.length) { consentPending.current = true; setConsents(current => [...current, ...items]) } }
  const scheduleFocus = (focus: () => void): void => { cancelAnimationFrame(focusFrame.current); focusFrame.current = requestAnimationFrame(focus) }
  useEffect(() => () => cancelAnimationFrame(focusFrame.current), [])
  const returnFocus = (keyId: string): void => {
    restoreKey.current = keyId
    if (!consentPending.current) scheduleFocus(() => Array.from(column.current?.querySelectorAll<HTMLButtonElement>('.key-row-handle') ?? []).find(handle => handle.dataset.keyId === keyId)?.focus())
  }
  const connection = useKeyConnections({ context, keys: visibleKeys, targets, mode: 'assign', disabled: disabled || batchBusy || purposeBusy, onChanged: onRefresh, onError: error => { retry.current = null; setError(error) }, onConsent: (target, row, keyId) => enqueueConsent([{ skillId: graphSkillId(target.skill), row, keyId }]), onSettled: returnFocus, onPicked: (keyId, keyboard) => {
    if (!keyboard) return
    setAnnouncement('已选中值，选择 Skill 完成切换')
    const target = targets.find(target => eligibleKeyTarget(keyId, target, visibleKeys))
    if (target) scheduleFocus(() => Array.from(skillColumn.current?.querySelectorAll<HTMLElement>('[data-key-skill-id]') ?? []).find(card => card.dataset.keySkillId === graphSkillId(target.skill))?.querySelector<HTMLButtonElement>('.key-skill-pick')?.focus())
  } })
  useEffect(() => { if (!connection.picked) setAnnouncement('') }, [connection.picked])
  const { hint, showHint, hideHint } = useKeyHandleHint(area)
  const busy = disabled || connection.busy || batchBusy || purposeBusy
  const selected = connection.drag?.keyId ?? connection.picked
  const pinnedEnv = visibleKeys.find(key => key.keyId === selected)?.envName ?? edits[edits.length - 1]?.envName
  const focusedEnv = [pinnedEnv, keyboardEnv, hoverEnv].find(env => groups.some(group => group.envName === env)) ?? null
  const signature = JSON.stringify([groups.map(group => [group.envName, group.values.map(key => key.keyId), connections.some(line => line.envName === group.envName && !line.keyId) || !group.values.length]), targets.map(target => graphSkillId(target.skill)), drafts, newVariables])
  const savePurpose = async (envName: string, description: string): Promise<boolean> => {
    if (busy || purposeFlight.current || batchFlight.current) throw new Error('正在处理其他操作，请稍后重试')
    const declaring = graphPurpose(envName, targets).declaring
    const manageable = declaring.filter(target => canManageKeyPurpose(target.skill))
    if (!manageable.length) throw new Error('用途由作者维护')
    if (declaring.some(target => target.loading)) throw new Error('声明尚未读取完成，请稍后重试')
    const skipped = declaring.length - manageable.length
    setPurposeNotes(current => ({ ...current, [envName]: skipped ? `${skipped} 个 Skill 由作者维护，未修改` : '' }))
    let progress = purposeProgress.current.get(envName)
    if (!progress || progress.description !== description) { progress = { description, saved: new Set() }; purposeProgress.current.set(envName, progress) }
    purposeFlight.current = true; setPurposeBusy(true)
    const failures: string[] = []
    const requireCurrent = (): void => { if (!keyContextCurrent(context)) throw new Error('账号或空间已切换，请返回原空间重试') }
    try {
      for (const target of manageable) {
        const id = graphSkillId(target.skill)
        if (progress.saved.has(id)) continue
        try {
          requireCurrent()
          const snapshot = await readSkillEnvDeclaration(id)
          requireCurrent()
          if (snapshot.state !== 'declared' || !snapshot.entries.some(entry => entry.key === envName)) throw new Error('该 Skill 的声明已变化，请重新读取后重试')
          const updated = await declareSkillEnv(id, snapshot.entries.map(entry => entry.key === envName ? { ...entry, description } : entry), snapshot.contentSha256)
          progress.saved.add(id); requireCurrent()
          useStore.getState().replaceSkill(target.skill.id, updated)
        } catch (e: unknown) { failures.push(`${target.skill.name}：${keyError(e)}`); if (!keyContextCurrent(context)) break }
      }
    } finally { purposeFlight.current = false; setPurposeBusy(false); onRefresh() }
    if (failures.length) throw new Error(failures.join('；'))
    purposeProgress.current.delete(envName)
    return true
  }
  const assignMissing = async (key: UnifiedKey, missing = missingKeyTargets(key.envName, targets, keys)): Promise<void> => {
    if (batchFlight.current) throw new Error('正在保存其他变量，请稍后重试')
    batchFlight.current = true; setBatchBusy(true); setError(''); retry.current = null
    const pending: typeof consents = [], failed: KeyGraphTarget[] = []
    let failure = ''
    try {
      for (const target of missing) {
        try {
          const rows = await selectSkillKey(context.space, context.accountUserId, graphSkillId(target.skill), key.envName, key.keyId)
          const row = rows.find(row => row.envName === key.envName && row.state === 'needs_consent')
          if (row) pending.push({ skillId: graphSkillId(target.skill), row, keyId: key.keyId, key })
        } catch (e: unknown) { failed.push(target); failure ||= keyError(e) }
      }
      restoreKey.current = key.keyId; enqueueConsent(pending)
      if (failed.length) { setError(`部分 Skill 尚未改用新值：${failure}`); retry.current = () => assignMissing(key, failed) }
      if (!pending.length) { onRefresh(); returnFocus(key.keyId) }
    } finally { batchFlight.current = false; setBatchBusy(false) }
  }
  const advanceConsent = (): void => {
    setConsents(current => current.slice(1))
    if (consents.length === 1) { consentPending.current = false; onRefresh(); if (restoreKey.current) returnFocus(restoreKey.current) }
  }
  const editingChanged = (id: string, envName: string, editing: boolean): void => {
    setEdits(current => {
      const exists = current.some(edit => edit.id === id)
      return editing === exists ? current : editing ? [...current, { id, envName }] : current.filter(edit => edit.id !== id)
    })
    if (!editing) {
      const card = Array.from(column.current?.querySelectorAll<HTMLElement>('[data-variable]') ?? []).find(card => card.dataset.variable === envName)
      if (!card?.contains(document.activeElement)) setKeyboardEnv(current => current === envName ? null : current)
    }
  }
  const addDraft = (envName: string): void => {
    const input = Array.from(column.current?.querySelectorAll<HTMLElement>('[data-new-key-row]') ?? []).find(row => row.dataset.newKeyRow === envName)?.querySelector<HTMLInputElement>('input')
    if (input) { input.focus(); input.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); return }
    setDrafts(current => current.includes(envName) ? current : [...current, envName])
  }
  const consent = consents[0]
  return <section className="skill-key-graph keys-page-graph" aria-label="全部钥匙与 Skill 的关系" aria-busy={connection.busy || batchBusy || purposeBusy}>
    {error && <div className="banner banner-error" role="alert">{error}<button type="button" className="btn btn-soft" disabled={busy} onClick={() => { if (retry.current) void retry.current().catch((e: unknown) => setError(keyError(e))); else { setError(''); onRetry() } }}>重试</button><button type="button" className="btn btn-ghost" onClick={() => setError('')}>关闭</button></div>}
    <span className="key-graph-announcement" role="status" aria-live="polite">{announcement}</span>
    <div className="key-graph-columns" ref={area} data-focused-env={focusedEnv}>
      <div className="key-column-heading">钥匙值</div><div className="key-column-heading">Skill</div>
      <KeyLines area={area} column={column} skillColumn={skillColumn} connections={connections} signature={signature} drag={connection.drag} picked={selected} focusedEnv={focusedEnv} />
      {hint && !connection.drag && !busy && visibleKeys.some(key => key.keyId === hint.keyId) && <KeyHandleHint point={hint}>拖到 Skill 上改用这个值</KeyHandleHint>}
      <div className="key-value-column" ref={column} onScroll={hideHint}>
        {groups.map(({ envName, values }) => {
          const missing = connections.some(line => line.envName === envName && !line.keyId) || !values.length
          const purpose = graphPurpose(envName, targets)
          const notePurpose = values.find(key => key.note.trim())?.note.trim() ?? ''
          const canEditPurpose = purpose.declaring.some(target => canManageKeyPurpose(target.skill))
          const purposeTitle = [canEditPurpose ? '双击编辑用途' : '由作者维护', purpose.others].filter(Boolean).join('\n')
          return <KeyVariableCard key={envName} envName={envName} missing={missing} count={values.length} disabled={busy} dimmed={Boolean(focusedEnv && focusedEnv !== envName)} events={{ onPointerEnter: () => { keepHover(); setHoverEnv(envName) }, onPointerLeave: leave, onFocusCapture: event => { if ((event.target as HTMLElement).matches(':focus-visible')) setKeyboardEnv(envName) }, onBlurCapture: event => { if (!event.currentTarget.contains(event.relatedTarget)) setKeyboardEnv(null) } }} onAdd={() => addDraft(envName)} purpose={purpose.declaring.length ? <KeyPurpose envName={envName} purpose={purpose.text} disabled={!canEditPurpose || busy || purpose.declaring.some(target => target.loading)} title={purposeTitle} note={purposeNotes[envName]} onEditingChange={editing => editingChanged(`purpose:${envName}`, envName, editing)} onSave={description => savePurpose(envName, description)} /> : notePurpose ? <span className="key-purpose key-purpose-readonly" title={notePurpose}><span>用于 {notePurpose}</span></span> : undefined}>
            {[...values, ...(missing || drafts.includes(envName) ? [undefined] : [])].map(item => {
              const pendingTarget = item && targets.find(target => target.rows.some(row => row.envName === envName && row.state === 'needs_consent' && row.keyId === item.keyId))
              const permission = pendingTarget?.rows.find(row => row.envName === envName)
              return <KeyValueRow key={item?.keyId ?? 'draft'} onCreated={missing ? key => assignMissing(key) : undefined} onEditingChange={editing => editingChanged(item?.keyId ?? `draft:${envName}`, envName, editing)} domId={item ? `key-${item.keyId}` : undefined} context={context} item={item} envName={envName} active={Boolean(item && connections.some(line => line.keyId === item.keyId))} picked={item?.keyId === connection.picked} missing={missing} awaitingConsent={Boolean(permission)} onAllow={() => { if (item && permission && pendingTarget) { restoreKey.current = item.keyId; enqueueConsent([{ skillId: graphSkillId(pendingTarget.skill), row: permission, keyId: item.keyId }]) } }} disabled={busy || !item && missing && targets.some(target => target.envNames.includes(envName) && target.loading)} chooseDisabled={busy} draft={!item && drafts.includes(envName)} handleLabel="选中这个值，然后选择 Skill" onConsent={() => undefined} onDone={() => { setDrafts(current => current.filter(name => name !== envName)); if (item || !missing) onRefresh() }} onRefresh={onRefresh} onCancel={() => setDrafts(current => current.filter(name => name !== envName))} onAction={onAction} onSelect={keyboard => { if (item) connection.choose(item.keyId, keyboard) }} onHint={point => { if (item && !connection.drag && !busy) showHint(point, item); else hideHint() }} onDrag={event => { hideHint(); if (item) connection.startDrag(event, item.keyId) }} />})}
          </KeyVariableCard>
        })}
        {!groups.length && <EmptyState compact copy={{ title: keys.length || targets.length ? '没有匹配的钥匙' : '暂无钥匙', hint: disabled ? '当前不能添加账号钥匙。请登录或联系管理员升级服务器；现有本机资料仍保留。' : '添加钥匙后，可将值拖到声明了该变量的 Skill 上。' }} />}
        {newVariables.map(id => <KeyNewVariableCard key={id} context={context} disabled={busy} onCancel={() => onRemoveNew?.(id)} onDone={key => { setPendingKeys(current => [...current.filter(item => item.keyId !== key.keyId), key]); onRemoveNew?.(id); onRefresh(); returnFocus(key.keyId) }} />)}
        <button type="button" className="key-add-card" disabled={busy} onClick={onAdd}><Icon name="plus" size={14} />添加新钥匙</button>
      </div>
      <KeySkillColumn column={skillColumn} spread signature={signature} focusedEnv={focusedEnv} events={{ onPointerEnter: () => { rightHovered.current = true; keepHover() }, onPointerLeave: () => { rightHovered.current = false; leave() } }}>{targets.map(target => <KeySkillCard key={graphSkillId(target.skill)} target={target} missing={graphHasMissing(target.envNames, target.rows, keys)} onOpen={() => { connection.cancel(); cancelAnimationFrame(focusFrame.current); setAnnouncement(''); openKeySkill(graphSkillRef(target.skill)) }} onPick={!busy && selected && eligibleKeyTarget(selected, target, visibleKeys) ? () => connection.assign(graphSkillId(target.skill)) : undefined} onRetry={onRetry} />)}</KeySkillColumn>
    </div>
    {consent && <KeySelectionDialog key={`${consent.skillId}:${consent.row.envName}:${consent.keyId}`} context={consent.key && !context.keys.some(key => key.keyId === consent.keyId) ? { ...context, keys: [...context.keys, consent.key] } : context} skillId={consent.skillId} row={consent.row} initialKeyId={consent.keyId} onClose={advanceConsent} onDone={advanceConsent} />}
  </section>
}
