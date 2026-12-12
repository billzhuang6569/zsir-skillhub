import { t } from './i18n.ts'
import type { KeyResolution, UnifiedKey } from './tauri.ts'
import type { LocalSkill } from '../store/index.ts'
import { keyErrorCode, matchesKeyFilter, type KeySkillRef } from './unified-keys.ts'

export type KeyGraphTarget = { skill: LocalSkill; envNames: string[]; rows: KeyResolution[]; loading?: boolean; error?: string }
export type KeyGraphConnection = { id: string; targetId: string; envName: string; keyId?: string; state: 'flow' | 'consent' | 'warning' }
export function canManageKeyPurpose(skill: LocalSkill): boolean {
  return Boolean(skill.localPath && !skill.isSystem && (skill.isOwn || skill.acquisitionSource === 'local'))
}
export function graphPurpose(envName: string, targets: readonly KeyGraphTarget[]): { text: string; others: string; declaring: KeyGraphTarget[] } {
  const declaring = targets.filter(target => target.envNames.includes(envName))
  const descriptions = declaring.map(target => ({ name: target.skill.name, text: target.skill.envDeps.find(dep => dep.key === envName)?.description?.trim() ?? '' }))
  const text = descriptions.find(item => item.text)?.text ?? ''
  return { text, others: descriptions.filter(item => item.text !== text).map(item => `${item.name}: ${item.text || t("Not provided")}`).join('\n'), declaring }
}
export const graphSkillId = (skill: LocalSkill): string => skill.marketplaceLocalId ?? skill.id
export function declaredGraphVariables(skill: LocalSkill): string[] {
  return skill.envDeps.filter(dep => !dep.pending && !['detected', 'runtime_request', 'manual'].includes(dep.origin ?? '')).map(dep => dep.key)
}
export function canReadKeyRelations(skill: LocalSkill, account: string): boolean {
  return Boolean(skill.localPath && (!skill.isSystem || skill.sourceVersionId) && (!skill.libraryAccountId || skill.libraryAccountId === account))
}
export function graphSkillRef(skill: LocalSkill): KeySkillRef {
  return { id: graphSkillId(skill), name: skill.name, localId: skill.teamSharedFrom ? undefined : graphSkillId(skill), libraryEntryId: skill.libraryEntryId ?? undefined, teamId: skill.teamSharedFrom, serverId: skill.serverId, versionId: skill.sourceVersionId ?? skill.teamVersionId ?? skill.formalVersionId, selected: false }
}
export function graphConnectionSignature(targets: readonly KeyGraphTarget[], keys: readonly UnifiedKey[]): string {
  return JSON.stringify([keys.map(key => key.keyId), targets.map(target => [graphSkillId(target.skill), target.envNames, Boolean(target.error), target.rows.map(row => [row.envName, row.state, graphConnectionKeyId(row)])])])
}
export function missingKeyTargets(envName: string, targets: readonly KeyGraphTarget[], keys: readonly UnifiedKey[]): KeyGraphTarget[] {
  return targets.filter(target => target.skill.localPath && !target.loading && !target.error && target.envNames.includes(envName) && target.rows.find(row => row.envName === envName)?.state !== 'syncing' && graphHasMissing([envName], target.rows, keys))
}
export function emptyKeyRelationError(error: unknown): boolean {
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, '').trim()
  // require_profile currently returns this explanation without an error code.
  return ['ENV_UNDECLARED', 'ENV_DECLARATION_INVALID'].includes(keyErrorCode(error) ?? '')
    || text === '\u6b64 Skill \u5c5e\u4e8e\u5176\u4ed6\u7a7a\u95f4\u6216\u8d26\u53f7\uff0c\u8bf7\u521b\u5efa\u672c\u673a\u526f\u672c\u540e\u518d\u64cd\u4f5c'
}
export function groupKeyValues(keys: readonly UnifiedKey[], declarations: readonly string[], search = '', source = 'all'): Array<{ envName: string; values: UnifiedKey[] }> {
  const names = [...new Set([...keys.map(key => key.envName), ...declarations])]
  return names.flatMap(envName => {
    const all = keys.filter(key => key.envName === envName)
    const values = all.filter(key => matchesKeyFilter(key, search, source))
    return values.length || !all.length && source === 'all' && envName.toLocaleLowerCase().includes(search.toLocaleLowerCase()) ? [{ envName, values }] : []
  })
}
export function eligibleKeyTarget(keyId: string, target: KeyGraphTarget, keys: readonly UnifiedKey[]): boolean {
  const key = keys.find(key => key.keyId === keyId)
  return Boolean(key && target.skill.localPath && !target.loading && !target.error && target.envNames.includes(key.envName) && target.rows.find(row => row.envName === key.envName)?.state !== 'syncing')
}
// An undeclared but editable Skill accepts a value by first declaring the variable in its SKILL.md.
export function declarableKeyTarget(keyId: string, target: KeyGraphTarget, keys: readonly UnifiedKey[]): boolean {
  const key = keys.find(key => key.keyId === keyId)
  // Legacy team values only resolve inside their original team, so they never trigger a declaration write.
  return Boolean(key && !key.keyId.startsWith('legacy-team:') && !target.loading && !target.error && !target.envNames.includes(key.envName) && canManageKeyPurpose(target.skill))
}
export function acceptsKeyTarget(keyId: string, target: KeyGraphTarget, keys: readonly UnifiedKey[]): boolean {
  return eligibleKeyTarget(keyId, target, keys) || declarableKeyTarget(keyId, target, keys)
}
// The keys page search only narrows the Skill column; variable cards stay so values can be dragged to the hits.
export function searchKeyTargets(targets: readonly KeyGraphTarget[], search: string): KeyGraphTarget[] {
  const query = search.trim().toLocaleLowerCase()
  return query ? targets.filter(target => `${target.skill.name} ${target.skill.displayName ?? ''}`.toLocaleLowerCase().includes(query)) : [...targets]
}
// A connection the user just made is drawn at once; the background write and reload replace it with the real resolution.
export type KeyPlacement = { targetId: string; envName: string; keyId: string }
export function withPlacements(targets: readonly KeyGraphTarget[], placements: readonly KeyPlacement[]): KeyGraphTarget[] {
  if (!placements.length) return [...targets]
  return targets.map(target => {
    const id = graphSkillId(target.skill)
    const mine = placements.filter(placement => placement.targetId === id)
    if (!mine.length) return target
    const rows = target.rows.filter(row => !mine.some(placement => placement.envName === row.envName))
    for (const placement of mine) {
      const base = target.rows.find(row => row.envName === placement.envName)
      rows.push({ envName: placement.envName, selectedKeyId: placement.keyId, required: base?.required ?? true, reasonCode: '', nextAction: '', appLocation: base?.appLocation ?? { skillId: id, tab: 'keys', envName: placement.envName }, state: 'configured', keyId: placement.keyId, source: 'pending' })
    }
    return { ...target, envNames: [...new Set([...target.envNames, ...mine.map(placement => placement.envName)])], rows }
  })
}
// A connection removed with Delete disappears at once; the declaration write runs behind it.
export type KeyRemoval = { targetId: string; envName: string }
export function withRemovals(targets: readonly KeyGraphTarget[], removals: readonly KeyRemoval[]): KeyGraphTarget[] {
  if (!removals.length) return [...targets]
  return targets.map(target => {
    const gone = removals.filter(removal => removal.targetId === graphSkillId(target.skill)).map(removal => removal.envName)
    return gone.length ? { ...target, envNames: target.envNames.filter(env => !gone.includes(env)), rows: target.rows.filter(row => !gone.includes(row.envName)) } : target
  })
}
export function pendingRemovals(removals: readonly KeyRemoval[], targets: readonly KeyGraphTarget[]): KeyRemoval[] {
  return removals.filter(removal => targets.find(target => graphSkillId(target.skill) === removal.targetId)?.envNames.includes(removal.envName))
}
// Typing in a field must never delete a connection.
export function editableKeyTarget(element: Element | null): boolean {
  return Boolean(element && (element.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]')))
}
export function pendingPlacements(placements: readonly KeyPlacement[], targets: readonly KeyGraphTarget[]): KeyPlacement[] {
  return placements.filter(placement => {
    const target = targets.find(target => graphSkillId(target.skill) === placement.targetId)
    return !target || graphConnectionKeyId(target.rows.find(row => row.envName === placement.envName)) !== placement.keyId
  })
}
// Variable names the account already has values for, minus this Skill's declarations, filtered by name.
export function existingKeyChoices(keys: readonly Pick<UnifiedKey, 'keyId' | 'envName'>[], declared: readonly string[], query = ''): string[] {
  const search = query.trim().toLocaleLowerCase()
  return [...new Set(keys.filter(key => !key.keyId.startsWith('legacy-team:')).map(key => key.envName))]
    .filter(envName => !declared.includes(envName) && envName.toLocaleLowerCase().includes(search))
    .sort((a, b) => a.localeCompare(b))
}
// #663: Owned, locally-ready keys whose value can be copied natively into a brand-new key for a missing Skill variable.
// Excludes team-shared read-only keys, unready keys, and legacy team keys; searches across env names, tags, notes, and masks.
export function copyableExistingKeyChoices(keys: readonly UnifiedKey[], query = ''): UnifiedKey[] {
  const search = query.trim().toLocaleLowerCase()
  return keys
    .filter(key => key.isOwner && key.valueReady !== false && !key.keyId.startsWith('legacy-team:'))
    .filter(key => {
      if (!search) return true
      const haystack = [key.envName, key.note, ...(key.tags ?? []), key.maskedValue ?? ''].join(' ').toLocaleLowerCase()
      return haystack.includes(search)
    })
    .sort((a, b) => (
      a.envName.localeCompare(b.envName)
      || (a.tags ?? []).join(',').localeCompare((b.tags ?? []).join(','))
      || a.note.localeCompare(b.note)
      || (a.maskedValue ?? '').localeCompare(b.maskedValue ?? '')
      || a.keyId.localeCompare(b.keyId)
    ))
}
export function graphConnections(targets: readonly KeyGraphTarget[], keys: readonly UnifiedKey[]): KeyGraphConnection[] {
  return targets.flatMap(target => target.error ? [] : target.envNames.map(envName => {
    const row = target.rows.find(row => row.envName === envName)
    const chosen = graphConnectionKeyId(row)
    const keyId = keys.some(key => key.keyId === chosen) ? chosen : undefined
    const targetId = graphSkillId(target.skill)
    return { id: JSON.stringify([targetId, envName]), targetId, envName, keyId, state: !keyId ? 'warning' : row?.state === 'needs_consent' ? 'consent' : 'flow' }
  }))
}
export function keySkillSlotHeight(heights: readonly number[], visibleHeight: number, gap = 12): number {
  return heights.length ? Math.max(Math.max(...heights) + gap, visibleHeight / heights.length) : 0
}
export function keySkillLayout(cards: readonly { id: string; height: number; visible: boolean }[], visibleHeight: number): { height: number; positions: Record<string, number> } {
  const shown = cards.filter(card => card.visible)
  const slot = keySkillSlotHeight(shown.map(card => card.height), visibleHeight)
  return { height: Math.max(visibleHeight, shown.length * slot), positions: Object.fromEntries(shown.map((card, index) => [card.id, index * slot + (slot - card.height) / 2])) }
}

export function canConnectKey(source: string | null, target: string | null, keys: readonly Pick<UnifiedKey, 'keyId' | 'envName'>[], envNames: readonly string[]): boolean {
  const key = keys.find(key => key.keyId === source)
  return Boolean(key && envNames.includes(key.envName) && target === key.envName)
}
export function canEditKey(key: Pick<UnifiedKey, 'isOwner' | 'keyId'> | undefined): boolean { return Boolean(key?.isOwner && !key.keyId.startsWith('legacy-team:')) }
export function maskedValueLabel(key: Pick<UnifiedKey, 'maskedValue'>): string { return key.maskedValue || '••••••••••••••••' }
export function graphConnectionKeyId(row: KeyResolution | undefined): string | undefined {
  return row && (row.state === 'configured' || row.state === 'needs_consent') ? row.keyId : undefined
}
export function graphHasMissing(envNames: readonly string[], rows: readonly KeyResolution[], keys?: readonly Pick<UnifiedKey, 'keyId'>[]): boolean {
  return envNames.some(env => { const id = graphConnectionKeyId(rows.find(row => row.envName === env)); return !id || Boolean(keys && !keys.some(key => key.keyId === id)) })
}
export function graphKeys(keys: readonly UnifiedKey[], rows: readonly KeyResolution[]): UnifiedKey[] {
  const result = new Map(keys.map(key => [key.keyId, key]))
  for (const row of rows) for (const candidate of row.availableCandidates ?? (row.state === 'needs_choice' ? row.candidates : [])) {
    if (!candidate.keyId.startsWith('legacy-team:') || result.has(candidate.keyId)) continue
    const owner = { id: candidate.keyId, displayName: candidate.providerName || t("Original provider") }
    result.set(candidate.keyId, { keyId: candidate.keyId, envName: candidate.envName, note: '', revision: candidate.revision, owner, isOwner: false, grants: [], syncState: 'synced', valueReady: candidate.valueReady,
      sources: [{ kind: 'team', teamId: candidate.teamId ?? '', teamName: candidate.teamName || t("Original team"), sharedBy: owner }] })
  }
  return [...result.values()]
}
