import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { declareSkillEnv, readSkillEnvDeclaration, selectSkillKey, type UnifiedKey, type UnifiedKeyContext, type KeyResolution, type EnvDeclarationSnapshot } from '../lib/tauri.js'
import { graphConnectionKeyId, graphKeys, graphHasMissing, existingKeyChoices, pendingPlacements, withPlacements, withRemovals, type KeyGraphConnection, type KeyPlacement } from '../lib/key-graph.js'
import { toast } from './Toast.js'
import { keyError, keySkillRefs, RESOLUTION_LABELS } from '../lib/unified-keys.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { KeyShareDialog, KeyDeleteDialog, KeySelectionDialog } from './UnifiedKeys.js'
import { KeyValueRow, KeyVariableCard, KeySkillCard, KeySkillColumn, KeyLines, KeyHandleHint, useKeyHandleHint, useKeyConnections, useGraphConnections, useLineSelection, removeKeyDeclaration, restoreKeyDeclaration, KeyPurpose, keyContextCurrent, KeyNewVariableCard } from './KeyValuePanel.js'
import { Icon } from './Icon.js'
import AnchoredPopover from './AnchoredPopover.js'


export function SkillKeyGraph({ context, skill, rows: loadedRows, snapshot, declarationStale, canManage, loading, error, reload, replaceSkill, focusEnvName, focusTeamId }: { context: UnifiedKeyContext; skill: LocalSkill; rows: KeyResolution[]; snapshot: EnvDeclarationSnapshot | null; declarationStale: boolean; canManage: boolean; loading: boolean; error: string | null; reload: () => Promise<boolean>; replaceSkill: (skill: LocalSkill) => void; focusEnvName?: string; focusTeamId?: string }) {
  useI18n()
  const [drafts, setDrafts] = useState<string[]>([])
  const [newVariables, setNewVariables] = useState<string[]>([])
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [organizing, setOrganizing] = useState(false)
  const organizeOrigin = useRef<HTMLElement | null>(null)
  useEffect(() => { setOrganizing(false) }, [context.space.generation])
  const startOrganizing = (): void => {
    organizeOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setOrganizing(true)
  }
  const finishOrganizing = (): void => {
    setOrganizing(false)
    organizeOrigin.current?.focus({ preventScroll: true })
  }
  const [purposeSaving, setPurposeSaving] = useState(false)
  const flight = useRef(false)
  const [dialog, setDialog] = useState<{ action: 'share' | 'delete'; key: UnifiedKey } | null>(null)
  const [consent, setConsent] = useState<{ row: KeyResolution; keyId: string } | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [query, setQuery] = useState('')
  const menu = useRef<HTMLDivElement>(null), menuTrigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!menuOpen) return
    const outside = (event: globalThis.PointerEvent): void => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !menuTrigger.current?.contains(event.target)) { setMenuOpen(false); setQuery('') }
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [menuOpen])
  const closeMenu = (): void => { setMenuOpen(false); setQuery(''); menuTrigger.current?.focus() }
  // Arrow keys cycle through the search box and the items; Escape or focus leaving the menu closes it.
  const menuKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(); return }
    if (event.key === 'Tab') { setMenuOpen(false); setQuery(''); return }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const stops = Array.from(menu.current?.querySelectorAll<HTMLElement>('.key-choose-search input, [role="menuitem"]') ?? [])
    if (stops.length < 2) return
    const index = Math.max(0, stops.indexOf(document.activeElement as HTMLElement))
    stops[(index + (event.key === 'ArrowDown' ? 1 : stops.length - 1)) % stops.length].focus()
  }
  const area = useRef<HTMLDivElement>(null)
  const column = useRef<HTMLDivElement>(null)
  const skillColumn = useRef<HTMLDivElement>(null)
  const pendingNewKeyCard = useRef<string | null>(focusEnvName ?? null)
  const skillId = skill.marketplaceLocalId ?? skill.id
  // A chosen variable and a switched value show at once; the reloaded declaration and resolution then take over.
  const [placements, setPlacements] = useState<KeyPlacement[]>([])
  const [pendingEnvs, setPendingEnvs] = useState<string[]>([])
  const declaredEnvs = (snapshot?.entries ?? skill.envDeps.filter(dep => !dep.pending)).map(dep => dep.key)
  const declaredSignature = JSON.stringify(declaredEnvs)
  useEffect(() => { setPendingEnvs(current => { const next = current.filter(env => !declaredEnvs.includes(env)); return next.length === current.length ? current : next }) }, [declaredSignature])
  useEffect(() => { setPlacements(current => { const next = pendingPlacements(current, [{ skill, envNames: declaredEnvs, rows: loadedRows }]); return next.length === current.length ? current : next }) }, [loadedRows])
  const place = (targetId: string, envName: string, keyId: string | null): void => setPlacements(current => [...current.filter(item => item.targetId !== targetId || item.envName !== envName), ...(keyId ? [{ targetId, envName, keyId }] : [])])
  const [removedEnvs, setRemovedEnvs] = useState<string[]>([])
  useEffect(() => { setRemovedEnvs(current => { const next = current.filter(env => declaredEnvs.includes(env)); return next.length === current.length ? current : next }) }, [declaredSignature])
  const shown = withRemovals(withPlacements([{ skill, envNames: [...new Set([...declaredEnvs, ...pendingEnvs])], rows: loadedRows, loading }], placements), removedEnvs.map(envName => ({ targetId: skillId, envName })))[0]
  const envs = shown.envNames, rows = shown.rows
  const keys = useMemo(() => graphKeys(context.keys, loadedRows), [context.keys, loadedRows])
  const signature = JSON.stringify([envs.map(env => [env, graphHasMissing([env], rows, keys)]), keys.map(key => key.keyId), drafts, newVariables])
  const disabled = !skill.localPath || busy
  const targets = [{ skill, envNames: envs, rows, loading }]
  const connections = useGraphConnections(targets, keys)
  // Delete on a selected line removes the variable from this Skill's SKILL.md; the card goes at once, undo restores it.
  const removeLine = (line: KeyGraphConnection): void => {
    if (!canManage) { toast(t("Maintained by the author; declaration cannot be removed"), 'error'); return }
    const envName = line.envName
    setRemovedEnvs(current => current.includes(envName) ? current : [...current, envName])
    setPendingEnvs(current => current.filter(env => env !== envName)); place(skillId, envName, null); setFailure(null)
    void removeKeyDeclaration(context, skillId, envName).then(result => {
      if (result && result.updated.id === skill.id) replaceSkill(result.updated)
      if (result) toast(t("Removed {envName} from SKILL.md", { envName: envName }), 'default', async () => {
        const restored = await restoreKeyDeclaration(context, skillId, result.entry, line.keyId)
        if (restored && restored.id === skill.id) replaceSkill(restored)
        await reload()
      })
      void reload()
    }).catch((e: unknown) => { setRemovedEnvs(current => current.filter(env => env !== envName)); setFailure(keyError(e)) })
  }
  const { selectedLine, selectLine } = useLineSelection(connections, removeLine)
  const connection = useKeyConnections({ context, keys, targets, mode: 'switch', disabled, onChanged: reload, onPlace: place, onError: setFailure, onConsent: (_, row, keyId) => setConsent({ row, keyId }) })
  const rowDisabled = disabled || connection.busy
  const { hint, showHint, hideHint } = useKeyHandleHint(area)
  useEffect(() => { pendingNewKeyCard.current = focusEnvName ?? null }, [focusEnvName])
  useEffect(() => {
    if (!focusTeamId || focusEnvName || loading) return
    column.current?.querySelector('[data-key-team-focus]')?.scrollIntoView({ block: 'nearest' })
  }, [focusTeamId, focusEnvName, loading])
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
      throw new Error(!canManage ? t("Purpose is maintained by the author") : !skill.localPath ? t("Install locally to edit") : !snapshot || declarationStale ? t("Declarations are still loading. Try again shortly") : t("Another action is in progress. Try again shortly"))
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
      if (!await reload()) { saved = false; saveError ??= new Error(t("Could not reload declarations. Try again")) }
    } catch (e: unknown) { saved = false; saveError ??= new Error(keyError(e)) }
    finally { setPurposeSaving(false) }
    if (saveError) throw saveError
    return saved
  }
  // Choose an existing key: declare an existing variable on this Skill, then use its value when there is exactly one.
  const chooseExisting = async (envName: string): Promise<void> => {
    if (flight.current || rowDisabled || !canManage) return
    flight.current = true; setFailure(null); setMenuOpen(false); setQuery('')
    menuTrigger.current?.focus()
    // Show the card (and its line when there is one value) right away; declaring and selecting run behind it.
    const values = context.keys.filter(key => key.envName === envName)
    pendingNewKeyCard.current = envName
    setPendingEnvs(current => current.includes(envName) ? current : [...current, envName])
    if (values.length === 1) place(skillId, envName, values[0].keyId)
    const requireCurrent = (): void => { if (!keyContextCurrent(context)) throw new Error(t("Account or workspace changed. Return to the original workspace and try again")) }
    try {
      requireCurrent()
      const fresh = await readSkillEnvDeclaration(skillId)
      requireCurrent()
      if (fresh.state === 'invalid') throw new Error(t("This Skill’s key declaration is invalid. Fix it before adding"))
      if (!fresh.entries.some(entry => entry.key === envName)) {
        const updated = await declareSkillEnv(skillId, [...fresh.entries, { key: envName, required: true }], fresh.contentSha256)
        requireCurrent(); if (updated.id === skill.id) replaceSkill(updated)
      }
      if (values.length === 1) {
        const next = await selectSkillKey(context.space, context.accountUserId, skillId, envName, values[0].keyId)
        requireCurrent()
        const permission = next.find(row => row.envName === envName && row.state === 'needs_consent')
        if (permission) setConsent({ row: permission, keyId: values[0].keyId })
        toast(permission ? t("Declared {envName}. Allow use of this value", { envName: envName }) : t("Declared {envName} and connected the only value", { envName: envName }))
      } else toast(t("Declared {envName}. Choose from {length} values", { envName: envName, length: values.length }))
      notifyEnvReadinessChanged()
    } catch (e: unknown) {
      setPendingEnvs(current => current.filter(env => env !== envName)); place(skillId, envName, null)
      setFailure(keyError(e))
    } finally { flight.current = false; void reload() }
  }
  const choices = existingKeyChoices(context.keys, envs, query)
  const chooseLocked = rowDisabled || Boolean(skill.isSystem) || !canManage
  useEffect(() => { if (chooseLocked) { setMenuOpen(false); setQuery('') } }, [chooseLocked])
  const current = dialog ? context.keys.find(key => key.keyId === dialog.key.keyId) ?? dialog.key : null
  const missing = graphHasMissing(envs, rows, keys)
  return <section className="skill-key-graph" id="skill-detail-env" aria-label={t("Keys for {name}", { name: skill.name })} aria-busy={loading || busy || connection.busy} onKeyDown={event => {
    if (organizing && event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); finishOrganizing() }
  }}>
    {(error || failure) && <div className="banner banner-error" role="alert">{error || failure}<button type="button" className="btn btn-soft" onClick={reload}>{t("Reload")}</button></div>}
    <div className="key-graph-columns" ref={area}>
      <div className="key-column-heading inspector-key-heading">{t("Key values")}{organizing && <button type="button" className="btn btn-soft btn-sm" onClick={finishOrganizing}>{t("Done")}</button>}</div><div className="key-column-heading">{t("Skill")}</div>
      <KeyLines area={area} column={column} skillColumn={skillColumn} connections={connections} signature={signature} drag={connection.drag} selectedLine={selectedLine} onSelectLine={rowDisabled || loading ? undefined : selectLine} />
      {hint && !connection.drag && !rowDisabled && !loading && keys.some(key => key.keyId === hint.keyId) && graphConnectionKeyId(rows.find(row => row.envName === hint.envName)) !== hint.keyId && <KeyHandleHint point={hint}>{t("Switch to this value")}</KeyHandleHint>}
      <div className="key-value-column" ref={column} onScroll={hideHint}>
        {envs.map(envName => {
          const row = rows.find(row => row.envName === envName)
          const candidates = keys.filter(key => key.envName === envName)
          const activeId = graphConnectionKeyId(row)
          const hasActive = candidates.some(key => key.keyId === activeId)
          const purpose = snapshot?.entries.find(entry => entry.key === envName)?.description ?? skill.envDeps.find(dep => dep.key === envName)?.description ?? ''
          const chooseDisabled = rowDisabled || loading || row?.state === 'syncing'
          return <KeyVariableCard key={envName} envName={envName} missing={!hasActive} disabled={rowDisabled} ariaLabel={`${envName}, ${RESOLUTION_LABELS[row?.state ?? 'missing']}`} onAdd={() => addDraft(envName)} purpose={<KeyPurpose envName={envName} purpose={purpose} disabled={!canManage || rowDisabled || !snapshot || declarationStale || purposeSaving} title={!canManage ? t("Maintained by the author") : !skill.localPath ? t("Install locally to edit") : !snapshot || declarationStale ? t("Loading purpose…") : busy || connection.busy || purposeSaving ? t("Processing…") : t("Double-click to edit purpose")} onSave={description => savePurpose(envName, description)} />}>
            {[...candidates, ...(!hasActive || drafts.includes(envName) ? [undefined] : [])].map(item => <KeyValueRow key={item?.keyId ?? 'draft'} context={context} item={item} envName={envName} active={Boolean(item && item.keyId === activeId)} missing={!hasActive} awaitingConsent={Boolean(item && row?.state === 'needs_consent' && row.keyId === item.keyId)} disabled={rowDisabled} chooseDisabled={chooseDisabled} draft={drafts.includes(envName) && !item} skillId={skillId} inspector={{ organizing, startOrganizing, focusTeamId }} onConsent={(row, keyId) => setConsent({ row, keyId })} onDone={() => { setDrafts(d => d.filter(env => env !== envName)); reload() }} onRefresh={reload} onCancel={() => setDrafts(d => d.filter(env => env !== envName))} onAction={(action, key) => setDialog({ action, key })} onSelect={keyboard => { if (item) connection.choose(item.keyId, keyboard) }} onHint={point => { if (item && !connection.drag && item.keyId !== activeId && !chooseDisabled) showHint(point, item); else hideHint() }} onDrag={event => { hideHint(); if (item) connection.startDrag(event, item.keyId) }} />)}
          </KeyVariableCard>
        })}
        {newVariables.map(id => <KeyNewVariableCard key={id} context={context} skill={skill} canManage={canManage} disabled={rowDisabled} onCancel={() => setNewVariables(current => current.filter(item => item !== id))} onDone={(key, updated) => { if (!updated || updated.id === skill.id) pendingNewKeyCard.current = key.envName; if (updated && updated.id === skill.id) replaceSkill(updated); setNewVariables(current => current.filter(item => item !== id)); void reload() }} />)}
        <div className="key-add-row">
          <button type="button" className="key-add-card" disabled={rowDisabled || skill.isSystem} title={!skill.localPath ? t("Install locally to add") : undefined} onClick={() => setNewVariables(current => [...current, crypto.randomUUID()])}><Icon name="plus" size={14} />{t("Add a key")}</button>
          <span className="key-add-divider" aria-hidden="true" />
          <button type="button" ref={menuTrigger} className="key-add-card" aria-haspopup="menu" aria-expanded={menuOpen} disabled={chooseLocked} title={!skill.localPath ? t("Install locally to add") : !canManage ? t("Maintained by the author") : undefined} onClick={() => { setMenuOpen(open => !open); setQuery('') }}><Icon name="key-round" size={14} />{t("Choose an existing key")}<Icon name="chev" size={12} /></button>
        </div>
        {/* No blur-to-close: WebKit moves focus to the sheet when a button is clicked, which would unmount the item before its click.
            Pointer clicks outside, Escape and Tab close the menu instead. */}
        <MotionPresence>{menuOpen && !chooseLocked && <AnchoredPopover anchor={menuTrigger} className="overlay-menu" onClose={() => setMenuOpen(false)}><div ref={menu} className="key-choose-menu" onKeyDown={menuKey}>
          <label className="key-choose-search"><Icon name="search" size={14} /><input autoFocus aria-label={t("Search variable names")} aria-controls="key-choose-list" placeholder={t("Search variable names")} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault(); if (choices[0]) void chooseExisting(choices[0])
          }} /></label>
          <div id="key-choose-list" role="menu" aria-label={t("Choose an existing key")} className="key-choose-list">
            {choices.map(envName => <button type="button" role="menuitem" className="key-choose-item" key={envName} onMouseDown={event => event.preventDefault()} onClick={() => { void chooseExisting(envName) }}><span className="key-variable-icon"><Icon name="key-round" size={12} /></span><code>{envName}</code></button>)}
          </div>
          {!choices.length && <p className="key-choose-empty">{existingKeyChoices(context.keys, envs, '').length ? t("No matching keys") : t("No keys available. Add a key first")}</p>}
        </div></AnchoredPopover>}</MotionPresence>
      </div>
      <KeySkillColumn column={skillColumn} signature={signature}><KeySkillCard target={targets[0]} missing={missing} /></KeySkillColumn>
    </div>

    <MotionPresence>{consent && <KeySelectionDialog context={context} skillId={skillId} row={consent.row} initialKeyId={consent.keyId} onClose={() => setConsent(null)} onDone={() => { setConsent(null); reload() }} />}</MotionPresence>
    <MotionPresence>{dialog?.action === 'share' && current?.isOwner && <KeyShareDialog context={context} item={current} onClose={() => setDialog(null)} onDone={reload} />}</MotionPresence>
    <MotionPresence>{dialog?.action === 'delete' && current?.isOwner && <KeyDeleteDialog context={context} item={current} refs={keySkillRefs(current, [skill, ...useStore.getState().skills.filter(item => item.id !== skill.id)], useStore.getState().teams, useStore.getState().teamSkills, { [skillId]: rows })} onClose={() => setDialog(null)} onDone={() => { setDialog(null); reload() }} />}</MotionPresence>
  </section>
}
