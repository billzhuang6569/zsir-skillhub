import MotionPresence, { MotionSurface } from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { Children, isValidElement, useEffect, useMemo, useRef, useState, type FormEvent, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, type PointerEvent } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { createUnifiedKey, createUnifiedKeyFromExisting, updateUnifiedKey, selectSkillKey, syncUnifiedKeys, setUnifiedKeyTags, declareSkillEnv, readSkillEnvDeclaration, detectEnvVarSuggestions, type UnifiedKey, type UnifiedKeyContext, type KeyResolution, type EnvDeclaration, type EnvDeclarationSnapshot, type EnvSuggestion } from '../lib/tauri.js'
import { canEditKey, copyableExistingKeyChoices, maskedValueLabel, graphConnectionKeyId, graphConnectionSignature, graphConnections, graphHasMissing, graphSkillId, eligibleKeyTarget, declarableKeyTarget, editableKeyTarget, keySkillLayout, type KeyGraphConnection, type KeyGraphTarget } from '../lib/key-graph.js'
import { keyError, keyErrorNeedsSync } from '../lib/unified-keys.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { KeyProvider, KeySelectionDialog } from './UnifiedKeys.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import { CATEGORY_DRAG_PX, HOLD_REVEAL_MS, HOLD_TOTAL_MS } from '../lib/category-order.js'
import KeyTeamShare from './KeyTeamShare.js'
import './KeyValuePanel.css'
import { createPortal } from 'react-dom'

function isComposing(event: ReactKeyboardEvent<HTMLInputElement>): boolean {
  return Boolean(event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229 || event.keyCode === 229)
}

export function KeyPurpose({ envName, purpose, disabled, title, note, onEditingChange, onSave }: { envName: string; purpose: string; disabled: boolean; title?: string; note?: string; onEditingChange?: (editing: boolean) => void; onSave: (description: string) => Promise<boolean> }) {
  useI18n()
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
    if (disabled) { setError(t("Unable to save the purpose. Wait for declarations to load and try again.")); return }
    if (value === purpose && !error) { setEditing(false); return }
    flight.current = true; setBusy(true); setError(null)
    try { if (await onSave(value)) setEditing(false); else setError(t("Purpose was not saved. Check the message and try again.")) }
    catch (e: unknown) { setError(keyError(e)) }
    finally { flight.current = false; setBusy(false) }
  }
  return <>{editing ? <><input className="key-purpose-input" autoFocus maxLength={500} aria-label={t("{envName} purpose", { envName: envName })} value={value} disabled={disabled && !busy} readOnly={busy} onChange={event => setValue(event.target.value)} onBlur={() => { void save() }} onKeyDown={event => {
    if (event.key === 'Enter' && isComposing(event)) return
    if (event.key === 'Enter') { event.preventDefault(); void save() }
    if (event.key === 'Escape') { event.stopPropagation(); cancelled.current = true; setValue(purpose); setEditing(false) }
  }} />{error && <span className="banner banner-error" role="alert">{error}</span>}</> : <button type="button" className="key-purpose" title={title} aria-label={t("{envName} purpose: {value2}", { envName: envName, value2: purpose || 'Not set' })} aria-disabled={disabled} onClick={event => { if (event.detail === 0) startEditing() }} onDoubleClick={startEditing}><span>{t("Used for")} {purpose || '…'}</span>{!disabled && <Icon name="pencil" size={12} />}</button>}{note && <span className="key-purpose-note" role="status">{note}</span>}</>
}

// Disconnecting a line removes that variable from the Skill's real SKILL.md declaration; undo puts the entry and value back.
export async function removeKeyDeclaration(context: UnifiedKeyContext, skillId: string, envName: string): Promise<{ updated: LocalSkill; entry: EnvDeclaration } | null> {
  const requireCurrent = (): void => { if (!keyContextCurrent(context)) throw new Error(t("Account or space changed. Return to the original space and try again.")) }
  requireCurrent()
  const snapshot = await readSkillEnvDeclaration(skillId)
  requireCurrent()
  if (snapshot.state === 'invalid') throw new Error(t("This Skill has an invalid key declaration. Fix it before disconnecting."))
  const entry = snapshot.entries.find(item => item.key === envName)
  if (!entry) return null
  const updated = await declareSkillEnv(skillId, snapshot.entries.filter(item => item.key !== envName), snapshot.contentSha256)
  requireCurrent()
  return { updated, entry }
}
export async function restoreKeyDeclaration(context: UnifiedKeyContext, skillId: string, entry: EnvDeclaration, keyId?: string): Promise<LocalSkill | null> {
  if (!keyContextCurrent(context)) throw new Error(t("Account or space changed. Unable to undo."))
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

// Browser validation bubbles follow the OS language; use consistent English copy.
function chineseValidity(formatMessage = ''): { onInvalid: (event: FormEvent<HTMLInputElement>) => void; onInput: (event: FormEvent<HTMLInputElement>) => void } {
  return {
    onInvalid: event => { const input = event.currentTarget; input.setCustomValidity(input.validity.valueMissing ? t("Please fill out this field") : formatMessage || t("Please use the required format")) },
    onInput: event => event.currentTarget.setCustomValidity(''),
  }
}
function KEY_NAME_MESSAGE() { return t("Start with an uppercase letter; use only uppercase letters, numbers, and underscores, e.g. FAL_API_KEY") }
export function KeyNewVariableCard({ context, skill, canManage = true, disabled, onCancel, onDone }: { context: UnifiedKeyContext; skill?: LocalSkill; canManage?: boolean; disabled: boolean; onCancel: () => void; onDone: (key: UnifiedKey, updated?: LocalSkill) => void }) {
  useI18n()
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
    if (!purposeTyped.current) { const description = skill?.envDeps.find(dep => dep.key === next)?.description; setPurpose(description && !['\u7531\u7528\u6237\u624b\u52a8\u6dfb\u52a0', '\u7531 SkillHub \u9759\u6001\u5206\u6790\u68c0\u6d4b'].includes(description) ? description : '') }
  }
  const requireCurrent = (): void => { if (!keyContextCurrent(context)) throw new Error(t("Account or space changed. Saved changes remain in the original account; switch back to view them.")) }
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
  return <><form ref={card} noValidate className="key-variable-card key-new-variable-card" aria-label={t("Add a new key")} aria-busy={busy} onSubmit={event => { event.preventDefault(); if (!imeEnter.current) void save(false, true) }} onFocusCapture={() => { pointerLeave.current = false; skipBlur.current = false }} onBlur={event => {
    if (skipBlur.current || pointerLeave.current) { skipBlur.current = false; pointerLeave.current = false; return }
    if (document.hasFocus() && event.relatedTarget instanceof Node && document.contains(event.relatedTarget) && !event.currentTarget.contains(event.relatedTarget)) leave.current()
  }} onKeyDown={event => {
    if (event.key !== 'Escape') return
    event.preventDefault(); event.stopPropagation()
    if (flight.current) return
    if (empty) remove()
    else { skipBlur.current = true; const active = document.activeElement as HTMLElement | null; if (active && card.current?.contains(active)) active.blur() }
  }}>
    <div className="key-variable-header"><span className="key-variable-icon"><Icon name="key-round" size={14} /></span><div className="key-new-fields"><div className="key-new-name"><input ref={nameInput} autoFocus className="key-name-input" aria-label={t("Variable name")} aria-invalid={validate && !nameValid || undefined} placeholder={t("Variable name, e.g. FAL_API_KEY")} required pattern="[A-Z][A-Z0-9_]{0,99}" {...chineseValidity(KEY_NAME_MESSAGE())} readOnly={busy || frozen} value={name} onKeyDown={saveOnEnter} onChange={event => chooseName(event.target.value)} /></div><label className="key-new-purpose"><span>{t("Used for")}</span><input className="key-purpose-input" aria-label={t("Purpose")} placeholder={t("Enter a purpose")} maxLength={500} readOnly={busy || frozen} value={purpose} onKeyDown={saveOnEnter} onChange={event => { purposeTyped.current = true; setPurpose(event.target.value) }} /></label></div></div>
    {undeclared.length > 0 && <div className="key-detected-names key-new-suggestions">{undeclared.map(item => <button type="button" className="chip" key={item.key} title={item.evidence.join('; ')} disabled={disabled || busy || frozen} onClick={() => chooseName(item.key)}>{item.key}</button>)}</div>}
    <div className="key-value-row"><div className="key-value-controls"><div className={`key-value-pill editing${validate && !valueValid ? ' invalid' : ''}`}><input type="password" aria-label={t("New key value")} aria-invalid={validate && !valueValid || undefined} placeholder={t("Paste a value and press Enter to save")} autoComplete="new-password" required={!created.current} {...chineseValidity()} readOnly={busy || Boolean(created.current)} value={value} onChange={event => setValue(event.target.value)} onKeyDown={saveOnEnter} /></div><div className="key-row-actions" /><span className="key-row-handle missing" aria-hidden="true"><span className="key-row-dot" /></span></div></div>
    {copyRequired && <div className="banner banner-info">{t("The original Skill’s declarations are maintained by its author. Your copy is maintained separately, does not update with the original, and does not inherit key selections or permissions. This creates a new key and selects it for the copy.")}{copyHint && <span className="key-purpose-note" role="status">{t("Click “Create personal copy and save” to finish.")}</span>}<button type="button" className="btn btn-primary" disabled={disabled || busy || !snapshot} onClick={() => { void save(true) }}>{t("Create personal copy and save")}</button></div>}
    {error && <div className="key-new-error" role="alert" title={error}><span>{error}</span>{skillId && !snapshot && <button type="button" className="link-button" disabled={busy} onClick={() => { void retryRead() }}>{t("Reload")}</button>}</div>}
  </form><MotionPresence>{consent && created.current && skillId && <KeySelectionDialog context={context.keys.some(key => key.keyId === created.current!.keyId) ? context : { ...context, keys: [...context.keys, created.current] }} skillId={written.current ? graphSkillId(written.current) : skillId} row={consent} initialKeyId={created.current.keyId} onClose={finish} onDone={finish} />}</MotionPresence></>
}

export type HintPoint = { x: number; y: number }
export function useGraphConnections(targets: KeyGraphTarget[], keys: UnifiedKey[]): KeyGraphConnection[] {
  const latest = useRef({ targets, keys }); latest.current = { targets, keys }
  const signature = graphConnectionSignature(targets, keys)
  return useMemo(() => graphConnections(latest.current.targets, latest.current.keys), [signature])
}
export type ValueProps = { context: UnifiedKeyContext; item?: UnifiedKey; envName: string; active: boolean; missing: boolean; awaitingConsent: boolean; disabled: boolean; chooseDisabled: boolean; draft: boolean; skillId?: string; picked?: boolean; handleLabel?: string; domId?: string; inspector?: { organizing: boolean; startOrganizing: () => void; focusTeamId?: string }; onCreated?: (key: UnifiedKey) => Promise<void>; onEditingChange?: (editing: boolean) => void; onAllow?: () => void; onConsent: (row: KeyResolution, keyId: string) => void; onDone: () => void; onRefresh: () => void; onCancel: () => void; onAction: (action: 'share' | 'delete', key: UnifiedKey) => void; onSelect: (keyboard?: boolean) => void; onDrag: (event: PointerEvent<HTMLButtonElement>) => void; onHint: (point: HintPoint | null) => void }

function InspectorValueButton({ item, active, permission, disabled, canOrganize, organizing, label, onOrganize, onActivate, children }: {
  item: UnifiedKey; active: boolean; permission: boolean; disabled: boolean; canOrganize: boolean; organizing: boolean
  label: string; onOrganize: () => void; onActivate: (keyboard: boolean) => void; children: ReactNode
}) {
  const [holding, setHolding] = useState(false)
  const timers = useRef<number[]>([])
  const press = useRef<{ id: number; x: number; y: number } | null>(null)
  const suppressClick = useRef(false)
  const cancel = (): void => {
    timers.current.forEach(timer => window.clearTimeout(timer))
    timers.current = []
    press.current = null
    setHolding(false)
  }
  useEffect(() => {
    window.addEventListener('blur', cancel)
    window.addEventListener('scroll', cancel, true)
    return () => {
      timers.current.forEach(timer => window.clearTimeout(timer))
      window.removeEventListener('blur', cancel)
      window.removeEventListener('scroll', cancel, true)
    }
  }, [])
  useEffect(() => { if (disabled) cancel() }, [disabled])
  return <button type="button" className={`key-value-pill inspector-value-button${holding ? ' holding' : ''}${organizing ? ' organizing' : ''}`}
    aria-pressed={active} aria-label={label} aria-keyshortcuts={canOrganize ? 'F2' : undefined}
    title={permission ? t('Permission needed') : organizing ? t('Edit this value') : canOrganize ? t('Click to use. Hold to organize.') : t('Switch to this value')}
    disabled={disabled}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) { cancel(); return }
      suppressClick.current = false
      if (!canOrganize || organizing) return
      event.currentTarget.focus({ preventScroll: true })
      press.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
      timers.current = [
        window.setTimeout(() => { suppressClick.current = true; setHolding(true) }, HOLD_REVEAL_MS),
        window.setTimeout(() => { cancel(); onOrganize(); window.navigator?.vibrate?.(8) }, HOLD_TOTAL_MS),
      ]
    }}
    onPointerMove={event => {
      const down = press.current
      if (down?.id === event.pointerId && Math.hypot(event.clientX - down.x, event.clientY - down.y) > CATEGORY_DRAG_PX) {
        suppressClick.current = true
        cancel()
      }
    }}
    onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel} onLostPointerCapture={cancel} onBlur={cancel}
    onContextMenu={event => {
      event.preventDefault()
      if (canOrganize && !press.current) onOrganize()
    }}
    onKeyDown={event => {
      if (event.key === 'F2' && canOrganize) { event.preventDefault(); event.stopPropagation(); onOrganize() }
    }}
    onClick={event => {
      if (event.detail && suppressClick.current) { suppressClick.current = false; return }
      onActivate(event.detail === 0)
    }}>
    <span className="key-value-mask" aria-hidden="true">{maskedValueLabel(item)}</span>{children}
    <svg className="inspector-value-hold" aria-hidden="true"><rect x="1" y="1" width="calc(100% - 2px)" height="calc(100% - 2px)" rx="10" pathLength="100" /></svg>
  </button>
}

export function KeyValueRow(props: ValueProps) {
  useI18n()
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
  const [reuseOpen, setReuseOpen] = useState(false)
  const [reuseQuery, setReuseQuery] = useState('')
  const [reuseConfirm, setReuseConfirm] = useState<{ source: UnifiedKey; operationId: string } | null>(null)
  const [reuseBusy, setReuseBusy] = useState(false)
  const reuseFlight = useRef(false)
  const reuseCreated = useRef<{ operationId: string; key: UnifiedKey } | null>(null)
  const tags = localTags ?? item?.tags ?? []
  useEffect(() => { setLocalTags(null) }, [item?.tags])
  const flight = useRef(false)
  const composing = useRef(false), ended = useRef(false), pointerLeave = useRef(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const shareAnchor = useRef<HTMLButtonElement>(null)
  const [sharing, setSharing] = useState(false)
  const owner = canEditKey(item)
  const copyableAll = useMemo(() => (!item && props.missing && props.skillId ? copyableExistingKeyChoices(context.keys) : []), [item, props.missing, props.skillId, context.keys])
  const copyableFiltered = useMemo(() => (reuseOpen ? copyableExistingKeyChoices(context.keys, reuseQuery) : []), [reuseOpen, context.keys, reuseQuery])
  const confirmReuse = async (): Promise<void> => {
    if (reuseFlight.current || disabled || !props.skillId || !reuseConfirm) return
    reuseFlight.current = true; setReuseBusy(true); setError(null)
    try {
      if (!keyContextCurrent(context)) throw new Error(t("Account or space switched. Return to the original space and retry."))
      const createdKey = reuseCreated.current?.operationId === reuseConfirm.operationId
        ? reuseCreated.current.key
        : await createUnifiedKeyFromExisting(context.space, context.accountUserId, {
            operationId: reuseConfirm.operationId,
            sourceKeyId: reuseConfirm.source.keyId,
            envName: props.envName,
            note: '',
          })
      reuseCreated.current = { operationId: reuseConfirm.operationId, key: createdKey }
      if (!keyContextCurrent(context)) throw new Error(t("Account or space switched. Return to the original space and retry."))
      if (props.onCreated) await props.onCreated(createdKey)
      const rows = await selectSkillKey(context.space, context.accountUserId, props.skillId, props.envName, createdKey.keyId)
      const row = rows.find(entry => entry.envName === props.envName)
      if (row?.state === 'needs_consent') props.onConsent(row, createdKey.keyId)
      ended.current = true
      setReuseConfirm(null); setReuseOpen(false); setReuseQuery('')
      notifyEnvReadinessChanged(); props.onDone()
    } catch (e: unknown) {
      setError(keyError(e))
      if (keyErrorNeedsSync(e)) { try { await syncUnifiedKeys(context.space, context.accountUserId) } catch { /* Keep error for retry. */ } }
      props.onRefresh()
    } finally { reuseFlight.current = false; setReuseBusy(false) }
  }
  const startTag = (index: number): void => { if (!owner || disabled || busy || tagFlight.current) return; setError(null); setTagText(tags[index] ?? ''); setTagIndex(index) }
  const cancelTag = (): void => { if (!tagFlight.current) { setTagIndex(null); setTagText('') } }
  const saveTag = async (): Promise<void> => {
    if (!owner || !item || disabled || busy || tagFlight.current || tagIndex === null) return
    const text = tagText.trim(), values = [...tags]
    if (tagIndex < values.length) { if (text) values[tagIndex] = text; else values.splice(tagIndex, 1) }
    else if (text) values.push(text)
    else { cancelTag(); return }
    if (values.length > 3 || values.some(tag => [...tag].length > 6) || new Set(values).size !== values.length) { setError(t("Use up to three unique tags, each no longer than six characters")); return }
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
    if (reuseOpen || reuseConfirm) return
    if (existing) { cancel(); return }
    if (flight.current || composing.current || ended.current) return
    if (value) void save()
    else if (props.draft && !props.missing) { ended.current = true; props.onCancel() }
  }
  const startEditing = (): void => { if (owner && !disabled && !busy && !editing && !tagFlight.current) { setRevision(item!.revision); setError(null); setEditing(true) } }
  const tagInput = <input className="key-tag-input" aria-label={t("Tags")} autoFocus value={tagText} readOnly={tagBusy} onClick={event => event.stopPropagation()} onChange={event => setTagText(event.target.value)} onBlur={cancelTag} onKeyDown={event => { if (event.key === 'Enter' && isComposing(event)) return; if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void saveTag() } if (event.key === 'Escape') { event.stopPropagation(); cancelTag() } }} />
  const renderTagControls = (): ReactNode => <>
    {tagIndex === null && <button type="button" className="key-add-tag" disabled={disabled || busy || tagBusy || tags.length >= 3} onClick={event => { event.stopPropagation(); startTag(tags.length) }}>{t("+ Tag")}</button>}
    {tags.map((tag, index) => tagIndex === index ? <span key={index}>{tagInput}</span> : <button type="button" className="chip chip-ok key-custom-tag" key={index} disabled={disabled || busy || tagBusy} aria-label={t("Edit tag {tag}", { tag: tag })} onClick={event => { event.stopPropagation(); startTag(index) }}>{tag}</button>)}
    {tagIndex === tags.length && tagInput}
  </>
  const valueEditor = <input type="password" aria-label={t("{envName} new value", { envName: props.envName })} autoFocus={Boolean(item || props.draft)} autoComplete="new-password" value={value} disabled={disabled || busy && !item} readOnly={busy} onChange={event => { if (!busy) setValue(event.target.value) }} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} onKeyDown={event => {
    if (event.key === 'Enter' && isComposing(event)) return
    if (event.key === 'Enter') { event.preventDefault(); void save() }
    if (event.key === 'Escape' && !busy && !props.inspector) { event.stopPropagation(); cancel() }
  }} placeholder={item ? t("Enter a new value to replace the old one, or discard your input to keep it") : t("Paste a value and press Enter to save")} />
  const inspector = props.inspector && item ? props.inspector : undefined
  const teamSources = item?.sources.filter(source => source.kind === 'team') ?? []
  const teamGrants = item?.grants.flatMap(grant => grant.team ? [grant.team] : []) ?? []
  const focusedTeam = Boolean(inspector?.focusTeamId && (teamSources.some(source => source.teamId === inspector.focusTeamId) || teamGrants.some(team => team.id === inspector.focusTeamId)))
  const sourceLabel = owner ? t('Personal') : teamSources.length ? [...new Set(teamSources.map(source => source.teamName))].join(' · ') : item?.owner.displayName || t('Shared with me')
  const origin = <span className="inspector-value-source" title={sourceLabel}>
    <Icon name={owner || !teamSources.length ? 'user' : 'users'} size={13} />
    <span>{sourceLabel}</span>
  </span>
  const shareLabel = !teamGrants.length ? t('Share this value') : `${teamGrants.length === 1 ? t('Shared with 1 team') : t('Shared with {count} teams', { count: teamGrants.length })} · ${teamGrants.map(team => team.name).join(' · ')}`
  const canShare = owner && !context.local && item?.syncState === 'synced'
  useEffect(() => { if (inspector && !inspector.organizing) { setEditing(false); setValue(''); setTagIndex(null) } }, [inspector?.organizing])
  useEffect(() => { if (!canShare) setSharing(false) }, [canShare])
  useEffect(() => { setSharing(false) }, [context.space.generation])
  const shared = Boolean(item && !item.isOwner && item.sources.some(source => source.kind === 'team'))
  return <div ref={rowRef} id={props.domId} tabIndex={props.domId ? -1 : undefined} data-new-key-row={!item ? props.envName : undefined} data-key-team-focus={focusedTeam || undefined} data-awaiting-consent={props.awaitingConsent || undefined} className={`key-value-row${props.picked ? ' picked' : ''}${props.active ? ' active' : ''}${inspector ? ' inspector-value-row' : ''}${!item && props.missing ? ' new-value' : ''}`} role="group" aria-label={`${props.envName}, ${props.awaitingConsent ? t("Permission needed") : props.active ? t("In use") : t("Not in use")}`} onFocusCapture={() => { pointerLeave.current = false }} onBlur={event => {
    if (!existing && pointerLeave.current) { pointerLeave.current = false; return }
    if (document.hasFocus() && editing && !event.currentTarget.contains(event.relatedTarget) && (existing || event.relatedTarget instanceof Node && document.contains(event.relatedTarget))) leaveRef.current()
  }}>
    <div className="key-value-controls">
      {inspector && item ? <>
        {inspector.organizing && owner && <button type="button" className="inspector-value-delete" aria-label={t("Delete {envName} value", { envName: props.envName })} disabled={disabled || busy} onClick={() => props.onAction('delete', item)}><Icon name="x" size={9} /></button>}
        {editing ? <div className="key-value-pill inspector-value-editor">{valueEditor}{origin}</div> :
          <InspectorValueButton item={item} active={props.active && !props.awaitingConsent} permission={props.awaitingConsent}
            label={`${props.awaitingConsent ? t('Allow use of this value') : owner && inspector.organizing ? t('Edit this value') : props.active ? t('Using this value') : t('Switch to this value')} · ${sourceLabel}${tags.length ? ' · ' + tags.join(' · ') : ''}`}
            canOrganize={owner && !disabled} organizing={owner && inspector.organizing} disabled={busy || (owner && inspector.organizing ? disabled : props.chooseDisabled)}
            onOrganize={inspector.startOrganizing} onActivate={keyboard => {
              if (owner && inspector.organizing) startEditing()
              else props.onSelect(keyboard)
            }}>
            {tags.length > 0 && <span className="inspector-value-tags" title={tags.join(' · ')}>{tags.join(' · ')}</span>}
            {props.awaitingConsent ? <span className="inspector-value-status">{t("Permission needed")}</span> :
              item.uploadError ? <span className="inspector-value-status" title={keyError(item.uploadError)}>{t("Upload failed")}</span> :
              owner && item.syncState !== 'synced' && <span className="inspector-value-status">{t("Local only")}</span>}
            {origin}
          </InspectorValueButton>}
        <div className="inspector-value-action">
          {!owner ? <span title={t('Read only')} aria-label={t('Read only')} role="img"><Icon name="lock" size={13} /></span> :
            canShare && <button type="button" className="ico-btn inspector-value-share" ref={shareAnchor} aria-label={shareLabel} title={shareLabel} aria-haspopup="dialog" aria-expanded={sharing} disabled={disabled || busy} onClick={() => setSharing(open => !open)}>
              <Icon name="share" size={14} />{teamGrants.length > 0 && <b aria-hidden="true">{teamGrants.length > 99 ? '99+' : teamGrants.length}</b>}
            </button>}
        </div>
        {sharing && canShare && <KeyTeamShare anchor={shareAnchor} item={item}
          isCurrent={() => keyContextCurrent(context)} saveContext={context} onClose={() => setSharing(false)} onRefresh={props.onRefresh}
          onManagePeople={() => { setSharing(false); props.onAction('share', item) }} />}
      </> : <><div className={`key-value-pill${shared ? ' team-shared' : ''}${owner ? ' editable' : ''}${editing ? ' editing' : ''}`} onClick={owner ? startEditing : undefined}>
        {/* Read-only keeps focus during an update. */}
        {editing ? valueEditor : <>
          {owner ? <button type="button" className="key-value-mask" disabled={disabled || busy} aria-label={t("Edit {envName} value", { envName: props.envName })} onClick={startEditing}>{maskedValueLabel(item!)}</button> : <span className="key-value-mask" role="img" aria-label={t("{envName} masked value", { envName: props.envName })}>{maskedValueLabel(item!)}</span>}
          <div className="key-value-meta">
            {owner ? <>{item && item.syncState !== 'synced' && <span className="chip">{t("Local only")}</span>}{item?.uploadError && <span className="chip chip-warn" title={keyError(item.uploadError)}>{t("Upload failed")}</span>}
              {renderTagControls()}
            </> : item && <KeyProvider item={item} />}
          </div>
        </>}
        {props.awaitingConsent && <button type="button" className="chip chip-accent key-consent" disabled={busy || props.chooseDisabled} aria-label={t("Allow use of this value")} onClick={event => { event.stopPropagation(); if (props.onAllow) props.onAllow(); else props.onSelect(true) }}>{t("Permission needed")}</button>}
      </div>
      <div className="key-row-actions">
        {owner && item && <>
          {!context.local && item.syncState === 'synced' && <button type="button" className="ico-btn" disabled={disabled || busy} title={t("Share this value")} aria-label={t("Share {envName} value", { envName: props.envName })} onClick={() => props.onAction('share', item)}><Icon name="share" size={14} /></button>}
          <button type="button" className="ico-btn key-row-delete" disabled={disabled || busy} title={t("Delete this value")} aria-label={t("Delete {envName} value", { envName: props.envName })} onClick={() => props.onAction('delete', item)}><Icon name="circle-minus" size={14} /></button>
        </>}
      </div></>}
      <button type="button" className={`key-row-handle${props.picked ? ' picked' : ''}${props.active ? ' active' : ''}${!item && props.missing ? ' missing' : ''}`} data-key-id={item?.keyId} data-env-name={props.envName} data-line-env={props.active || !item && props.missing ? props.envName : undefined} data-missing-env={!item && props.missing ? props.envName : undefined} data-line-state={props.awaitingConsent ? 'consent' : item ? 'flow' : 'warning'} disabled={!item || busy || props.chooseDisabled} aria-pressed={props.picked} aria-label={props.handleLabel ?? (item && !props.active ? t("Switch to this value") : `${props.envName}, ${props.awaitingConsent ? t("Permission needed") : props.active ? t("Using this value") : t("New value connection")}`)} onClick={event => props.onSelect(event.detail === 0)} onPointerDown={props.onDrag}
        onMouseMove={event => props.onHint(event.buttons === 0 ? { x: event.clientX, y: event.clientY } : null)} onMouseLeave={() => props.onHint(null)} onBlur={() => props.onHint(null)} onFocus={event => {
          if (!event.currentTarget.matches(':focus-visible')) return
          const box = event.currentTarget.getBoundingClientRect()
          props.onHint({ x: box.left + box.width / 2 + 8, y: box.top + box.height / 2 })
        }}><span className="key-row-dot" aria-hidden="true" /></button>
    </div>
    {inspector && owner && editing && <div className="inspector-value-tag-editor">{renderTagControls()}</div>}
    {!item && props.missing && props.skillId && <div className="key-reuse-bar">
      <button type="button" className="key-reuse-trigger" disabled={disabled || busy || reuseBusy} aria-expanded={reuseOpen} onClick={() => { setReuseOpen(open => !open); setReuseQuery(''); setError(null) }}><Icon name="copy" size={12} />{t("Use existing key value")}</button>
      {reuseOpen && <div className="key-reuse-picker" role="region" aria-label={t("Copy existing key value for {envName}", { envName: props.envName })}>
        <label className="key-choose-search"><Icon name="search" size={13} /><input autoFocus aria-label={t("Search existing keys")} placeholder={t("Search env name, tag, or note…")} value={reuseQuery} onChange={event => setReuseQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setReuseOpen(false); setReuseQuery('') } }} /></label>
        {copyableFiltered.length > 0 ? <div className="key-reuse-list" role="listbox" aria-label={t("Reusable personal keys")}>
          {copyableFiltered.map(candidate => <button type="button" role="option" aria-selected={false} key={candidate.keyId} data-source-key-id={candidate.keyId} className="key-reuse-option" disabled={reuseBusy} onClick={() => { setReuseOpen(false); setReuseQuery(''); setError(null); setReuseConfirm({ source: candidate, operationId: crypto.randomUUID() }) }}>
            <span className="key-reuse-option-head"><code>{candidate.envName}</code><span className="key-reuse-mask mono">{maskedValueLabel(candidate)}</span></span>
            {(candidate.tags?.length || candidate.note) ? <span className="key-reuse-option-meta">
              {candidate.tags?.map(tag => <span key={tag} className="chip">{tag}</span>)}
              {candidate.note && <span className="key-reuse-note">{candidate.note}</span>}
            </span> : null}
          </button>)}
        </div> : <p className="key-choose-empty">{copyableAll.length ? t("No matching personal keys") : t("No reusable personal keys yet (team-shared keys cannot be copied)")}</p>}
      </div>}
    </div>}
    <MotionPresence>{reuseConfirm && <FocusTrapDialog className="modal-layer above-sheet" label={t("Use existing key value")} onEscape={() => { if (!reuseBusy) setReuseConfirm(null) }} escapeDisabled={reuseBusy}>
      <div className="modal-card key-reuse-confirm-modal">
        <div className="modal-head">
          <div><span className="eyebrow">{t("Independent copy")}</span><h2>{t("Use existing key value")}</h2></div>
          <button type="button" className="ico-btn" disabled={reuseBusy} aria-label={t("Close")} onClick={() => setReuseConfirm(null)}><Icon name="x" size={16} /></button>
        </div>
        <p className="modal-copy">{t("Use the current value of")} <code>{reuseConfirm.source.envName}</code> (<span className="mono">{maskedValueLabel(reuseConfirm.source)}</span>{t(") to create")} <code>{props.envName}</code>{t(". Both keys update independently — editing or deleting one will not affect the other.")}</p>
        {(reuseConfirm.source.tags?.length || reuseConfirm.source.note) ? <div className="key-reuse-confirm-source">
          {reuseConfirm.source.tags?.map(tag => <span key={tag} className="chip">{tag}</span>)}
          {reuseConfirm.source.note && <span className="key-reuse-note">{reuseConfirm.source.note}</span>}
        </div> : null}
        {error && <div className="banner banner-error" role="alert">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" disabled={reuseBusy} onClick={() => setReuseConfirm(null)}>{t("Cancel")}</button>
          <button type="button" className="btn btn-primary" disabled={reuseBusy} onClick={() => { void confirmReuse() }}>{reuseBusy ? t("Copying…") : t("Copy & Bind")}</button>
        </div>
      </div>
    </FocusTrapDialog>}</MotionPresence>
    {error && !reuseConfirm && <div className={item ? 'banner banner-error' : 'key-value-error'} role="alert" title={error}>{error}</div>}
    {editing && item && item.revision !== revision && <button type="button" className="btn btn-soft" disabled={disabled || busy} onClick={() => setRevision(item.revision)}>{t("Use the latest revision and keep my input")}</button>}
  </div>
}


type CardEvents = Pick<HTMLAttributes<HTMLDivElement>, 'onPointerEnter' | 'onPointerLeave' | 'onFocusCapture' | 'onBlurCapture'>
export function KeyVariableCard({ envName, missing, disabled, count, purpose, ariaLabel, dimmed, events, onAdd, children }: { envName: string; missing: boolean; disabled: boolean; count?: number; purpose?: ReactNode; ariaLabel?: string; dimmed?: boolean; events?: CardEvents; onAdd: () => void; children: ReactNode }) {
  useI18n()
  return <div data-variable={envName} className={`key-variable-card${missing ? ' missing' : ''}${dimmed ? ' dimmed' : ''}`} role="group" aria-label={ariaLabel ?? envName} {...events}>
    <div className="key-variable-header">
      <span className="key-variable-icon"><Icon name="key-round" size={14} /></span>
      <div className={purpose ? 'key-variable-title has-purpose' : 'key-variable-title'}><code>{envName}</code>{purpose && <div className="key-purpose-field">{purpose}</div>}</div>
      {count !== undefined && <span className="key-variable-count">{count} {t("values")}</span>}
      <button type="button" className="ico-btn var-add" title={t("Add a value for {envName}", { envName: envName })} aria-label={t("Add a value for {envName}", { envName: envName })} disabled={disabled} onClick={onAdd}><Icon name="plus" size={14} /></button>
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
    setHint(point && area.current ? { keyId: key.keyId, envName: key.envName, x: Math.max(8, Math.min(point.x + 14, window.innerWidth - 300)), y: point.y > window.innerHeight - 60 ? point.y - 40 : point.y + 14 } : null)
  }
  return { hint, showHint, hideHint }
}
export function KeyHandleHint({ point, children }: { point: HintPoint; children: ReactNode }) {
  useI18n()
  return createPortal(<MotionSurface><div className="key-handle-hint" role="tooltip" aria-hidden="true" style={{ position: 'fixed', left: point.x, top: point.y, zIndex: 'var(--z-popover)' }}>{children}</div></MotionSurface>, document.body)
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
  useI18n()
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
        {onSelectLine && !hidden && !drag && <path d={d} className="key-edge-hit" data-line-id={line.id} onPointerDown={event => { event.stopPropagation(); onSelectLine(line.id) }}><title>{t("Click to select, then press Delete to disconnect")}</title></path>}
      </g>
    })}
    {drag && rootBox && from && bounds && <path className="key-edge-consent" d={curve(from.left + from.width / 2 - rootBox.left, Math.min(bounds.bottom, Math.max(bounds.top, from.top + from.height / 2)) - rootBox.top, drag.x - rootBox.left, Math.min(bounds.bottom, Math.max(bounds.top, drag.y)) - rootBox.top)} />}
  </svg>
}

export function KeySkillCard({ target, missing = graphHasMissing(target.envNames, target.rows), hint, blocked = false, onOpen, onPick, onRetry }: { target: KeyGraphTarget; missing?: boolean; hint?: string; blocked?: boolean; onOpen?: () => void; onPick?: () => void; onRetry?: () => void }) {
  useI18n()
  const undeclared = !target.envNames.length && !target.error
  const className = `key-skill-card${missing ? ' missing' : ''}${onPick ? ' eligible' : ''}${blocked ? ' blocked' : ''}${undeclared ? ' undeclared' : ''}`
  const label = `${target.skill.name}, ${target.error ? t("Failed to load key connections") : undeclared ? t("No keys declared") : missing ? t("Some variables are not configured") : target.rows.some(row => row.state === 'needs_consent') ? t("Permission needed") : t("Configured")}`
  const subtitle = hint ?? (undeclared ? [target.skill.displayName, t("No keys declared")].filter(Boolean).join(' · ') : target.skill.displayName)
  return <div data-key-skill-id={graphSkillId(target.skill)} className={className} role="group" aria-label={label} aria-busy={target.loading}>
    {onOpen && <button type="button" className="key-skill-pick" aria-label={onPick ? `${label}, ${hint ?? t("Click to use the selected value")}` : hint ? `${label}, ${hint}` : label} aria-disabled={!onPick} tabIndex={onPick ? 0 : -1} onClick={onPick} />}
    <span className="key-skill-handle" aria-hidden="true" /><SkillAvatarIcon avatarUrl={target.skill.avatarUrl} size={32} /><div>
      {onOpen ? <button type="button" className="key-skill-name" onClick={onOpen}><code>{target.skill.name}</code></button> : <code>{target.skill.name}</code>}
      <span className={hint && onPick ? 'key-skill-hint' : undefined}>{subtitle}</span>
      {target.error && <><span className="key-skill-error" title={target.error}>{t("Failed to load key connections")}</span><button type="button" className="link-button" onClick={onRetry}>{t("Retry")}</button></>}
    </div>
  </div>
}

export function KeySkillColumn({ column, spread = false, signature, focusedEnv, showAll = false, events, children }: { column: RefObject<HTMLDivElement>; spread?: boolean; signature: string; focusedEnv?: string | null; showAll?: boolean; events?: Pick<HTMLAttributes<HTMLDivElement>, 'onPointerEnter' | 'onPointerLeave'>; children: ReactNode }) {
  useI18n()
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
