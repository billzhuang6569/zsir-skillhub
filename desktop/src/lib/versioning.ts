import { t } from './i18n.ts'
import type { LocalSkill, SkillVersion } from '../store/index.js'
import type { ApiSkillVersion } from './api.js'
import { compareSkillVersions } from './marketplace-state.ts'
import { userMessage } from './user-message.ts'

export function parseVersionNote(note?: string): { title: string; changes?: { feature: string[]; improve: string[]; fix: string[] } } {
  const clean = (note ?? '').replace(/(?:^|\r?\n)SkillHub-Version:[^\r\n]*\s*$/, '').trim()
  const lines = clean.split(/\r?\n/)
  const changes = { feature: [] as string[], improve: [] as string[], fix: [] as string[] }
  const keys = { '\u65b0\u529f\u80fd': 'feature', '\u4f18\u5316': 'improve', '\u4fee\u590d': 'fix', Added: 'feature', Improved: 'improve', Fixed: 'fix' } as const
  if (lines.length > 1 && lines[0].trim() && lines.slice(1).every(line => {
    const match = /^(\u65b0\u529f\u80fd|\u4f18\u5316|\u4fee\u590d|Added|Improved|Fixed)[\uff1a:]\s*(.+)$/.exec(line)
    if (!match || !match[2].trim()) return false
    changes[keys[match[1] as keyof typeof keys]].push(match[2].trim())
    return true
  })) return { title: lines[0].trim(), changes }
  return { title: clean === '\u0041\u0067\u0065\u006e\u0074 \u81ea\u52a8\u4fdd\u5b58\u6539\u8fdb' ? t("Agent edit") : clean }
}

/** Format a version label for display: prepend `v` only to numeric versions (never to `Unverified` or `Pending`). */
export function formatVersionBadge(label: string): string {
  const trimmed = label.trim()
  if (!trimmed) return 'Unverified'
  return /^\d/.test(trimmed) ? `v${trimmed}` : trimmed
}

export function skillVersionDisplay(skill: Pick<LocalSkill, 'version' | 'localPath' | 'cloudDownload' | 'versionProblem'>): { label: string; problem: string | null } {
  const waitingForDownload = Boolean(skill.cloudDownload && !skill.localPath)
  const rawProblem = skill.versionProblem ? userMessage(skill.versionProblem) : null
  return {
    label: skill.version || (waitingForDownload ? t("Pending") : 'Unverified'),
    problem: rawProblem || (!skill.version && !waitingForDownload ? t("Version history has not been verified yet. Refresh or inspect local history.") : null),
  }
}

export function skillVersionOrdinal(value: string): number | null {
  return /^[0-9]\.[0-9]\.[0-9]$/.test(value) ? Number(value.replace(/\./g, '')) : null
}

export function latestFormalForPackage<T extends Pick<ApiSkillVersion, 'id' | 'version' | 'packageSha256'>>(versions: readonly T[], sha256: string): T | null {
  const latest = [...versions].sort((a, b) => (skillVersionOrdinal(b.version) ?? -1) - (skillVersionOrdinal(a.version) ?? -1))[0]
  return latest?.packageSha256 === sha256 ? latest : null
}

export function skillVersionExists(version: string, knownVersions: string[]): boolean {
  return skillVersionOrdinal(version) !== null && knownVersions.includes(version)
}

/** highWater comes from Rust's complete history, never just the visible rows. */
export function suggestNextSkillVersion(currentVersion: string, knownVersions: string[] = [], highWater = -1): string | null {
  const maximum = Math.max(highWater, ...[currentVersion, ...knownVersions].map(value => skillVersionOrdinal(value) ?? -1))
  if (maximum >= 999) return null
  return String(maximum < 0 ? 10 : maximum + 1).padStart(3, '0').split('').join('.')
}

export function skillVersionInputError(version: string, highWater: number, reserved: readonly string[] = []): string | null {
  if (highWater >= 999) return t("Version range exhausted (9.9.9). Older numbers cannot be reused.")
  const ordinal = skillVersionOrdinal(version)
  if (ordinal === null) return t("Version must be three single digits like 0.1.1 (no v prefix or suffix).")
  if (ordinal <= highWater || reserved.includes(version)) return t("New version must be higher than all previous versions and unused.")
  return null
}

export function skillSnapshotSuggestedVersion(state: { nextVersion: string | null; pendingLabel?: string | null }): string {
  return state.pendingLabel ?? state.nextVersion ?? ''
}

/** Keep the modal's original suggestion stable even if a later read advances the high water. */
export function skillSnapshotAllocation(version: string, suggestedVersion: string | null): 'auto' | 'manual' {
  return version === suggestedVersion ? 'auto' : 'manual'
}

export function skillSnapshotInputError(version: string, highWater: number, allocation: 'auto' | 'manual', pendingLabel?: string | null): string | null {
  if (allocation === 'manual') return skillVersionInputError(version, highWater)
  if (skillVersionOrdinal(version) === null) return skillVersionInputError(version, -1)
  if (highWater >= 999 && version !== pendingLabel) return skillVersionInputError(version, highWater)
  // Auto is allocated again under the native lock; a stale suggestion is not a manual reservation.
  return null
}

export function mergeSkillVersionHistory(localVersions: SkillVersion[], remoteVersions: ApiSkillVersion[], currentFormalId?: string) {
  const linkedLocalIndices = new Set<number>()
  return [
    ...remoteVersions.map((remote) => {
      const localIndex = localVersions.findIndex((item) => item.formalVersionId === remote.id)
      const local = localIndex >= 0 ? localVersions[localIndex] : undefined
      if (local) linkedLocalIndices.add(localIndex)
      return {
        key: remote.id,
        version: local?.version || remote.version,
        formalLabel: local?.formalLabel,
        versionStatus: local?.versionStatus,
        isCurrent: local?.isCurrent ?? currentFormalId === remote.id,
        remoteVersion: remote,
        changelog: local?.changelog ?? remote.changelog ?? undefined,
        gitHash: local?.gitHash,
        source: local?.source,
        receiptId: local?.receiptId,
        packageSha256: remote.packageSha256 ?? undefined,
        remote: true,
        date: local?.date ?? new Date(remote.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        sortTime: local?.createdAtUnix !== undefined ? local.createdAtUnix * 1000 : (Date.parse(remote.createdAt) || 0),
        localIndex: local ? localIndex : undefined,
      }
    }),
    ...localVersions.flatMap((local, localIndex) => linkedLocalIndices.has(localIndex) ? [] : [{
      key: local.receiptId ?? local.gitHash ?? `local-${local.version}-${localIndex}`,
      version: local.version,
      formalLabel: local.formalLabel,
      versionStatus: local.versionStatus,
      isCurrent: local.isCurrent === true,
      remoteVersion: undefined,
      changelog: local.changelog,
      gitHash: local.gitHash,
      source: local.source,
      receiptId: local.receiptId,
      packageSha256: undefined,
      remote: false,
      date: local.date,
      sortTime: local.createdAtUnix !== undefined ? local.createdAtUnix * 1000 : (Date.parse(local.date) || 0),
      localIndex,
    }]),
  ].sort((a, b) => {
    return b.sortTime - a.sortTime || (compareSkillVersions(b.version, a.version) ?? 0)
  })
}
