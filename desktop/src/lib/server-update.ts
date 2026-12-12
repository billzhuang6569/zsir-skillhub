// Public metadata is untrusted text. Keep these limits/errors aligned with #611 fixtures.
export type ServerRelease = {
  schemaVersion: 1; kind: 'server'; withdrawn: boolean; tag: string; commit: string
  expectedBuildId: string | null; serverHighlights: string[]; minUpgradeFrom: string | null
  requiredIntermediateVersions: string[] | null; migrationRequired: boolean | null; manualSteps: string[] | null
}
export type Release = { version: string; status: 'published'; releasedAt: string | null; title: string; highlights: string[]; platforms: string[]; selfhost?: ServerRelease | { schemaVersion: number; kind: string } }
export type ReleaseHistory = { schemaVersion: 1; releases: Release[] }
export type PublicReleaseHistory = { history: ReleaseHistory | null; checkedAt: number | null; stale: boolean; retryAt: number | null }
export type UpdateStatus = 'unchecked' | 'checking' | 'update_available' | 'up_to_date' | 'unavailable' | 'unrecognized_version'
export type Compatibility = 'supported' | 'requires_intermediate' | 'unsupported' | 'unknown'
export function isStableVersion(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && new TextEncoder().encode(value).length <= 64 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
}
export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(BigInt), b = right.split('.').map(BigInt)
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1
  return 0
}
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 && new TextEncoder().encode(value).length <= 2000 && !/[\x00-\x1f\x7f<>]/.test(value) }
function texts(value: unknown, nonempty = false): value is string[] { return Array.isArray(value) && (!nonempty || value.length > 0) && value.length <= 32 && value.every(text) }
function fail(code: string): never { throw new Error(code) }
export function serverBlock(release: Release | undefined): ServerRelease | undefined {
  const sh = release?.selfhost
  return sh?.schemaVersion === 1 && sh.kind === 'server' ? sh as ServerRelease : undefined
}
export function parseReleaseHistory(bytes: Uint8Array): ReleaseHistory {
  if (bytes.byteLength > 2 * 1024 * 1024) fail('HISTORY_LIMIT_EXCEEDED')
  let history: unknown
  try { history = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { fail('HISTORY_SCHEMA_INVALID') }
  if (!object(history) || history.schemaVersion !== 1 || !Array.isArray(history.releases)) fail('HISTORY_SCHEMA_INVALID')
  if (history.releases.length > 500) fail('HISTORY_LIMIT_EXCEEDED')
  const versions = new Map<string, Record<string, unknown>>()
  for (const r of history.releases) {
    if (!object(r) || !isStableVersion(r.version)) fail('RELEASE_VERSION_INVALID')
    if (versions.has(r.version)) fail('RELEASE_VERSION_DUPLICATE')
    versions.set(r.version, r)
    if (r.status !== 'published') fail('RELEASE_STATUS_INVALID')
    if (!text(r.title) || !texts(r.highlights, true) || !Array.isArray(r.platforms) || r.platforms.length > 32 || !r.platforms.every(text)) fail('RELEASE_TEXT_INVALID')
    if (r.releasedAt !== null && (typeof r.releasedAt !== 'string' || r.releasedAt.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(r.releasedAt))) fail('RELEASE_DATE_INVALID')
    if (!Object.prototype.hasOwnProperty.call(r, 'selfhost')) {
      if (compareVersions(r.version, '0.35.0') >= 0) fail('SELFHOST_BLOCK_MISSING')
      continue
    }
    const sh = r.selfhost
    if (!object(sh)) fail('SELFHOST_BLOCK_INVALID')
    // Forward-compatible blocks are not candidates; references to them remain unknown.
    if (sh.schemaVersion !== 1 || (sh.kind !== 'server' && sh.kind !== 'not_applicable')) continue
    const fields = sh.kind === 'server' ? ['schemaVersion', 'kind', 'withdrawn', 'tag', 'commit', 'expectedBuildId', 'serverHighlights', 'minUpgradeFrom', 'requiredIntermediateVersions', 'migrationRequired', 'manualSteps'] : ['schemaVersion', 'kind']
    if (fields.some(field => !Object.prototype.hasOwnProperty.call(sh, field))) fail('SELFHOST_FIELD_MISSING')
    if (Object.keys(sh).some(field => !fields.includes(field))) fail('SELFHOST_FIELD_UNKNOWN')
    if (sh.kind === 'not_applicable') continue
    if (typeof sh.withdrawn !== 'boolean') fail('SELFHOST_WITHDRAWN_INVALID')
    if (sh.tag !== `v${r.version}`) fail('SELFHOST_TAG_INVALID')
    if (typeof sh.commit !== 'string' || sh.commit.length !== 40 || !/^[a-f0-9]{40}$/.test(sh.commit)) fail('SELFHOST_COMMIT_INVALID')
    if (sh.expectedBuildId !== null && (typeof sh.expectedBuildId !== 'string' || sh.expectedBuildId.length !== 64 || !/^[a-f0-9]{64}$/.test(sh.expectedBuildId))) fail('SELFHOST_BUILD_ID_INVALID')
    if (!texts(sh.serverHighlights, true) || (sh.manualSteps !== null && !texts(sh.manualSteps))) fail('SELFHOST_TEXT_INVALID')
    if (sh.migrationRequired !== null && typeof sh.migrationRequired !== 'boolean') fail('SELFHOST_MIGRATION_INVALID')
    if (sh.minUpgradeFrom !== null && (!isStableVersion(sh.minUpgradeFrom) || compareVersions(sh.minUpgradeFrom, r.version) >= 0)) fail('SELFHOST_MIN_UPGRADE_INVALID')
    const via = sh.requiredIntermediateVersions
    if (via !== null) {
      if (!Array.isArray(via) || via.length > 32 || !via.every(isStableVersion)) fail('SELFHOST_INTERMEDIATE_INVALID')
      if (new Set(via).size !== via.length) fail('SELFHOST_INTERMEDIATE_DUPLICATE')
      if (via.some(v => compareVersions(v, r.version as string) >= 0)) fail('SELFHOST_INTERMEDIATE_OUT_OF_RANGE')
      if (via.some((v, i) => i > 0 && compareVersions(via[i - 1], v) >= 0)) fail('SELFHOST_INTERMEDIATE_ORDER_INVALID')
      if (typeof sh.minUpgradeFrom === 'string' && via.length > 0 && compareVersions(via[via.length - 1], sh.minUpgradeFrom) < 0) fail('SELFHOST_PATH_INCONSISTENT')
    }
  }
  for (const r of versions.values()) {
    const sh = object(r.selfhost) ? r.selfhost : undefined
    if (!sh || sh.schemaVersion !== 1 || sh.kind !== 'server') continue
    const knownNonServer = (entry: Record<string, unknown>): boolean => !object(entry.selfhost) || (entry.selfhost.schemaVersion === 1 && entry.selfhost.kind === 'not_applicable')
    if (typeof sh.minUpgradeFrom === 'string' && compareVersions(r.version as string, '0.35.0') >= 0) {
      const baseline = versions.get(sh.minUpgradeFrom)
      if (!baseline && sh.minUpgradeFrom !== '0.32.1') fail('SELFHOST_MIN_UPGRADE_MISSING')
      if (baseline && knownNonServer(baseline)) fail('SELFHOST_MIN_UPGRADE_NOT_SERVER')
    }
    for (const v of (sh.requiredIntermediateVersions ?? []) as string[]) {
      const entry = versions.get(v)
      if (!entry) fail('SELFHOST_INTERMEDIATE_MISSING')
      if (knownNonServer(entry)) fail('SELFHOST_INTERMEDIATE_NOT_SERVER')
    }
  }
  return history as ReleaseHistory
}
export function evaluateServerUpdate(history: ReleaseHistory, currentVersion: string, currentBuildId: string | null = null) {
  const sorted = [...history.releases].sort((a, b) => compareVersions(a.version, b.version))
  const candidates = sorted.filter(r => serverBlock(r)?.withdrawn === false)
  const target = candidates[candidates.length - 1]
  const current = sorted.find(r => r.version === currentVersion)
  const currentBlock = serverBlock(current)
  const buildIdStatus: 'matched' | 'different' | 'unknown' = !currentBuildId || !currentBlock?.expectedBuildId ? 'unknown' : currentBuildId === currentBlock.expectedBuildId ? 'matched' : 'different'
  const currentWithdrawn = currentBlock?.withdrawn === true
  const comparable = isStableVersion(currentVersion) && Boolean(target) && compareVersions(currentVersion, target!.version) <= 0
  const status: UpdateStatus = !target ? 'unavailable' : !comparable ? 'unrecognized_version' : currentVersion === target.version && !currentWithdrawn ? 'up_to_date' : 'update_available'
  const interval = comparable ? sorted.filter(r => compareVersions(r.version, currentVersion) > 0 && compareVersions(r.version, target!.version) <= 0 && !(r.selfhost?.schemaVersion === 1 && r.selfhost.kind === 'not_applicable')) : []
  const intervalNotesComplete = interval.every(r => { const sh = serverBlock(r); return sh && sh.migrationRequired !== null && sh.manualSteps !== null })
  const required = new Set<string>()
  let compatibility: Compatibility = 'unknown'
  let pathAvailable = comparable
  if (comparable && target) {
    const visited = new Set<string>()
    const collect = (r: Release, visiting: Set<string>): boolean => {
      const sh = serverBlock(r)
      if (!sh || sh.withdrawn || visiting.has(r.version)) return false
      if (sh.minUpgradeFrom === null || sh.requiredIntermediateVersions === null) return false
      if (visited.has(r.version)) return true
      visited.add(r.version)
      for (const v of sh.requiredIntermediateVersions) {
        if (compareVersions(v, currentVersion) <= 0) continue
        if (compareVersions(v, r.version) >= 0) return false
        required.add(v)
        const next = sorted.find(entry => entry.version === v)
        if (!next || !collect(next, new Set([...visiting, r.version]))) return false
      }
      return true
    }
    pathAvailable = collect(target, new Set())
    if (pathAvailable) {
      const path = [...required].sort(compareVersions).concat(target.version)
      let from = currentVersion
      compatibility = required.size ? 'requires_intermediate' : 'supported'
      for (const v of path) {
        const sh = serverBlock(sorted.find(r => r.version === v))!
        if (compareVersions(from, sh.minUpgradeFrom!) < 0) { compatibility = 'unsupported'; pathAvailable = false; break }
        from = v
      }
    }
  }
  const manualSteps = interval.flatMap(r => serverBlock(r)?.manualSteps ?? [])
  const directTemplateAllowed = status === 'update_available' && compatibility === 'supported' && intervalNotesComplete && manualSteps.length === 0
  return { status, target, latestTargetVersion: target?.version ?? null, currentWithdrawn, buildIdStatus, compatibility, pathAvailable,
    requiredIntermediateVersions: pathAvailable ? [...required].sort(compareVersions) : [], intervalNotesComplete, interval, manualSteps,
    serverHighlightVersions: interval.filter(r => serverBlock(r)).map(r => r.version), migrationRequired: interval.some(r => serverBlock(r)?.migrationRequired === true), directTemplateAllowed }
}
export function upgradeTemplate(version: string): string | null {
  return isStableVersion(version) ? `git status --short\ngit fetch --tags &&\ngit checkout v${version} &&\ncd deploy/selfhost &&\n./skillhub-server upgrade` : null
}
export const SERVER_UPDATE_AUTO_KEY = 'skillhub-server-update-auto'
export const SERVER_UPDATE_MEMBER_HINT = 'The server needs an update. Contact your instance administrator.'
export function shouldAutoRefresh(checkedAt: number | null, enabled: boolean, now = Date.now()): boolean { return enabled && (checkedAt === null || now - checkedAt > 24 * 60 * 60 * 1000) }
