import { t } from './i18n.ts'
import type {
  KeyConsentRequest,
  SkillEnvSource,
  SkillEnvSourceOption,
  SkillEnvSourcePolicyRow,
} from './tauri.js'

/**
 * 「需要的钥匙」 (#255): the pure model behind the Skill detail section, the
 * list badges and the first-install guide. It reads only key names, states and
 * team names from the resolved policy; no function here ever sees a value.
 */

export const KEYS_SECTION_TITLE = 'Required keys'

export const KEY_COPY = {
  get personal() { return t("Your key") },
  get personalOverride() { return t("Your key (this Skill only)") },
  // #306 同名多把钥匙
  get personalDefault() { return t("Your key (default)") },
  personalVariant: (label: string): string => t("Your key · {label}", { label: label }),
  get variantFallbackLabel() { return t("Another key") },
  get unlabelledVariant() { return t("Unlabeled key") },
  get saveAsVariant() { return t("Save as a new labeled key") },
  get saveAsVariantHint() { return t("Your key vault already has a default value for this variable. Save a labeled key for this Skill; other Skills will keep using the default.") },
  get variantLabel() { return t("Label") },
  get variantLabelPlaceholder() { return t("e.g. Work, Personal, Test") },
  variantSavedToast: (name: string, label: string): string => t("Saved as {name} · {label}. This Skill now uses it.", { name: name, label: label }),
  get needsChoice() { return t("Choose a key") },
  get using() { return t("Using") },
  get fillHint() { return t("Save to your key vault for any Skill that needs it") },
  get fillVault() { return t("Save to key vault") },
  get replaceHint() { return t("The new value replaces the old one in your vault for all Skills using it. Values saved for individual Skills are unaffected.") },
  get skillOnly() { return t("This Skill only") },
  get runtimeRequest() { return t("Required by the Agent at runtime") },
  get shareKeysToTeam() { return t("Share keys with team") },
  // Skill 详情 · 钥匙 (#289 board 2)
  get sectionSubtitle() { return t("Only declared, selected, and authorized keys are injected. Values are hidden and never included in the Skill package.") },
  get shareToTeam() { return t("Share with team") },
  get explainerTitle() { return t("What are keys?") },
  get explainerDismiss() { return t("Don’t show again") },
  get explainerWhatTitle() { return t("What they are") },
  get explainerWhat() { return t("Some Skills need API keys to use external services, such as fal.ai for image generation.") },
  get explainerWhereTitle() { return t("Where they are stored") },
  get explainerWhere() { return t("Account keys are encrypted on the server, whose operator holds the decryption material, and cached locally in encrypted form. Local-only spaces store keys encrypted on this computer only.") },
  get explainerHowTitle() { return t("How to use them") },
  get explainerHow() { return t("Choose a key for each Skill and grant access as needed. Existing selections stay in place; choose again if one becomes invalid.") },
  get declarationsTitle() { return t("Key declarations") },
  get declarationsSubtitle() { return t("Visible to the author; defines which keys this Skill needs") },
  get writeBack() { return t("Write to SKILL.md") },
  get writeBackDone() { return t("Written to SKILL.md") },
  get awaitingConsent() { return t("Awaiting permission") },
  get ready() { return t("Available") },
  get needsValue() { return t("Value required") },
  get choose() { return t("Selection required") },
  get guideReady() { return t("Ready") },
  // 「变量名不一致」（#288）：钥匙库里已有同一家服务的钥匙，只是名字不同。
  aliasSuggestionTitle: (service: string): string => t("You already have a {service} key: ", { service: service }),
  get aliasSuggestionMiddle() { return t(". These keys are for the same service but have different variable names. Use it to inject the value as ") },
  get aliasSuggestionTail() { return t(" when this Skill runs, without entering it again.") },
  aliasSuggestionBody: (key: string): string => `. These keys are for the same service but have different variable names. Use it to inject the value as ${key} when this Skill runs, without entering it again.`,
  aliasUseButton: (existingKey: string): string => t("Use {existingKey}", { existingKey: existingKey }),
  get aliasFillNew() { return t("Enter a new value") },
  get aliasLinking() { return t("Linking…") },
  aliasLinkedToast: (key: string, existingKey: string): string => t("Linked: {key} now uses your {existingKey}", { key: key, existingKey: existingKey }),
} as const

/** One piece of the alias prompt; `code` pieces render as mono tags. */
export type AliasSuggestionSegment = { text: string; code?: true }

/**
 * 「你已有一把 fal.ai 钥匙：FAL_KEY。它们是同一家服务的 Key，只是变量名不同。用它的话，
 * 运行这个 Skill 时会以 FAL_API_KEY 的名字注入，值不需要再填一遍。」
 */
export function aliasSuggestionSegments(service: string, existingKey: string, key: string): AliasSuggestionSegment[] {
  return [
    { text: KEY_COPY.aliasSuggestionTitle(service) },
    { text: existingKey, code: true },
    { text: KEY_COPY.aliasSuggestionMiddle },
    { text: key, code: true },
    { text: KEY_COPY.aliasSuggestionTail },
  ]
}

export function aliasSuggestionText(service: string, existingKey: string, key: string): string {
  return aliasSuggestionSegments(service, existingKey, key).map((segment) => segment.text).join('')
}

export function teamKeyLabel(teamName: string): string {
  return t("{teamName} team key", { teamName: teamName })
}

export function needsValueLabel(count: number): string {
  return t("{count} {value2} a value", { count: count, value2: count === 1 ? 'key needs' : 'keys need' })
}

export type KeyRowState = 'ready' | 'needs_value' | 'needs_choice'
/** What one row shows: a resolved state, or the consent / read status around it. */
export type KeyRowStatus = KeyRowState | 'needs_consent' | 'loading' | 'error' | 'pending'

type PolicyLike = Pick<SkillEnvSourcePolicyRow, 'valid' | 'options'> & Partial<Pick<SkillEnvSourcePolicyRow, 'resolution' | 'state' | 'needsConsent' | 'selected' | 'effective' | 'personalSource' | 'personalVariants' | 'selectedVariant'>>

/** The native `state` wins; an older native layer without it is derived the same way. */
export function keyRowState(row: PolicyLike): KeyRowState {
  if (row.state) return row.state
  if (row.valid) return 'ready'
  return row.options.some((option) => option.available) ? 'needs_choice' : 'needs_value'
}

export function keyRowStatus(row: PolicyLike | undefined, loading: boolean, failed: boolean): KeyRowStatus {
  if (loading) return 'loading'
  if (failed) return 'error'
  if (!row) return 'needs_value'
  if (row.resolution) {
    const state = row.resolution.state
    if (state === 'configured' || state === 'optional_skipped') return 'ready'
    if (state === 'needs_consent') return 'needs_consent'
    if (state === 'needs_choice' || state === 'selection_invalid') return 'needs_choice'
    if (state === 'syncing') return 'loading'
    if (state === 'needs_online') return 'error'
    return 'needs_value'
  }
  const state = keyRowState(row)
  return state === 'ready' && row.needsConsent ? 'needs_consent' : state
}

export function sourceKey(source: SkillEnvSource | SkillEnvSourceOption | null | undefined): string {
  if (!source) return ''
  if (source.kind === 'team') return `team:${source.teamId}`
  return source.kind === 'personalVariant' ? `personal:${source.variant ?? UNLABELLED_ID}` : 'personal'
}

/** Switcher id fragment of the unlabelled personal value (#306). */
const UNLABELLED_ID = 'unlabelled'

export function sourceFromOption(option: SkillEnvSourceOption): SkillEnvSource {
  // Options are personal or team; a labelled variant is offered by keySourceChoices (#306).
  return option.kind === 'team' ? { kind: 'team', teamId: option.teamId } : { kind: 'personal' }
}

export function sourceOptionLabel(option: SkillEnvSourceOption, personalSource?: SkillEnvSourcePolicyRow['personalSource']): string {
  if (option.kind === 'team') return teamKeyLabel(option.teamName || t("Team"))
  return personalSource === 'override' ? KEY_COPY.personalOverride : KEY_COPY.personal
}

/** Candidates a choice list offers: every usable source, once. */
export function keyChoices(row: PolicyLike): SkillEnvSourceOption[] {
  const seen = new Set<string>()
  return row.options.filter((option) => {
    const id = sourceKey(option)
    if (!option.available || seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/** The labelled personal variants a Skill can pick (#306); the unlabelled entry is never listed. */
function labelledPersonalVariants(row: PolicyLike): { id: string; label: string | null; isDefault: boolean }[] {
  // The native list also holds the unlabelled value (`id: null`); only labelled ones can be picked by id.
  return (row.personalVariants ?? []).filter((entry): entry is { id: string; label: string | null; isDefault: boolean } => typeof entry.id === 'string' && entry.id.length > 0)
}

/**
 * The personal variant a run uses (#306): an explicit `personalVariant`
 * choice, else the native `selectedVariant`. Returns its label, or null for
 * the unlabelled value / a team source / this Skill's own value.
 */
export function personalVariantInUse(row: PolicyLike): string | null {
  if (row.personalSource === 'override') return null
  const effective = row.effective ?? row.selected ?? null
  if (effective?.kind === 'team') return null
  // Explicitly the unlabelled value: worth naming only when the default is a labelled one.
  if (effective?.kind === 'personalVariant' && effective.variant === null) {
    return unlabelledIsDefault(row) ? null : KEY_COPY.unlabelledVariant
  }
  const id = effective?.kind === 'personalVariant' ? effective.variant : row.selectedVariant ?? null
  if (!id) return null
  return labelledPersonalVariants(row).find((entry) => entry.id === id)?.label ?? (effective?.kind === 'personalVariant' ? KEY_COPY.variantFallbackLabel : null)
}

/** The unlabelled personal value exists and is not the default (the pointer sits on a labelled one). */
function unlabelledIsDefault(row: PolicyLike): boolean {
  return (row.personalVariants ?? []).find((entry) => entry.id === null || entry.id === '')?.isDefault ?? true
}

function hasNonDefaultUnlabelled(row: PolicyLike): boolean {
  return (row.personalVariants ?? []).some((entry) => (entry.id === null || entry.id === '') && !entry.isDefault)
}

/** One entry of the 「正在使用」 switcher: a team, the personal default, or a labelled personal variant (#306). */
export type KeySourceChoice = { id: string; label: string; source: SkillEnvSource }

/**
 * The switcher list: 你的钥匙（默认）, then 你的钥匙 · 公司 … (non-default
 * labelled variants), then each usable team. A personal key never needs a
 * choice: the default is always there.
 */
export function keySourceChoices(row: PolicyLike): KeySourceChoice[] {
  const choices: KeySourceChoice[] = []
  for (const option of keyChoices(row)) {
    if (option.kind === 'team') {
      choices.push({ id: sourceKey(option), label: sourceOptionLabel(option), source: sourceFromOption(option) })
      continue
    }
    const variants = row.personalSource === 'override' ? [] : labelledPersonalVariants(row)
    const personalLabel = row.personalSource === 'override' ? KEY_COPY.personalOverride : variants.length > 0 ? KEY_COPY.personalDefault : KEY_COPY.personal
    choices.push({ id: 'personal', label: personalLabel, source: { kind: 'personal' } })
    // The default sits on a labelled value: the unlabelled one is offered explicitly.
    if (row.personalSource !== 'override' && hasNonDefaultUnlabelled(row)) {
      choices.push({ id: `personal:${UNLABELLED_ID}`, label: KEY_COPY.personalVariant(KEY_COPY.unlabelledVariant), source: { kind: 'personalVariant', variant: null } })
    }
    for (const variant of variants) {
      if (variant.isDefault) continue
      choices.push({ id: `personal:${variant.id}`, label: KEY_COPY.personalVariant(variant.label ?? KEY_COPY.variantFallbackLabel), source: { kind: 'personalVariant', variant: variant.id } })
    }
  }
  return choices
}

/** The switcher entry that is checked now (`''` when nothing resolves). */
export function currentSourceChoiceId(row: PolicyLike): string {
  const choices = keySourceChoices(row)
  const effective = row.effective ?? row.selected ?? null
  if (!effective) return ''
  if (effective.kind === 'team') return sourceKey(effective)
  const id = effective.kind === 'personalVariant' ? effective.variant ?? UNLABELLED_ID : row.selectedVariant ?? null
  const variantId = id ? `personal:${id}` : null
  return variantId && choices.some((choice) => choice.id === variantId) ? variantId : 'personal'
}

/** 「使用：你的钥匙」 / 「使用：你的钥匙 · 公司」 / 「使用：XX 团队的钥匙」 for a ready row. */
export function usingLabel(row: PolicyLike): string | null {
  const effective = row.effective ?? row.selected ?? null
  const option = effective
    ? row.options.find((candidate) => sourceKey(candidate) === (effective.kind === 'personalVariant' ? 'personal' : sourceKey(effective)))
    : keyChoices(row)[0]
  if (!option) return null
  const variant = option.kind === 'personal' ? personalVariantInUse(row) : null
  return t("Using: {value}", { value: variant ? KEY_COPY.personalVariant(variant) : sourceOptionLabel(option, row.personalSource) })
}

/** Ready rows can be switched only when there is something to switch to. */
export function canSwitchSource(row: PolicyLike): boolean {
  return keySourceChoices(row).length > 1 || row.personalSource === 'override'
}

/** `obtain` links open in the system browser and must be https. */
export function safeObtainUrl(raw: string | undefined | null): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw.trim())
    return url.protocol === 'https:' && url.hostname ? url.toString() : null
  } catch {
    return null
  }
}

// ── Who sees what ──

export type KeyViewerRole = 'author' | 'member' | 'guest' | 'signed_out'

export function keyViewerRole(input: { canManage: boolean; signedIn: boolean; teamSkill: boolean }): KeyViewerRole {
  if (input.canManage) return 'author'
  if (!input.signedIn) return 'signed_out'
  return input.teamSkill ? 'member' : 'guest'
}

export type KeyDependencyLike = { key: string; origin?: string; pending?: boolean; obtain?: string; description?: string }

export type KeyRowElements = {
  primary: 'fill' | 'choose' | 'consent' | null
  /** Grey 「使用：…」 text for a ready row. */
  using: string | null
  /** The 「使用：…」 text opens the choice list. */
  switchable: boolean
  runtimeTag: boolean
  confirmPending: boolean
  obtainUrl: string | null
}

export function keyRowElements(input: {
  role: KeyViewerRole
  status: KeyRowStatus
  row?: PolicyLike
  dependency: KeyDependencyLike
  installed: boolean
}): KeyRowElements {
  const { role, status, row, dependency, installed } = input
  const ready = status === 'ready' || status === 'needs_consent'
  const primary = !installed || dependency.pending ? null
    : status === 'needs_value' ? 'fill'
      : status === 'needs_choice' ? 'choose'
        : status === 'needs_consent' ? 'consent'
          : null
  return {
    primary,
    using: !dependency.pending && ready && row ? usingLabel(row) : null,
    switchable: !dependency.pending && installed && status === 'ready' && Boolean(row && canSwitchSource(row)),
    runtimeTag: dependency.origin === 'runtime_request',
    confirmPending: role === 'author' && installed && dependency.pending === true,
    obtainUrl: safeObtainUrl(dependency.obtain),
  }
}

export type KeySectionElements = {
  /** 「钥匙声明」 disclosure: 手动添加 / 重新检测 / 写回 SKILL.md / 删除声明. */
  authorTools: boolean
  /** 「共享给团队」 button: opens the 钥匙 page on 团队 (#289; #294 adds the dialog). */
  shareHint: boolean
}

export function keySectionElements(role: KeyViewerRole, accountSyncRequired = false): KeySectionElements {
  return {
    authorTools: role === 'author',
    shareHint: role === 'author' && !accountSyncRequired,
  }
}

// ── 「什么是钥匙？」 explainer (#289) ──

export const KEYS_EXPLAINER_STORAGE_KEY = 'yitan-skillhub.keys-explainer-dismissed.v1'

export function readKeysExplainerDismissed(storage: GuideStorage | null = guideStorage()): boolean {
  try {
    return storage?.getItem(KEYS_EXPLAINER_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

/** 「不再显示」: remembered on this computer; blocked storage only hides it for now. */
export function dismissKeysExplainer(storage: GuideStorage | null = guideStorage()): void {
  try {
    storage?.setItem(KEYS_EXPLAINER_STORAGE_KEY, '1')
  } catch {
    // Storage blocked: the card comes back next time, which is harmless.
  }
}

// ── First-install guide ──

export type KeyGuideSource = 'marketplace' | 'team' | 'local'

export const KEY_GUIDE_STORAGE_KEY = 'skillhub.keyInstallGuide.shown.v1'
export const KEY_GUIDE_EVENT = 'skillhub:key-install-guide'

export type KeyGuideRequest = { skillId: string }

type GuideStorage = Pick<Storage, 'getItem' | 'setItem'>

function guideStorage(): GuideStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export function readShownKeyGuides(storage: GuideStorage | null = guideStorage()): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(KEY_GUIDE_STORAGE_KEY) ?? '[]')
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Remembered per Skill so closing the guide never brings it back automatically. */
export function rememberKeyGuideShown(skillId: string, storage: GuideStorage | null = guideStorage()): void {
  const shown = readShownKeyGuides(storage)
  if (shown.has(skillId)) return
  shown.add(skillId)
  try {
    storage?.setItem(KEY_GUIDE_STORAGE_KEY, JSON.stringify([...shown].slice(-500)))
  } catch {
    // Storage blocked: the guide may show again next time, which is harmless.
  }
}

/**
 * Only a completed Marketplace or team acquisition that declares at least one
 * key opens the guide, once per Skill. Local imports get the pre-publish
 * checklist instead; failed installs never reach this.
 */
export function shouldOpenKeyGuide(input: {
  source: KeyGuideSource
  succeeded: boolean
  declaredKeys: number
  alreadyShown: boolean
}): boolean {
  return input.succeeded
    && input.source !== 'local'
    && input.declaredKeys > 0
    && !input.alreadyShown
}

export function keyGuideSourceOf(skill: { acquisitionSource?: string }): KeyGuideSource {
  return skill.acquisitionSource === 'marketplace' || skill.acquisitionSource === 'team' ? skill.acquisitionSource : 'local'
}

/** Called after a successful install; dispatches the guide only when it should open. */
export function offerKeyInstallGuide(
  skill: { id: string; acquisitionSource?: string; envDeps: readonly { pending?: boolean }[] },
  storage: GuideStorage | null = guideStorage(),
): boolean {
  const open = shouldOpenKeyGuide({
    source: keyGuideSourceOf(skill),
    succeeded: true,
    declaredKeys: skill.envDeps.filter(dependency => !dependency.pending).length,
    alreadyShown: readShownKeyGuides(storage).has(skill.id),
  })
  if (open && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<KeyGuideRequest>(KEY_GUIDE_EVENT, { detail: { skillId: skill.id } }))
  }
  return open
}

export function keyGuideSummary(statuses: readonly KeyRowStatus[]): { allReady: boolean; pending: number; title: string } {
  const pending = statuses.filter((status) => status !== 'ready').length
  const allReady = statuses.length > 0 && pending === 0
  return { allReady, pending, title: allReady ? KEY_COPY.guideReady : t("{pending} {value2} attention", { pending: pending, value2: pending === 1 ? 'key needs' : 'keys need' }) }
}

// ── Consent ──

export const KEY_CONSENT_OPEN_EVENT = 'skillhub:key-consent-open'

/** Opens the first-use consent dialog for this Skill's keys from the detail row. */
export function openKeyConsent(request: KeyConsentRequest): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<KeyConsentRequest>(KEY_CONSENT_OPEN_EVENT, { detail: request }))
}

// Pending runtime requests are confirmed through `confirmPendingKey` in env-declaration.ts (#284).
