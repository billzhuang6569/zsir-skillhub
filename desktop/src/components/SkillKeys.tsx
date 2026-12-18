import { t, useI18n } from '../lib/i18n.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { openUrl } from '@tauri-apps/plugin-opener'
import { useStore, type EnvDep, type LocalSkill } from '../store/index.js'
import { Icon, type IconName } from './Icon.js'
import { Tooltip } from './Tooltip.js'
import { toast } from './Toast.js'
import {
  createVaultKeyVariant,
  deleteSkillEnv,
  getKeyVaultSettings,
  getSkillEnvSourcePolicy,
  listVaultKeys,
  setSkillEnv,
  setSkillEnvSource,
  setVaultKey,
  setVaultKeyAliases,
  suggestVaultKeyAlias,
  type SkillEnvScope,
  type SkillEnvSourcePolicyRow,
  type EnvSuggestion,
  type VaultKeyAliasSuggestion,
} from '../lib/tauri.js'
import { captureSessionScope, getSessionLocalSkill as getLocalSkill, requireSessionSpace, sessionSpaceMatches } from '../lib/session-scope.js'
import { envConfidenceLabel, envEvidenceText } from '../lib/env-declaration.js'
import { readAuthSpace } from '../store/index.js'
import { ENV_READINESS_CHANGED_EVENT, type EnvReadinessChange } from '../lib/env-readiness.js'
import { reconcileLocalSkillRefresh } from '../lib/ui-helpers.js'
import { userMessage } from '../lib/user-message.js'
import {
  acceptsVaultResponse,
  aliasesOf,
  loadKeyVault,
  mergeAlias,
  primaryVaultKey,
  removeAlias,
  validateVariantLabel,
  variantChoices,
  variantDisplayName,
  vaultDefaultFor,
} from '../lib/keys.js'
import {
  KEY_COPY,
  aliasSuggestionSegments,
  aliasSuggestionText,
  dismissKeysExplainer,
  readKeysExplainerDismissed,
  currentSourceChoiceId,
  keyRowElements,
  keySourceChoices,
  keyRowStatus,
  openKeyConsent,
  type KeyRowStatus,
  type KeyViewerRole,
} from '../lib/skill-keys.js'
import './SkillKeys.css'
import { useUnifiedKeys } from '../lib/use-unified-keys.js'
import { keyError } from '../lib/unified-keys.js'
import { SkillKeyConnection } from './UnifiedKeys.js'

/** The sidecar id every native env command expects. */
export function managedKeySkillId(skill: LocalSkill): string {
  return skill.marketplaceLocalId ?? skill.id
}

/** Default descriptions the APP writes itself are not a declared purpose. */
const GENERATED_DESCRIPTIONS = new Set(['\u7531\u7528\u6237\u624b\u52a8\u6dfb\u52a0', '\u7531 SkillHub \u9759\u6001\u5206\u6790\u68c0\u6d4b'])

export function keyPurposeText(description: string | undefined | null): string | null {
  const text = description?.trim()
  return text && !GENERATED_DESCRIPTIONS.has(text) ? text : null
}

export type SkillKeyPolicy = {
  rows: SkillEnvSourcePolicyRow[]
  loading: boolean
  error: string | null
  reload: () => void
}

/**
 * Reads the resolved policy for one installed Skill and re-reads it whenever
 * a value, source or declaration changes (here, in the guide or on the Keys
 * page). The response carries names and states only.
 */
export function useSkillKeyPolicy(skill: LocalSkill): SkillKeyPolicy {
  const capabilities = useSpaceCapabilities()
  const currentUser = useStore((state) => state.currentUser)
  const authStatus = useStore((state) => state.authStatus)
  const managedSkillId = managedKeySkillId(skill)
  const declarationKey = skill.envDeps.map((dependency) => `${dependency.key}:${dependency.configured}:${dependency.pending ? 1 : 0}`).join('|')
  const [rows, setRows] = useState<SkillEnvSourcePolicyRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [version, setVersion] = useState(0)
  const rowsOwner = useRef<string | null>(null)
  const reload = useCallback((): void => setVersion((value) => value + 1), [])

  useEffect(() => {
    const onChange = (event: Event): void => {
      const detail = (event as CustomEvent<EnvReadinessChange | undefined>).detail
      if (!detail?.skillId || detail.skillId === managedSkillId) reload()
    }
    window.addEventListener(ENV_READINESS_CHANGED_EVENT, onChange)
    return () => { window.removeEventListener(ENV_READINESS_CHANGED_EVENT, onChange) }
  }, [managedSkillId, reload])

  useEffect(() => {
    let active = true
    // The native command uses these only to prove that the WebView and Runtime
    // Session still represent the same account. Native ownership metadata,
    // not this space's presence, decides whether any Server source is queried.
    const space = currentUser ? readAuthSpace() : null
    const accountUserId = currentUser?.id
    // Re-reads keep the previous rows on screen; another account or Skill never does.
    const owner = `${accountUserId ?? ''}:${managedSkillId}`
    if (rowsOwner.current !== owner) { rowsOwner.current = owner; setRows([]) }
    setError(null)
    setLoading(true)
    if (authStatus === 'restoring' || !skill.localPath) return () => { active = false }
    void getSkillEnvSourcePolicy(managedSkillId, accountUserId ?? null, capabilities.teamKeys)
      .then((next: SkillEnvSourcePolicyRow[]) => { if (active) setRows(next) })
      .catch((reason: unknown) => { if (active) { setRows([]); setError(keyError(reason)) } })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [authStatus, currentUser, capabilities.teamKeys, declarationKey, managedSkillId, skill.localPath, version])

  return { rows, loading, error, reload }
}

// ── 「Variable name不一致」 (#288) ──

// One native lookup per account + key; any key or value change drops them all.
const aliasSuggestions = new Map<string, Promise<VaultKeyAliasSuggestion | null>>()
let aliasCacheBound = false

function cachedAliasSuggestion(key: string, accountUserId: string | null): Promise<VaultKeyAliasSuggestion | null> {
  if (!aliasCacheBound && typeof window !== 'undefined') {
    window.addEventListener(ENV_READINESS_CHANGED_EVENT, () => aliasSuggestions.clear())
    aliasCacheBound = true
  }
  const id = `${accountUserId ?? ''}:${key}`
  let pending = aliasSuggestions.get(id)
  if (!pending) {
    // A failed lookup simply shows no prompt.
    pending = suggestVaultKeyAlias(key, accountUserId).catch(() => null)
    aliasSuggestions.set(id, pending)
  }
  return pending
}

/** The vault's same-service key under another name, while this row still needs a value. */
function useAliasSuggestion(key: string, enabled: boolean, accountUserId: string | null): VaultKeyAliasSuggestion | null {
  const [suggestion, setSuggestion] = useState<VaultKeyAliasSuggestion | null>(null)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const onChange = (): void => setVersion((value) => value + 1)
    window.addEventListener(ENV_READINESS_CHANGED_EVENT, onChange)
    return () => window.removeEventListener(ENV_READINESS_CHANGED_EVENT, onChange)
  }, [])

  useEffect(() => {
    setSuggestion(null)
    if (!enabled) return
    let active = true
    void cachedAliasSuggestion(key, accountUserId).then((next) => { if (active) setSuggestion(next) })
    return () => { active = false }
  }, [accountUserId, enabled, key, version])

  return suggestion
}

/** Keeps the store's vault slice (Keys page, team share choices) in step after an alias write. */
async function refreshKeyVault(accountUserId: string | null): Promise<void> {
  const next = await loadKeyVault(accountUserId, { listVaultKeys, getKeyVaultSettings })
  const state = useStore.getState()
  if (acceptsVaultResponse(state.currentUser?.id ?? null, next)) state.setKeyVault(next)
}

async function vaultAliases(existingKey: string, accountUserId: string | null): Promise<string[]> {
  const entry = primaryVaultKey(await listVaultKeys(accountUserId), existingKey)
  return entry ? aliasesOf(entry) : []
}

/**
 * 「你已有一把 fal.ai Keys：FAL_KEY …」: 「用 FAL_KEY」 adds this name as an
 * alias of the vault key (no value is copied or shown); 「Enter value新的值」 opens
 * the usual fill form.
 */
function KeyAliasSuggestion({ keyName, suggestion, panelId, onFillNew }: {
  keyName: string
  suggestion: VaultKeyAliasSuggestion
  panelId: string
  onFillNew: () => void
}) {
  useI18n()
  const accountUserId = useStore((state) => state.currentUser?.id ?? null)
  const [linking, setLinking] = useState(false)
  const inFlight = useRef(false)
  const { service, existingKey } = suggestion

  const link = async (): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setLinking(true)
    try {
      await setVaultKeyAliases(existingKey, mergeAlias(await vaultAliases(existingKey, accountUserId), keyName), accountUserId)
      await refreshKeyVault(accountUserId).catch(() => undefined)
      toast(KEY_COPY.aliasLinkedToast(keyName, existingKey), 'default', async () => {
        try {
          await setVaultKeyAliases(existingKey, removeAlias(await vaultAliases(existingKey, accountUserId), keyName), accountUserId)
          await refreshKeyVault(accountUserId).catch(() => undefined)
        } catch (reason: unknown) {
          toast(userMessage(reason), 'error')
        }
      })
    } catch (reason: unknown) {
      toast(userMessage(reason), 'error')
    } finally {
      inFlight.current = false
      setLinking(false)
    }
  }

  return <div className="key-alias-suggest" role="group" aria-label={aliasSuggestionText(service, existingKey, keyName)} aria-busy={linking}>
    <p>{aliasSuggestionSegments(service, existingKey, keyName).map((segment, index) => segment.code
      ? <code key={index} className="key-alias-tag">{segment.text}</code>
      : <span key={index}>{segment.text}</span>)}</p>
    <div className="key-req-panel-actions">
      <button type="button" className="btn btn-ghost btn-sm" disabled={linking} aria-controls={panelId} onClick={onFillNew}>{KEY_COPY.aliasFillNew}</button>
      <button type="button" className="btn btn-primary btn-sm" disabled={linking} onClick={() => void link()}>{linking ? KEY_COPY.aliasLinking : KEY_COPY.aliasUseButton(existingKey)}</button>
    </div>
  </div>
}

type BadgeView = { label: string; icon: IconName; tone: 'success' | 'warning' | 'muted' }

const STATUS_BADGES: Record<KeyRowStatus, BadgeView> = {
  ready: { get label() { return KEY_COPY.ready }, icon: 'check', tone: 'success' },
  needs_value: { get label() { return KEY_COPY.needsValue }, icon: 'key-round', tone: 'warning' },
  needs_choice: { get label() { return KEY_COPY.choose }, icon: 'list', tone: 'warning' },
  needs_consent: { get label() { return KEY_COPY.awaitingConsent }, icon: 'lock', tone: 'warning' },
  get loading(): BadgeView { return { label: t("Loading…"), icon: 'clock', tone: 'muted' } },
  get error(): BadgeView { return { label: t("Failed to load"), icon: 'warn', tone: 'muted' } },
  get pending(): BadgeView { return { label: t("Unconfirmed"), icon: 'clock', tone: 'warning' } },
}

export function KeyStatusBadge({ status }: { status: KeyRowStatus }) {
  useI18n()
  const badge = STATUS_BADGES[status]
  return <span className={`key-req-badge ${badge.tone}`}><Icon name={badge.icon} size={12} strokeWidth={1.9} />{badge.label}</span>
}

type ListProps = {
  skill: LocalSkill
  role: KeyViewerRole
  policy: SkillKeyPolicy
  /** Updates the Skill in the store after a value or declaration write. */
  replaceSkill?: (skill: LocalSkill) => void
  onConfirmPending?: (key: string, required: boolean) => Promise<void>
  onCreatePersonalCopy?: (key: string, required: boolean) => void
  /** The guide reuses the rows without the per-row author confirmation. */
  variant?: 'sheet' | 'guide'
  onBusyChange?: (busy: boolean) => void
}

export function KeyRequirementList({ skill, role, policy, replaceSkill, onConfirmPending, onCreatePersonalCopy, variant = 'sheet', onBusyChange }: ListProps) {
  useI18n()
  const vault = useUnifiedKeys()
  const lastRun = useStore(s => s.lastRunFailures[skill.id])
  const refresh = (): void => { vault.reload(); policy.reload() }
  return <ul className={`key-req-list ${variant}`} aria-label={t("{displayName} required keys", { displayName: skill.displayName })}>
    {lastRun && variant === 'sheet' && <li className="banner banner-info">{t("Last run diagnostics ·")} {new Date(lastRun.at).toLocaleString()}: {keyError(lastRun.message || t("Run did not complete"))}{t(". Past diagnostics do not reflect the current configuration.")}</li>}
    {skill.envDeps.map((dependency) => !dependency.pending ? vault.context?.enabled ? <SkillKeyConnection key={dependency.key} context={vault.context} compact={variant === 'guide'} onBusyChange={onBusyChange} skill={skill} dependency={dependency} row={policy.rows.find(r => r.key === dependency.key)?.resolution} loading={policy.loading} error={policy.error || vault.error} reload={refresh} /> : <li className="key-req-row" key={dependency.key}><code>{dependency.key}</code><span>{vault.loading ? t("Checking key vault…") : vault.error || t("Legacy vault migration is incomplete. Existing values can still be used. Update them or complete migration on the Keys page.")}</span><button type="button" className="btn btn-soft" onClick={() => { useStore.getState().setKeysPageIntent({ tab: 'personal' }); useStore.getState().setView('keys') }}>{t("Open Keys")}</button></li> : <KeyRequirementRow
      key={dependency.key}
      skill={skill}
      dependency={dependency}
      role={role}
      policy={policy}
      replaceSkill={replaceSkill}
      onConfirmPending={variant === 'sheet' ? onConfirmPending : undefined}
      onCreatePersonalCopy={variant === 'sheet' ? onCreatePersonalCopy : undefined}
    />)}
  </ul>
}

function KeyRequirementRow({ skill, dependency, role, policy, replaceSkill, onConfirmPending, onCreatePersonalCopy }: Omit<ListProps, 'variant'> & { dependency: EnvDep }) {
  useI18n()
  const row = policy.rows.find((candidate) => candidate.key === dependency.key)
  const status = dependency.pending ? 'pending' : keyRowStatus(row, policy.loading && !row, Boolean(policy.error))
  const installed = Boolean(skill.localPath)
  const elements = keyRowElements({ role, status, row, dependency, installed })
  const [panel, setPanel] = useState<'fill' | 'choose' | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [required, setRequired] = useState(dependency.required)
  useEffect(() => { setRequired(dependency.required) }, [dependency.required])
  const purpose = keyPurposeText(dependency.description ?? row?.description)
  const panelId = `key-req-panel-${managedKeySkillId(skill)}-${dependency.key}`
  const accountUserId = useStore((state) => state.currentUser?.id ?? null)
  const suggestion = useAliasSuggestion(dependency.key, elements.primary === 'fill', accountUserId)
  const suggesting = Boolean(suggestion) && elements.primary === 'fill' && panel !== 'fill'

  // A resolved row closes a panel whose job is done (e.g. filled elsewhere).
  useEffect(() => {
    if (panel === 'fill' && status !== 'needs_value' && status !== 'loading') setPanel(null)
  }, [panel, status])

  const confirm = async (): Promise<void> => {
    if (!onConfirmPending || confirming) return
    setConfirming(true)
    try { await onConfirmPending(dependency.key, required) }
    finally { setConfirming(false) }
  }

  return <li className="key-req-row" data-state={status}>
    <div className="key-req-main">
      <div className="key-req-title">
        <code className="key-req-name" title={dependency.key}>{dependency.key}</code>
        <KeyStatusBadge status={status} />
        {elements.runtimeTag && <span className="key-req-tag">{KEY_COPY.runtimeRequest}</span>}
      </div>
      {purpose && <p className="key-req-purpose">{purpose}</p>}
      {dependency.pending && role !== 'author' && <p className="key-req-purpose">{t("Ask the author to add the requirement, or save your own copy of the Skill and add it yourself.")}</p>}
      {elements.obtainUrl && <button type="button" className="key-req-obtain" onClick={() => void openUrl(elements.obtainUrl!).catch((reason: unknown) => toast(userMessage(reason), 'error'))}>
        {t("How to get it")}<Icon name="arrow-right" size={12} />
      </button>}
    </div>
    <div className="key-req-action">
      {elements.using && (elements.switchable
        ? <button type="button" className="key-req-using switchable" aria-expanded={panel === 'choose'} aria-controls={panelId} onClick={() => setPanel(panel === 'choose' ? null : 'choose')}>
          {elements.using}<Icon name="chev" size={12} />
        </button>
        : <span className="key-req-using">{elements.using}</span>)}
      {elements.primary === 'fill' && !suggesting && <button type="button" className="btn btn-primary btn-sm" aria-expanded={panel === 'fill'} aria-controls={panelId} onClick={() => setPanel(panel === 'fill' ? null : 'fill')}>{t("Enter value")}</button>}
      {elements.primary === 'choose' && <button type="button" className="btn btn-primary btn-sm" aria-expanded={panel === 'choose'} aria-controls={panelId} onClick={() => setPanel(panel === 'choose' ? null : 'choose')}>{t("Choose")}</button>}
      {elements.primary === 'consent' && <button type="button" className="btn btn-primary btn-sm" onClick={() => openKeyConsent({ skillId: managedKeySkillId(skill), skillName: skill.displayName, keys: [dependency.key], requestedAt: Date.now() })}>{t("Allow")}</button>}
      {elements.confirmPending && onConfirmPending && <button type="button" className="btn btn-ghost btn-sm" disabled={confirming} onClick={() => void confirm()}>{confirming ? t("Confirming…") : t("Confirm requirement")}</button>}
      {dependency.pending && role !== 'author' && onCreatePersonalCopy && <button type="button" className="btn btn-soft btn-sm" onClick={() => onCreatePersonalCopy(dependency.key, required)}>{t("Save as my Skill and add requirement")}</button>}
    </div>
    {suggesting && suggestion && <KeyAliasSuggestion keyName={dependency.key} suggestion={suggestion} panelId={panelId} onFillNew={() => setPanel('fill')} />}
    {panel === 'fill' && !dependency.pending && <KeyFillForm id={panelId} skill={skill} keyName={dependency.key} replaceSkill={replaceSkill} onDone={() => { setPanel(null); policy.reload() }} onCancel={() => setPanel(null)} />}
    {panel === 'choose' && !dependency.pending && row && <KeyChoiceList id={panelId} skill={skill} row={row} onDone={() => { setPanel(null); policy.reload() }} onCancel={() => setPanel(null)} />}
  </li>
}

/**
 * The existing password input, now inline: 「保存到Keys库」 writes the account
 * vault (every Skill declaring the key can use it), 「仅此 Skill」 keeps it as
 * this Skill's own value. The value lives only in this input until saved and
 * is cleared right after; it is never echoed back.
 */
export function KeyFillForm({ id, skill, keyName, replaceSkill, onDone, onCancel }: {
  id: string
  skill: LocalSkill
  keyName: string
  replaceSkill?: (skill: LocalSkill) => void
  onDone: () => void
  onCancel: () => void
}) {
  useI18n()
  const accountUserId = useStore((state) => state.currentUser?.id ?? null)
  const vault = useStore((state) => state.keyVault)
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // #306 「存为带Tags的新Keys」: the label input shows once chosen.
  const [labeling, setLabeling] = useState(false)
  const [label, setLabel] = useState('')
  const inFlight = useRef(false)
  const managedSkillId = managedKeySkillId(skill)
  const vaultCurrent = vault.status === 'ready' && vault.accountUserId === accountUserId
  const defaultEntry = vaultCurrent ? vaultDefaultFor(vault.keys, keyName) : undefined

  // The third option needs to know whether the name already has a default value.
  useEffect(() => {
    if (vaultCurrent) return
    void refreshKeyVault(accountUserId).catch(() => undefined)
  }, [accountUserId, vaultCurrent])

  const saveAsVariant = async (): Promise<void> => {
    if (!value || !defaultEntry || inFlight.current) return
    const problem = validateVariantLabel(label, variantChoices(defaultEntry).map((choice) => choice.label))
    if (problem) { setError(problem); return }
    inFlight.current = true
    setSaving(true)
    setError(null)
    try {
      const trimmed = label.trim()
      const { variant } = await createVaultKeyVariant(defaultEntry.key, trimmed, value, accountUserId)
      setValue('')
      await setSkillEnvSource(managedSkillId, keyName, { kind: 'personalVariant', variant }, accountUserId)
      await refreshKeyVault(accountUserId).catch(() => undefined)
      toast(KEY_COPY.variantSavedToast(defaultEntry.key, trimmed))
      onDone()
    } catch (reason: unknown) {
      setError(userMessage(reason))
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  const save = async (scope: SkillEnvScope): Promise<void> => {
    const session = captureSessionScope()
    if (!value || inFlight.current) return
    inFlight.current = true
    setSaving(true)
    setError(null)
    try {
      await setSkillEnv(managedSkillId, keyName, value, accountUserId, scope)
      await requireSessionSpace(session)
      setValue('')
      const local = await getLocalSkill(managedSkillId, session)
      await requireSessionSpace(session)
      if (local && replaceSkill) replaceSkill(reconcileLocalSkillRefresh(skill, local))
      toast(scope === 'skill' ? t("{keyName} saved for this Skill only", { keyName: keyName }) : t("{keyName} saved to your key vault", { keyName: keyName }))
      onDone()
    } catch (reason: unknown) {
      if (await sessionSpaceMatches(session)) setError(userMessage(reason))
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  return <div className="key-req-panel" id={id}>
    <label className="secret-input-label">
      <span>{keyName}</span>
      <input type="password" autoFocus autoComplete="off" spellCheck={false} value={value} disabled={saving}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void save('vault')
          if (event.key === 'Escape') { event.stopPropagation(); onCancel() }
        }}
        placeholder={t("Paste a key and save")} />
    </label>
    <p className="key-req-hint">{labeling ? KEY_COPY.saveAsVariantHint : KEY_COPY.fillHint}</p>
    {labeling && <label className="secret-input-label">
      <span>{KEY_COPY.variantLabel}</span>
      <input className="key-alias-input" value={label} disabled={saving} autoComplete="off" spellCheck={false}
        placeholder={KEY_COPY.variantLabelPlaceholder}
        onChange={(event) => { setLabel(event.target.value); setError(null) }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void saveAsVariant()
          if (event.key === 'Escape') { event.stopPropagation(); setLabeling(false) }
        }} />
    </label>}
    {error && <div className="banner banner-error" role="alert"><Icon name="warn" size={14} />{error}</div>}
    <div className="key-req-panel-actions">
      <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={labeling ? () => setLabeling(false) : onCancel}>{t("Cancel")}</button>
      {labeling
        ? <button type="button" className="btn btn-primary btn-sm" disabled={!value || !label.trim() || saving} onClick={() => void saveAsVariant()}>{saving ? t("Saving…") : KEY_COPY.saveAsVariant}</button>
        : <>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!value || saving} onClick={() => void save('skill')}>{KEY_COPY.skillOnly}</button>
          {defaultEntry && <button type="button" className="btn btn-ghost btn-sm" disabled={!value || saving} onClick={() => { setLabeling(true); setError(null) }}>{KEY_COPY.saveAsVariant}</button>}
          <button type="button" className="btn btn-primary btn-sm" disabled={!value || saving} onClick={() => void save('vault')}>{saving ? t("Saving…") : KEY_COPY.fillVault}</button>
        </>}
    </div>
  </div>
}

/**
 * 「更换」 on the Keys page (#294): the same password input as
 * {@link KeyFillForm}, writing the account vault directly. Every Skill that
 * uses the vault value picks up the new one; per-Skill values are untouched.
 */
export function VaultKeyReplaceForm({ id, keyName, variant = null, label = null, onDone, onCancel, onBusyChange }: {
  id: string
  keyName: string
  /** #306: the labelled variant to replace (`null` = the unlabelled value). */
  variant?: string | null
  label?: string | null
  onBusyChange?: (busy: boolean) => void
  onDone: () => void
  onCancel: () => void
}) {
  useI18n()
  const accountUserId = useStore((state) => state.currentUser?.id ?? null)
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)

  const save = async (): Promise<void> => {
    if (!value || inFlight.current) return
    inFlight.current = true
    setSaving(true)
    onBusyChange?.(true)
    setError(null)
    try {
      await setVaultKey(keyName, value, accountUserId, variant)
      setValue('')
      toast(t("{value} updated. Skills using the vault will use the new value on their next run", { value: variantDisplayName(keyName, label) }))
      onDone()
    } catch (reason: unknown) {
      setError(userMessage(reason))
    } finally {
      inFlight.current = false
      setSaving(false)
      onBusyChange?.(false)
    }
  }

  return <div className="key-req-panel" id={id}>
    <label className="secret-input-label">
      <span>{variantDisplayName(keyName, label)}</span>
      <input type="password" autoFocus autoComplete="off" spellCheck={false} value={value} disabled={saving}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void save()
          if (event.key === 'Escape') { event.stopPropagation(); onCancel() }
        }}
        placeholder={t("Paste a new key and save")} />
    </label>
    <p className="key-req-hint">{KEY_COPY.replaceHint}</p>
    {error && <div className="banner banner-error" role="alert"><Icon name="warn" size={14} />{error}</div>}
    <div className="key-req-panel-actions">
      <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={onCancel}>{t("Cancel")}</button>
      <button type="button" className="btn btn-primary btn-sm" disabled={!value || saving} onClick={() => void save()}>{saving ? t("Saving…") : KEY_COPY.fillVault}</button>
    </div>
  </div>
}

/** 「Choose」: one radio per usable key; the pick is written as this Skill's policy. */
export function KeyChoiceList({ id, skill, row, onDone, onCancel }: {
  id: string
  skill: LocalSkill
  row: SkillEnvSourcePolicyRow
  onDone: () => void
  onCancel: () => void
}) {
  useI18n()
  const currentUser = useStore((state) => state.currentUser)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const managedSkillId = managedKeySkillId(skill)
  const choices = keySourceChoices(row)
  const current = currentSourceChoiceId(row)

  const run = async (action: () => Promise<void>, message: string): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(null)
    try {
      await action()
      toast(message)
      onDone()
    } catch (reason: unknown) {
      setError(userMessage(reason))
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return <div className="key-req-panel" id={id}>
    <div className="key-req-choices" role="radiogroup" aria-label={t("{key} key selection", { key: row.key })}>
      {choices.map((choice) => {
        const value = choice.id
        const label = choice.label
        return <label key={value} className={`key-req-choice${value === current ? ' checked' : ''}`}>
          <input type="radio" name={`${id}-choice`} value={value} checked={value === current} disabled={busy || (choice.source.kind === 'team' && !currentUser)}
            onChange={() => {
              if (value === current) return
              // #306: 你的Keys · 公司 is written as { kind: 'personalVariant', variant }.
              void run(() => setSkillEnvSource(managedSkillId, row.key, choice.source, currentUser?.id ?? null), t("{key} now uses {label}", { key: row.key, label: label }))
            }} />
          <span>{label}</span>
        </label>
      })}
    </div>
    {row.personalSource === 'override' && <button type="button" className="key-req-link" disabled={busy}
      onClick={() => void run(() => deleteSkillEnv(managedSkillId, row.key, currentUser?.id ?? null), t("{key} no longer uses a value specific to this Skill", { key: row.key }))}>
      {t("Use the vault value for")} {row.key}
    </button>}
    {error && <div className="banner banner-error" role="alert"><Icon name="warn" size={14} />{error}</div>}
    <div className="key-req-panel-actions">
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onCancel}>{busy ? t("Saving…") : t("Close")}</button>
    </div>
  </div>
}

/**
 * 「什么是Keys?」 (#289 board 2): three short columns above 「需要的Keys」.
 * 「不再显示」 is remembered on this computer.
 */
export function KeysExplainer() {
  useI18n()
  const [dismissed, setDismissed] = useState(() => readKeysExplainerDismissed())
  if (dismissed) return null
  const columns: Array<{ icon: IconName; title: string; body: string }> = [
    { icon: 'key-round', title: KEY_COPY.explainerWhatTitle, body: KEY_COPY.explainerWhat },
    { icon: 'lock', title: KEY_COPY.explainerWhereTitle, body: KEY_COPY.explainerWhere },
    { icon: 'check', title: KEY_COPY.explainerHowTitle, body: KEY_COPY.explainerHow },
  ]
  return <section className="key-explainer" aria-labelledby="key-explainer-title">
    <div className="key-explainer-head">
      <h3 id="key-explainer-title"><Icon name="info" size={14} />{KEY_COPY.explainerTitle}</h3>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { dismissKeysExplainer(); setDismissed(true) }}>{KEY_COPY.explainerDismiss}</button>
    </div>
    <div className="key-explainer-columns">
      {columns.map((column) => <div key={column.title} className="key-explainer-column">
        <b><Icon name={column.icon} size={13} />{column.title}</b>
        <p>{column.body}</p>
      </div>)}
    </div>
  </section>
}

/** One 「重新检测」 result: name, confidence pill, and its evidence in a tooltip (#284). */
export function DetectedKeyRow({ suggestion, declared }: { suggestion: EnvSuggestion; declared: boolean }) {
  useI18n()
  const evidence = envEvidenceText(suggestion)
  return <li className="key-detect-row">
    <code>{suggestion.key}</code>
    <span className={`key-confidence key-confidence-${suggestion.confidence}`}>{envConfidenceLabel(suggestion.confidence)}</span>
    {declared && <span className="key-detect-declared">{t("Already listed")}</span>}
    {evidence && <Tooltip content={evidence} placement="top" align="end">
      <span className="key-detect-evidence" tabIndex={0} role="img" aria-label={t("{key} detection evidence", { key: suggestion.key })}><Icon name="info" size={13} /></span>
    </Tooltip>}
  </li>
}
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
