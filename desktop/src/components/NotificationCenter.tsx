import MotionList from './MotionList.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { useShallow } from 'zustand/react/shallow'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useStore } from '../store/index.js'
import { useUnifiedKeys } from '../lib/use-unified-keys.js'
import { Icon } from './Icon.js'
import { SegmentedControl } from './SegmentedControl.js'
import { UserChip } from './UserChip.js'
import { toast } from './Toast.js'
import {
  apiApproveJoinRequest, apiGetNotifications, apiGetTeams, apiMarkAllRead, apiMarkNotificationRead, apiRejectJoinRequest, sameSpace,
} from '../lib/api.js'
import {
  dismissKeyConsentRequest, grantKeyAccess, listLastRunFailures, setKeyAutoAllow,
} from '../lib/tauri.js'
import { applyConsentChoice, type ConsentChoice } from '../lib/keys.js'
import {
  buildNotificationEntries, filterNotificationEntries, notificationTimeLabel,
  markLocalNotificationsRead, payloadText, readLocalNotificationReads, runFailureAction, runFailureActionLabel, tracksLocalRead, unreadNotificationCount,
  type NotificationEntry, type NotificationFilter, type RichSegment,
} from '../lib/notification-center.js'
import { EMPTY_COPY } from '../lib/state-copy.js'
import { readOperationShareState, retryOperation } from '../lib/operation-runner.js'
import { confirmedShare, shareJobSkillId } from '../lib/team-share-operation.js'
import { refreshOperationJobs, useOperationJobs, useOperationOnline } from '../lib/use-operation-jobs.js'
import { operationNotificationEntries } from '../lib/notification-center.js'

/** `skillhub run` happens outside the APP; the bell re-reads failed runs on this cadence and on focus. */
const RUN_FAILURE_POLL_MS = 30_000
const LOCAL_READ_EVENT = 'skillhub-notification-read'

/**
 * Keeps `lastRunFailures` fresh on every page (#295): the 我的 Skills page
 * polls too, but the bell must count failures wherever the user is.
 */
export function useRunFailurePolling(): void {
  const space = useStore(state => state.activeSpace)
  const pending = useStore(state => state.spacePending)
  const authStatus = useStore((state) => state.authStatus)
  const accountUserId = useStore((state) => state.currentUser?.id ?? null)
  const setLastRunFailures = useStore((state) => state.setLastRunFailures)
  useEffect(() => {
    if (pending || authStatus === 'restoring') return
    let active = true
    const refresh = (): void => {
      if (document.visibilityState === 'hidden') return
      void listLastRunFailures(accountUserId).then((records) => {
        if (active && useStore.getState().activeSpace === space && (useStore.getState().currentUser?.id ?? null) === accountUserId) setLastRunFailures(records)
      }).catch(() => { /* Mid-switch or unreadable records: try again on the next tick. */ })
    }
    refresh()
    const timer = window.setInterval(refresh, RUN_FAILURE_POLL_MS)
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [accountUserId, authStatus, space, pending, setLastRunFailures])
}

/** Server notifications (last 30 days) plus local run failures and consent requests. */
export function useNotificationEntries(): NotificationEntry[] {
  const vault = useUnifiedKeys()
  const notifications = useStore((state) => state.notifications)
  const lastRunFailures = useStore((state) => state.lastRunFailures)
  const consentRequests = useStore((state) => state.keyConsentRequests)
  const skills = useStore((state) => state.skills)
  const teams = useStore(state => state.teams)
  const jobs = useOperationJobs()
  const online = useOperationOnline()
  const currentUserId = useStore((state) => state.currentUser?.id ?? null)
  const space = useStore((state) => state.activeSpace)
  const pending = useStore((state) => state.spacePending)
  const vaultKeys = useStore((state) => state.keyVault.keys)
  const [readRevision, setReadRevision] = useState(0)
  useEffect(() => {
    const refresh = (): void => setReadRevision((value) => value + 1)
    window.addEventListener(LOCAL_READ_EVENT, refresh)
    return () => window.removeEventListener(LOCAL_READ_EVENT, refresh)
  }, [])
  return useMemo(() => {
    const names = new Map(skills.map((skill) => [skill.id, skill.name]))
    return buildNotificationEntries({
      notifications: [...notifications, ...(vault.context?.notices ?? []).filter(n => !notifications.some(s => s.id === n.id)).map(n => ({ id: n.id, type: 'key_access_changed', payload: { ...n }, read: false, createdAt: n.createdAt }))],
      runFailures: Object.values(lastRunFailures),
      consentRequests,
      skillName: (skillId) => names.get(skillId) ?? skillId,
      currentUserId,
      vaultKeys,
      operations: operationNotificationEntries(jobs, online, (job, preparation) => {
        const intent = job.intent
        if (intent.type === 'shareVersion') {
          const serverId = shareJobSkillId(job, preparation)
          const localId = preparation?.intent.type === 'prepareVersion' ? preparation.intent.localSkillId : undefined
          const skill = skills.find(item => (serverId && item.serverId === serverId)
            || (localId && (item.id === localId || item.marketplaceLocalId === localId)))
          const versionId = intent.source.type === 'formal' ? intent.source.versionId : undefined
          const version = confirmedShare(job)?.version
            ?? (preparation?.intent.type === 'prepareVersion' ? preparation.intent.versionLabel : undefined)
            ?? (versionId && skill?.formalVersionId === versionId ? skill.formalLabel ?? skill.version : undefined)
            ?? (versionId ? skill?.versions.find(item => item.formalVersionId === versionId)?.formalLabel : undefined)
          return { skill: skill?.name ?? t('Skill'), team: teams.find(team => team.id === intent.teamId)?.name ?? t('Team'), version, localSkillId: skill?.id }
        }
        if (intent.type === 'setAvatar' || intent.type === 'restoreAvatar' || intent.type === 'selectAvatarHistory') {
          const target = intent.target
          const skill = skills.find(item => target.type === 'author' ? item.serverId === target.skillId
            : target.type === 'local' ? item.id === target.skillId && item.avatarLocalId === target.avatarLocalId
              : item.libraryEntryId === target.entryId)
          return { skill: skill?.name ?? t('Skill'), localSkillId: skill?.id }
        }
        return { skill: t('Skill') }
      }),
      localRead: space && currentUserId && !pending ? readLocalNotificationReads(space.spaceId, currentUserId) : null,
    })
  }, [consentRequests, currentUserId, lastRunFailures, notifications, skills, teams, jobs, online, vaultKeys, space, pending, readRevision, vault.context, currentLanguage()])
}

function Rich({ segments }: { segments: readonly RichSegment[] }) {
  useI18n()
  return <>{segments.map((segment, index) => typeof segment === 'string'
    ? <span key={index}>{segment}</span>
    : 'code' in segment
      ? <code key={index} className="notification-code">{segment.code}</code>
      : <UserChip key={index} name={segment.user.name} me={segment.user.me} />)}</>
}

/** Read-state actions shared by the page head ("Mark all read") and the rows. */
function useNotificationReadActions(entries: NotificationEntry[]): { markLocalRead: (items: readonly NotificationEntry[]) => void; markAllRead: () => Promise<void>; unread: number } {
  const setNotifications = useStore((state) => state.setNotifications)
  const unread = unreadNotificationCount(entries)
  const serverUnread = entries.some((entry) => !tracksLocalRead(entry) && entry.unread)
  const markLocalRead = (items: readonly NotificationEntry[]): void => {
    const { activeSpace, currentUser, spacePending } = useStore.getState()
    if (!activeSpace || !currentUser || spacePending || !items.some((item) => tracksLocalRead(item) && item.unread)) return
    if (markLocalNotificationsRead(activeSpace.spaceId, currentUser.id, items)) window.dispatchEvent(new Event(LOCAL_READ_EVENT))
    else toast(t("Could not mark notification"), 'error')
  }

  const markAllRead = async (): Promise<void> => {
    const space = useStore.getState().activeSpace
    if (!space || useStore.getState().spacePending) return
    markLocalRead(entries)
    if (!serverUnread) return
    try {
      await apiMarkAllRead(space)
      if (!sameSpace(space, useStore.getState().activeSpace)) return
      setNotifications(useStore.getState().notifications.map((item) => ({ ...item, read: true })))
      toast(t("All notifications marked as read"))
    } catch {
      toast(t("Could not mark as read"), 'error')
    }
  }
  return { markLocalRead, markAllRead, unread }
}

/** v2.3 head actions: All / Action / Team / Store filter + "Mark all read". */
export function NotificationHeadActions({ entries, filter, onFilterChange }: { entries: NotificationEntry[]; filter: NotificationFilter; onFilterChange: (filter: NotificationFilter) => void }) {
  useI18n()
  const { markAllRead, unread } = useNotificationReadActions(entries)
  return <div className="head-actions">
    <SegmentedControl
      className="notification-filter"
      aria-label={t("Notification categories")}
      value={filter}
      onChange={onFilterChange}
      options={[
        { value: 'all', label: t("All") },
        { value: 'action', label: t("Action") },
        { value: 'team', label: t("Team") },
        { value: 'store', label: t("Store") },
      ]}
    />
    <button type="button" className="btn btn-white btn-sm" disabled={unread === 0} onClick={() => void markAllRead()}><Icon name="check" size={12} /> {t("Mark all read")}</button>
  </div>
}

type NotificationCenterProps = {
  entries: NotificationEntry[]
  filter?: NotificationFilter
  onClose: () => void
}

/** Full-page Notifications inbox (v2.3 renderNotificationsPage): head + filter + row list. */
export default function NotificationCenter({ entries, filter = 'all', onClose }: NotificationCenterProps) {
  useI18n()
  const unifiedVault = useUnifiedKeys()
  const {
    setNotifications, closeSheet, setView, openSkillSheet, setActiveTeam, setPendingCommentNavigation,
    setKeysPageIntent, setKeyConsentRequests,
  } = useStore(useShallow(state => ({ setNotifications: state.setNotifications, closeSheet: state.closeSheet, setView: state.setView, openSkillSheet: state.openSkillSheet, setActiveTeam: state.setActiveTeam, setPendingCommentNavigation: state.setPendingCommentNavigation, setKeysPageIntent: state.setKeysPageIntent, setKeyConsentRequests: state.setKeyConsentRequests })))
  const { markLocalRead } = useNotificationReadActions(entries)
  const visible = filterNotificationEntries(entries, filter)
  const [busyId, setBusyId] = useState<string | null>(null)

  const actOnOperation = async (entry: NotificationEntry): Promise<void> => {
    const operation = entry.operation
    const state = useStore.getState()
    const space = state.authSpace
    const userId = state.currentUser?.id
    if (!operation || !space || !userId || busyId || state.spacePending) return
    const current = (): boolean => {
      const next = useStore.getState()
      return !next.spacePending && next.currentUser?.id === userId && sameSpace(space, next.authSpace)
    }
    const { job, preparation, retryId, reviewSkillId } = operation
    if (reviewSkillId) {
      markLocalRead([entry])
      onClose()
      state.setView('skills')
      state.setSkillTab('skillhub')
      state.openSkillSheet(reviewSkillId, 'profile', job.intent.type === 'shareVersion' ? 'share' : undefined)
      return
    }
    setBusyId(entry.id)
    try {
      if (retryId) {
        await retryOperation(space, retryId)
        if (current()) markLocalRead([entry])
        return
      }
      if (job.intent.type !== 'shareVersion') return
      const confirmed = confirmedShare(job)
      const serverId = shareJobSkillId(job, preparation)
      if (!confirmed || !serverId) return
      const { teamId } = job.intent
      const live = await readOperationShareState(space, serverId, teamId)
      if (!current()) return
      if (!live.shared || live.membershipId !== confirmed.membershipId
        || live.shareRevision !== confirmed.shareRevision || live.versionId !== confirmed.versionId) {
        toast(t('The team sharing status has changed.'), 'warn')
        return
      }
      markLocalRead([entry])
      onClose()
      useStore.getState().openTeamSkill(teamId, serverId, live.versionId ?? undefined)
    } catch {
      if (current()) toast(t(retryId ? 'Could not retry this task.' : 'Could not verify sharing status.'), 'error')
    } finally { refreshOperationJobs(); setBusyId(null) }
  }

  const markReadLocally = (notificationId: string): void => {
    setNotifications(useStore.getState().notifications.map((item) => item.id === notificationId ? { ...item, read: true } : item))
  }

  const markRead = async (notificationId: string): Promise<void> => {
    const keyNotice = entries.find(entry => entry.notification?.id === notificationId && entry.type === 'key_access_changed')
    if (keyNotice) { markLocalRead([keyNotice]); return }
    const space = useStore.getState().activeSpace
    if (!space || useStore.getState().spacePending) return
    try {
      await apiMarkNotificationRead(notificationId, space)
      if (!sameSpace(space, useStore.getState().activeSpace)) return
      markReadLocally(notificationId)
    } catch {
      toast(t("Could not mark notification"), 'error')
    }
  }

  const openServerEntry = (entry: NotificationEntry): void => {
    const notification = entry.notification
    if (!notification) return
    if (notification.type === 'key_access_changed') {
      onClose(); closeSheet(); setKeysPageIntent({ tab: 'personal', key: payloadText(notification.payload, 'keyId') ?? undefined }); setView('keys')
      if (entry.unread) markLocalRead([entry])
      return
    }
    if (notification.type === 'team_key_scope_added') {
      onClose()
      closeSheet()
      setKeysPageIntent({ tab: 'team', teamId: payloadText(notification.payload, 'teamId') ?? undefined })
      setView('keys')
      if (!notification.read) void markRead(notification.id)
      return
    }
    if (notification.type === 'skill_update' || notification.type === 'skill_unshared') {
      const teamId = payloadText(notification.payload, 'teamId')
      const skillId = payloadText(notification.payload, 'skillId')
      if (teamId && skillId) {
        onClose()
        useStore.getState().openTeamSkill(teamId, skillId)
      } else toast(t("This notification has no destination"), 'error')
      if (!notification.read) void markRead(notification.id)
      return
    }
    if (notification.type !== 'comment_mention') {
      if (!notification.read) void markRead(notification.id)
      return
    }
    const teamId = payloadText(notification.payload, 'teamId')
    const serverSkillId = payloadText(notification.payload, 'skillId')
    const commentId = payloadText(notification.payload, 'commentId')
    if (!teamId || !serverSkillId || !commentId) {
      toast(t("This notification has no destination"), 'error')
      if (!notification.read) void markRead(notification.id)
      return
    }
    onClose()
    closeSheet()
    setActiveTeam(teamId)
    setPendingCommentNavigation({ teamId, serverSkillId, commentId })
    setView('team-skills')
    markReadLocally(notification.id)
    const space = useStore.getState().activeSpace
    if (!notification.read && space) void apiMarkNotificationRead(notification.id, space).catch(() => {
      toast(t("Notification opened, but read status has not synced yet"), 'warn')
    })
  }

  const respondToJoinRequest = async (entry: NotificationEntry, approve: boolean): Promise<void> => {
    const notification = entry.notification
    if (!notification || busyId) return
    const teamId = payloadText(notification.payload, 'teamId')
    const requestId = payloadText(notification.payload, 'requestId')
    if (!teamId || !requestId) return toast(t("Request details are incomplete. Open the team details to respond"), 'error')
    const space = useStore.getState().activeSpace
    if (!space || useStore.getState().spacePending) return
    setBusyId(entry.id)
    try {
      if (approve) await apiApproveJoinRequest(teamId, requestId, space)
      else await apiRejectJoinRequest(teamId, requestId, space)
      if (!sameSpace(space, useStore.getState().activeSpace)) return
      await apiMarkNotificationRead(notification.id, space).catch(() => undefined)
      if (!sameSpace(space, useStore.getState().activeSpace)) return
      const [freshNotifications, freshTeams] = await Promise.all([apiGetNotifications(space), apiGetTeams(space)])
      if (!sameSpace(space, useStore.getState().activeSpace)) return
      setNotifications(freshNotifications)
      useStore.getState().setTeams(freshTeams)
      toast(approve ? t("Join request approved") : t("Join request denied"))
    } catch {
      if (!sameSpace(space, useStore.getState().activeSpace)) return
      toast(t("Could not process the request. Check its status in team details"), 'error')
      try {
        const fresh = await apiGetNotifications(space)
        if (sameSpace(space, useStore.getState().activeSpace)) setNotifications(fresh)
      } catch { /* Keep the current notification visible for retry. */ }
    } finally { setBusyId(null) }
  }

  const openRunFailure = (entry: NotificationEntry): void => {
    const record = entry.runFailure
    if (!record) return
    markLocalRead([entry])
    onClose()
    setView('skills')
    if (runFailureAction(record) === 'fill-keys') openSkillSheet(record.skillId, 'environment', 'env')
    else openSkillSheet(record.skillId, 'logs', `run:${record.at}`)
  }

  const answerConsent = async (entry: NotificationEntry, choice: ConsentChoice): Promise<void> => {
    const request = entry.consent
    if (!request || busyId) return
    markLocalRead([entry])
    const accountUserId = useStore.getState().currentUser?.id ?? null
    const space = useStore.getState().activeSpace
    if (!space || useStore.getState().spacePending) return
    setBusyId(entry.id)
    try {
      await applyConsentChoice(request, choice, false, accountUserId, {
        grantKeyAccess: (skillId, key, once, account, variant) => grantKeyAccess(skillId, key, once, account, variant, space),
        dismissKeyConsentRequest: (skillId, account) => dismissKeyConsentRequest(skillId, account, space),
        setKeyAutoAllow: (enabled, key, account) => setKeyAutoAllow(enabled, key, account, null, space),
      }, useStore.getState().keyVault.keys)
      if (!sameSpace(space, useStore.getState().activeSpace)) return
      setKeyConsentRequests(useStore.getState().keyConsentRequests.filter((item) => item.skillId !== request.skillId))
      if (choice !== 'deny') toast(`${choice === 'once' ? t("Allowed once") : 'Allowed'}. Ask the Agent to retry`)
    } catch (error: unknown) {
      toast(error instanceof Error ? error.message : String(error), 'error')
    } finally { setBusyId(null) }
  }

  const actionsFor = (entry: NotificationEntry): ReactNode => {
    const busy = busyId === entry.id
    if (entry.operation && (entry.operation.retryId || entry.operation.reviewSkillId || confirmedShare(entry.operation.job))) {
      return <button type="button" className="btn btn-white btn-sm" disabled={Boolean(busyId)} onClick={() => void actOnOperation(entry)}>
        {t(busy ? 'Processing…' : entry.operation.retryId ? 'Retry' : entry.operation.reviewSkillId
          ? entry.operation.job.intent.type === 'shareVersion' ? 'Review sharing' : 'Review avatar' : 'View in team')}
      </button>
    }
    if (entry.origin === 'run-failure' && entry.runFailure) {
      return <button type="button" className="btn btn-primary btn-sm" onClick={() => openRunFailure(entry)}>{runFailureActionLabel(entry.runFailure)}</button>
    }
    if (entry.origin === 'consent') {
      if (!unifiedVault.context || unifiedVault.context.enabled) return <button type="button" className="btn btn-primary btn-sm" onClick={() => { const state = useStore.getState(); const skill = state.skills.find(s => s.id === entry.consent?.skillId || s.marketplaceLocalId === entry.consent?.skillId); if (!skill) { toast(t("This Skill is unavailable. Please refresh."), 'error'); return }; onClose(); state.setView('skills'); state.openSkillSheet(skill.id, 'environment', 'env') }}>{t("Review and allow")}</button>
      return <>
        <button type="button" className="btn btn-primary btn-sm" disabled={Boolean(busyId)} onClick={() => void answerConsent(entry, 'allow')}>{busy ? t("Processing…") : t("Allow")}</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={Boolean(busyId)} onClick={() => void answerConsent(entry, 'once')}>{t("Once")}</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={Boolean(busyId)} onClick={() => void answerConsent(entry, 'deny')}>{t("Deny")}</button>
      </>
    }
    if (entry.type === 'join_request' && entry.actionable) {
      return <>
        <button type="button" className="btn btn-primary btn-sm" disabled={Boolean(busyId)} onClick={() => void respondToJoinRequest(entry, true)}>{busy ? t("Processing…") : t("Approve")}</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={Boolean(busyId)} onClick={() => void respondToJoinRequest(entry, false)}>{t("Decline")}</button>
      </>
    }
    return null
  }

  return <>
    <div className="list-scroll">
      <MotionList className="list-stack notification-list" resetKey={filter}>
        {visible.length === 0
          ? <div className="notification-empty"><b>{filter === 'action' ? t("Nothing needs your attention") : EMPTY_COPY.notificationsNone.title}</b><span>{filter === 'action' ? t("Failed runs, key permissions, and join requests appear here.") : EMPTY_COPY.notificationsNone.hint}</span></div>
          : visible.map((entry) => {
            const actions = actionsFor(entry)
            const body = <>
              <span className="notification-icon" aria-hidden="true"><Icon name={entry.icon} size={15} /></span>
              <span className="notification-copy">
                <span className="notification-title"><Rich segments={entry.title} />{entry.unread && <span className="notification-dot" aria-label={t("Unread")} />}</span>
                <span className="notification-time">{notificationTimeLabel(entry.at)}</span>
                <span className="notification-desc"><Rich segments={entry.description} /></span>
              </span>
              {actions && <span className="notification-actions">{actions}</span>}
            </>
            // Actionable rows hold their own buttons; plain server rows are one button (mark read / navigate).
            if ((actions || entry.origin === 'operation') && entry.origin !== 'server') return <article key={entry.id} className={`notification-item${entry.unread ? ' unread' : ' read'}`} onClick={(event) => { if (!(event.target instanceof Element && event.target.closest('button'))) markLocalRead([entry]) }}>{body}{entry.unread && <button type="button" className="notification-read-target" onClick={() => markLocalRead([entry])}>{t("Mark as read")}</button>}</article>
            if (actions) return <article key={entry.id} className={`notification-item${entry.unread ? ' unread' : ' read'}`}>{body}</article>
            const clickable = entry.origin === 'server' && (entry.type === 'comment_mention' || entry.type === 'team_key_scope_added' || entry.type === 'key_access_changed' || entry.unread)
            return clickable
              ? <button key={entry.id} type="button" className={`notification-item${entry.unread ? ' unread' : ' read'}`} onClick={() => openServerEntry(entry)}>{body}</button>
              : <article key={entry.id} className="notification-item read">{body}</article>
          })}
      </MotionList>
    </div>
  </>
}
