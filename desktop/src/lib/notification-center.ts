import { t } from './i18n.ts'
import type { KeyConsentRequest, LastRunRecord, VaultKey } from './tauri.js'
import { consentKeysText } from './keys.ts'
import { agentDisplayName } from './agents.ts'
import type { OperationJob } from './operation-runner.js'
import { confirmedShare, operationDisplayState, preparationFor, retryableOperation } from './team-share-operation.ts'

/**
 * Notification center (#295 board 3): server notifications plus local, actionable items
 * (failed `skillhub run` records and pending key consent requests) in one
 * list. Everything here is pure so the popover only renders.
 */

export type ServerNotification = {
  id: string
  type: string
  payload: Record<string, unknown>
  read: boolean
  createdAt: string
}

/** Only the last 30 days are shown; the Server returns the newest 50. */
export const NOTIFICATION_WINDOW_DAYS = 30
const DAY_MS = 86_400_000

export const NOTIFICATION_TITLES: Record<string, string> = {
  get team_created() { return t("Team created") },
  get join_request() { return t("Team join request") },
  get team_member_joined() { return t("New team member") },
  get admin_broadcast() { return t("Message from SkillHub") },
  get join_approved() { return t("Team join request approved") },
  get join_rejected() { return t("Team join request declined") },
  get team_dissolved() { return t("Team dissolved") },
  get team_member_removed() { return t("Removed from team") },
  get team_member_left() { return t("Team member left") },
  get skill_update() { return t("Skill updated") },
  get skill_unshared() { return t("Team sharing stopped · Local copy kept") },
  get marketplace_approved() { return t("Skill approved for the store") },
  get marketplace_rejected() { return t("Skill not approved for the store") },
  get marketplace_withdrawn() { return t("Skill removed from the store") },
  get comment_mention() { return t("Someone mentioned you in a discussion") },
  get team_key_scope_added() { return t("Team key has new users") },
  get key_access_changed() { return t("Key sharing access changed") },
}

export function payloadText(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** Plain description of a server notification (types without a dedicated layout). */
export function notificationDescription(payload: Record<string, unknown>): string {
  const teamName = payloadText(payload, 'teamName')
  const applicantName = payloadText(payload, 'applicantName')
  const memberName = payloadText(payload, 'displayName')
  const message = payloadText(payload, 'message')
  const skillName = payloadText(payload, 'skillName')
  const version = payloadText(payload, 'version')
  const reviewNote = payloadText(payload, 'reviewNote')
  const actorName = payloadText(payload, 'actorName')
  if (actorName && skillName) return t("{actorName} mentioned you in {skillName}", { actorName: actorName, skillName: skillName })
  if (message) return message
  if (memberName && teamName) return t("{memberName} joined {teamName} by invitation", { memberName: memberName, teamName: teamName })
  if (applicantName && teamName) return `${applicantName} · ${teamName}`
  if (skillName) {
    const skillSummary = version ? `${skillName} · ${version}` : skillName
    return reviewNote ? `${skillSummary} · ${reviewNote}` : skillSummary
  }
  return teamName ?? t("Account and team status updated")
}

/** Text, a monospace key name, or a person rendered as a UserChip. */
export type RichSegment = string | { code: string } | { user: { name: string; me: boolean } }

export type NotificationCategory = 'team' | 'store' | 'system'
export type NotificationFilter = 'all' | 'action' | 'team' | 'store'
export type NotificationTone = 'danger' | 'warning' | 'brand' | 'success' | 'muted'
export type NotificationIcon = 'warn' | 'key-round' | 'user-plus' | 'users-round' | 'msg' | 'refresh' | 'market' | 'bell'
  | 'cloud' | 'upload' | 'clock' | 'check-circle' | 'alert-circle'

export type NotificationEntry = {
  /** `server:<id>`, `run:<skillId>` or `consent:<skillId>:<requestedAt>`. */
  id: string
  origin: 'server' | 'run-failure' | 'consent' | 'operation'
  type: string
  category: NotificationCategory
  /** Shown under 「需要处理」 and carries inline buttons. */
  actionable: boolean
  unread: boolean
  /** Unix milliseconds. */
  at: number
  icon: NotificationIcon
  tone: NotificationTone
  title: RichSegment[]
  description: RichSegment[]
  notification?: ServerNotification
  runFailure?: LastRunRecord
  consent?: KeyConsentRequest
  operation?: { job: OperationJob; preparation?: OperationJob; retryId?: string; reviewSkillId?: string }
}

export function operationNotificationEntries(jobs: readonly OperationJob[], online: boolean,
  name: (job: OperationJob, preparation?: OperationJob) => { skill: string; team?: string; version?: string; localSkillId?: string }): NotificationEntry[] {
  return jobs.flatMap(job => {
    if (job.intent.type === 'prepareVersion' || job.phase === 'cancelled' || job.attentionReason === 'avatarBindingRequired') return []
    const preparation = preparationFor(job, jobs)
    const status = operationDisplayState(job, preparation, online)
    const retry = retryableOperation(job, preparation)
    const { skill, team, version, localSkillId } = name(job, preparation)
    const share = job.intent.type === 'shareVersion'
    const target = [skill, version, team ? `→ ${team}` : undefined].filter(Boolean).join(' ')
    const title = share
      ? status === 'complete' ? t('Shared · {name}', { name: target }) : target
      : t(status === 'complete' ? 'Avatar saved · {name}' : 'Avatar · {name}', { name: skill })
    const descriptions = {
      working: 'Working in the background…',
      waiting: 'Waiting for this version to finish uploading.',
      offline: 'Offline. Resumes when connected.',
      verify: 'Checking the result before continuing…',
      failed: retry?.attentionReason === 'formalVersionRequired' ? 'This server needs an update to publish the selected version.' : retry
        ? share ? 'Couldn’t share. Retry the same version and team.'
          : job.intent.type === 'selectAvatarHistory' ? 'Couldn’t switch avatars. Retry the same selection.'
            : 'Couldn’t save the avatar. Your image is ready to retry.'
        : share ? 'Share needs attention. Review the version and team.' : 'Avatar needs attention. Open the Skill to review.',
      complete: 'Completed',
      changed: 'The team sharing status has changed.',
    } as const
    const icons: Record<typeof status, NotificationIcon> = {
      working: 'clock', waiting: 'upload', offline: 'cloud', verify: 'clock', failed: 'alert-circle', complete: 'check-circle', changed: 'alert-circle',
    }
    return [{
      id: `operation:${job.clientOperationId}`, origin: 'operation', type: job.intent.type,
      category: share ? 'team' : 'system', actionable: status === 'failed' || status === 'changed', unread: false,
      at: job.createdAtMs ?? job.firstDispatchAtMs ?? 0, icon: icons[status],
      tone: status === 'failed' || status === 'changed' ? 'warning' : status === 'complete' ? 'success' : 'muted',
      title: [title], description: [t(descriptions[status])],
      operation: { job, preparation, retryId: retry?.clientOperationId, reviewSkillId: status === 'failed' && !retry ? localSkillId : undefined },
    } satisfies NotificationEntry]
  })
}

function timestamp(value: string): number {
  const at = Date.parse(value)
  return Number.isNaN(at) ? 0 : at
}

/** Server items older than 30 days are hidden (items with an unreadable date stay visible). */
export function withinNotificationWindow(createdAt: string, now: number = Date.now()): boolean {
  const at = Date.parse(createdAt)
  return Number.isNaN(at) || now - at <= NOTIFICATION_WINDOW_DAYS * DAY_MS
}

export function recentNotifications<T extends { createdAt: string }>(items: readonly T[], now: number = Date.now()): T[] {
  return items.filter((item) => withinNotificationWindow(item.createdAt, now))
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

function dayDistance(at: number, now: number): number {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const day = new Date(at)
  day.setHours(0, 0, 0, 0)
  return Math.round((today.getTime() - day.getTime()) / DAY_MS)
}

/** Today 10:42 / Yesterday / Oct 12 (other years include the year). */
export function notificationTimeLabel(at: number, now: number = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return t("Unknown time")
  const time = new Date(at)
  const days = dayDistance(at, now)
  if (days <= 0) return t("Today {value}:{value2}", { value: twoDigits(time.getHours()), value2: twoDigits(time.getMinutes()) })
  if (days === 1) return 'Yesterday'
  const date = `${time.toLocaleString('en-US', { month: 'short' })} ${time.getDate()}`
  return time.getFullYear() === new Date(now).getFullYear() ? date : `${date}, ${time.getFullYear()}`
}

/** 10:42 today, Yesterday 10:42 or Oct 12 10:42 otherwise. */
function runClock(at: number, now: number): string {
  const time = new Date(at)
  const clock = `${twoDigits(time.getHours())}:${twoDigits(time.getMinutes())}`
  const days = dayDistance(at, now)
  if (days <= 0) return clock
  if (days === 1) return t("Yesterday {clock}", { clock: clock })
  return `${time.toLocaleString('en-US', { month: 'short' })} ${time.getDate()} ${clock}`
}

const KEY_REASONS: ReadonlySet<LastRunRecord['reasonCode']> = new Set(['missing_key', 'needs_choice', 'needs_consent', 'needs_online', 'syncing'])

/** Key failures open the Skill's keys; the rest open its overview. */
export function runFailureAction(record: Pick<LastRunRecord, 'reasonCode'>): 'fill-keys' | 'view-skill' {
  return KEY_REASONS.has(record.reasonCode) ? 'fill-keys' : 'view-skill'
}
export function runFailureActionLabel(record: Pick<LastRunRecord, 'reasonCode'>): string {
  if (record.reasonCode === 'needs_online') return t("Sign in and retry")
  if (record.reasonCode === 'syncing') return t("View key status")
  return runFailureAction(record) === 'fill-keys' ? t("Fill in keys") : t("View details")
}

export function runFailureEntry(record: LastRunRecord, skillName: string, now: number = Date.now(), vaultKeys: readonly VaultKey[] = []): NotificationEntry {
  // #306: a labelled variant identity (`FAL_KEY__V1`) reads 「FAL_KEY · 公司」.
  const keys = consentKeysText({ keys: record.keys }, vaultKeys)
  const agent = record.agent ? agentDisplayName(record.agent) : t("Agent")
  const stopped = t("{agent} stopped during the run at {value2}.", { agent: agent, value2: runClock(record.at, now) })
  const fallback = record.message?.trim() || t("The run did not complete.")
  let description: RichSegment[]
  switch (record.reasonCode) {
    case 'missing_key': description = keys ? [t("Missing key: "), { code: keys }, `. ${stopped}`] : [fallback]; break
    case 'needs_choice': description = keys ? [t("Choose a key: "), { code: keys }, `. ${stopped}`] : [fallback]; break
    case 'needs_consent': description = keys ? [t("Awaiting key authorization: "), { code: keys }, `. ${stopped}`] : [fallback]; break
    case 'needs_online': description = [t("Sign in and connect to confirm key access. {stopped}", { stopped: stopped })]; break
    case 'syncing': description = [t("Key status is still syncing. Check its status and retry. {stopped}", { stopped: stopped })]; break
    case 'exit_code': description = [record.exitCode === null ? fallback : t("Process exited with code {exitCode}. {stopped}", { exitCode: record.exitCode, stopped: stopped })]; break
    case 'spawn_failed': description = [t("The process did not start. {stopped}", { stopped: stopped })]; break
    default: description = [fallback]
  }
  return {
    id: `run:${record.skillId}`,
    origin: 'run-failure',
    type: 'run_failure',
    category: 'system',
    actionable: true,
    unread: true,
    at: record.at,
    icon: 'warn',
    tone: 'danger',
    title: [t("{skillName} run failed", { skillName: skillName })],
    description,
    runFailure: record,
  }
}

/** `vaultKeys` turns a variant identity (`FAL_KEY__V1`) into 「FAL_KEY · 公司」 (#306). */
export function consentEntry(request: KeyConsentRequest, vaultKeys: readonly VaultKey[] = []): NotificationEntry {
  return {
    id: `consent:${request.skillId}:${request.requestedAt}`,
    origin: 'consent',
    type: 'key_consent',
    category: 'system',
    actionable: true,
    unread: true,
    at: request.requestedAt,
    icon: 'key-round',
    tone: 'warning',
    title: [t("{skillName} wants to use your ", { skillName: request.skillName }), { code: consentKeysText(request, vaultKeys) }],
    description: [t("This store Skill is requesting your key for the first time.")],
    consent: request,
  }
}

const TEAM_TYPES: ReadonlySet<string> = new Set([
  'join_request', 'join_approved', 'join_rejected', 'team_member_joined', 'team_member_left',
  'team_member_removed', 'team_created', 'team_dissolved', 'team_key_scope_added', 'comment_mention', 'skill_update', 'skill_unshared',
])

export function notificationCategory(type: string): NotificationCategory {
  if (TEAM_TYPES.has(type)) return 'team'
  if (type.startsWith('marketplace_')) return 'store'
  return 'system'
}

function notificationIcon(type: string): { icon: NotificationIcon; tone: NotificationTone } {
  if (type === 'key_access_changed') return { icon: 'key-round', tone: 'warning' }
  if (type === 'join_request' || type === 'join_approved' || type === 'join_rejected') return { icon: 'user-plus', tone: 'brand' }
  if (type === 'team_key_scope_added') return { icon: 'key-round', tone: 'success' }
  if (type === 'comment_mention') return { icon: 'msg', tone: 'muted' }
  if (type === 'skill_update') return { icon: 'refresh', tone: 'brand' }
  if (type.startsWith('team_')) return { icon: 'users-round', tone: 'brand' }
  if (type.startsWith('marketplace_')) return { icon: 'market', tone: type === 'marketplace_approved' ? 'success' : 'warning' }
  return { icon: 'bell', tone: 'brand' }
}

export function serverEntry(notification: ServerNotification, currentUserId: string | null = null): NotificationEntry {
  const { payload, type } = notification
  const teamName = payloadText(payload, 'teamName')
  const skillName = payloadText(payload, 'skillName')
  let title: RichSegment[] = [NOTIFICATION_TITLES[type] ?? t("System notification")]
  let description: RichSegment[] = [notificationDescription(payload)]
  if (type === 'key_access_changed') {
    const owner = payloadText(payload, 'reason') === 'OWNER_TEAM_SHARE_REMOVED'
    const reason = payloadText(payload, 'reason')
    title = [owner ? t("Your key is no longer shared with the original team") : reason === 'KEY_DELETED' ? t("The original key was deleted. Choose another") : reason === 'TEAM_MEMBER_LEFT' || reason === 'TEAM_DISSOLVED' ? t("The original key is no longer shared with the team. Choose another") : t("Sharing for the original key was revoked. Choose another")]
    description = [{ code: payloadText(payload, 'envName') ?? t("Key") }, payloadText(payload, 'note') ? ` · ${payloadText(payload, 'note')}` : '', owner ? t(". You still own the key. If the team still needs it, ask a remaining member to create and share a replacement.") : t(". Choose another key only if the last valid access path is lost. Check current availability; offline notifications may be delayed.")]
  }
  if (type === 'join_request') {
    const applicant = payloadText(payload, 'applicantName') ?? 'Someone'
    const applicantId = payloadText(payload, 'applicantId')
    title = [{ user: { name: applicant, me: Boolean(currentUserId && applicantId === currentUserId) } }, teamName ? t(" requested to join {teamName}", { teamName: teamName }) : t(" requested to join the team")]
    description = [payloadText(payload, 'applicantEmail') ?? t("Once approved, they can use Skills shared with the team.")]
  } else if (type === 'team_key_scope_added') {
    description = [payloadText(payload, 'message') ?? (skillName && teamName ? t("{skillName} was shared with {teamName} and will use team keys.", { skillName: skillName, teamName: teamName }) : t("Team key usage has changed."))]
  } else if (type === 'comment_mention') {
    const actor = payloadText(payload, 'actorName') ?? 'Someone'
    const actorId = payloadText(payload, 'actorId')
    title = [{ user: { name: actor, me: Boolean(currentUserId && actorId === currentUserId) } }, t(" mentioned you in a discussion")]
    const excerpt = payloadText(payload, 'excerpt')
    const where = skillName ?? teamName ?? t("Team discussion")
    description = [excerpt ? `${where} · “${excerpt}”` : teamName && skillName ? `${skillName} · ${teamName}` : where]
  }
  return {
    id: `server:${notification.id}`,
    origin: 'server',
    type,
    category: notificationCategory(type),
    actionable: type === 'join_request' && !notification.read,
    unread: !notification.read,
    at: timestamp(notification.createdAt),
    ...notificationIcon(type),
    title,
    description,
    notification,
  }
}

export type NotificationSources = {
  notifications: readonly ServerNotification[]
  runFailures: readonly LastRunRecord[]
  consentRequests: readonly KeyConsentRequest[]
  skillName: (skillId: string) => string
  currentUserId?: string | null
  now?: number
  /** Personal vault rows, to label variant identities in consent requests (#306). */
  vaultKeys?: readonly VaultKey[]
  /** Read local items; `null` while the account is not resolved, when local items count as read (no flash of unread). */
  localRead?: ReadonlySet<string> | null
  operations?: readonly NotificationEntry[]
}

/** Local notification identity includes the occurrence, not just the Skill. */
export function localNotificationKey(entry: NotificationEntry): string {
  if (entry.type === 'key_access_changed') return JSON.stringify(['key-access', entry.notification?.id])
  if (entry.operation) {
    const { job, preparation } = entry.operation
    return JSON.stringify([entry.id, job.phase, confirmedShare(job)?.shareRevision, entry.operation.retryId, job.attempts, preparation?.attempts])
  }
  return JSON.stringify([entry.origin, entry.origin === 'run-failure' ? entry.runFailure?.skillId : entry.consent?.skillId, entry.at])
}
export function tracksLocalRead(entry: NotificationEntry): boolean { return entry.origin !== 'server' || entry.type === 'key_access_changed' }

function localReadStorageKey(spaceId: string, userId: string): string {
  return `skillhub.notification-read.v1:${JSON.stringify([spaceId, userId])}`
}

export function readLocalNotificationReads(spaceId: string, userId: string): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(localReadStorageKey(spaceId, userId)) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(-500) : [])
  } catch { return new Set() }
}

export function markLocalNotificationsRead(spaceId: string, userId: string, entries: readonly NotificationEntry[]): boolean {
  const reads = readLocalNotificationReads(spaceId, userId)
  for (const entry of entries) if (tracksLocalRead(entry)) reads.add(localNotificationKey(entry))
  try {
    localStorage.setItem(localReadStorageKey(spaceId, userId), JSON.stringify([...reads].slice(-500)))
    return true
  } catch { return false }
}

/** Every entry the popover can show, newest first; server items limited to 30 days. */
export function buildNotificationEntries(sources: NotificationSources): NotificationEntry[] {
  const now = sources.now ?? Date.now()
  const local = [
    ...(sources.operations ?? []),
    ...sources.runFailures.filter((record) => record.outcome === 'failed').map((record) => runFailureEntry(record, sources.skillName(record.skillId), now, sources.vaultKeys ?? [])),
    ...sources.consentRequests.map((request) => consentEntry(request, sources.vaultKeys ?? [])),
  ].map((entry) => {
    const unread = sources.localRead !== null && !sources.localRead?.has(localNotificationKey(entry))
    return { ...entry, unread, actionable: entry.origin === 'run-failure' && entry.runFailure && runFailureAction(entry.runFailure) === 'view-skill' ? unread : entry.actionable }
  })
  const server = recentNotifications(sources.notifications, now).map((item) => {
    const entry = serverEntry(item, sources.currentUserId ?? null)
    return entry.type === 'key_access_changed' ? { ...entry, unread: sources.localRead !== null && !sources.localRead?.has(localNotificationKey(entry)) } : entry
  })
  return [...local, ...server].sort((left, right) => right.at - left.at)
}

export function filterNotificationEntries(entries: readonly NotificationEntry[], filter: NotificationFilter): NotificationEntry[] {
  if (filter === 'all') return [...entries]
  if (filter === 'action') return entries.filter((entry) => entry.actionable)
  return entries.filter((entry) => entry.category === filter)
}

/**
 * Filter tab badge (#319): how many items the tab lists, so "全部" never reads 0
 * above a full list. Unread is shown separately; an empty tab shows no count.
 */
export function notificationTabCount(entries: readonly NotificationEntry[], filter: NotificationFilter): number | undefined {
  const count = filterNotificationEntries(entries, filter).length
  return count > 0 ? count : undefined
}

/** Unread server and local items. */
export function unreadNotificationCount(entries: readonly NotificationEntry[]): number {
  return entries.filter((entry) => entry.unread).length
}

export function actionableNotificationCount(entries: readonly NotificationEntry[]): number {
  return entries.filter((entry) => entry.actionable).length
}

/** Bell badge text: capped at 99+. */
export function notificationBadgeText(count: number): string {
  return count > 99 ? '99+' : String(count)
}

export function bellAriaLabel(count: number): string {
  return count > 0 ? t("Notifications, {count} unread", { count: count }) : t("Notifications")
}

/** Plain-text rendering of rich segments (tests, aria labels). */
export function richText(segments: readonly RichSegment[]): string {
  return segments.map((segment) => typeof segment === 'string'
    ? segment
    : 'code' in segment ? segment.code : segment.user.me ? t("You") : segment.user.name).join('')
}
