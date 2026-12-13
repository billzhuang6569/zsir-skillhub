import { t } from './i18n.ts'
import { isWorkspaceBusy, userMessage } from './user-message.ts'
import type { KeyResolution, UnifiedKey, UnifiedKeyContext } from './tauri.ts'
import type { LocalSkill, Team } from '../store/index.ts'
export type UnifiedKeysState = { identity: string | null; context: UnifiedKeyContext | null; loading: boolean; error: string | null; syncError?: string | null; syncing?: boolean; lastSyncedAt?: number }
export const EMPTY_UNIFIED_KEYS_STATE: UnifiedKeysState = { identity: null, context: null, loading: true, error: null }
export function keyRelationsRevision(context: UnifiedKeyContext): string { return JSON.stringify([context.epoch, context.instanceId, context.keys.map(k => k.keyId).sort()]) }

export const KEY_USAGE_SCOPE = 'Counts successful server run authorizations, not successful execution by the program or provider. Local runs without server verification and use outside the platform are excluded.'
export const LEAVE_KEY_HINT = 'If the team still needs this key, ask a remaining member to create and share a replacement first.'
export function uniqueKeys(keys: readonly UnifiedKey[]): UnifiedKey[] { return [...new Map(keys.map(key => [key.keyId, key])).values()] }
export function keysForTeam(keys: readonly UnifiedKey[], teamId: string): UnifiedKey[] { return uniqueKeys(keys).filter(key => key.sources.some(s => s.kind === 'team' && s.teamId === teamId) || key.isOwner && key.grants.some(g => g.team?.id === teamId)) }
export function keySyncLabel(key: UnifiedKey, instance: string): string {
  switch (key.syncState) {
    case 'synced': return key.valueReady ? t("Synced to {instance}", { instance: instance }) : t("Syncing · {instance}", { instance: instance })
    case 'pending_upload': return t("Local only · Pending sync")
    case 'server_upgrade_required': return t("Local only · Server upgrade required")
    case 'local_only': return t("Local only")
  }
}
export function keySourceLabels(key: UnifiedKey): string[] {
  if (key.isOwner) return [t("Created by me"), ...key.grants.map(g => g.team ? t("Shared with {name}", { name: g.team.name }) : t("Shared with {value}", { value: g.user?.displayName ?? 'user' }))]
  return key.sources.flatMap(s => s.kind === 'user' ? [t("Shared directly by {displayName}", { displayName: s.sharedBy.displayName })] : s.kind === 'team' ? [t("Shared by {displayName} via {teamName}", { displayName: s.sharedBy.displayName, teamName: s.teamName })] : [])
}
export const RESOLUTION_LABELS: Record<KeyResolution['state'], string> = { get configured() { return t("Configured") }, get needs_choice() { return t("Pick a value") }, get missing() { return t("Missing") }, get needs_consent() { return t("Needs permission") }, get selection_invalid() { return t("Selection unavailable") }, get needs_online() { return t("Requires online verification") }, get syncing() { return t("Syncing") }, get optional_skipped() { return t("Missing") } }
export function resolutionKeyId(row?: KeyResolution): string | undefined { return row && ('keyId' in row ? row.keyId : 'previousKeyId' in row ? row.previousKeyId : undefined) }
export function ownerActions(key: UnifiedKey): readonly string[] { return key.isOwner ? ['update', 'share', 'usage', 'delete'] : [] }
export type KeySkillRef = { avatarUrl?: string | null; id: string; name: string; localId?: string; libraryEntryId?: string; serverId?: string; teamId?: string; versionId?: string; selected: boolean }
export function keyServerLabel(context: { local: boolean; serverLabel?: string }): string { return context.serverLabel || (context.local ? t("Local only") : t("Current server")) }
export function keyNavigation(ref: KeySkillRef, skills: readonly LocalSkill[], teams: readonly Team[]): { kind: 'local'; skillId: string } | { kind: 'team'; teamId: string; serverId: string; versionId?: string } | { kind: 'error'; message: string } {
  if (ref.localId) {
    const skill = skills.find(s => s.localPath && (s.id === ref.localId || s.marketplaceLocalId === ref.localId) && (!ref.libraryEntryId || s.libraryEntryId === ref.libraryEntryId))
    if (!skill) return { kind: 'error', message: t("This installed copy is unavailable. Refresh the list.") }
    return { kind: 'local', skillId: skill.id }
  }
  if (ref.teamId && ref.serverId && teams.some(t => t.id === ref.teamId)) return { kind: 'team', teamId: ref.teamId, serverId: ref.serverId, versionId: ref.versionId }
  return { kind: 'error', message: t("You no longer have access to this team or Skill. Refresh and try again.") }
}
export function affectedKeySkills(keyId: string, skills: readonly LocalSkill[], resolutions: Record<string, KeyResolution[]>): KeySkillRef[] {
  const refs = new Map<string, KeySkillRef>()
  for (const s of skills.filter(s => s.localPath)) {
    const localId = s.marketplaceLocalId ?? s.id
    const row = resolutions[localId]?.find(r => r.selectedKeyId === keyId || r.state === 'selection_invalid' && r.previousKeyId === keyId)
    if (!row) continue
    const teamId = 'teamId' in row.appLocation ? row.appLocation.teamId ?? undefined : s.teamSharedFrom
    const versionId = 'versionId' in row.appLocation ? row.appLocation.versionId ?? undefined : s.sourceVersionId ?? s.teamVersionId ?? s.formalVersionId
    const id = JSON.stringify([s.libraryEntryId ?? localId, teamId, versionId])
    refs.set(id, { id, name: s.displayName || s.name, localId, libraryEntryId: s.libraryEntryId ?? undefined, serverId: s.serverId, teamId, versionId, selected: true })
  }
  return [...refs.values()]
}
export function keySkillRefs(key: UnifiedKey, skills: readonly LocalSkill[], teams: readonly Team[], teamSkills: Record<string, LocalSkill[]>, resolutions: Record<string, KeyResolution[]>): KeySkillRef[] {
  const all = [...skills.map(skill => ({ skill, teamId: skill.teamSharedFrom, remote: false })), ...teams.flatMap(team => (teamSkills[team.id] ?? []).map(skill => ({ skill, teamId: team.id, remote: true })))]
  const refs = new Map<string, KeySkillRef>()
  for (const { skill, teamId, remote } of all) {
    if (remote && [...refs.values()].some(ref => ref.localId && ref.serverId === skill.serverId && ref.teamId === teamId)) continue
    if (!skill.envDeps.some(d => d.key === key.envName && !d.pending && d.origin !== 'detected' && d.origin !== 'runtime_request' && d.origin !== 'manual')) continue
    const localId = skill.localPath ? skill.marketplaceLocalId ?? skill.id : undefined
    const row = localId ? resolutions[localId]?.find(r => r.envName === key.envName) : undefined
    const actualTeamId = !remote && row && 'teamId' in row.appLocation ? row.appLocation.teamId ?? undefined : teamId
    const versionId = !remote && row && 'versionId' in row.appLocation ? row.appLocation.versionId ?? undefined : remote ? skill.teamVersionId ?? skill.sourceVersionId ?? skill.formalVersionId : skill.sourceVersionId ?? skill.teamVersionId ?? skill.formalVersionId
    const id = JSON.stringify([skill.libraryEntryId ?? localId ?? skill.serverId ?? skill.id, actualTeamId, versionId])
    refs.set(id, { id, avatarUrl: skill.avatarUrl, name: skill.name, localId, libraryEntryId: skill.libraryEntryId ?? undefined, serverId: skill.serverId, teamId: actualTeamId, versionId, selected: Boolean(row?.selectedKeyId === key.keyId && (!('teamId' in row.appLocation) || row.appLocation.teamId === (actualTeamId ?? null)) && (!('versionId' in row.appLocation) || row.appLocation.versionId === (versionId ?? null))) })
  }
  return [...refs.values()]
}
export function keyError(error: unknown): string {
  if (isWorkspaceBusy(error)) return userMessage(error)
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, '').trim()
  const messages: Record<string, string> = {
    KEY_DELETED: 'This key has been deleted.', KEY_REVOKED: 'This key is no longer shared. Pick another.',
    KEY_TEAM_MEMBERSHIP_REQUIRED: 'You or the key owner are no longer on this team. Refresh the team status and pick another key.',
    KEY_RECIPIENT_UNAVAILABLE: 'The selected recipient is unavailable. Check their account or team membership.',
    KEY_ACCESS_DENIED: 'You no longer have access to this key. Refresh and pick another.',
    KEY_SERVICE_UNAVAILABLE: 'The key service is unavailable. Try again later.',
    KEY_RUN_CONFLICT: 'The authorization context has changed. Check the Skill and try again.',
    KEY_REVISION_CONFLICT: 'This key was updated elsewhere. Your input is preserved; refresh and review the new revision before saving.',
    KEY_OPERATION_CONFLICT: 'This key may already have been saved on the server. Sync and check before creating another; your input is preserved.',
    SERVER_UPGRADE_REQUIRED: 'The server needs an upgrade. Local data is preserved; contact an administrator or update the server.',
    KEY_OWNER_REQUIRED: 'Only the owner can update, share, or delete this key.',
    UNAUTHORIZED: 'Your session has expired. Sign in and try again.',
  }
  const code = keyErrorCode(error)
  if (code && messages[code]) return messages[code]
  if (/^401(?:\s|$)/.test(text)) return messages.UNAUTHORIZED
  // Preserve native explanations without exposing internal codes.
  const explained = text.match(/^(?:\d{3} )?[A-Z][A-Z_]+:\s*(\S.*)$/s)?.[1]
  if (explained) return explained
  if (code || /^\d{3}(?:\s|$)/.test(text)) return t("The operation did not complete. Refresh and try again; if it still fails, check your sign-in and network.")
  return text.replace(/\b(?:KEY_|VAULT_|SERVER_)[A-Z_]+(?::\s*)?/g, '')
}
export function keyErrorCode(error: unknown): string | null {
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, '').trim()
  return text.match(/^(?:\d{3} )?([A-Z][A-Z_]+)(?::(?:\s|$)|$)/)?.[1] ?? null
}
export function keyErrorNeedsSync(error: unknown): boolean { return keyErrorCode(error) === 'KEY_REVISION_CONFLICT' }

export function matchesKeyFilter(key: UnifiedKey, search: string, source: string): boolean {
  const text = [key.envName, key.note, key.owner.displayName, ...(key.tags ?? [])].join(' ').toLocaleLowerCase()
  return text.includes(search.toLocaleLowerCase()) && (source === 'all'
    || source === 'owner' && key.isOwner || source === 'shared' && !key.isOwner
    || source === 'local' && key.syncState !== 'synced'
    || source === 'team' && (key.sources.some(s => s.kind === 'team') || key.grants.some(g => g.team)))
}
