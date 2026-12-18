import type { ApiSkillVersion } from './api.js'
import type { SkillPackage, SkillVersionState } from './tauri.js'
import { skillVersionOrdinal, suggestNextSkillVersion } from './versioning.ts'
import { t, translate } from './i18n.ts'
import { isWorkspaceBusy } from './user-message.ts'

export function matchesPushContent(remote: Pick<ApiSkillVersion, 'packageSha256' | 'contentIdentity'>, pack: SkillPackage): boolean {
  return remote.packageSha256 === pack.sha256 || Boolean(remote.contentIdentity
    && remote.contentIdentity.contentHash === pack.contentHash
    && JSON.stringify(remote.contentIdentity.executablePaths) === JSON.stringify(pack.executablePaths))
}

export function teamPushPlan(versions: ApiSkillVersion[], pack: SkillPackage, state: SkillVersionState, currentVersion: string, teamVersionId: string | null, saved: boolean, teamVersion?: string) {
  const teamOrdinal = teamVersion ? skillVersionOrdinal(teamVersion) : null
  const canPush = (version: string): boolean => {
    const ordinal = skillVersionOrdinal(version)
    return teamOrdinal === null || (ordinal !== null && (teamVersionId ? ordinal > teamOrdinal : ordinal >= teamOrdinal))
  }
  const matching = versions.filter(item => matchesPushContent(item, pack) && (item.id === teamVersionId || canPush(item.version)))
  const existing = matching.find(item => item.id === teamVersionId)
    ?? matching.sort((a, b) => (skillVersionOrdinal(b.version) ?? -1) - (skillVersionOrdinal(a.version) ?? -1))[0]
  const receipt = state.currentReceipt
  const reserved = saved && !state.pending && receipt && !receipt.formalVersionId && receipt.label && canPush(receipt.label) ? receipt : null
  return { existing, receiptId: existing ? undefined : reserved?.receiptId,
    version: existing?.version ?? (state.pending ? null : reserved?.label ?? suggestNextSkillVersion(currentVersion, [...versions.flatMap(item => [item.version, ...(item.aliases ?? [])]), ...(teamVersion ? [teamVersion] : [])], state.highWater)) }
}

export function teamVersionLimitReached(existing: boolean, count: number, limit?: number | null): boolean {
  return !existing && typeof limit === 'number' && Number.isInteger(limit) && limit > 0 && count >= limit
}

export function teamPushError(reason: unknown): string {
  const message = reason && typeof reason === 'object' && 'message' in reason && typeof reason.message === 'string' ? reason.message : String(reason)
  const code = reason && typeof reason === 'object' && 'code' in reason && typeof reason.code === 'string' ? reason.code : ''
  const status = reason && typeof reason === 'object' && 'status' in reason ? reason.status : undefined
  const kind = reason && typeof reason === 'object' && 'kind' in reason ? reason.kind : undefined
  const diagnostic = `${code} ${message}`
  // Preserve only controlled copy, translating it again if the language changed
  // while an async native/API call was in flight. Never echo native diagnostics.
  const controlled = [
    "The team version has changed. Please review it again.",
    "Account changed. Reopen the push confirmation.",
    "Content changed. Reopen the push confirmation.",
    "The local version has not finished syncing with your account. Sync it, then reopen the push window.",
    "The published version and account content are out of sync. Sync your account, then reopen the push window.",
    "The team already has a newer version. Reopen the push window to publish with a new version number.",
    "Version history has changed. Refresh the Skill and confirm the version again.",
    "Version limit reached. Clean up version history first.",
  ] as const
  for (const key of controlled) {
    if (message === key || message === translate('zh-CN', key)) return t(key)
  }
  if (isWorkspaceBusy(reason)) return t("Workspace is finishing another operation. Please retry in a moment.")
  if (/TEAM_VERSION_CHANGED/.test(diagnostic)) return t("The team version has changed. Please review it again.")
  if (/Account changed|Space changed|账号已[变切更]|账号正在切换|空间或账号已切换/.test(diagnostic)) return t("Account changed. Reopen the push confirmation.")
  if (/Content changed|内容已[变更化]/.test(diagnostic)) return t("Content changed. Reopen the push confirmation.")
  if (/VERSION_SOURCE_UNAVAILABLE|Formal version is not available/.test(diagnostic)) return t("The published version and account content are out of sync. Sync your account, then reopen the push window.")
  if (/TEAM_VERSION_NOT_NEWER/.test(diagnostic)) return t("The team already has a newer version. Reopen the push window to publish with a new version number.")
  if (/VERSION_.*CONFLICT|VERSION_LABEL/.test(diagnostic)) return t("Version history has changed. Refresh the Skill and confirm the version again.")
  if (/SKILL_VERSION_LIMIT|VERSION_RANGE_EXHAUSTED/.test(diagnostic)) return t("Version limit reached. Clean up version history first.")
  if (/无法读取 SKILL\.md/.test(diagnostic)) return t("Could not read SKILL.md. Check that the file exists and is readable, then reopen the push window.")
  if (status === 401 || /Unauthorized|登录已失效|会话无效|请先登录/.test(diagnostic)) return t("Session expired. Sign in again.")
  if (status === 403 || /Forbidden|Permission denied|权限|access is no longer available/i.test(diagnostic)) return t("Permission denied. Check file or account permissions.")
  if (kind === 'timeout' || /timed out|timeout|请求超时/i.test(diagnostic)) return t("Request timed out. Try again.")
  if (kind === 'network' || /fetch failed|Failed to fetch|NetworkError|无法连接|网络/i.test(diagnostic)) return t("Connection failed. Check your network and try again.")
  if (/无法读取 Skill|SkillHub 中找不到 Skill|Skill 不存在|Skill Profile|SKILL\.md|Skill 文件树/.test(diagnostic)) return t("Could not read the Skill. Check its local files and sync status, then reopen the push window.")
  if (/VERSION_FORMAT_INVALID|版本号必须/.test(diagnostic)) return t("Invalid version number.")
  if (/VERSION_HISTORY|版本历史/.test(diagnostic)) return t("Version history has changed. Refresh the Skill and confirm the version again.")
  return t("Push failed. Check your connection, sign-in status, and team permissions, then reopen the window and try again.")
}
