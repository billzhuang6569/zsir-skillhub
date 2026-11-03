import type { KeyResolution, UnifiedKey, UnifiedKeyContext } from './tauri.ts'
import type { LocalSkill, Team } from '../store/index.ts'
export type UnifiedKeysState = { identity: string | null; context: UnifiedKeyContext | null; loading: boolean; error: string | null }
export const EMPTY_UNIFIED_KEYS_STATE: UnifiedKeysState = { identity: null, context: null, loading: true, error: null }
export function keyRelationsRevision(context: UnifiedKeyContext): string { return JSON.stringify([context.epoch, context.instanceId, context.keys.map(k => k.keyId).sort()]) }

export const KEY_USAGE_SCOPE = '仅统计服务端成功运行授权，不代表程序或供应商执行成功；未经过服务端复验的本人本地运行及平台外使用不统计。'
export const LEAVE_KEY_HINT = '如团队仍需使用，请让留在团队的同事先创建并共享替代钥匙。'
export function uniqueKeys(keys: readonly UnifiedKey[]): UnifiedKey[] { return [...new Map(keys.map(key => [key.keyId, key])).values()] }
export function keysForTeam(keys: readonly UnifiedKey[], teamId: string): UnifiedKey[] { return uniqueKeys(keys).filter(key => key.sources.some(s => s.kind === 'team' && s.teamId === teamId) || key.isOwner && key.grants.some(g => g.team?.id === teamId)) }
export function keySyncLabel(key: UnifiedKey, instance: string): string {
  switch (key.syncState) {
    case 'synced': return key.valueReady ? `已同步到 ${instance}` : `正在同步 · ${instance}`
    case 'pending_upload': return '仅在本机 · 待同步'
    case 'server_upgrade_required': return '仅在本机 · 服务器需升级'
    case 'local_only': return '仅本机'
  }
}
export function keySourceLabels(key: UnifiedKey): string[] {
  if (key.isOwner) return ['我创建的', ...key.grants.map(g => g.team ? `共享给团队 ${g.team.name}` : `共享给 ${g.user?.displayName ?? '用户'}`)]
  return key.sources.flatMap(s => s.kind === 'user' ? [`${s.sharedBy.displayName} 直接共享给你`] : s.kind === 'team' ? [`${s.sharedBy.displayName} 通过 ${s.teamName} 团队共享`] : [])
}
export const RESOLUTION_LABELS: Record<KeyResolution['state'], string> = { configured: '已配置', needs_choice: '待选择', missing: '未配置', needs_consent: '待允许', selection_invalid: '原选择失效', needs_online: '需联网确认', syncing: '同步中', optional_skipped: '未配置' }
export function resolutionKeyId(row?: KeyResolution): string | undefined { return row && ('keyId' in row ? row.keyId : 'previousKeyId' in row ? row.previousKeyId : undefined) }
export function ownerActions(key: UnifiedKey): readonly string[] { return key.isOwner ? ['update', 'share', 'usage', 'delete'] : [] }
export type KeySkillRef = { avatarUrl?: string | null; id: string; name: string; localId?: string; libraryEntryId?: string; serverId?: string; teamId?: string; versionId?: string; selected: boolean }
export function keyServerLabel(context: { local: boolean; serverLabel?: string }): string { return context.serverLabel || (context.local ? '仅本机' : '当前服务器') }
export function keyNavigation(ref: KeySkillRef, skills: readonly LocalSkill[], teams: readonly Team[]): { kind: 'local'; skillId: string } | { kind: 'team'; teamId: string; serverId: string; versionId?: string } | { kind: 'error'; message: string } {
  if (ref.localId) {
    const skill = skills.find(s => s.localPath && (s.id === ref.localId || s.marketplaceLocalId === ref.localId) && (!ref.libraryEntryId || s.libraryEntryId === ref.libraryEntryId))
    if (!skill) return { kind: 'error', message: '这个安装副本当前不可用，请刷新列表。' }
    return { kind: 'local', skillId: skill.id }
  }
  if (ref.teamId && ref.serverId && teams.some(t => t.id === ref.teamId)) return { kind: 'team', teamId: ref.teamId, serverId: ref.serverId, versionId: ref.versionId }
  return { kind: 'error', message: '已失去这个团队或 Skill 的访问权限，请刷新。' }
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
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, '').trim()
  const messages: Record<string, string> = {
    KEY_DELETED: '这把钥匙已被删除', KEY_REVOKED: '这把钥匙的共享已取消，请重新选择。',
    KEY_TEAM_MEMBERSHIP_REQUIRED: '你或钥匙所有者已不在这个团队，请刷新团队状态后重新选择。',
    KEY_RECIPIENT_UNAVAILABLE: '所选接收者当前不可用，请核对其账号或团队成员身份。',
    KEY_ACCESS_DENIED: '你已无权访问这把钥匙，请刷新并重新选择。',
    KEY_SERVICE_UNAVAILABLE: '钥匙服务暂不可用，请稍后重试。',
    KEY_RUN_CONFLICT: '本次运行的授权上下文已变化，请重新检查 Skill 后重试。',
    KEY_REVISION_CONFLICT: '这把钥匙已在其他地方更新。输入已保留，请刷新后核对新修订，再保存。',
    KEY_OPERATION_CONFLICT: '这次创建可能已经在服务器保存，请同步钥匙并核对结果，再决定是否另建；输入仍保留。',
    SERVER_UPGRADE_REQUIRED: '服务器需升级；现有本机数据仍保留，请联系管理员或前往 Server 更新。',
    KEY_OWNER_REQUIRED: '只有所有者可以更新、共享或删除这把钥匙。',
    UNAUTHORIZED: '登录状态已失效，请重新登录后重试。',
  }
  const code = keyErrorCode(error)
  if (code && messages[code]) return messages[code]
  if (/^401(?:\s|$)/.test(text)) return messages.UNAUTHORIZED
  // Preserve native explanations without exposing internal codes.
  const explained = text.match(/^(?:\d{3} )?[A-Z][A-Z_]+:\s*(\S.*)$/s)?.[1]
  if (explained) return explained
  if (code || /^\d{3}(?:\s|$)/.test(text)) return '操作尚未完成，请刷新状态后重试；如仍失败，请检查登录与网络。'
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
