import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  actionableNotificationCount, bellAriaLabel, buildNotificationEntries, consentEntry, filterNotificationEntries,
  localNotificationKey, markLocalNotificationsRead, notificationBadgeText, notificationTabCount, notificationTimeLabel, readLocalNotificationReads, recentNotifications, richText, runFailureAction, runFailureEntry,
  serverEntry, unreadNotificationCount, withinNotificationWindow, type ServerNotification,
} from '../src/lib/notification-center.ts'
import { activitySentence, activitySentenceText, appendActivityPage, type TeamActivityItem } from '../src/lib/team-activity.ts'
import type { LastRunRecord } from '../src/lib/tauri.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')

const NOW = new Date(2026, 9, 14, 12, 0).getTime()
const at = (days: number, hours = 10, minutes = 42): number => {
  const date = new Date(NOW)
  date.setDate(date.getDate() - days)
  date.setHours(hours, minutes, 0, 0)
  return date.getTime()
}

function notice(id: string, type: string, payload: Record<string, unknown>, read = false, createdAt = new Date(at(0)).toISOString()): ServerNotification {
  return { id, type, payload, read, createdAt }
}

function run(overrides: Partial<LastRunRecord> = {}): LastRunRecord {
  return {
    version: 1, skillId: 'zsir-imagegen', at: at(0), outcome: 'failed', reasonCode: 'missing_key',
    keys: ['REPLICATE_API_TOKEN'], exitCode: null, agent: 'claude', message: null, ...overrides,
  }
}

test('server notices older than 30 days are hidden; unreadable dates stay', () => {
  assert.equal(withinNotificationWindow(new Date(at(29)).toISOString(), NOW), true)
  assert.equal(withinNotificationWindow(new Date(at(31)).toISOString(), NOW), false)
  assert.equal(withinNotificationWindow('not a date', NOW), true)
  const items = [notice('a', 'admin_broadcast', {}, false, new Date(at(1)).toISOString()), notice('b', 'admin_broadcast', {}, false, new Date(at(40)).toISOString())]
  assert.deepEqual(recentNotifications(items, NOW).map((item) => item.id), ['a'])
})

test('time label: Today HH:MM / Yesterday / Mon D / Mon D, YYYY', () => {
  assert.equal(notificationTimeLabel(at(0), NOW), 'Today 10:42')
  assert.equal(notificationTimeLabel(at(1), NOW), 'Yesterday')
  assert.equal(notificationTimeLabel(new Date(2026, 9, 2, 8, 0).getTime(), NOW), 'Oct 2')
  assert.equal(notificationTimeLabel(new Date(2025, 11, 31, 8, 0).getTime(), NOW), 'Dec 31, 2025')
  assert.equal(notificationTimeLabel(Number.NaN, NOW), 'Unknown time')
})

test('run failure: "<skill> run failed", Missing key <code>, Agent and time; key reasons go to fill-keys', () => {
  const entry = runFailureEntry(run(), 'zsir-imagegen', NOW)
  assert.equal(richText(entry.title), 'zsir-imagegen run failed')
  assert.deepEqual(entry.description, ['Missing key: ', { code: 'REPLICATE_API_TOKEN' }, '. Claude Code stopped during the run at 10:42.'])
  assert.equal(entry.actionable, true)
  assert.equal(entry.tone, 'danger')
  assert.equal(runFailureAction(run()), 'fill-keys')
  assert.equal(runFailureAction(run({ reasonCode: 'exit_code' })), 'view-skill')
  assert.equal(richText(runFailureEntry(run({ reasonCode: 'exit_code', exitCode: 2, at: at(1, 9, 5) }), 's', NOW).description), 'Process exited with code 2. Claude Code stopped during the run at Yesterday 09:05.')
  assert.equal(richText(runFailureEntry(run({ reasonCode: 'needs_choice', agent: null }), 's', NOW).description), 'Choose a key: REPLICATE_API_TOKEN. Agent stopped during the run at 10:42.')
  assert.equal(richText(runFailureEntry(run({ reasonCode: 'other', message: '超时' }), 's', NOW).description), '超时')
})

test('consent request: "<skill> wants to use your <code>KEY</code>" with the store copy', () => {
  const entry = consentEntry({ skillId: 'baoyu', skillName: 'baoyu-infographic', keys: ['FAL_KEY'], requestedAt: at(0) })
  assert.deepEqual(entry.title, ['baoyu-infographic wants to use your ', { code: 'FAL_KEY' }])
  assert.equal(richText(entry.description), 'This store Skill is requesting your key for the first time.')
  assert.equal(entry.actionable, true)
  assert.equal(entry.id, `consent:baoyu:${at(0)}`)
})

test('server items: join request (UserChip applicant, actionable while unread), key scope, mention, others', () => {
  const join = serverEntry(notice('n1', 'join_request', { teamId: 't', teamName: '一探内容组', requestId: 'r', applicantId: 'u-w', applicantName: '王小明' }))
  assert.deepEqual(join.title, [{ user: { name: '王小明', me: false } }, ' requested to join 一探内容组'])
  assert.equal(join.actionable, true)
  assert.equal(join.category, 'team')
  assert.equal(serverEntry(notice('n1', 'join_request', { applicantName: '王小明' }, true)).actionable, false)

  const scope = serverEntry(notice('n2', 'team_key_scope_added', { message: 'seedance-prompt 已共享到「一探内容组」，会用到你放的 FAL_KEY。' }))
  assert.equal(richText(scope.title), 'Team key has new users')
  assert.equal(richText(scope.description), 'seedance-prompt 已共享到「一探内容组」，会用到你放的 FAL_KEY。')
  assert.equal(scope.icon, 'key-round')

  const mention = serverEntry(notice('n3', 'comment_mention', { actorId: 'u-li', actorName: '李雷', skillName: 'davinci-edit-master', teamName: '一队', excerpt: '这个版本的转场参数能共享一下吗' }), 'u-me')
  assert.deepEqual(mention.title, [{ user: { name: '李雷', me: false } }, ' mentioned you in a discussion'])
  assert.equal(richText(mention.description), 'davinci-edit-master · “这个版本的转场参数能共享一下吗”')
  assert.equal(richText(serverEntry(notice('n4', 'comment_mention', { actorName: '李雷', skillName: 'x', teamName: '一队' })).description), 'x · 一队')

  const approved = serverEntry(notice('n5', 'marketplace_approved', { skillName: 'hot-topics', version: '0.2.2' }, true))
  assert.equal(richText(approved.title), 'Skill approved for the store')
  assert.equal(richText(approved.description), 'hot-topics · 0.2.2')
  assert.equal(approved.category, 'store')
  assert.equal(approved.unread, false)
  assert.equal(serverEntry(notice('n6', 'admin_broadcast', { message: '你好' })).category, 'system')
  assert.equal(richText(serverEntry(notice('n7', 'unknown_type', {})).title), 'System notification')
})

test('team publication and unshare notifications retain their exact team navigation target', () => {
  for (const type of ['skill_update', 'skill_unshared']) {
    const entry = serverEntry(notice('team-change', type, { skillId: 'skill-a', teamId: 'team-b', skillName: 'Demo', version: '0.1.2' }))
    assert.equal(entry.category, 'team')
    assert.deepEqual(entry.notification?.payload, { skillId: 'skill-a', teamId: 'team-b', skillName: 'Demo', version: '0.1.2' })
    if (type === 'skill_unshared') assert.equal(richText(entry.title), 'Team sharing stopped · Local copy kept')
  }
  const center = read('src/components/NotificationCenter.tsx')
  const branch = center.slice(center.indexOf("if (notification.type === 'skill_update'"), center.indexOf("if (notification.type !== 'comment_mention'"))
  assert.match(branch, /openTeamSkill\(teamId, skillId\)/)
  assert.match(branch, /if \(teamId && skillId\)/)
  assert.match(branch, /markRead\(notification.id\)/)
})

test('entries: local items first by time, counts, filters and the 99+ badge', () => {
  const entries = buildNotificationEntries({
    notifications: [
      notice('j', 'join_request', { applicantName: '王小明', teamName: '一队' }, false, new Date(at(0, 9)).toISOString()),
      notice('m', 'marketplace_rejected', { skillName: 'x' }, true, new Date(at(2)).toISOString()),
      notice('old', 'team_created', { teamName: '旧' }, false, new Date(at(45)).toISOString()),
    ],
    runFailures: [run(), run({ skillId: 'ok-skill', outcome: 'ok' })],
    consentRequests: [{ skillId: 'baoyu', skillName: 'baoyu-infographic', keys: ['FAL_KEY'], requestedAt: at(0, 10, 30) }],
    skillName: (id) => id === 'zsir-imagegen' ? 'zsir-imagegen' : id,
    now: NOW,
  })
  assert.deepEqual(entries.map((entry) => entry.id), ['run:zsir-imagegen', `consent:baoyu:${at(0, 10, 30)}`, 'server:j', 'server:m'])
  assert.equal(unreadNotificationCount(entries), 3)
  assert.equal(actionableNotificationCount(entries), 3)
  assert.deepEqual(filterNotificationEntries(entries, 'team').map((entry) => entry.id), ['server:j'])
  assert.deepEqual(filterNotificationEntries(entries, 'store').map((entry) => entry.id), ['server:m'])
  assert.equal(filterNotificationEntries(entries, 'action').length, 3)
  assert.equal(notificationTabCount(entries, 'all'), 4)
  assert.equal(notificationTabCount(entries, 'action'), 3)
  assert.equal(notificationTabCount(entries, 'team'), 1)
  assert.equal(notificationTabCount(entries, 'store'), 1)
  assert.equal(notificationTabCount([], 'all'), undefined)
  assert.equal(notificationBadgeText(7), '7')
  assert.equal(notificationBadgeText(120), '99+')
  assert.equal(bellAriaLabel(4), 'Notifications, 4 unread')
  assert.equal(bellAriaLabel(0), 'Notifications')
})

test('local reads persist by space and account, distinguish occurrences and keep actionable key requests', () => {
  const values = new Map<string, string>()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } })
  try {
    const sources = {
      notifications: [], runFailures: [run(), run({ skillId: 'exit', reasonCode: 'exit_code' })],
      consentRequests: [{ skillId: 'consent', skillName: 'Consent', keys: ['KEY'], requestedAt: at(0) }],
      skillName: (id: string) => id, now: NOW,
    }
    const entries = buildNotificationEntries(sources)
    assert.equal(markLocalNotificationsRead('space', 'alice', entries), true)
    const reads = readLocalNotificationReads('space', 'alice')
    const readEntries = buildNotificationEntries({ ...sources, localRead: reads })
    assert.equal(unreadNotificationCount(readEntries), 0)
    assert.equal(actionableNotificationCount(readEntries), 2)
    assert.equal(filterNotificationEntries(readEntries, 'all').length, 3)
    assert.equal(reads.has(localNotificationKey(entries[0])), true)
    assert.equal(unreadNotificationCount(buildNotificationEntries({ ...sources, localRead: readLocalNotificationReads('space', 'bob') })), 3)
    assert.equal(unreadNotificationCount(buildNotificationEntries({ ...sources, localRead: readLocalNotificationReads('other', 'alice') })), 3)
    assert.equal(unreadNotificationCount(buildNotificationEntries({ ...sources, runFailures: [run({ at: at(0) + 1 })], consentRequests: [], localRead: reads })), 1)
    // Before the account resolves, local items must not flash as unread.
    assert.equal(unreadNotificationCount(buildNotificationEntries({ ...sources, notifications: [], localRead: null })), 0)
    for (let i = 0; i < 510; i++) markLocalNotificationsRead('space', 'alice', [runFailureEntry(run({ at: i }), 'skill', NOW)])
    assert.equal(readLocalNotificationReads('space', 'alice').size, 500)
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('notifications page: v2.3 filter labels, Mark all read, no popover chrome (#295 / parity)', () => {
  const center = read('src/components/NotificationCenter.tsx')
  assert.match(center, /markLocalRead\(entries\)/)
  assert.match(center, /if \(!serverUnread\) return/)
  assert.match(center, /onClick=\{\(\) => markLocalRead\(\[entry\]\)\}/)
  for (const filter of ['all', 'action', 'team', 'store']) assert.match(center, new RegExp(`value: '${filter}', label:`))
  assert.doesNotMatch(center, /count: notificationTabCount|notification-unread/)
  const page = read('src/pages/NotificationsPage.tsx')
  assert.match(page, /<NotificationCenter entries=\{entries\}/)
})

function activity(type: string, payload: Record<string, unknown>, actor: TeamActivityItem['actor'] = { id: 'u-li', displayName: '李雷' }): TeamActivityItem {
  return { id: `${type}-1`, type, actor, payload, createdAt: '2026-10-14T02:00:00.000Z' }
}

test('activity sentences: actor UserChip + English verb + Skill / key / person', () => {
  assert.equal(activitySentenceText(activity('skill_shared', { skillId: 's', skillName: 'seedance-prompt' })), '李雷 shared seedance-prompt')
  assert.equal(activitySentenceText(activity('skill_unshared', { skillName: 'seedance-prompt' })), '李雷 stopped sharing seedance-prompt')
  assert.equal(activitySentenceText(activity('skill_version_published', { skillName: 'seedance-prompt', version: '0.3.1' })), '李雷 published seedance-prompt 0.3.1')
  assert.equal(activitySentenceText(activity('member_joined', { userId: 'u-w', displayName: '王小明', via: 'invite' }, { id: 'u-w', displayName: '王小明' })), '王小明 joined the team')
  assert.equal(activitySentenceText(activity('member_left', { userId: 'u-h', displayName: '韩梅梅' }, { id: 'u-h', displayName: '韩梅梅' })), '韩梅梅 left the team')
  assert.equal(activitySentenceText(activity('member_removed', { userId: 'u-c', displayName: '陈晨' }, { id: 'u-me', displayName: '小庄Sir' }), 'u-me'), 'You removed 陈晨')
  assert.equal(activitySentenceText(activity('key_put', { envKey: 'FAL_KEY', holderId: 'u-me' }, { id: 'u-me', displayName: '小庄Sir' })), '小庄Sir added key FAL_KEY')
  assert.equal(activitySentenceText(activity('key_rotated', { envKey: 'FAL_KEY' })), '李雷 rotated key FAL_KEY')
  assert.equal(activitySentenceText(activity('key_revoked', { envKey: 'FAL_KEY' })), '李雷 revoked key FAL_KEY')
  assert.equal(activitySentenceText(activity('something_new', {}, null)), 'Member updated the team')
  const parts = activitySentence(activity('key_put', { envKey: 'FAL_KEY' }), 'u-li')
  assert.deepEqual(parts, [{ kind: 'user', name: '李雷', me: true, avatarUrl: undefined }, { kind: 'text', text: 'added key' }, { kind: 'key', text: 'FAL_KEY' }])
  const first = [activity('key_put', {}), activity('key_revoked', {})]
  assert.deepEqual(appendActivityPage(first, [activity('key_put', {}), activity('skill_shared', {})]).map((item) => item.id), ['key_put-1', 'key_revoked-1', 'skill_shared-1'])
})

test('My Team detail: tabs, ⋯ menu, request bar, keys tab and activity feed are wired', () => {
  const sheet = read('src/components/TeamDetailSheet.tsx')
  assert.match(sheet, /\{ value: 'skills', label: 'Skills', icon: 'shared-skills'/)
  assert.match(sheet, /\{ value: 'members', label: 'Members', icon: 'users-round'/)
  assert.match(sheet, /\{ value: 'keys', label: 'Keys', icon: 'key-round'/)
  assert.match(sheet, /\{ value: 'activity', label: 'Activity', icon: 'activity' \}/)
  assert.match(sheet, /aria-label="Team sections"/)
  assert.match(sheet, /const moreLabel = isOwner \? 'Team Management' : 'More: Leave team'/)
  assert.match(sheet, /escapeDisabled=\{moreOpen\}/)
  assert.match(sheet, /requested to join/)
  assert.match(sheet, /apiGetTeamKeys\(teamId, space\)/)
  assert.match(sheet, /setKeysPageIntent\(\{ tab: 'team', teamId \}\)\n\s*setView\('keys'\)/)
  assert.match(sheet, /Manage in Keys/)
  assert.match(sheet, /<TeamActivityFeed teamId=\{teamId\} \/>/)
  const feed = read('src/components/TeamActivityFeed.tsx')
  assert.match(feed, /apiGetTeamActivity\(teamId, \{ limit: TEAM_ACTIVITY_PAGE_SIZE, before: nextBefore \}\)/)
  assert.match(feed, /'Load more'/)
  assert.match(feed, /No activity yet/)
  const page = read('src/pages/TeamsPage.tsx')
  assert.match(page, /aria-label=\{`\$\{pending\} pending requests`\}/)
  assert.match(page, /className="teams-switcher-rail"/)
  assert.match(page, /apiGetJoinRequests\(team\.id\)/)
})
