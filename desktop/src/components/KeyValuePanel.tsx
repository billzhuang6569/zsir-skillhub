import { Children, isValidElement, useEffect, useMemo, useRef, useState, type FormEvent, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, type PointerEvent } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { createUnifiedKey, updateUnifiedKey, selectSkillKey, syncUnifiedKeys, setUnifiedKeyTags, declareSkillEnv, readSkillEnvDeclaration, detectEnvVarSuggestions, type UnifiedKey, type UnifiedKeyContext, type KeyResolution, type EnvDeclaration, type EnvDeclarationSnapshot, type EnvSuggestion } from '../lib/tauri.js'
import { canEditKey, maskedValueLabel, graphConnectionKeyId, graphConnectionSignature, graphConnections, graphHasMissing, graphSkillId, eligibleKeyTarget, declarableKeyTarget, editableKeyTarget, keySkillLayout, type KeyGraphConnection, type KeyGraphTarget } from '../lib/key-graph.js'
import { keyError, keyErrorNeedsSync } from '../lib/unified-keys.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { KeyProvider, KeySelectionDialog } from './UnifiedKeys.js'
import { Icon } from './Icon.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import './KeyValuePanel.css'

function isComposing(event: ReactKeyboardEvent<HTMLInputElement>): boolean {
  return Boolean(event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229 || event.keyCode === 229)
}

export function KeyPurpose({ envName, purpose, disabled, title, note, onEditingChange, onSave }: { envName: string; purpose: string; disabled: boolean; title?: string; note?: string; onEditingChange?: (editing: boolean) => void; onSave: (description: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(purpose)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cancelled = useRef(false)
  const flight = useRef(false)
  const editChange = useRef(onEditingChange); editChange.current = onEditingChange
  useEffect(() => { editChange.current?.(editing); return () => editChange.current?.(false) }, [editing])
  const startEditing = (): void => { if (!disabled) { cancelled.current = false; setError(null); setValue(purpose); setEditing(true) } }
  const save = async (): Promise<void> => {
    if (cancelled.current || flight.current) return
    if (disabled) { setError('当前无法保存用途，请等待声明读取完成后重试'); return }
    if (value === purpose && !error) { setEditing(false); return }
    flight.current = true; setBusy(true); setError(null)
    try { if (await onSave(value)) setEditing(false); else setError('用途保存尚未完成，请核对提示后重试') }
    catch (e: unknown) { setError(keyError(e)) }
    finally { flight.current = false; setBusy(false) }
  }
  return <>{editing ? <><input className="key-purpose-input" autoFocus maxLength={500} aria-label={`${envName} 的用途`} value={value} disabled={disabled && !busy} readOnly={busy} onChange={event => setValue(event.target.value)} onBlur={() => { void save() }} onKeyDown={event => {
    if (event.key === 'Enter' && isComposing(event)) return
    if (event.key === 'Enter') { event.preventDefault(); void save() }
    if (event.key === 'Escape') { event.stopPropagation(); cancelled.current = true; setValue(purpose); setEditing(false) }
  }} />{error && <span className="banner banner-error" role="alert">{error}</span>}</> : <button type="button" className="key-purpose" title={title} aria-label={`${envName} 的用途：${purpose || '未填写'}`} aria-disabled={disabled} onClick={event => { if (event.detail === 0) startEditing() }} onDoubleClick={startEditing}><span>用于 {purpose || '…'}</span>{!disabled && <Icon name="pencil" size={12} />}</button>}{note && <span className="key-purpose-note" role="status">{note}</span>}</>
}

// Disconnecting a line removes that variable from the Skill's real SKILL.md declaration; undo puts the entry and value back.
export async function removeKeyDeclaration(context: UnifiedKeyContext, skillId: string, envName: string): Promise<{ updated: LocalSkill; entry: EnvDeclaration } | null> {
  const requireCurrent = (): void => { if (!keyContextCurrent(context)) throw new Error('账号或空间已切换，请返回原空间重试') }
  requireCurrent()
  const snapshot = await readSkillEnvDeclaration(skillId)
  requireCurrent()
  if (snapshot.state === 'invalid') throw new Error('该 Skill 的钥匙声明格式有误，请先修正后再取消连接')
  const entry = snapshot.entries.find(item => item.key === envName)
  if (!entry) return null
  const updated = await declareSkillEnv(skillId, snapshot.entries.filter(item => item.key !== envName), snapshot.contentSha256)
  requireCurrent()
  return { updated, entry }
}
export async function restoreKeyDeclaration(context: UnifiedKeyContext, skillId: string, entry: EnvDeclaration, keyId?: string): Promise<LocalSkill | null> {
  if (!keyContextCurrent(context)) throw new Error('账号或空间已切换，无法撤销')
  const snapshot = await readSkillEnvDeclaration(skillId)
  let updated: LocalSkill | null = null
  if (!snapshot.entries.some(item => item.key === entry.key)) updated = await declareSkillEnv(skillId, [...snapshot.entries, entry], snapshot.contentSha256)
  if (keyId) await selectSkillKey(context.space, context.accountUserId, skillId, entry.key, keyId)
  notifyEnvReadinessChanged()
  return updated
}

export function keyContextCurrent(context: UnifiedKeyContext): boolean {
  const state = useStore.getState()
  const current = state.unifiedKeys.context
  return !state.spacePending && state.authStatus !== 'restoring' && (context.local || state.currentUser?.id === context.accountUserId)
    && state.activeSpace?.spaceId === context.space.spaceId && state.activeSpace.generation === context.space.generation
    && current?.accountUserId === context.accountUserId && current.space.spaceId === context.space.spaceId && current.space.generation === context.space.generation
}

// Browser validation bubbles follow the OS language; keep the card's copy Chinese.
function chineseValidity(formatMessage = ''): { onInvalid: (event: FormEvent<HTMLInputElement>) => void; onInput: (event: FormEvent<HTMLInputElement>) => void } {
  return {
    onInvalid: event => { const input = event.currentTarget; input.setCustomValidity(input.validity.valueMissing ? '请填写这一项' : formatMessage || '请按要求填写') },
    onInput: event => event.currentTarget.setCustomValidity(''),
  }
}
const KEY_NAME_MESSAGE = '变量名以大写字母开头，只能包含大写字母、数字和下划线，例如 FAL_API_KEY'
export function KeyNewVariableCard({ context, skill, canManage = true, disabled, onCancel, onDone }: { context: UnifiedKeyContext; skill?: LocalSkill; canManage?: boolean; disabled: boolean; onCancel: () => void; onDone: (key: UnifiedKey, updated?: LocalSkill) => void }) {
  const skillId = skill ? graphSkillId(skill) : undefined
  const [snapshot, setSnapshot] = useState<EnvDeclarationSnapshot | null>(null)
  const [suggestions, setSuggestions] = useState<EnvSuggestion[]>([])
  const [name, setName] = useState(''), [purpose, setPurpose] = useState(''), [value, setValue] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null)
  const [operationId] = useState(() => crypto.randomUUID())
  const [consent, setConsent] = useState<KeyResolution | null>(null)
  const [copyHint, setCopyHint] = useState(false)
  const [validate, setValidate] = useState(false)
  const card = useRef<HTMLFormElement>(null), nameInput = useRef<HTMLInputElement>(null)
  const purposeTyped = useRef(false), flight = useRef(false)
  const created = useRef<UnifiedKey | null>(null), written = useRef<LocalSkill | undefined>()
  const imeEnter = useRef(false)
  const closed = useRef(false), skipBlur = useRef(false), pointerLeave = useRef(false)
  const leave = useRef<() => void>(() => undefined)
  const nameValid = /^[A-Z][A-Z0-9_]{0,99}$/.test(name.trim())
  const valueValid = Boolean(value || created.current)
  const empty = !name && !purpose && !value && !created.current && !written.current
  const needsDeclaration = Boolean(snapshot && !snapshot.entries.some(entry => entry.key === name.trim()))
  const copyRequired = Boolean(skill && !canManage && needsDeclaration)
  useEffect(() => { card.current?.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); nameInput.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const outside = (event: globalThis.PointerEvent): void => {
      if (event.target instanceof Node && !card.current?.contains(event.target)) { pointerLeave.current = true; leave.current() }
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [])
  useEffect(() => {
    if (!skillId || !skill) return
    let active = true
    void readSkillEnvDeclaration(skillId).then(data => { if (active) setSnapshot(data) }).catch((e: unknown) => { if (active) setError(keyError(e)) })
    void detectEnvVarSuggestions(skillId).then(data => { if (active) setSuggestions([...new Map([...data, ...skill.envDeps.filter(dep => dep.pending).map(dep => ({ key: dep.key, confidence: 'low' as const, evidence: [] }))].map(item => [item.key, item])).values()]) }).catch(() => undefined)
    return () => { active = false }
  }, [skillId])
  const chooseName = (next: string): void => {
    setName(next); setCopyHint(false)
    if (!purposeTyped.current) { const description = skill?.envDeps.find(dep => dep.key === next)?.description; setPurpose(description && !['由用户手动添加', '由 SkillHub 静态分析检测'].includes(description) ? description : '') }
  }
  const requireCurrent = (): void => { if (!keyContextCurrent(context)) throw new Error('账号或空间已切换；已保存的内容仍保留在原账号，请切回后查看') }
  const finish = (): void => {
    if (!keyContextCurrent(context) || !created.current) return
    closed.current = true
    if (skill && written.current && written.current.id !== skill.id) useStore.getState().openSkillSheet(written.current.id, 'environment', `env:${name.trim()}`)
    onDone(created.current, written.current)
  }
  const save = async (confirmCopy = false, explicit = false): Promise<void> => {
    if (flight.current || disabled || closed.current || consent) return
    if (!nameValid || !valueValid) { setValidate(true); if (explicit) card.current?.reportValidity(); return }
    if (skill && !snapshot) return
    if (copyRequired && !confirmCopy) { if (explicit) setCopyHint(true); return }
    flight.current = true; setBusy(true); setError(null); setCopyHint(false)
    try {
      requireCurrent()
      if (skillId && snapshot && needsDeclaration && !written.current) {
        const entries = [...snapshot.entries, { key: name.trim(), required: true, description: purpose || undefined }]
        written.current = await declareSkillEnv(skillId, entries, snapshot.contentSha256, copyRequired)
        requireCurrent()
        if (copyRequired) { const state = useStore.getState(); state.setSkills([...state.skills, written.current]) }
      }
      created.current ??= await createUnifiedKey(context.space, context.accountUserId, { operationId, envName: name.trim(), note: purpose, value })
      requireCurrent()
      if (skillId) {
        const rows = await selectSkillKey(context.space, context.accountUserId, written.current ? graphSkillId(written.current) : skillId, name.trim(), created.current.keyId)
        requireCurrent()
        const permission = rows.find(row => row.envName === name.trim() && row.state === 'needs_consent')
        if (permission) { setValue(''); setConsent(permission); notifyEnvReadinessChanged(); return }
      }
      setValue(''); notifyEnvReadinessChanged(); finish()
    } catch (e: unknown) {
      setError(keyError(e))
      if (!skillId && keyErrorNeedsSync(e)) { try { await syncUnifiedKeys(context.space, context.accountUserId) } catch { /* Keep the typed values and original error for retry. */ } }
      if (skillId) { try { const next = await readSkillEnvDeclaration(skillId); if (keyContextCurrent(context)) setSnapshot(next) } catch { /* Keep the declaration and input for retry. */ } }
    }
    finally { flight.current = false; setBusy(false) }
  }
  const frozen = Boolean(created.current || written.current)
  const remove = (): void => { if (!closed.current && !flight.current) { closed.current = true; onCancel() } }
  leave.current = (): void => {
    if (flight.current || closed.current || consent) return
    if (empty) { remove(); return }
    if (!nameValid || !valueValid) { setValidate(true); return }
    if (!copyRequired) void save()
  }
  const saveOnEnter = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return
    imeEnter.current = isComposing(event)
    if (imeEnter.current) return
    event.preventDefault(); void save(false, true)
  }
  const retryRead = async (): Promise<void> => {
    if (flight.current || !skillId) return
    flight.current = true; setBusy(true); setError(null)
    try { requireCurrent(); const next = await readSkillEnvDeclaration(skillId); requireCurrent(); setSnapshot(next) }
    catch (e: unknown) { setError(keyError(e)) }
    finally { flight.current = false; setBusy(false) }
  }
  const undeclared = suggestions.filter(item => !snapshot?.entries.some(entry => entry.key === item.key))
  return <><form ref={card} noValidate className="key-variable-card key-new-variable-card" aria-label="添加新钥匙" aria-busy={busy} onSubmit={event => { event.preventDefault(); if (!imeEnter.current) void save(false, true) }} onFocusCapture={() => { pointerLeave.current = false; skipBlur.current = false }} onBlur={event => {
    if (skipBlur.current || pointerLeave.current) { skipBlur.current = false; pointerLeave.current = false; return }
    if (document.hasFocus() && event.relatedTarget instanceof Node && document.contains(event.relatedTarget) && !event.currentTarget.contains(event.relatedTarget)) leave.current()
  }} onKeyDown={event => {
    if (event.key !== 'Escape') return
    event.preventDefault(); event.stopPropagation()
    if (flight.current) return
    if (empty) remove()
    else { skipBlur.current = true; const active = document.activeElement as HTMLElement | null; if (active && card.current?.contains(active)) active.blur() }
  }}>
    <div className="key-variable-header"><span className="key-variable-icon"><Icon name="key-round" size={14} /></span><div className="key-new-fields"><div className="key-new-name"><input ref={nameInput} autoFocus className="key-name-input" aria-label="变量名" aria-invalid={validate && !nameValid || undefined} placeholder="变量名，例如 FAL_API_KEY" required pattern="[A-Z][A-Z0-9_]{0,99}" {...chineseValidity(KEY_NAME_MESSAGE)} readOnly={busy || frozen} value={name} onKeyDown={saveOnEnter} onChange={event => chooseName(event.target.value)} /></div><label className="key-new-purpose"><span>用于</span><input className="key-purpose-input" aria-label="用途" placeholder="请填写用途" maxLength={500} readOnly={busy || frozen} value={purpose} onKeyDown={saveOnEnter} onChange={event => { purposeTyped.current = true; setPurpose(event.target.value) }} /></label></div></div>
    {undeclared.length > 0 && <div className="key-detected-names key-new-suggestions">{undeclared.map(item => <button type="button" className="chip" key={item.key} title={item.evidence.join('；')} disabled={disabled || busy || frozen} onClick={() => chooseName(item.key)}>{item.key}</button>)}</div>}
    <div className="key-value-row"><div className="key-value-controls"><div className={`key-value-pill editing${validate && !valueValid ? ' invalid' : ''}`}><input type="password" aria-label="新钥匙值" aria-invalid={validate && !valueValid || undefined} placeholder="粘贴值，回车保存" autoComplete="new-password" required={!created.current} {...chineseValidity()} readOnly={busy || Boolean(created.current)} value={value} onChange={event => setValue(event.target.value)} onKeyDown={saveOnEnter} /></div><div className="key-row-actions" /><span className="key-row-handle missing" aria-hidden="true"><span className="key-row-dot" /></span></div></div>
    {copyRequired && <div className="banner banner-info">原 Skill 的声明由作者维护。副本由你独立维护，不会自动跟随原版更新，也不继承原来的选择与使用同意；这次会创建新钥匙并选给副本。{copyHint && <span className="key-purpose-note" role="status">请点击「创建个人副本并保存」完成保存。</span>}<button type="button" className="btn btn-primary" disabled={disabled || busy || !snapshot} onClick={() => { void save(true) }}>创建个人副本并保存</button></div>}
    {error && <div className="key-new-error" role="alert" title={error}><span>{error}</span>{skillId && !snapshot && <button type="button" className="link-button" disabled={busy} onClick={() => { void retryRead() }}>重新读取</button>}</div>}
  </form>{consent && created.current && skillId && <KeySelectionDialog context={context.keys.some(key => key.keyId === created.current!.keyId) ? context : { ...context, keys: [...context.keys, created.current] }} skillId={written.current ? graphSkillId(written.current) : skillId} row={consent} initialKeyId={created.current.keyId} onClose={finish} onDone={finish} />}</>
}

export type HintPoint = { x: number; y: number }
export function useGraphConnections(targets: KeyGraphTarget[], keys: UnifiedKey[]): KeyGraphConnection[] {
  const latest = useRef({ targets, keys }); latest.current = { targets, keys }
  const signature = graphConnectionSignature(targets, keys)
  return useMemo(() => graphConnections(latest.current.targets, latest.current.keys), [signature])
}
export type ValueProps = { context: UnifiedKeyContext; item?: UnifiedKey; envName: string; active: boolean; missing: boolean; awaitingConsent: boolean; disabled: boolean; chooseDisabled: boolean; draft: boolean; skillId?: string; picked?: boolean; handleLabel?: string; domId?: string; onCreated?: (key: UnifiedKey) => Promise<void>; onEditingChange?: (editing: boolean) => void; onAllow?: () => void; onConsent: (row: KeyResolution, keyId: string) => void; onDone: () => void; onRefresh: () => void; onCancel: () => void; onAction: (action: 'share' | 'delete', key: UnifiedKey) => void; onSelect: (keyboard?: boolean) => void; onDrag: (event: PointerEvent<HTMLButtonElement>) => void; onHint: (point: HintPoint | null) => void }
export function KeyValueRow(props: ValueProps) {
  const { item, context, disabled } = props
  const [editing, setEditing] = useState(!item)
  const [value, setValue] = useState('')
  const [revision, setRevision] = useState(item?.revision ?? 0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [operationId] = useState(() => crypto.randomUUID())
  const created = useRef<UnifiedKey | null>(null)
  const [tagIndex, setTagIndex] = useState<number | null>(null), [tagText, setTagText] = useState('')
  const [tagBusy, setTagBusy] = useState(false), [localTags, setLocalTags] = useState<string[] | null>(null)
  const tagFlight = useRef(false)
  const tags = localTags ?? item?.tags ?? []
  useEffect(() => { setLocalTags(null) }, [item?.tags])
  const flight = useRef(false)
  const composing = useRef(false), ended = useRef(false), pointerLeave = useRef(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const owner = canEditKey(item)
  const startTag = (index: number): void => { if (!owner || disabled || busy || tagFlight.current) return; setError(null); setTagText(tags[index] ?? ''); setTagIndex(index) }
  const cancelTag = (): void => { if (!tagFlight.current) { setTagIndex(null); setTagText('') } }
  const saveTag = async (): Promise<void> => {
    if (!owner || !item || disabled || busy || tagFlight.current || tagIndex === null) return
    const text = tagText.trim(), values = [...tags]
    if (tagIndex < values.length) { if (text) values[tagIndex] = text; else values.splice(tagIndex, 1) }
    else if (text) values.push(text)
    else { cancelTag(); return }
    if (values.length > 3 || values.some(tag => [...tag].length > 6) || new Set(values).size !== values.length) { setError('最多三个不重复的标签，每个不超过六个字'); return }
    tagFlight.current = true; setTagBusy(true); setError(null)
    try { await setUnifiedKeyTags(context.space, context.accountUserId, item.keyId, values); setLocalTags(values); setTagIndex(null); setTagText(''); props.onRefresh() }
    catch (e: unknown) { setError(keyError(e)) }
    finally { tagFlight.current = false; setTagBusy(false) }
  }
  const cancel = (): void => { if (flight.current) return; setValue(''); item ? setEditing(false) : props.onCancel() }
  const leaveRef = useRef<() => void>(() => undefined)
  const existing = Boolean(item)
  const editChange = useRef(props.onEditingChange)
  editChange.current = props.onEditingChange
  const hasEdit = editing && Boolean(item || props.draft || value)
  useEffect(() => { editChange.current?.(hasEdit); return () => editChange.current?.(false) }, [hasEdit])
  useEffect(() => {
    if (!editing) return
    const outside = (event: globalThis.PointerEvent): void => { if (event.target instanceof Node && !rowRef.current?.contains(event.target)) { pointerLeave.current = true; leaveRef.current() } }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [editing])
  useEffect(() => {
    if (props.draft) rowRef.current?.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }, [props.draft])
  const save = async (): Promise<void> => {
    if (flight.current || composing.current || !item && ended.current || disabled || !value || item && !owner) return
    flight.current = true; setBusy(true); setError(null)
    try {
      if (item) await updateUnifiedKey(context.space, context.accountUserId, item.keyId, { expectedRevision: revision, value })
      else {
        created.current ??= await createUnifiedKey(context.space, context.accountUserId, { operationId, envName: props.envName, note: '', value })
        if (props.onCreated) await props.onCreated(created.current)
        if (props.skillId) {
          const rows = await selectSkillKey(context.space, context.accountUserId, props.skillId, props.envName, created.current.keyId)
          const row = rows.find(row => row.envName === props.envName)
          if (row?.state === 'needs_consent') props.onConsent(row, created.current.keyId)
        }
      }
      if (!item) ended.current = true
      setValue(''); if (item) setEditing(false); notifyEnvReadinessChanged(); props.onDone()
    } catch (e: unknown) {
      setError(keyError(e))
      if (keyErrorNeedsSync(e)) { try { await syncUnifiedKeys(context.space, context.accountUserId) } catch { /* Keep the user's input and revision. */ } }
      props.onRefresh()
    } finally { flight.current = false; setBusy(false) }
  }
  leaveRef.current = (): void => {
    if (existing) { cancel(); return }
    if (flight.current || composing.current || ended.current) return
    if (value) void save()
    else if (props.draft && !props.missing) { ended.current = true; props.onCancel() }
  }
  const startEditing = (): void => { if (owner && !disabled && !busy && !editing && !tagFlight.current) { setRevision(item!.revision); setError(null); setEditing(true) } }
  const tagInput = <input className="key-tag-input" aria-label="标签" autoFocus value={tagText} readOnly={tagBusy} onClick={event => event.stopPropagation()} onChange={event => setTagText(event.target.value)} onBlur={cancelTag} onKeyDown={event => { if (event.key === 'Enter' && isComposing(event)) return; if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void saveTag() } if (event.key === 'Escape') { event.stopPropagation(); cancelTag() } }} />
  const shared = Boolean(item && !item.isOwner && item.sources.some(source => source.kind === 'team'))
  return <div ref={rowRef} id={props.domId} tabIndex={props.domId ? -1 : undefined} data-new-key-row={!item ? props.envName : undefined} className={`key-value-row${props.picked ? ' picked' : ''}${props.active ? ' active' : ''}${!item && props.missing ? ' new-value' : ''}`} role="group" aria-label={`${props.envName}，${props.awaitingConsent ? '待允许' : props.active ? '正在使用' : '未使用'}`} onFocusCapture={() => { pointerLeave.current = false }} onBlur={event => {
    if (!existing && pointerLeave.current) { pointerLeave.current = false; return }
    if (document.hasFocus() && editing && !event.currentTarget.contains(event.relatedTarget) && (existing || event.relatedTarget instanceof Node && document.contains(event.relatedTarget))) leaveRef.current()
  }}>
    <div className="key-value-controls">
      <div className={`key-value-pill${shared ? ' team-shared' : ''}${owner ? ' editable' : ''}${editing ? ' editing' : ''}`} onClick={owner ? startEditing : undefined}>
        {/* Read-only keeps focus during an update. */}
        {editing ? <input type="password" aria-label={`${props.envName} 的新值`} autoFocus={Boolean(item || props.draft)} autoComplete="new-password" value={value} disabled={disabled || busy && !item} readOnly={busy} onChange={event => { if (!busy) setValue(event.target.value) }} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} onKeyDown={event => {
          if (event.key === 'Enter' && isComposing(event)) return
          if (event.key === 'Enter') { event.preventDefault(); void save() }
          if (event.key === 'Escape' && !busy) { event.stopPropagation(); cancel() }
        }} placeholder={item ? '输入新值替换旧值，放弃输入维持原值' : '粘贴值，回车保存'} /> : <>
          {owner ? <button type="button" className="key-value-mask" disabled={disabled || busy} aria-label={`编辑 ${props.envName} 的这个值`} onClick={startEditing}>{maskedValueLabel(item!)}</button> : <span className="key-value-mask" role="img" aria-label={`${props.envName} 的遮挡值`}>{maskedValueLabel(item!)}</span>}
          <div className="key-value-meta">
            {owner ? <>{item && item.syncState !== 'synced' && <span className="chip">仅本机</span>}{item?.uploadError && <span className="chip chip-warn" title={keyError(item.uploadError)}>上传失败</span>}
              {tagIndex === null && <button type="button" className="key-add-tag" disabled={disabled || busy || tagBusy || tags.length >= 3} onClick={event => { event.stopPropagation(); startTag(tags.length) }}>+ 标签</button>}
              {tags.map((tag, index) => tagIndex === index ? <span key={index}>{tagInput}</span> : <button type="button" className="chip chip-ok key-custom-tag" key={index} disabled={disabled || busy || tagBusy} aria-label={`编辑标签 ${tag}`} onClick={event => { event.stopPropagation(); startTag(index) }}>{tag}</button>)}
              {tagIndex === tags.length && tagInput}
            </> : item && <KeyProvider item={item} />}
          </div>
        </>}
        {props.awaitingConsent && <button type="button" className="chip chip-accent key-consent" disabled={busy || props.chooseDisabled} aria-label="允许使用这个值" onClick={event => { event.stopPropagation(); if (props.onAllow) props.onAllow(); else props.onSelect(true) }}>待允许</button>}
      </div>
      <div className="key-row-actions">
        {owner && item && <>
          {!context.local && item.syncState === 'synced' && <button type="button" className="ico-btn" disabled={disabled || busy} title="共享这个值" aria-label={`共享 ${props.envName} 的这个值`} onClick={() => props.onAction('share', item)}><Icon name="share" size={14} /></button>}
          <button type="button" className="ico-btn key-row-delete" disabled={disabled || busy} title="删除这个值" aria-label={`删除 ${props.envName} 的这个值`} onClick={() => props.onAction('delete', item)}><Icon name="circle-minus" size={14} /></button>
        </>}
      </div>
      <button type="button" className={`key-row-handle${props.picked ? ' picked' : ''}${props.active ? ' active' : ''}${!item && props.missing ? ' missing' : ''}`} data-key-id={item?.keyId} data-env-name={props.envName} data-line-env={props.active || !item && props.missing ? props.envName : undefined} data-missing-env={!item && props.missing ? props.envName : undefined} data-line-state={props.awaitingConsent ? 'consent' : item ? 'flow' : 'warning'} disabled={!item || busy || props.chooseDisabled} aria-pressed={props.picked} aria-label={props.handleLabel ?? (item && !props.active ? '切换到这个值' : `${props.envName}，${props.awaitingConsent ? '待允许' : props.active ? '正在使用这个值' : '新值触点'}`)} onClick={event => props.onSelect(event.detail === 0)} onPointerDown={props.onDrag}
        onMouseMove={event => props.onHint(event.buttons === 0 ? { x: event.clientX, y: event.clientY } : null)} onMouseLeave={() => props.onHint(null)} onBlur={() => props.onHint(null)} onFocus={event => {
          if (!event.currentTarget.matches(':focus-visible')) return
          const box = event.currentTarget.getBoundingClientRect()
          props.onHint({ x: box.left + box.width / 2 + 8, y: box.top + box.height / 2 })
        }}><span className="key-row-dot" aria-hidden="true" /></button>
    </div>
    {error && <div className={item ? 'banner banner-error' : 'key-value-error'} role="alert" title={error}>{error}</div>}
    {editing && item && item.revision !== revision && <button type="button" className="btn btn-soft" disabled={disabled || busy} onClick={() => setRevision(item.revision)}>已核对新修订，保留输入继续保存</button>}
  </div>
}


type CardEvents = Pick<HTMLAttributes<HTMLDivElement>, 'onPointerEnter' | 'onPointerLeave' | 'onFocusCapture' | 'onBlurCapture'>
export function KeyVariableCard({ envName, missing, disabled, count, purpose, ariaLabel, dimmed, events, onAdd, children }: { envName: string; missing: boolean; disabled: boolean; count?: number; purpose?: ReactNode; ariaLabel?: string; dimmed?: boolean; events?: CardEvents; onAdd: () => void; children: ReactNode }) {
  return <div data-variable={envName} className={`key-variable-card${missing ? ' missing' : ''}${dimmed ? ' dimmed' : ''}`} role="group" aria-label={ariaLabel ?? envName} {...events}>
    <div className="key-variable-header">
      <span className="key-variable-icon"><Icon name="key-round" size={14} /></span>
      <div className={purpose ? 'key-variable-title has-purpose' : 'key-variable-title'}><code>{envName}</code>{purpose && <div className="key-purpose-field">{purpose}</div>}</div>
      {count !== undefined && <span className="key-variable-count">{count} 个值</span>}
      <button type="button" className="ico-btn var-add" title={`给 ${envName} 添加一个值`} aria-label={`给 ${envName} 添加一个值`} disabled={disabled} onClick={onAdd}><Icon name="plus" size={14} /></button>
    </div>{children}
  </div>
}

export function useKeyHandleHint(area: RefObject<HTMLDivElement>) {
  const [hint, setHint] = useState<(HintPoint & { keyId: string; envName: string }) | null>(null)
  const hideHint = (): void => setHint(null)
  useEffect(() => {
    window.addEventListener('resize', hideHint)
    return () => window.removeEventListener('resize', hideHint)
  }, [])
  const showHint = (point: HintPoint | null, key: UnifiedKey): void => {
    const box = area.current?.getBoundingClientRect()
    setHint(point && box ? { keyId: key.keyId, envName: key.envName, x: point.x - box.left + 14, y: point.y - box.top - 14 } : null)
  }
  return { hint, showHint, hideHint }
}
export function KeyHandleHint({ point, children }: { point: HintPoint; children: ReactNode }) {
  return <div className="key-handle-hint" role="tooltip" aria-hidden="true" style={{ left: point.x, top: point.y }}>{children}</div>
}
export type KeyDrag = HintPoint & { keyId: string; envName: string }
type MeasuredLine = KeyGraphConnection & { x: number; y: number; endX: number; endY: number }
function curve(x: number, y: number, endX: number, endY: number): string {
  const bend = Math.max(0, (endX - x) / 2)
  return `M ${x} ${y} C ${x + bend} ${y}, ${endX - bend} ${endY}, ${endX} ${endY}`
}
// Click a line to select it; Delete/Backspace removes that connection, Escape or any other click deselects.
export function useLineSelection(connections: KeyGraphConnection[], onDelete: (line: KeyGraphConnection) => void) {
  const [selected, setSelected] = useState<string | null>(null)
  const latest = useRef({ connections, onDelete }); latest.current = { connections, onDelete }
  useEffect(() => { if (selected && !connections.some(line => line.id === selected)) setSelected(null) }, [connections, selected])
  useEffect(() => {
    if (!selected) return
    const key = (event: globalThis.KeyboardEvent): void => {
      if (editableKeyTarget(document.activeElement)) return
      if (event.key === 'Escape') { event.preventDefault(); setSelected(null) }
      if (event.key !== 'Delete' && event.key !== 'Backspace') return
      event.preventDefault()
      const line = latest.current.connections.find(line => line.id === selected)
      setSelected(null)
      if (line) latest.current.onDelete(line)
    }
    const down = (event: globalThis.PointerEvent): void => { if (!(event.target as { closest?: (selector: string) => unknown } | null)?.closest?.('.key-edge-hit')) setSelected(null) }
    document.addEventListener('keydown', key); document.addEventListener('pointerdown', down)
    return () => { document.removeEventListener('keydown', key); document.removeEventListener('pointerdown', down) }
  }, [selected])
  return { selectedLine: selected, selectLine: setSelected }
}
export function KeyLines({ area, column, skillColumn, connections, signature, drag, picked, focusedEnv, selectedLine, onSelectLine }: { area: RefObject<HTMLDivElement>; column: RefObject<HTMLDivElement>; skillColumn: RefObject<HTMLDivElement>; connections: KeyGraphConnection[]; signature: string; drag: KeyDrag | null; picked?: string | null; focusedEnv?: string | null; selectedLine?: string | null; onSelectLine?: (id: string) => void }) {
  const [lines, setLines] = useState<MeasuredLine[]>([])
  const [revealed, setRevealed] = useState(true)
  const lastFocus = useRef(focusedEnv)
  const latestConnections = useRef(connections); latestConnections.current = connections
  const remeasure = useRef<(() => void) | null>(null)
  const handleLookup = useRef(new Map<string | undefined, HTMLButtonElement>())
  useEffect(() => {
    if (lastFocus.current === focusedEnv) return
    lastFocus.current = focusedEnv
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setRevealed(true); return }
    setRevealed(false)
    const timer = window.setTimeout(() => setRevealed(true), 120)
    return () => window.clearTimeout(timer)
  }, [focusedEnv])
  useEffect(() => {
    const root = area.current, scroll = column.current, right = skillColumn.current
    if (!root || !scroll || !right) return
    let frame = 0
    const moving = new Set<EventTarget>()
    const cards = Array.from(right.querySelectorAll<HTMLElement>('[data-key-skill-id]'))
    const handles = Array.from(scroll.querySelectorAll<HTMLButtonElement>('.key-row-handle'))
    const byKey = new Map(handles.filter(handle => handle.dataset.keyId).map(handle => [handle.dataset.keyId, handle]))
    handleLookup.current = byKey
    const byMissing = new Map(handles.filter(handle => handle.dataset.missingEnv).map(handle => [handle.dataset.missingEnv, handle]))
    const ends = new Map(cards.map(card => [card.dataset.keySkillId, card.querySelector<HTMLElement>('.key-skill-handle')]))
    const measure = (): void => {
      frame = 0
      const box = root.getBoundingClientRect(), leftBox = scroll.getBoundingClientRect(), rightBox = right.getBoundingClientRect()
      const next = latestConnections.current.flatMap(connection => {
        const handle = connection.keyId ? byKey.get(connection.keyId) : byMissing.get(connection.envName)
        const end = ends.get(connection.targetId)
        if (!handle || !end) return []
        const from = handle.getBoundingClientRect(), to = end.getBoundingClientRect()
        return [{ ...connection, x: from.left + from.width / 2 - box.left, y: Math.min(leftBox.bottom, Math.max(leftBox.top, from.top + from.height / 2)) - box.top, endX: to.left + to.width / 2 - box.left, endY: Math.min(rightBox.bottom, Math.max(rightBox.top, to.top + to.height / 2)) - box.top }]
      })
      setLines(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
      if (moving.size || right.getAnimations?.({ subtree: true }).some(animation => animation.playState === 'running')) schedule()
    }
    const schedule = (): void => { if (!frame) frame = requestAnimationFrame(measure) }
    remeasure.current = schedule
    const transition = (event: TransitionEvent): void => {
      if (event.propertyName !== 'transform' || !event.target) return
      if (event.type === 'transitionrun') moving.add(event.target); else moving.delete(event.target)
      schedule()
    }
    const observer = new ResizeObserver(schedule)
    for (const element of [root, scroll, right, ...scroll.children, ...cards]) observer.observe(element)
    scroll.addEventListener('scroll', schedule, { passive: true }); right.addEventListener('scroll', schedule, { passive: true })
    right.addEventListener('key-graph-layout', schedule)
    right.addEventListener('transitionrun', transition); right.addEventListener('transitionend', transition); right.addEventListener('transitioncancel', transition)
    window.addEventListener('resize', schedule); schedule()
    return () => {
      cancelAnimationFrame(frame); observer.disconnect(); scroll.removeEventListener('scroll', schedule); right.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule)
      remeasure.current = null
      handleLookup.current.clear()
      right.removeEventListener('key-graph-layout', schedule)
      right.removeEventListener('transitionrun', transition); right.removeEventListener('transitionend', transition); right.removeEventListener('transitioncancel', transition)
    }
  }, [area, column, skillColumn, signature])
  useEffect(() => { remeasure.current?.() }, [connections])
  const rootBox = drag && area.current?.getBoundingClientRect()
  const handle = drag && handleLookup.current.get(drag.keyId)
  const from = handle && handle.getBoundingClientRect()
  const bounds = drag && column.current?.getBoundingClientRect()
  return <svg className="key-graph-lines" aria-hidden="true">
    {lines.map(line => {
      const d = curve(line.x, line.y, line.endX, line.endY), hidden = !revealed || Boolean(focusedEnv && line.envName !== focusedEnv)
      return <g key={line.id}>
        <path d={d} className={`key-edge-${line.state}${picked && line.keyId !== picked ? ' dimmed' : ''}${hidden ? ' hidden' : ''}${selectedLine === line.id ? ' selected' : ''}`} />
        {onSelectLine && !hidden && !drag && <path d={d} className="key-edge-hit" data-line-id={line.id} onPointerDown={event => { event.stopPropagation(); onSelectLine(line.id) }}><title>点击选中，按 Delete 取消连接</title></path>}
      </g>
    })}
    {drag && rootBox && from && bounds && <path className="key-edge-consent" d={curve(from.left + from.width / 2 - rootBox.left, Math.min(bounds.bottom, Math.max(bounds.top, from.top + from.height / 2)) - rootBox.top, drag.x - rootBox.left, Math.min(bounds.bottom, Math.max(bounds.top, drag.y)) - rootBox.top)} />}
  </svg>
}

export function KeySkillCard({ target, missing = graphHasMissing(target.envNames, target.rows), hint, blocked = false, onOpen, onPick, onRetry }: { target: KeyGraphTarget; missing?: boolean; hint?: string; blocked?: boolean; onOpen?: () => void; onPick?: () => void; onRetry?: () => void }) {
  const undeclared = !target.envNames.length && !target.error
  const className = `key-skill-card${missing ? ' missing' : ''}${onPick ? ' eligible' : ''}${blocked ? ' blocked' : ''}${undeclared ? ' undeclared' : ''}`
  const label = `${target.skill.name}，${target.error ? '钥匙关系读取失败' : undeclared ? '未声明钥匙' : missing ? '有变量未配置' : target.rows.some(row => row.state === 'needs_consent') ? '待允许' : '已配置'}`
  const subtitle = hint ?? (undeclared ? [target.skill.displayName, '未声明钥匙'].filter(Boolean).join(' · ') : target.skill.displayName)
  return <div data-key-skill-id={graphSkillId(target.skill)} className={className} role="group" aria-label={label} aria-busy={target.loading}>
    {onOpen && <button type="button" className="key-skill-pick" aria-label={onPick ? `${label}，${hint ?? '点击改用选中的值'}` : hint ? `${label}，${hint}` : label} aria-disabled={!onPick} tabIndex={onPick ? 0 : -1} onClick={onPick} />}
    <span className="key-skill-handle" aria-hidden="true" /><SkillAvatarIcon avatarUrl={target.skill.avatarUrl} size={32} /><div>
      {onOpen ? <button type="button" className="key-skill-name" onClick={onOpen}><code>{target.skill.name}</code></button> : <code>{target.skill.name}</code>}
      <span className={hint && onPick ? 'key-skill-hint' : undefined}>{subtitle}</span>
      {target.error && <><span className="key-skill-error" title={target.error}>钥匙关系读取失败</span><button type="button" className="link-button" onClick={onRetry}>重试</button></>}
    </div>
  </div>
}

export function KeySkillColumn({ column, spread = false, signature, focusedEnv, showAll = false, events, children }: { column: RefObject<HTMLDivElement>; spread?: boolean; signature: string; focusedEnv?: string | null; showAll?: boolean; events?: Pick<HTMLAttributes<HTMLDivElement>, 'onPointerEnter' | 'onPointerLeave'>; children: ReactNode }) {
  const [layout, setLayout] = useState<{ height: number; positions: Record<string, number> }>({ height: 0, positions: {} })
  // While a value is being placed every Skill stays, so undeclared ones can take it too.
  const items = Children.toArray(children).map((child, index) => {
    const target = isValidElement<{ target?: KeyGraphTarget }>(child) ? child.props.target : undefined
    return { child, id: target ? graphSkillId(target.skill) : String(index), hidden: Boolean(!showAll && focusedEnv && target && !target.envNames.includes(focusedEnv)) }
  })
  const visibility = useRef(items); visibility.current = items
  const visibilitySignature = JSON.stringify(items.map(item => [item.id, item.hidden]))
  useEffect(() => {
    const root = column.current
    if (!spread || !root) return
    let frame = 0
    const cards = Array.from(root.querySelectorAll<HTMLElement>('[data-key-skill-id]'))
    const measure = (): void => {
      frame = 0
      const measured = keySkillLayout(cards.map(card => ({ id: card.dataset.keySkillId!, height: card.offsetHeight, visible: !visibility.current.find(item => item.id === card.dataset.keySkillId)?.hidden })), root.clientHeight)
      setLayout(previous => {
        const next = { height: measured.height, positions: { ...previous.positions, ...measured.positions } }
        return JSON.stringify(previous) === JSON.stringify(next) ? previous : next
      })
    }
    const schedule = (): void => { if (!frame) frame = requestAnimationFrame(measure) }
    const observer = new ResizeObserver(schedule)
    for (const element of [root, ...cards]) observer.observe(element)
    schedule()
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [column, spread, signature, visibilitySignature])
  useEffect(() => { if (spread && column.current && !showAll) column.current.scrollTop = 0 }, [column, spread, focusedEnv, showAll])
  // Transforms do not trigger ResizeObserver; notify the overlay after layout commits.
  useEffect(() => { if (spread) column.current?.dispatchEvent(new Event('key-graph-layout')) }, [column, spread, layout])
  return <div className={`key-skill-column${spread ? ' spread' : ''}`} ref={column} {...events}>{spread ? <div className="key-skill-stack" style={{ height: layout.height || undefined }}>{items.map(({ child, id, hidden }, index) => <div key={id} className={`key-skill-slot${hidden ? ' hidden' : ''}`} aria-hidden={hidden || undefined} ref={element => { if (element) element.inert = hidden }} style={{ transform: `translateY(${layout.positions[id] ?? index * 84}px)` }}>{child}</div>)}</div> : children}</div>
}

type ConnectionOptions = { context: UnifiedKeyContext; keys: UnifiedKey[]; targets: KeyGraphTarget[]; mode: 'switch' | 'assign'; disabled: boolean; onChanged: () => void | Promise<unknown>; onError: (error: string) => void; onConsent: (target: KeyGraphTarget, row: KeyResolution, keyId: string) => void; onPicked?: (keyId: string, keyboard: boolean) => void; onSettled?: (keyId: string) => void; onDeclare?: (target: KeyGraphTarget, envName: string) => Promise<void>; onAssigned?: (target: KeyGraphTarget, envName: string, declared: boolean) => void; onPlace?: (targetId: string, envName: string, keyId: string | null) => void }
export function useKeyConnections(options: ConnectionOptions) {
  const latest = useRef(options); latest.current = options
  const flight = useRef(false), dragged = useRef(false), start = useRef<KeyDrag | null>(null)
  const [busy, setBusy] = useState(false), [picked, setPicked] = useState<string | null>(null), [drag, setDrag] = useState<KeyDrag | null>(null)
  const pickedRef = useRef(picked); pickedRef.current = picked
  const select = async (targetId: string, keyId: string): Promise<void> => {
    const current = latest.current, target = current.targets.find(target => graphSkillId(target.skill) === targetId)
    if (flight.current || current.disabled || !target) return
    const declare = Boolean(current.onDeclare && current.mode === 'assign' && declarableKeyTarget(keyId, target, current.keys))
    if (!declare && !eligibleKeyTarget(keyId, target, current.keys)) return
    const key = current.keys.find(key => key.keyId === keyId)!
    const row = target.rows.find(row => row.envName === key.envName)
    if (!declare && graphConnectionKeyId(row) === keyId) {
      if (row?.state === 'needs_consent') current.onConsent(target, row, keyId)
      setPicked(null); current.onSettled?.(keyId); return
    }
    flight.current = true; setBusy(true); current.onError('')
    // Draw the new line before any write; the reload afterwards runs in the background.
    current.onPlace?.(targetId, key.envName, keyId); setPicked(null)
    try {
      if (declare) await current.onDeclare!(target, key.envName)
      const next = await selectSkillKey(current.context.space, current.context.accountUserId, targetId, key.envName, keyId)
      const permission = next.find(row => row.envName === key.envName)
      if (permission?.state === 'needs_consent') current.onConsent(target, permission, keyId)
      current.onAssigned?.(target, key.envName, declare)
      void Promise.resolve(current.onChanged()).catch((refreshError: unknown) => current.onError(keyError(refreshError)))
    } catch (e: unknown) {
      current.onPlace?.(targetId, key.envName, null)
      current.onError(keyError(e))
      if (keyErrorNeedsSync(e)) { try { await syncUnifiedKeys(current.context.space, current.context.accountUserId) } catch { /* Keep the selected value until a successful refresh. */ }; try { await current.onChanged() } catch (refreshError: unknown) { current.onError(keyError(refreshError)) } }
    } finally { flight.current = false; setBusy(false); current.onSettled?.(keyId) }
  }
  const selectRef = useRef(select); selectRef.current = select
  const activeDrag = drag !== null
  useEffect(() => {
    const origin = start.current
    if (!activeDrag || !origin) return
    let frame = 0, point = { x: origin.x, y: origin.y }
    const move = (event: globalThis.PointerEvent): void => {
      if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 4) dragged.current = true
      point = { x: event.clientX, y: event.clientY }
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; setDrag({ ...origin, ...point }) })
    }
    const stop = (): void => { cancelAnimationFrame(frame); start.current = null; setDrag(null) }
    const finish = (event: globalThis.PointerEvent): void => {
      stop()
      if (!dragged.current) return
      const element = document.elementFromPoint(event.clientX, event.clientY)
      const current = latest.current
      if (current.mode === 'assign') {
        const target = element?.closest<HTMLElement>('[data-key-skill-id]')
        if (target?.dataset.keySkillId) void selectRef.current(target.dataset.keySkillId, origin.keyId)
      } else {
        const handle = element?.closest<HTMLButtonElement>('.key-row-handle')
        const key = current.keys.find(key => key.keyId === handle?.dataset.keyId)
        if (handle && !handle.disabled && key?.envName === origin.envName && key.keyId !== origin.keyId) void selectRef.current(graphSkillId(current.targets[0].skill), key.keyId)
      }
    }
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', finish); document.addEventListener('pointercancel', stop)
    return () => { stop(); document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', finish); document.removeEventListener('pointercancel', stop) }
  }, [activeDrag])
  useEffect(() => {
    const cancel = (event: globalThis.KeyboardEvent): void => { if (event.key === 'Escape' && (pickedRef.current || start.current)) { event.preventDefault(); event.stopPropagation(); setPicked(null); setDrag(null); start.current = null } }
    document.addEventListener('keydown', cancel)
    return () => document.removeEventListener('keydown', cancel)
  }, [])
  useEffect(() => { if (picked && !options.keys.some(key => key.keyId === picked)) setPicked(null) }, [picked, options.keys])
  const choose = (keyId: string, keyboard = false): void => {
    const wasDragged = dragged.current; dragged.current = false
    if (!keyboard && wasDragged) return
    if (latest.current.disabled || flight.current) return
    if (latest.current.mode === 'assign') { setPicked(previous => previous === keyId ? null : keyId); if (pickedRef.current !== keyId) latest.current.onPicked?.(keyId, keyboard) }
    else if (latest.current.targets[0]) void selectRef.current(graphSkillId(latest.current.targets[0].skill), keyId)
  }
  const startDrag = (event: PointerEvent<HTMLButtonElement>, keyId: string): void => {
    dragged.current = false
    const current = latest.current, key = current.keys.find(key => key.keyId === keyId)
    if (event.button !== 0 || !key || current.disabled || flight.current) return
    if (current.mode === 'switch' && !current.targets.some(target => eligibleKeyTarget(keyId, target, current.keys) && graphConnectionKeyId(target.rows.find(row => row.envName === key.envName)) === keyId)) return
    event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId)
    start.current = { keyId, envName: key.envName, x: event.clientX, y: event.clientY }; setDrag(start.current)
  }
  return { busy, picked, drag, choose, startDrag, cancel: (): void => { setPicked(null); setDrag(null); start.current = null; dragged.current = false }, assign: (targetId: string): void => { if (picked) void selectRef.current(targetId, picked) } }
}
