import { t } from './i18n.ts'
import type { MigrationItemChoice, MigrationKeyChoice, MigrationStatus, SpaceHandle } from './tauri.js'
import type { SpaceCommitChoice } from './spaces.js'

export function migrationCommitChoice(again: boolean): SpaceCommitChoice { return again ? '\u53d6\u6d88' : '\u8fc1\u79fb\u5e76\u5207\u6362' }

export type MigrationItem = MigrationStatus['items'][number]
const REASONS: Record<string, string> = {
  get READY() { return t("Ready to migrate") }, get name_exists() { return t("A Skill with this name already exists in the destination account") }, get USER_SKIPPED() { return t("Skipped by choice") },
  get OPERATION_RECORDED() { return t("Already processed") }, get TEAM_SHARED_NOT_COPYABLE() { return t("Team shares cannot be copied") },
  get SOURCE_PACKAGE_UNAVAILABLE() { return t("No installable package on the source server") }, get PENDING_DELTA() { return t("Changes made after the snapshot were not migrated") },
  get SOURCE_VERSION_UNAVAILABLE() { return t("Source Skill version unavailable") }, get SOURCE_COMMITTED_PACKAGE_UNAVAILABLE() { return t("No committed version available to migrate") },
  get SOURCE_STORE_ID_MISSING() { return t("Store source information missing") },
  get AVATAR_STYLE_UNAVAILABLE() { return t("Avatar style unavailable; skipped") }, get AVATAR_SELECTION_SKIPPED() { return t("Previously selected avatar unavailable") },
  get SKILL_LIMIT() { return t("Destination Skill limit exceeded") }, get SKILL_RECORD_LIMIT() { return t("Destination record limit exceeded (including trash)") },
  get STORAGE_LIMIT() { return t("Destination storage limit exceeded") }, get PACKAGE_TOO_LARGE() { return t("Package too large") }, get AVATAR_TOO_LARGE() { return t("Avatar file too large") },
  get CATALOG_REACQUIRED() { return t("Reacquired from the store") }, get TARGET_CATALOG_VERSION_CONFLICT() { return t("A different version is installed at the destination") },
  get TARGET_LIBRARY_CONFLICT() { return t("Different content already exists in the destination library") }, get MIGRATION_NAME_CONFLICT() { return t("A Skill with this name already exists in the destination account") },
  get MIGRATION_TARGET_NOT_FOUND() { return t("Mapped Skill does not exist or is inaccessible") },
  get MIGRATION_PAYLOAD_MISMATCH() { return t("Content differs from the recorded operation. Start migration again") },
  get MIGRATION_CONTENT_INVALID() { return t("Package validation failed") }, get MIGRATION_ENV_INVALID() { return t("Key declaration validation failed") },
  get MIGRATION_HASH_MISMATCH() { return t("File validation failed") }, get MIGRATION_RATE_LIMIT() { return t("Too many requests. Wait and try again") },
  get MIGRATION_UNAVAILABLE() { return t("Server temporarily unavailable") }, get MIGRATION_MEDIA_UNAVAILABLE() { return t("Image storage temporarily unavailable") },
  get MIGRATION_LIBRARY_SYNC_REQUIRED() { return t("Wait for the Skill to download before copying keys") },
  get MIGRATION_RETRY_REQUIRED() { return t("Migration incomplete. Try again") },
  get MIGRATION_ORGANIZER_RETRY() { return t("Destination shortcuts are still changing. Try again later") },
  get MIGRATION_INTERRUPTED() { return t("Previous migration was interrupted. Continue to resume") },
  get MIGRATION_TARGET_VAULT_NOT_READY() { return t("Destination vault is not ready. Sign in again to continue") },
  get MIGRATION_CANCELLED() { return t("Cancelled; completed items were kept") }, get MIGRATION_BUSY() { return t("A migration is already running. Try again later") },
  get MIGRATION_SAME_IDENTITY() { return t("Source and destination are the same account") }, get MIGRATION_INVALID_CONTEXT() { return t("Switching state changed. Reconnect to continue") },
  get MIGRATION_FINALIZED_START_NEW() { return t("Migration complete. Start a new migration") },
  get HTTP_401() { return t("Source account session expired") }, get HTTP_403() { return t("Source account session expired") },
  get MIGRATION_SESSION_CHANGED() { return t("Switching state changed") }, get MIGRATION_NETWORK() { return t("Cannot connect to the source server") },
  get MIGRATION_INVALID_RESPONSE() { return t("Invalid item format from the source server") },
  get MIGRATION_INVALID_PROFILE() { return t("Invalid Skill metadata format") }, get MIGRATION_INVALID_PACKAGE() { return t("Invalid package format") },
  get MIGRATION_PACKAGE_TOO_LARGE() { return t("Package too large") }, get MIGRATION_RESPONSE_TOO_LARGE() { return t("Source server response too large") },
  get MIGRATION_SOURCE_ID_INVALID() { return t("Invalid source Skill ID") }, get MIGRATION_SOURCE_CHANGED() { return t("Local content changed while being read") },
  get MIGRATION_LOCAL_PACKAGE_FAILED() { return t("Could not package the local folder") }, get CATALOG_UNAVAILABLE() { return t("Store temporarily unavailable") },
  get CATALOG_PACKAGE_UNAVAILABLE() { return t("Store package unavailable") }, get AVATAR_SKIPPED() { return t("Avatar unavailable; skipped") },
  get MIGRATION_DISK_WRITE() { return t("Could not write local migration files") }, get MIGRATION_STAGING_INVALID() { return t("Local staging file validation failed") },
  get MIGRATION_CREDENTIAL_DESTINATION() { return t("Credential destination validation failed") }, get MIGRATION_ROUTE_DENIED() { return t("Migration request is not permitted") },
}
export function migrationReason(reason: string): string {
  if (!reason) return ''
  return reason.split(',').map(code => REASONS[code]
    ?? (/^HTTP_\d{3}$/.test(code) ? t("Source server request failed ({code})", { code: code })
      : /^[A-Z][A-Z0-9_]+$/.test(code) ? t("Migration incomplete. Try again ({code})", { code: code }) : t("Could not process. Retry or start migration again"))).join('; ')
}
export function migrationSnapshotError(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const legacyErrors: Record<string, string> = {
    'SkillHub \u7a7a\u95f4\u6216\u8d26\u53f7\u5df2\u5207\u6362\uff0c\u672c\u6b21\u8bf7\u6c42\u7ed3\u679c\u5df2\u4e22\u5f03': 'MIGRATION_SESSION_CHANGED',
    '\u65e0\u6cd5\u8fde\u63a5\u670d\u52a1\u5668\uff0c\u8bf7\u68c0\u67e5\u5730\u5740\u4e0e\u7f51\u7edc': 'MIGRATION_NETWORK',
    '\u8bc1\u4e66\u4e0d\u53d7\u4fe1\u4efb': 'MIGRATION_NETWORK', '\u8bc1\u4e66\u5df2\u8fc7\u671f': 'MIGRATION_NETWORK',
    '\u57df\u540d\u4e0d\u5339\u914d': 'MIGRATION_NETWORK', '\u65e0\u6cd5\u9a8c\u8bc1\u670d\u52a1\u5668\u8bc1\u4e66': 'MIGRATION_NETWORK',
  }
  const code = legacyErrors[message] ?? (/^[A-Z][A-Z0-9_]+$/.test(message) ? message : 'MIGRATION_UNKNOWN')
  // Preserve unknown native error details rather than showing an opaque code.
  if (code === 'MIGRATION_UNKNOWN' && message.trim()) return t("Could not read migration data: {value}. Retry or cancel.", { value: message.trim().slice(0, 120) })
  const reason = migrationReason(code)
  return t("Could not read migration data ({value}). Retry or cancel.", { value: reason === code ? code : `${reason} · ${code}` })
}
export function migrationAvatarSkipped(item: MigrationItem): number {
  return item.warnings.filter(code => code === 'AVATAR_SKIPPED').length
    + item.avatars.filter(avatar => avatar.status === 'skipped').length
}
export function migrationResultReason(item: MigrationItem): string {
  return ['imported', 'mapped'].includes(item.state) ? '' : migrationReason(item.reason || item.precheck?.reason || '')
}
export function migrationCategory(item: MigrationItem): string {
  if (item.category === 'team') return t("Team share · Skipped")
  if (item.category === 'reacquire') return 'Store · Reacquire'
  if (item.category === 'store_copy') return t("Store · Personal copy ({value})", { value: item.storeState === 'delisted' ? 'Delisted' : 'Not the current version' })
  return t("My Skill")
}
export function migrationGroup(item: MigrationItem): string {
  return item.category === 'team' ? t("Team share") : ['store_copy', 'reacquire', 'marketplace', 'catalog'].includes(item.category) ? t("Store install") : t("My Skill")
}
export function migrationCounts(status: MigrationStatus) {
  return {
    ready: status.items.filter(item => item.state === 'pending' && (!item.precheck || item.precheck.status === 'ok')).length,
    skipped: status.items.filter(item => item.state === 'skipped' || item.precheck?.status === 'skip').length,
    conflicts: status.items.filter(item => item.precheck?.status === 'conflict' || item.state === 'awaitingChoice' && item.precheck?.status !== 'over_quota').length,
    overQuota: status.items.filter(item => item.precheck?.status === 'over_quota').length,
    pendingDelta: status.items.filter(item => item.pendingDelta).length,
    imported: status.items.filter(item => item.state === 'imported').length,
    mapped: status.items.filter(item => item.state === 'mapped').length,
    failed: status.items.filter(item => item.state === 'failed').length,
    done: status.items.filter(item => ['imported', 'mapped', 'skipped', 'failed'].includes(item.state)).length,
  }
}
export function defaultMigrationChoices(status: MigrationStatus): MigrationItemChoice[] {
  return status.items.filter(item => !['imported', 'mapped', 'failed', 'submitting', 'skipped'].includes(item.state))
    .map(item => ({ id: item.id, action: item.state === 'skipped' || item.precheck && item.precheck.status !== 'ok' ? 'skip' : 'copy' }))
}
export function copyName(name: string): string { return `${name.slice(0, 126)}-2` }
export function migrationChoiceError(choice: MigrationItemChoice, item: MigrationItem): string | null {
  if (choice.action === 'copy' && choice.targetName !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(choice.targetName)) {
    return t("Name must be 1–128 letters, numbers, dots, underscores, or hyphens and start with a letter or number")
  }
  if (choice.action === 'map' && (!item.precheck?.existingSkillId || choice.mapToSkillId !== item.precheck.existingSkillId)) return t("No existing Skill available to map")
  return null
}
export function migrationKeys(enabled: boolean, selected: MigrationKeyChoice[]): MigrationKeyChoice[] { return enabled ? selected : [] }
export function migrationKeyError(keys: MigrationKeyChoice[]): string | null {
  const destinations = new Set<string>()
  for (const key of keys) {
    const name = key.conflict.action === 'rename' ? key.conflict.name : key.name
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(name)) return t("Key name must start with an uppercase letter and contain only uppercase letters, numbers, or underscores (max 100 characters)")
    if (destinations.has(name)) return t("Destination key names must be unique")
    destinations.add(name)
  }
  return null
}
export function unfinishedMigration(status: MigrationStatus): boolean {
  return !['completed', 'cancelled', 'snapshotFailed', 'snapshotting'].includes(status.state)
}
export type MigrationProgress = { localMigrationId: string; state: string; space?: SpaceHandle; userId?: string }
export function acceptsMigrationProgress(event: MigrationProgress, space: SpaceHandle | null, userId: string | undefined, pending: boolean): boolean {
  return !pending && !!space && !!userId && event.space?.spaceId === space.spaceId
    && event.space.generation === space.generation && event.userId === userId
}
export function migrationSummary(status: MigrationStatus): string {
  const count = migrationCounts(status)
  return t("Imported {imported} · Mapped {mapped} · Skipped {skipped} · Failed {failed}", { imported: count.imported, mapped: count.mapped, skipped: count.skipped, failed: count.failed })
}
export function migrationState(state: string): string {
  return ({ pending: 'Pending migration', ready: 'Ready', running: 'Migrating', submitting: 'Submitting', imported: 'Imported', mapped: 'Mapped',
    skipped: 'Skipped', failed: 'Failed', completed: 'Completed', paused: 'Paused', awaitingChoice: 'Awaiting confirmation',
    cancelled: 'Cancelled', snapshotting: 'Reading', snapshotFailed: 'Snapshot incomplete. Start again' } as Record<string, string>)[state] ?? t("Pending")
}
