import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store/index.js'
import { declareSkillEnv, readSkillEnvDeclaration, selectSkillKey, type UnifiedKeyContext, type UnifiedKey, type KeyResolution } from '../lib/tauri.js'
import { canManageKeyPurpose, graphPurpose, eligibleKeyTarget, declarableKeyTarget, graphHasMissing, graphKeys, graphSkillId, graphSkillRef, groupKeyValues, missingKeyTargets, pendingPlacements, pendingRemovals, searchKeyTargets, withPlacements, withRemovals, type KeyGraphConnection, type KeyGraphTarget, type KeyPlacement, type KeyRemoval } from '../lib/key-graph.js'
import { keyError } from '../lib/unified-keys.js'
import { toast } from './Toast.js'
import { KeySelectionDialog, openKeySkill } from './UnifiedKeys.js'
import { KeyPurpose, keyContextCurrent, KeyNewVariableCard, KeyValueRow, KeyVariableCard, KeySkillCard, KeySkillColumn, KeyLines, KeyHandleHint, removeKeyDeclaration, restoreKeyDeclaration, useKeyConnections, useKeyHandleHint, useGraphConnections, useLineSelection } from './KeyValuePanel.js'
import { EmptyState } from './StateViews.js'
import { Icon } from './Icon.js'

export function KeysGraph({ context, targets: loadedTargets, search, source, disabled, onRefresh, onRetry, onAdd, onAction, newVariables = [], onRemoveNew }: { context: UnifiedKeyContext; targets: KeyGraphTarget[]; search: string; source: string; disabled: boolean; onRefresh: () => void; onRetry: () => void; onAdd: () => void; newVariables?: string[]; onRemoveNew?: (id: string) => void; onAction: (action: 'share' | 'delete', key: UnifiedKey) => void }) {
  useI18n()
  const area = useRef<HTMLDivElement>(null), column = useRef<HTMLDivElement>(null), skillColumn = useRef<HTMLDivElement>(null)
  // Connections made here show immediately; each placement drops once the reloaded relations include it.
  const [placements, setPlacements] = useState<KeyPlacement[]>([])
  useEffect(() => { setPlacements(current => { const next = pendingPlacements(current, loadedTargets); return next.length === current.length ? current : next }) }, [loadedTargets])
  const [removals, setRemovals] = useState<KeyRemoval[]>([])
  useEffect(() => { setRemovals(current => { const next = pendingRemovals(current, loadedTargets); return next.length === current.length ? current : next }) }, [loadedTargets])
  const targets = withRemovals(withPlacements(loadedTargets, placements), removals)
  const place = (targetId: string, envName: string, keyId: string | null): void => setPlacements(current => [...current.filter(item => item.targetId !== targetId || item.envName !== envName), ...(keyId ? [{ targetId, envName, keyId }] : [])])
  // The two columns run to the bottom of the window instead of a fixed canvas height.
  const [canvasHeight, setCanvasHeight] = useState<number | null>(null)
  useEffect(() => {
    const measure = (): void => { const top = area.current?.getBoundingClientRect().top; if (top !== undefined) setCanvasHeight(Math.max(0, Math.round(window.innerHeight - top))) }
    measure(); window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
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
  const searching = Boolean(search.trim())
  const groups = groupKeyValues(keys, targets.flatMap(target => target.envNames), '', source)
  const shownTargets = searchKeyTargets(targets, search)
  const visibleKeys = groups.flatMap(group => group.values)
  const connections = useGraphConnections(shownTargets, keys)
  // Delete on a selected line removes the variable from that Skill's declaration; the line goes at once, undo restores it.
  const removeLine = (line: KeyGraphConnection): void => {
    const target = targets.find(item => graphSkillId(item.skill) === line.targetId)
    if (!target) return
    if (!canManageKeyPurpose(target.skill)) { toast(t("Maintained by the author; declaration cannot be removed"), 'error'); return }
    const removal = { targetId: line.targetId, envName: line.envName }
    setRemovals(current => [...current, removal]); place(line.targetId, line.envName, null); setError('')
    void removeKeyDeclaration(context, line.targetId, line.envName).then(result => {
      if (result && result.updated.id === target.skill.id) useStore.getState().replaceSkill(target.skill.id, result.updated)
      if (result) toast(t("Removed {envName} from {name}’s SKILL.md", { envName: line.envName, name: target.skill.name }), 'default', async () => {
        const restored = await restoreKeyDeclaration(context, line.targetId, result.entry, line.keyId)
        if (restored && restored.id === target.skill.id) useStore.getState().replaceSkill(target.skill.id, restored)
        onRefresh()
      })
      onRefresh()
    }).catch((e: unknown) => { setRemovals(current => current.filter(item => item !== removal)); setError(keyError(e)) })
  }
  const { selectedLine, selectLine } = useLineSelection(connections, removeLine)
  const declareVariable = async (target: KeyGraphTarget, envName: string): Promise<void> => {
    const id = graphSkillId(target.skill)
    const requireCurrent = (): void => { if (!keyContextCurrent(context)) throw new Error(t("Account or workspace changed. Return to the original workspace and try again")) }
    requireCurrent()
    const snapshot = await readSkillEnvDeclaration(id)
    requireCurrent()
    if (snapshot.state === 'invalid') throw new Error(t("This Skill’s key declaration is invalid. Fix it before connecting"))
    if (snapshot.entries.some(entry => entry.key === envName)) return
    const updated = await declareSkillEnv(id, [...snapshot.entries, { key: envName, required: true }], snapshot.contentSha256)
    requireCurrent()
    if (updated.id === target.skill.id) useStore.getState().replaceSkill(target.skill.id, updated)
  }
  const enqueueConsent = (items: typeof consents): void => { if (items.length) { consentPending.current = true; setConsents(current => [...current, ...items]) } }
  const scheduleFocus = (focus: () => void): void => { cancelAnimationFrame(focusFrame.current); focusFrame.current = requestAnimationFrame(focus) }
  useEffect(() => () => cancelAnimationFrame(focusFrame.current), [])
  const returnFocus = (keyId: string): void => {
    restoreKey.current = keyId
    if (!consentPending.current) scheduleFocus(() => Array.from(column.current?.querySelectorAll<HTMLButtonElement>('.key-row-handle') ?? []).find(handle => handle.dataset.keyId === keyId)?.focus())
  }
  const connection = useKeyConnections({ context, keys: visibleKeys, targets, mode: 'assign', disabled: disabled || batchBusy || purposeBusy, onChanged: onRefresh, onDeclare: declareVariable, onPlace: place,
    onAssigned: (target, envName, declared) => { if (declared) toast(t("Declared {envName} in {name}’s SKILL.md and switched to this value", { envName: envName, name: target.skill.name })) }, onError: error => { retry.current = null; setError(error) }, onConsent: (target, row, keyId) => enqueueConsent([{ skillId: graphSkillId(target.skill), row, keyId }]), onSettled: returnFocus, onPicked: (keyId, keyboard) => {
    if (!keyboard) return
    setAnnouncement(t("Value selected. Choose a Skill to finish switching"))
    const target = shownTargets.find(target => eligibleKeyTarget(keyId, target, visibleKeys)) ?? shownTargets.find(target => declarableKeyTarget(keyId, target, visibleKeys))
    if (target) scheduleFocus(() => Array.from(skillColumn.current?.querySelectorAll<HTMLElement>('[data-key-skill-id]') ?? []).find(card => card.dataset.keySkillId === graphSkillId(target.skill))?.querySelector<HTMLButtonElement>('.key-skill-pick')?.focus())
  } })
  useEffect(() => { if (!connection.picked) setAnnouncement('') }, [connection.picked])
  const { hint, showHint, hideHint } = useKeyHandleHint(area)
  const busy = disabled || connection.busy || batchBusy || purposeBusy
  const selected = connection.drag?.keyId ?? connection.picked
  const pinnedEnv = visibleKeys.find(key => key.keyId === selected)?.envName ?? edits[edits.length - 1]?.envName
  // While searching, the found Skills stay put so values can be dragged onto them: no highlight filtering.
  const focusedEnv = searching ? null : [pinnedEnv, keyboardEnv, hoverEnv].find(env => groups.some(group => group.envName === env)) ?? null
  const signature = JSON.stringify([groups.map(group => [group.envName, group.values.map(key => key.keyId), connections.some(line => line.envName === group.envName && !line.keyId) || !group.values.length]), shownTargets.map(target => [graphSkillId(target.skill), target.envNames]), drafts, newVariables])
  const selectedKey = visibleKeys.find(key => key.keyId === selected)
  const cardState = (target: KeyGraphTarget): { onPick?: () => void; hint?: string; blocked: boolean } => {
    if (!selectedKey) return { blocked: false }
    if (eligibleKeyTarget(selectedKey.keyId, target, visibleKeys)) return { onPick: busy ? undefined : () => connection.assign(graphSkillId(target.skill)), blocked: false }
    if (declarableKeyTarget(selectedKey.keyId, target, visibleKeys)) return { onPick: busy ? undefined : () => connection.assign(graphSkillId(target.skill)), hint: t("Click to declare {envName} and switch to this value", { envName: selectedKey.envName }), blocked: false }
    return { blocked: true, hint: !target.envNames.includes(selectedKey.envName) && !canManageKeyPurpose(target.skill) ? t("Maintained by the author; key declaration cannot be added") : undefined }
  }
  const savePurpose = async (envName: string, description: string): Promise<boolean> => {
    if (busy || purposeFlight.current || batchFlight.current) throw new Error(t("Another action is in progress. Try again shortly"))
    const declaring = graphPurpose(envName, targets).declaring
    const manageable = declaring.filter(target => canManageKeyPurpose(target.skill))
    if (!manageable.length) throw new Error(t("Purpose is maintained by the author"))
    if (declaring.some(target => target.loading)) throw new Error(t("Declarations are still loading. Try again shortly"))
    const skipped = declaring.length - manageable.length
    setPurposeNotes(current => ({ ...current, [envName]: skipped ? t("{skipped} Skills are maintained by their authors and were not changed", { skipped: skipped }) : '' }))
    let progress = purposeProgress.current.get(envName)
    if (!progress || progress.description !== description) { progress = { description, saved: new Set() }; purposeProgress.current.set(envName, progress) }
    purposeFlight.current = true; setPurposeBusy(true)
    const failures: string[] = []
    const requireCurrent = (): void => { if (!keyContextCurrent(context)) throw new Error(t("Account or workspace changed. Return to the original workspace and try again")) }
    try {
      for (const target of manageable) {
        const id = graphSkillId(target.skill)
        if (progress.saved.has(id)) continue
        try {
          requireCurrent()
          const snapshot = await readSkillEnvDeclaration(id)
          requireCurrent()
          if (snapshot.state !== 'declared' || !snapshot.entries.some(entry => entry.key === envName)) throw new Error(t("This Skill’s declarations have changed. Reload and try again"))
          const updated = await declareSkillEnv(id, snapshot.entries.map(entry => entry.key === envName ? { ...entry, description } : entry), snapshot.contentSha256)
          progress.saved.add(id); requireCurrent()
          useStore.getState().replaceSkill(target.skill.id, updated)
        } catch (e: unknown) { failures.push(`${target.skill.name}: ${keyError(e)}`); if (!keyContextCurrent(context)) break }
      }
    } finally { purposeFlight.current = false; setPurposeBusy(false); onRefresh() }
    if (failures.length) throw new Error(failures.join('; '))
    purposeProgress.current.delete(envName)
    return true
  }
  const assignMissing = async (key: UnifiedKey, missing = missingKeyTargets(key.envName, targets, keys)): Promise<void> => {
    if (batchFlight.current) throw new Error(t("Another variable is being saved. Try again shortly"))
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
      if (failed.length) { setError(t("Some Skills have not switched to the new value: {failure}", { failure: failure })); retry.current = () => assignMissing(key, failed) }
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
  return <section className="skill-key-graph keys-page-graph" aria-label={t("Connections between keys and Skills")} aria-busy={connection.busy || batchBusy || purposeBusy}>
    {error && <div className="banner banner-error" role="alert">{error}<button type="button" className="btn btn-soft" disabled={busy} onClick={() => { if (retry.current) void retry.current().catch((e: unknown) => setError(keyError(e))); else { setError(''); onRetry() } }}>{t("Retry")}</button><button type="button" className="btn btn-ghost" onClick={() => setError('')}>{t("Close")}</button></div>}
    <span className="key-graph-announcement" role="status" aria-live="polite">{announcement}</span>
    <div className="key-graph-columns" ref={area} data-focused-env={focusedEnv} style={canvasHeight ? { height: canvasHeight } : undefined}>
      <KeyLines area={area} column={column} skillColumn={skillColumn} connections={connections} signature={signature} drag={connection.drag} picked={selected} focusedEnv={focusedEnv} selectedLine={selectedLine} onSelectLine={busy ? undefined : selectLine} />
      {hint && !connection.drag && !busy && visibleKeys.some(key => key.keyId === hint.keyId) && <KeyHandleHint point={hint}>{t("Drag to a Skill to switch to this value")}</KeyHandleHint>}
      <div className="key-value-column" ref={column} onScroll={hideHint}>
        {groups.map(({ envName, values }) => {
          const missing = connections.some(line => line.envName === envName && !line.keyId) || !values.length
          const purpose = graphPurpose(envName, targets)
          const notePurpose = values.find(key => key.note.trim())?.note.trim() ?? ''
          const canEditPurpose = purpose.declaring.some(target => canManageKeyPurpose(target.skill))
          const purposeTitle = [canEditPurpose ? t("Double-click to edit purpose") : t("Maintained by the author"), purpose.others].filter(Boolean).join('\n')
          return <KeyVariableCard key={envName} envName={envName} missing={missing} count={values.length} disabled={busy} dimmed={Boolean(focusedEnv && focusedEnv !== envName)} events={{ onPointerEnter: () => { keepHover(); setHoverEnv(envName) }, onPointerLeave: leave, onFocusCapture: event => { if ((event.target as HTMLElement).matches(':focus-visible')) setKeyboardEnv(envName) }, onBlurCapture: event => { if (!event.currentTarget.contains(event.relatedTarget)) setKeyboardEnv(null) } }} onAdd={() => addDraft(envName)} purpose={purpose.declaring.length ? <KeyPurpose envName={envName} purpose={purpose.text} disabled={!canEditPurpose || busy || purpose.declaring.some(target => target.loading)} title={purposeTitle} note={purposeNotes[envName]} onEditingChange={editing => editingChanged(`purpose:${envName}`, envName, editing)} onSave={description => savePurpose(envName, description)} /> : notePurpose ? <span className="key-purpose key-purpose-readonly" title={notePurpose}><span>{t("Used for")} {notePurpose}</span></span> : undefined}>
            {[...values, ...(missing || drafts.includes(envName) ? [undefined] : [])].map(item => {
              const pendingTarget = item && targets.find(target => target.rows.some(row => row.envName === envName && row.state === 'needs_consent' && row.keyId === item.keyId))
              const permission = pendingTarget?.rows.find(row => row.envName === envName)
              return <KeyValueRow key={item?.keyId ?? 'draft'} onCreated={missing ? key => assignMissing(key) : undefined} onEditingChange={editing => editingChanged(item?.keyId ?? `draft:${envName}`, envName, editing)} domId={item ? `key-${item.keyId}` : undefined} context={context} item={item} envName={envName} active={Boolean(item && connections.some(line => line.keyId === item.keyId))} picked={item?.keyId === connection.picked} missing={missing} awaitingConsent={Boolean(permission)} onAllow={() => { if (item && permission && pendingTarget) { restoreKey.current = item.keyId; enqueueConsent([{ skillId: graphSkillId(pendingTarget.skill), row: permission, keyId: item.keyId }]) } }} disabled={busy || !item && missing && targets.some(target => target.envNames.includes(envName) && target.loading)} chooseDisabled={busy} draft={!item && drafts.includes(envName)} handleLabel="Select this value, then choose a Skill" onConsent={() => undefined} onDone={() => { setDrafts(current => current.filter(name => name !== envName)); if (item || !missing) onRefresh() }} onRefresh={onRefresh} onCancel={() => setDrafts(current => current.filter(name => name !== envName))} onAction={onAction} onSelect={keyboard => { if (item) connection.choose(item.keyId, keyboard) }} onHint={point => { if (item && !connection.drag && !busy) showHint(point, item); else hideHint() }} onDrag={event => { hideHint(); if (item) connection.startDrag(event, item.keyId) }} />})}
          </KeyVariableCard>
        })}
        {!groups.length && <EmptyState compact copy={{ title: keys.length || targets.length ? t("No matching keys") : t("No keys yet"), hint: disabled ? t("Account keys cannot be added right now. Sign in or ask an administrator to upgrade the server. Existing local data is preserved.") : t("Add a key, then drag its value to a Skill that declares the variable.") }} />}
        {newVariables.map(id => <KeyNewVariableCard key={id} context={context} disabled={busy} onCancel={() => onRemoveNew?.(id)} onDone={key => { setPendingKeys(current => [...current.filter(item => item.keyId !== key.keyId), key]); onRemoveNew?.(id); onRefresh(); returnFocus(key.keyId) }} />)}
        <button type="button" className="key-add-card" disabled={busy} onClick={onAdd}><Icon name="plus" size={14} />{t("Add a key")}</button>
      </div>
      <KeySkillColumn column={skillColumn} spread signature={signature} focusedEnv={focusedEnv} showAll={Boolean(selectedKey)} events={{ onPointerEnter: () => { rightHovered.current = true; keepHover() }, onPointerLeave: () => { rightHovered.current = false; leave() } }}>{shownTargets.map(target => { const state = cardState(target); return <KeySkillCard key={graphSkillId(target.skill)} target={target} missing={graphHasMissing(target.envNames, target.rows, keys)} hint={state.hint} blocked={state.blocked} onOpen={() => { connection.cancel(); cancelAnimationFrame(focusFrame.current); setAnnouncement(''); openKeySkill(graphSkillRef(target.skill)) }} onPick={state.onPick} onRetry={onRetry} /> })}</KeySkillColumn>
      {searching && !shownTargets.length && <p className="key-skill-empty">{t("No matching Skills")}</p>}
    </div>
    <MotionPresence>{consent && <KeySelectionDialog key={`${consent.skillId}:${consent.row.envName}:${consent.keyId}`} context={consent.key && !context.keys.some(key => key.keyId === consent.keyId) ? { ...context, keys: [...context.keys, consent.key] } : context} skillId={consent.skillId} row={consent.row} initialKeyId={consent.keyId} onClose={advanceConsent} onDone={advanceConsent} />}</MotionPresence>
  </section>
}
