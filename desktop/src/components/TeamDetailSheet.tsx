import MotionPresence, { MotionSurface } from './MotionPresence.js'
import MotionPanel from './MotionPanel.js'
import MotionList from './MotionList.js'
import { t, useI18n } from '../lib/i18n.js'
import { useShallow } from 'zustand/react/shallow'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { computePopoverPosition } from '../lib/popover-position.js'
import { Icon } from './Icon.js'
import { useMediaUrl } from '../lib/media.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import { SegmentedControl } from './SegmentedControl.js'
import { UserChip } from './UserChip.js'
import { useStore } from '../store/index.js'
import {
  apiApproveJoinRequest, apiDissolveTeam, apiGetJoinRequests, apiGetNotifications,
  apiGetTeam, apiGetTeamKeys, apiGetTeamSkills, apiGetTeams, apiKickMember,
  apiLeaveTeam, apiRejectJoinRequest, apiUnshareSkill, sameSpace,
} from '../lib/api.js'
import type {
  ApiJoinRequest, ApiSkill, ApiTeamDetail, ApiTeamKey, ApiUser,
} from '../lib/api.js'
import { syncUnifiedKeys, unifiedKeyLeaveImpact, type UnifiedKey } from '../lib/tauri.js'
import { readAuthSpace } from '../store/index.js'
import { toast } from './Toast.js'
import ConfirmModal from './ConfirmModal.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { settledCollection, teamErrorMessage } from '../lib/ui-helpers.js'
import TeamInviteCreatorDialog from './TeamInviteCreatorDialog.js'
import TeamActivityFeed from './TeamActivityFeed.js'
import { skillListText } from '../lib/skill-title.js'
import { notificationTimeLabel } from '../lib/notification-center.js'
import { LoadError, SkeletonBlock } from './StateViews.js'
import { EMPTY_COPY, LOADING_COPY, RETRY_LABEL, loadFailedMessage } from '../lib/state-copy.js'
import { LEAVE_KEY_HINT } from '../lib/unified-keys.js'
import InfoRows from './InfoRows.js'
import './TeamDetailSheet.css'
import TeamManagementDialog from './TeamManagementDialog.js'

type TeamConfirmation =
  | { type: 'remove'; userId: string; displayName: string }
  | { type: 'unshare'; skillId: string; displayName: string }
  | { type: 'exit' }
  | null

type TeamDetailTab = 'members' | 'skills' | 'keys' | 'activity'

type TeamKeysState =
  | { status: 'idle' | 'loading' }
  | { status: 'ready'; keys: ApiTeamKey[] }
  | { status: 'error'; error: string }

function displayText(value: string | null | undefined, fallback: string): string {
  const text = value?.trim()
  return text ? text : fallback
}

function accountIdentityText(email: string | null | undefined, fallback: string): string {
  const text = email?.trim()
  return text ? text : fallback
}

function initialOf(value: string | null | undefined): string {
  return Array.from(displayText(value, 'T'))[0]?.toLocaleUpperCase() ?? 'T'
}

function Avatar({ user, fallbackName, className = '' }: { user?: ApiUser; fallbackName: string; className?: string }) {
  useI18n()
  const url = useMediaUrl(user?.avatarUrl)
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [url])
  const name = displayText(user?.displayName, fallbackName)
  return (
    <span className={`team-person-avatar ${className}`} aria-label={t("{name} avatar", { name: name })}>
      {url && !failed
        ? <img src={url} alt="" onError={() => setFailed(true)} />
        : <span aria-hidden="true">{initialOf(name)}</span>}
    </span>
  )
}

function TeamAvatar({ name, avatarUrl, color }: { name: string; avatarUrl?: string | null; color?: string }) {
  useI18n()
  const url = useMediaUrl(avatarUrl)
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [url])
  return (
    <span className="team-detail-avatar" style={{ background: color || 'var(--color-iris)' }} aria-label={t("{value} avatar", { value: displayText(name, t("Team")) })}>
      {url && !failed
        ? <img src={url} alt="" onError={() => setFailed(true)} />
        : <span aria-hidden="true">{initialOf(name)}</span>}
    </span>
  )
}

export default function TeamDetailSheet({ teamId, mode = 'overlay', onClose }: { teamId: string; mode?: 'overlay' | 'workspace'; onClose?: () => void }) {
  useI18n()
  const {
    teams, setTeams, setNotifications, skills: localLibrarySkills,
    activeTeamId, closeSheet, setView, setActiveTeam, currentUser, skillTitlePreference, setKeysPageIntent,
  } = useStore(useShallow(state => ({ teams: state.teams, setTeams: state.setTeams, setNotifications: state.setNotifications, skills: state.skills, activeTeamId: state.activeTeamId, closeSheet: state.closeSheet, setView: state.setView, setActiveTeam: state.setActiveTeam, currentUser: state.currentUser, skillTitlePreference: state.skillTitlePreference, setKeysPageIntent: state.setKeysPageIntent })))
  const summary = teams.find((team) => team.id === teamId)
  const isActive = activeTeamId === teamId
  const [detail, setDetail] = useState<ApiTeamDetail | null>(null)
  const [requests, setRequests] = useState<ApiJoinRequest[]>([])
  const [skills, setSkills] = useState<ApiSkill[]>([])
  const [skillsError, setSkillsError] = useState<string | null>(null)
  const [requestsError, setRequestsError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<TeamConfirmation>(null)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [tab, setTab] = useState<TeamDetailTab>('skills')
  const [moreOpen, setMoreOpen] = useState(false)
  const keyCapability = useStore(s => !s.serverInfo || Boolean(s.serverInfo.capabilities?.includes('keys.unified.v1')))
  const [leaveKeys, setLeaveKeys] = useState<Array<Pick<UnifiedKey, 'keyId' | 'envName' | 'note'>> | null>(null)
  const [leaveError, setLeaveError] = useState<string | null>(null)
  const [leaveRetry, setLeaveRetry] = useState(0)
  const [teamKeys, setTeamKeys] = useState<TeamKeysState>({ status: 'idle' })
  const keyRequest = useRef(0)
  const moreRef = useRef<HTMLDivElement>(null)
  const moreButtonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (confirmation?.type !== 'exit') return
    let active = true
    setLeaveKeys(null); setLeaveError(null)
    const space = readAuthSpace()
    if (!keyCapability || !space) { setLeaveKeys([]); return }
    void unifiedKeyLeaveImpact(space, teamId).then(result => { if (active) setLeaveKeys(result.keys) }).catch((e: unknown) => { if (active) setLeaveError(teamErrorMessage(e)) })
    return () => { active = false }
  }, [confirmation, keyCapability, teamId, leaveRetry])

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const team = await apiGetTeam(teamId)
      const loadedAsOwner = team.ownerId === currentUser?.id
      const [skillsResult, requestsResult] = await Promise.allSettled([
        apiGetTeamSkills(teamId),
        loadedAsOwner ? apiGetJoinRequests(teamId) : Promise.resolve([]),
      ])
      const loadedSkills = settledCollection(skillsResult)
      const loadedRequests = settledCollection(requestsResult)
      setDetail(team)
      setSkills(loadedSkills.items)
      setRequests(loadedRequests.items)
      setSkillsError(loadedSkills.error ? teamErrorMessage(loadedSkills.error) : null)
      setRequestsError(loadedRequests.error ? teamErrorMessage(loadedRequests.error) : null)
    } catch (reason: unknown) {
      setError(teamErrorMessage(reason))
    } finally {
      setLoading(false)
    }
  }, [currentUser?.id, teamId])

  useEffect(() => {
    keyRequest.current += 1
    setDetail(null)
    setSkills([])
    setRequests([])
    setSkillsError(null)
    setRequestsError(null)
    setTab('skills')
    setTeamKeys({ status: 'idle' })
    setMoreOpen(false)
    void load()
    return () => { keyRequest.current += 1 }
  }, [load])

  const loadTeamKeys = useCallback(async (): Promise<void> => {
    const space = readAuthSpace()
    const accountUserId = currentUser?.id
    if (!space || !accountUserId) {
      setTeamKeys({ status: 'error', error: 'Sign in to view team keys' })
      return
    }
    setTeamKeys({ status: 'loading' })
    const request = ++keyRequest.current
    try {
      const list = await apiGetTeamKeys(teamId, space)
      if (keyRequest.current !== request || useStore.getState().currentUser?.id !== accountUserId || !sameSpace(readAuthSpace(), space)) return
      setTeamKeys({ status: 'ready', keys: list.keys })
      // Publish the same server snapshot to the list and every count in the detail.
      useStore.setState(state => ({ teams: state.teams.map(team => team.id === teamId ? { ...team, credentialCount: list.total } : team) }))
      setDetail(previous => previous ? { ...previous, credentialCount: list.total } : previous)
    } catch (reason: unknown) {
      if (keyRequest.current === request) setTeamKeys({ status: 'error', error: teamErrorMessage(reason) })
    }
  }, [currentUser?.id, teamId])

  useEffect(() => {
    if (tab === 'keys' && teamKeys.status === 'idle') void loadTeamKeys()
  }, [loadTeamKeys, tab, teamKeys.status])

  const moreMenuRef = useRef<HTMLDivElement>(null)
  const [moreCoords, setMoreCoords] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    if (!moreOpen) { setMoreCoords(null); return }
    const position = (): void => {
      const trigger = moreButtonRef.current
      const panel = moreMenuRef.current
      if (!trigger || !panel) return
      setMoreCoords(computePopoverPosition(trigger.getBoundingClientRect(), panel.getBoundingClientRect(), {
        preferredSide: 'bottom',
        align: 'end',
        gap: 6,
        margin: 10,
      }))
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [moreOpen])
  useEffect(() => {
    if (!moreOpen) return
    const closeOutside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!moreRef.current?.contains(target) && !moreMenuRef.current?.contains(target)) setMoreOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setMoreOpen(false)
      moreButtonRef.current?.focus()
    }
    document.addEventListener('pointerdown', closeOutside)
    window.addEventListener('keydown', closeOnEscape)
    moreMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [moreOpen])

  const refreshGlobalData = useCallback(async (): Promise<void> => {
    const [teamsResult, notificationsResult] = await Promise.allSettled([
      apiGetTeams(), apiGetNotifications(),
    ])
    if (teamsResult.status === 'fulfilled') setTeams(teamsResult.value)
    if (notificationsResult.status === 'fulfilled') setNotifications(notificationsResult.value)
  }, [setNotifications, setTeams])

  const refreshAll = async (): Promise<void> => {
    await Promise.all([load(), refreshGlobalData()])
  }

  const resolveRequest = async (requestId: string, approve: boolean): Promise<void> => {
    setBusy(true); setError(null)
    try {
      await (approve ? apiApproveJoinRequest(teamId, requestId) : apiRejectJoinRequest(teamId, requestId))
      await refreshAll()
      toast(approve ? t("Join request approved") : t("Join request declined"))
    } catch (reason: unknown) {
      setError(teamErrorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  const removeMember = async (userId: string): Promise<void> => {
    setBusy(true); setError(null)
    try {
      await apiKickMember(teamId, userId)
      await refreshAll()
      setConfirmation(null)
      toast(t("Member removed"))
    } catch (reason: unknown) {
      setError(teamErrorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  const removeSharedSkill = async (skillId: string): Promise<void> => {
    setBusy(true); setError(null)
    try {
      await apiUnshareSkill(skillId, teamId)
      await refreshAll()
      setConfirmation(null)
      toast(t("Skill removed from team"))
    } catch (reason: unknown) {
      setError(teamErrorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  const exitTeam = async (): Promise<void> => {
    if (keyCapability && (leaveKeys === null || leaveError)) return
    const space = readAuthSpace()
    setBusy(true); setError(null)
    try {
      await (isOwner ? apiDissolveTeam(teamId) : apiLeaveTeam(teamId))
      if (!sameSpace(space, readAuthSpace()) || useStore.getState().currentUser?.id !== currentUser?.id) return
      if (keyCapability && space && currentUser) {
        try { await syncUnifiedKeys(space, currentUser.id) }
        catch { if (useStore.getState().currentUser?.id === currentUser.id) toast(t("Team updated; key sync pending reconnection."), 'error') }
      }
      if (!sameSpace(space, readAuthSpace()) || useStore.getState().currentUser?.id !== currentUser?.id) return
      if (isActive) setActiveTeam(null)
      await refreshGlobalData()
      closeSheet()
      toast(isOwner ? t("Team dissolved") : t("Left team"))
    } catch (reason: unknown) {
      setError(teamErrorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  const openSharedSkills = (): void => {
    setActiveTeam(teamId)
    setView('team-skills')
    closeSheet()
  }

  const manageKeys = (): void => {
    setActiveTeam(teamId)
    setKeysPageIntent({ tab: 'team', teamId })
    setView('keys')
    closeSheet()
  }

  const copyTeamId = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(teamId)
      toast(t("Team ID copied"))
    } catch (reason: unknown) {
      toast(t("Copy failed: {value}", { value: teamErrorMessage(reason) }), 'error')
    }
  }

  const teamName = displayText(detail?.name ?? summary?.name, t("Untitled Team"))
  const teamDescription = displayText(detail?.description ?? summary?.description, t("Shared skills and keys workspace"))
  const teamColor = detail?.color ?? summary?.color ?? 'var(--color-iris)'
  const teamAvatarUrl = detail?.avatarUrl ?? summary?.avatarUrl
  const isOwner = detail ? detail.ownerId === currentUser?.id : summary?.role === 'owner'
  const keyCount = teamKeys.status === 'ready' ? teamKeys.keys.length : detail?.credentialCount ?? summary?.credentialCount
  const moreLabel = isOwner ? t("Team Management") : t("More: Leave team")

  const sheetInner = (
    <>
      <div className="team-detail-header">
        <div className="team-detail-identity">
          {isOwner ? (
            <button type="button" className="team-avatar-manage" disabled={busy || !detail} aria-label={t('Team avatar')} title={t('Team Management')} onClick={() => setEditing(true)}><TeamAvatar name={teamName} avatarUrl={teamAvatarUrl} color={teamColor} /></button>
          ) : (
            <TeamAvatar name={teamName} avatarUrl={teamAvatarUrl} color={teamColor} />
          )}

          <div className="team-detail-title">
            <div className="team-detail-name-row">
              <h2>{teamName}</h2>
              <span className={`team-role-chip${isOwner ? ' owner' : ''}`}>{isOwner ? t("Owner") : t("Member")}</span>
            </div>
            <p>{teamDescription}</p>
          </div>

          <div className="team-detail-actions">
            {isOwner && (
              <button className="btn btn-obsidian btn-sm" type="button" disabled={!detail} onClick={() => setInviteOpen(true)}>
                <Icon name="user-plus" size={13} />{t("Invite")}
              </button>
            )}
            <button className="btn btn-white btn-sm" type="button" onClick={openSharedSkills}>
              {t("Catalog")}<Icon name="arrow-up-right" size={12} />
            </button>
            <button type="button" className="ico-btn" aria-label={t("Copy team ID {teamId}", { teamId: teamId })} title={t("Copy ID ({value}…)", { value: teamId.slice(0, 8) })} onClick={() => void copyTeamId()}>
              <Icon name="copy" size={13} />
            </button>
            <div className="team-more" ref={moreRef}>
              <button
                ref={moreButtonRef}
                type="button"
                className="ico-btn"
                aria-label={moreLabel}
                title={moreLabel}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                disabled={!detail}
                onClick={() => setMoreOpen((open) => !open)}
              >
                <Icon name="more" size={14} />
              </button>
              <MotionPresence>{moreOpen && createPortal(
                <MotionSurface><div
                  ref={moreMenuRef}
                  className="team-more-menu"
                  role="menu"
                  aria-label={t("Team actions")}
                  data-nested-popover
                  style={moreCoords ? { left: moreCoords.left, top: moreCoords.top } : { left: -9999, top: -9999, visibility: 'hidden' }}
                >
                  {isOwner ? (
                    <>
                      <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); setEditing(true) }}>
                        <Icon name="settings" size={13} />{t("Team Management")}
                      </button>
                      <button type="button" role="menuitem" className="danger" onClick={() => { setMoreOpen(false); setConfirmation({ type: 'exit' }) }}>
                        <Icon name="trash" size={13} />{t("Dissolve Team")}
                      </button>
                    </>
                  ) : (
                    <button type="button" role="menuitem" className="danger" onClick={() => { setMoreOpen(false); setConfirmation({ type: 'exit' }) }}>
                      <Icon name="log-out" size={13} />{t("Leave Team")}
                    </button>
                  )}
                </div></MotionSurface>,
                document.body,
              )}</MotionPresence>
            </div>
            {(mode === 'overlay' || onClose) && (
              <button className="ico-btn" onClick={onClose ?? closeSheet} aria-label={t("Close team details")}>
                <Icon name="x" size={15} />
              </button>
            )}
          </div>
        </div>

        <div className="team-tabs-bar">
          <SegmentedControl
            size="sm"
            aria-label={t("Team sections")}
            value={tab}
            onChange={setTab}
            options={[
              { value: 'skills', label: t("Skills"), icon: 'shared-skills', count: skillsError ? undefined : skills.length },
              { value: 'members', label: t("Members"), icon: 'users-round', count: detail?.members.length },
              { value: 'keys', label: t("Keys"), icon: 'key-round', count: keyCount },
              { value: 'activity', label: t("Activity"), icon: 'activity' },
            ]}
          />
        </div>
      </div>

      <MotionPanel index={['skills', 'members', 'keys', 'activity'].indexOf(tab)} className="team-detail-body" id={`team-detail-panel-${tab}`} role="tabpanel">
        {error && (
          <div className="banner banner-error">
            <Icon name="warn" size={14} />
            <div>{error}{!detail && <button className="link-button" onClick={() => void load()}>{RETRY_LABEL}</button>}</div>
          </div>
        )}

        {loading && !detail ? (
          <SkeletonBlock layout="rows" count={4} label={LOADING_COPY.teamDetail} />
        ) : detail && (
          <>
            <MotionPresence>{isOwner && editing && <TeamManagementDialog team={detail} onClose={() => setEditing(false)} onSaved={refreshAll} />}</MotionPresence>

            {tab === 'skills' && (
              <section>
                <div className="team-section-bar">
                  <span>{skillsError ? t("Shared skills unavailable") : t("{length} shared skills", { length: skills.length })}</span>
                  <button type="button" className="btn btn-white btn-sm" onClick={openSharedSkills}>
                    <Icon name="arrow-up-right" size={12} />{t("Open Team Shared")}
                  </button>
                </div>
                {skillsError ? (
                  <LoadError message={loadFailedMessage(t("team skills"), skillsError)} retrying={loading} onRetry={() => void load()} />
                ) : skills.length === 0 ? (
                  <div className="team-detail-empty">
                    <Icon name="skills" size={18} />
                    <div>
                      <b>{EMPTY_COPY.teamDetailSkillsNone.title}</b>
                      <span>{EMPTY_COPY.teamDetailSkillsNone.hint}</span>
                    </div>
                  </div>
                ) : (
                  <MotionList className="team-skills-table" resetKey={teamId} role="list" aria-label={t("Team shared skills")}>
                    {skills.map((skill) => {
                      const title = skillListText(skill, skillTitlePreference)
                      const sharer = skill.sharedBy ?? skill.author
                      const installedLocal = localLibrarySkills.some((item) => item.localPath && (item.serverId === skill.id || item.name === skill.name))
                      return (
                        <article key={skill.id} className="team-skill-row" role="listitem">
                          <div className="team-skill-info">
                            <SkillAvatarIcon className="team-skill-icon" avatarUrl={skill.avatarUrl} size={34} />
                            <div className="team-skill-text">
                              <div className="team-skill-line1">
                                <strong className={skillTitlePreference === 'skill-name' ? 'skill-primary-name' : undefined}>{title.primary}</strong>
                                {skill.currentVersion && <span className="team-skill-ver">{skill.currentVersion}</span>}
                              </div>
                              <div className="team-skill-line2">
                                {sharer ? t("by {value}", { value: displayText(sharer.displayName, t("Member")) }) : t("Team shared")}
                                {skill.description ? ` · ${skill.description}` : ''}
                              </div>
                            </div>
                          </div>
                          <div className="team-skill-agents" title={t("{value} installs", { value: skill.installCount ?? 0 })}>
                            <Icon name="import" size={12} />
                            <span>{skill.installCount ?? 0}</span>
                          </div>
                          <div className="team-skill-cta">
                            <button
                              type="button"
                              className={`btn btn-sm ${installedLocal ? 'btn-soft' : 'btn-white'}`}
                              onClick={openSharedSkills}
                            >
                              {installedLocal ? t("Installed") : t("Get")}
                            </button>
                          </div>
                          <div className="team-skill-menu-slot">
                            {isOwner && (
                              <button
                                type="button"
                                className="ico-btn"
                                disabled={busy}
                                title={t("Remove from team")}
                                aria-label={t("Remove {primary} from team", { primary: title.primary })}
                                onClick={() => setConfirmation({ type: 'unshare', skillId: skill.id, displayName: title.primary })}
                              >
                                <Icon name="trash" size={13} />
                              </button>
                            )}
                          </div>
                        </article>
                      )
                    })}
                  </MotionList>
                )}
              </section>
            )}

            {tab === 'members' && (
              <>
                {isOwner && requestsError && <LoadError message={loadFailedMessage(t("join requests"), requestsError)} retrying={loading} onRetry={() => void load()} />}
                {isOwner && !requestsError && requests.length > 0 && (
                  <div className="team-request-list">
                    {requests.map((request) => {
                      const applicantName = displayText(request.applicant?.displayName, 'Applicant')
                      return (
                        <article key={request.id} className="team-request-row">
                          <Avatar user={request.applicant} fallbackName={applicantName} className="request" />
                          <div>
                            <b>{applicantName} {t("requested to join")}</b>
                            <span>{accountIdentityText(request.applicant?.email, request.applicantId)} · {notificationTimeLabel(Date.parse(request.createdAt))}</span>
                          </div>
                          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void resolveRequest(request.id, false)}>{t("Decline")}</button>
                          <button className="btn btn-obsidian btn-sm" disabled={busy} onClick={() => void resolveRequest(request.id, true)}>{t("Approve")}</button>
                        </article>
                      )
                    })}
                  </div>
                )}
                <div className="team-member-list">
                  {detail.members.map((member) => {
                    const memberName = displayText(member.user?.displayName, t("Member"))
                    const self = member.userId === currentUser?.id
                    return (
                      <div key={member.userId} className="team-member-row">
                        <Avatar user={member.user} fallbackName={memberName} />
                        <div className="team-member-copy">
                          <b>{self ? t("{memberName} (You)", { memberName: memberName }) : memberName}</b>
                          <span>{accountIdentityText(member.user?.email, member.userId)}</span>
                        </div>
                        <span className={`team-role-chip${member.role === 'owner' ? ' owner' : ''}`}>
                          {member.role === 'owner' ? t("Owner") : t("Member")}
                        </span>
                        {isOwner && member.role !== 'owner' && !self && (
                          <button
                            className="team-member-remove"
                            disabled={busy}
                            aria-label={t("Remove {memberName}", { memberName: memberName })}
                            onClick={() => setConfirmation({ type: 'remove', userId: member.userId, displayName: memberName })}
                          >
                            {t("Remove")}
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              </>
            )}

            {tab === 'keys' && (
              <section>
                <div className="team-section-bar">
                  <span>{teamKeys.status === 'ready' ? t("{length} shared keys", { length: teamKeys.keys.length }) : keyCount !== undefined ? t("{keyCount} shared keys", { keyCount: keyCount }) : t("Team keys")}</span>
                  <button className="btn btn-white btn-sm" onClick={manageKeys}>
                    <Icon name="key-round" size={12} />{t("Manage in Keys")}
                  </button>
                </div>
                {teamKeys.status === 'error' ? (
                  <LoadError message={loadFailedMessage(t("team keys"), teamKeys.error)} retrying={false} onRetry={() => void loadTeamKeys()} />
                ) : teamKeys.status !== 'ready' ? (
                  <SkeletonBlock layout="rows" count={2} compact label={t("Loading team keys…")} />
                ) : teamKeys.keys.length === 0 ? (
                  <div className="team-detail-empty">
                    <Icon name="key-round" size={18} />
                    <div>
                      <b>{t("No shared team keys")}</b>
                      <span>{t("Share keys from the Keys vault to make them available to teammates.")}</span>
                    </div>
                  </div>
                ) : (
                  <ul className="team-key-list">
                    {teamKeys.keys.map((key) => (
                      <li key={`${key.kind}:${key.id}`} className="team-key-row">
                        <code className="team-key-name">{key.envName}</code>
                        <span className="team-key-holder">
                          {key.owner ? <>{t("by")} <UserChip name={displayText(key.owner.displayName, 'Member')} me={key.owner.id === currentUser?.id} /></> : null}
                        </span>
                        <span className="team-key-usage">
                          {key.note || (key.kind === 'legacy' ? t("Legacy key") : t("Shared"))}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {tab === 'activity' && <TeamActivityFeed teamId={teamId} />}
          </>
        )}
      </MotionPanel>
    </>
  )

  return (
    <>
      <MotionPresence duration={220}>{mode === 'workspace' ? (
        <section className="team-workspace-card" aria-label={t("{teamName} workspace", { teamName: teamName })}>{sheetInner}</section>
      ) : (
        <FocusTrapDialog className="team-detail-overlay" label={t("{teamName} details", { teamName: teamName })} onEscape={closeSheet} escapeDisabled={moreOpen}>{sheetInner}</FocusTrapDialog>
      )}</MotionPresence>

      <MotionPresence>{inviteOpen && <TeamInviteCreatorDialog teamId={teamId} teamName={teamName} onClose={() => setInviteOpen(false)} />}</MotionPresence>

      <MotionPresence>{confirmation?.type === 'remove' && (
        <ConfirmModal
          eyebrow={t("Team Member")}
          title={t("Remove \"{displayName}\"?", { displayName: confirmation.displayName })}
          description={t("This member will lose access to shared team skills. They can request to rejoin later.")}
          confirmLabel={t("Remove")}
          destructive
          busy={busy}
          onCancel={() => setConfirmation(null)}
          onConfirm={() => void removeMember(confirmation.userId)}
        />
      )}</MotionPresence>
      <MotionPresence>{confirmation?.type === 'unshare' && (
        <ConfirmModal
          eyebrow={t("Team Skill")}
          title={t("Remove \"{displayName}\" from team?", { displayName: confirmation.displayName })}
          description={t("Teammates will no longer be able to install or update this skill from the team.")}
          confirmLabel={t("Remove")}
          destructive
          busy={busy}
          onCancel={() => setConfirmation(null)}
          onConfirm={() => void removeSharedSkill(confirmation.skillId)}
        />
      )}</MotionPresence>
      <MotionPresence>{confirmation?.type === 'exit' && (
        <ConfirmModal
          eyebrow={t("Team")}
          title={isOwner ? t("Dissolve this team?") : t("Leave this team?")}
          description={isOwner ? t("All shared skills will be unshared and members will lose access. This cannot be undone.") : t("You will lose access to skills and keys shared by this team.")}
          confirmLabel={isOwner ? t("Dissolve Team") : t("Leave Team")}
          destructive
          busy={busy}
          confirmDisabled={keyCapability && (leaveKeys === null || Boolean(leaveError))}
          onCancel={() => setConfirmation(null)}
          onConfirm={() => void exitTeam()}
        >
          <div className="banner banner-warn">{t(LEAVE_KEY_HINT)}</div>
          {leaveKeys === null && keyCapability && !leaveError && <div role="status">{t("Checking key impact…")}</div>}
          {leaveError && (
            <div className="banner banner-error" role="alert">
              {t("Could not check key impact:")} {leaveError}.
              <button type="button" className="btn btn-soft btn-sm" onClick={() => setLeaveRetry(v => v + 1)}>{RETRY_LABEL}</button>
            </div>
          )}
          {leaveKeys && (
            <InfoRows rows={[{ label: t("Key shares stopped"), value: leaveKeys.length ? leaveKeys.map(k => `${k.envName}${k.note ? ` · ${k.note}` : ''}`).join('; ') : t("None of your shared keys are affected") }]} />
          )}
        </ConfirmModal>
      )}</MotionPresence>
    </>
  )
}
