import type { ApiSkillVersion } from './api.js'
import type { SkillPackage, SkillVersionState } from './tauri.js'
import { skillVersionOrdinal, suggestNextSkillVersion } from './versioning.ts'

export function matchesPushContent(remote: Pick<ApiSkillVersion, 'packageSha256' | 'contentIdentity'>, pack: SkillPackage): boolean {
  return remote.packageSha256 === pack.sha256 || Boolean(remote.contentIdentity
    && remote.contentIdentity.contentHash === pack.contentHash
    && JSON.stringify(remote.contentIdentity.executablePaths) === JSON.stringify(pack.executablePaths))
}

export function teamPushPlan(versions: ApiSkillVersion[], pack: SkillPackage, state: SkillVersionState, currentVersion: string, teamVersionId: string | null, saved: boolean) {
  const matching = versions.filter(item => matchesPushContent(item, pack))
  const existing = matching.find(item => item.id === teamVersionId)
    ?? matching.sort((a, b) => (skillVersionOrdinal(b.version) ?? -1) - (skillVersionOrdinal(a.version) ?? -1))[0]
  const receipt = state.currentReceipt
  const reserved = saved && !state.pending && receipt && !receipt.formalVersionId ? receipt : null
  return { existing, receiptId: existing ? undefined : reserved?.receiptId,
    version: existing?.version ?? (state.pending ? null : reserved?.label ?? suggestNextSkillVersion(currentVersion, versions.flatMap(item => [item.version, ...(item.aliases ?? [])]), state.highWater)) }
}

export function teamPushError(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason)
  if (/VERSION_SOURCE_UNAVAILABLE|Formal version is not available/.test(message)) return 'The published version and account content are out of sync. Sync your account, then reopen the push window.'
  if (/VERSION_.*CONFLICT|VERSION_LABEL/.test(message)) return 'Version history has changed. Refresh the Skill and confirm the version again.'
  if (/SKILL_VERSION_LIMIT|VERSION_RANGE_EXHAUSTED/.test(message)) return 'Version limit reached. Clean up version history first.'
  if (/^[\u4e00-\u9fff]/.test(message) && !/[A-Z]{3,}_/.test(message)) return message
  return 'Push failed. Check your connection, sign-in status, and team permissions, then reopen the window and try again.'
}
