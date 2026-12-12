import MotionList from '../components/MotionList.js'
import MotionPresence, { MotionSurface } from '../components/MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useShallow } from 'zustand/react/shallow'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { emptyStateActions } from '../lib/onboarding.js'
import { useMediaUrl } from '../lib/media.js'
import { useStore } from '../store/index.js'
import { Icon } from '../components/Icon.js'
import { BlankDragSpacer, blankDragRegion } from '../components/WindowDragRegion.js'
import { apiCreateTeam, apiGetJoinRequests, apiGetNotifications, apiGetTeam, apiGetTeams, apiRequestJoinTeam } from '../lib/api.js'
import { toast } from '../components/Toast.js'
import type { Team } from '../store/index.js'
import FocusTrapDialog from '../components/FocusTrapDialog.js'
import TeamDetailSheet from '../components/TeamDetailSheet.js'
import { EmptyState, LoadError, SkeletonBlock } from '../components/StateViews.js'
import { EMPTY_COPY, LOADING_COPY, loadFailedMessage } from '../lib/state-copy.js'
import './TeamsPage.css'
import { partitionTeams, teamErrorMessage } from '../lib/ui-helpers.js'

type TeamDialog = 'create' | 'join' | null
const COLORS = ['#5558C6', '#237863', '#9F6226', '#B5384F', '#1B1D27']

function TeamAvatar({ team }: { team: Team }) {
  useI18n()
  const imageUrl = useMediaUrl(team.avatarUrl)
  const [avatarFailed, setAvatarFailed] = useState(false)
  useEffect(() => setAvatarFailed(false), [imageUrl])
  return <span className="team-avatar" style={{ background: team.color }}>
    <span>{team.name.trim().slice(0, 1).toUpperCase() || 'T'}</span>
    {imageUrl && !avatarFailed && <img src={imageUrl} alt="" onError={() => setAvatarFailed(true)} />}
  </span>
}

type TeamOwner = { id: string; displayName: string; avatarUrl?: string | null }

export function teamMetaText(team: Pick<Team, 'memberCount' | 'sharedCount' | 'credentialCount'>): string {
  const parts = [t("{memberCount} members", { memberCount: team.memberCount }), t("{sharedCount} skills", { sharedCount: team.sharedCount })]
  if (team.credentialCount) parts.push(t("{credentialCount} keys", { credentialCount: team.credentialCount }))
  return parts.join(' · ')
}

function TeamListRow({ team, pending, active, onSelect }: {
  team: Team
  pending: number
  active: boolean
  onSelect: (teamId: string) => void
}) {
  useI18n()
  return (
    <button
      type="button"
      className={`team-list-row${active ? ' active' : ''}`}
      aria-current={active ? 'true' : undefined}
      onClick={() => onSelect(team.id)}
    >
      <TeamAvatar team={team} />
      <span className="team-list-copy">
        <span className="team-list-top">
          <span className="team-list-name">{team.name}</span>
        </span>
        <span className="team-list-meta">{teamMetaText(team)}</span>
      </span>
      {team.role === 'owner' && pending > 0 && (
        <span className="team-list-pending" aria-label={t("{pending} pending requests", { pending: pending })}>
          {pending > 99 ? '99+' : pending}
        </span>
      )}
    </button>
  )
}

function TeamsPage() {
  useI18n()
  const { teams, setTeams, setNotifications, currentUser, activeTeamId } = useStore(useShallow(state => ({ teams: state.teams, setTeams: state.setTeams, setNotifications: state.setNotifications, currentUser: state.currentUser, activeTeamId: state.activeTeamId })))
  const [selectedTeamId, setSelectedTeamId] = useState<string | null | undefined>(() => activeTeamId ?? teams[0]?.id)
  const [dialog, setDialog] = useState<TeamDialog>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [color, setColor] = useState(COLORS[0])
  const [teamId, setTeamId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ownersRef = useRef<Record<string, TeamOwner>>({})
  const [pendingRequests, setPendingRequests] = useState<Record<string, number>>({})
  const [loadingTeams, setLoadingTeams] = useState(true)
  const [teamLoadError, setTeamLoadError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const teamLoadInFlight = useRef<Promise<boolean> | null>(null)
  const { owned: myTeams, joined: joinedTeams } = partitionTeams(teams)
  const openTeamId = selectedTeamId === null ? null : selectedTeamId && teams.some((team) => team.id === selectedTeamId)
    ? selectedTeamId
    : (activeTeamId && teams.some((team) => team.id === activeTeamId) ? activeTeamId : teams[0]?.id ?? null)

  useEffect(() => {
    if (openTeamId && openTeamId !== selectedTeamId) setSelectedTeamId(openTeamId)
  }, [openTeamId, selectedTeamId])

  const loadTeams = useCallback((): Promise<boolean> => {
    if (teamLoadInFlight.current) return teamLoadInFlight.current
    if (mountedRef.current) {
      setLoadingTeams(true)
      setTeamLoadError(null)
    }
    const request = apiGetTeams()
      .then((freshTeams) => {
        if (mountedRef.current) {
          setTeams(freshTeams)
          setTeamLoadError(null)
        }
        return true
      })
      .catch((reason: unknown) => {
        if (mountedRef.current) setTeamLoadError(teamErrorMessage(reason))
        return false
      })
    teamLoadInFlight.current = request
    void request.finally(() => {
      if (teamLoadInFlight.current === request) teamLoadInFlight.current = null
      if (mountedRef.current) setLoadingTeams(false)
    })
    return request
  }, [setTeams])

  useEffect(() => {
    mountedRef.current = true
    void loadTeams()
    return () => { mountedRef.current = false }
  }, [loadTeams])

  useEffect(() => {
    if (!currentUser) return
    let active = true
    const expectedUserId = currentUser.id
    const owned = teams.filter((team) => team.role === 'owner')
    const joined = teams.filter((team) => team.role === 'member' && !ownersRef.current[team.id])
    void Promise.allSettled(owned.map((team) => apiGetJoinRequests(team.id))).then((results) => {
      if (!active || useStore.getState().currentUser?.id !== expectedUserId) return
      const counts: Record<string, number> = {}
      results.forEach((result, index) => {
        const team = owned[index]
        if (team && result.status === 'fulfilled') counts[team.id] = result.value.filter((request) => request.status === 'pending' || !request.status).length
      })
      setPendingRequests(counts)
    })
    void Promise.allSettled(joined.map((team) => apiGetTeam(team.id))).then((results) => {
      if (!active || useStore.getState().currentUser?.id !== expectedUserId) return
      const found: Record<string, TeamOwner> = { ...ownersRef.current }
      results.forEach((result, index) => {
        const team = joined[index]
        if (team && result.status === 'fulfilled' && result.value.owner) found[team.id] = { id: result.value.owner.id, displayName: result.value.owner.displayName, avatarUrl: result.value.owner.avatarUrl }
      })
      ownersRef.current = found
    })
    return () => { active = false }
  }, [currentUser?.id, teams])

  useEffect(() => {
    if (!dialog || busy) return
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setDialog(null)
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [busy, dialog])

  const refresh = async (): Promise<void> => {
    const [, notificationsResult] = await Promise.allSettled([loadTeams(), apiGetNotifications()])
    if (notificationsResult.status === 'fulfilled') {
      setNotifications(notificationsResult.value)
    } else {
      toast(t("Failed to refresh notifications: {value}", { value: teamErrorMessage(notificationsResult.reason) }), 'error')
    }
  }

  const openDialog = (kind: Exclude<TeamDialog, null>): void => {
    setDialog(kind); setName(''); setDescription(''); setTeamId(''); setColor(COLORS[0]); setError(null)
  }

  const create = async (): Promise<void> => {
    if (!name.trim()) return
    setBusy(true); setError(null)
    try {
      const created = await apiCreateTeam({ name: name.trim(), description: description.trim() || undefined, color })
      await refresh()
      setSelectedTeamId(created.id)
      setDialog(null)
      toast(t("Created team \"{name}\"", { name: created.name }))
    } catch (reason: unknown) { setError(teamErrorMessage(reason)) } finally { setBusy(false) }
  }

  const join = async (): Promise<void> => {
    if (!teamId.trim()) return
    setBusy(true); setError(null)
    try {
      await apiRequestJoinTeam(teamId.trim())
      setDialog(null)
      toast(t("Join request sent for owner approval"))
    } catch (reason: unknown) { setError(teamErrorMessage(reason)) } finally { setBusy(false) }
  }

  return (
    <div className="teams-shell">
      <aside className="teams-switcher-rail" aria-label={t("Team switcher")}>
        <div className="teams-rail-head" {...blankDragRegion()}>
          <h1>{t("Teams")}</h1>
          <BlankDragSpacer />
          <div className="teams-rail-actions">
            <button type="button" className="ico-btn" aria-label={t("Join Team")} title={t("Join Team")} onClick={() => openDialog('join')}>
              <Icon name="user-plus" size={14} />
            </button>
            <button type="button" className="btn btn-obsidian btn-sm" onClick={() => openDialog('create')}>
              <Icon name="plus" size={12} />{t("New")}
            </button>
          </div>
        </div>

        <div className="teams-rail-scroll">
          {teamLoadError && <LoadError message={loadFailedMessage('teams', teamLoadError)} retrying={loadingTeams} onRetry={() => void loadTeams()} />}

          {loadingTeams && teams.length === 0 ? (
            <SkeletonBlock layout="rows" count={3} label={LOADING_COPY.teams} />
          ) : (
            <>
              <section className="team-list-group" aria-labelledby="team-group-owned">
                <h2 id="team-group-owned" className="team-list-heading">{t("Owned ·")} {myTeams.length}</h2>
                {myTeams.length === 0 ? (
                  <TeamEmpty onCreate={() => openDialog('create')} />
                ) : (
                  <MotionList className="team-list">
                    {myTeams.map((team) => (
                      <TeamListRow
                        key={team.id}
                        team={team}
                        pending={pendingRequests[team.id] ?? 0}
                        active={openTeamId === team.id}
                        onSelect={setSelectedTeamId}
                      />
                    ))}
                  </MotionList>
                )}
              </section>

              <section className="team-list-group" aria-labelledby="team-group-joined">
                <h2 id="team-group-joined" className="team-list-heading">{t("Joined ·")} {joinedTeams.length}</h2>
                {joinedTeams.length === 0 ? (
                  <div className="team-list-empty">
                    <b>{t("No joined teams")}</b>
                    <span>{t("Join with a Team ID shared by an owner.")}</span>
                    <button type="button" className="btn btn-white btn-sm" onClick={() => openDialog('join')}>
                      <Icon name="user-plus" size={12} />{t("Join Team")}
                    </button>
                  </div>
                ) : (
                  <MotionList className="team-list">
                    {joinedTeams.map((team) => (
                      <TeamListRow
                        key={team.id}
                        team={team}
                        pending={0}
                        active={openTeamId === team.id}
                        onSelect={setSelectedTeamId}
                      />
                    ))}
                  </MotionList>
                )}
              </section>
            </>
          )}
        </div>
      </aside>

      <div className="teams-workspace-main">
        <MotionPresence duration={220}>{openTeamId && <MotionSurface><div className="team-panel-presence"><div className="team-panel-content" key={openTeamId}>
          <TeamDetailSheet mode="workspace" teamId={openTeamId} onClose={() => setSelectedTeamId(null)} />
        </div></div></MotionSurface>}</MotionPresence>
        {!openTeamId && (
          <div className="teams-workspace-empty">
            <EmptyState
              icon="team"
              copy={{
                title: t("Select a team"),
                hint: t("Choose a team on the left or create a new one to share skills and keys."),
              }}
            />
          </div>
        )}
      </div>

      <MotionPresence>{dialog && (
        <FocusTrapDialog
          className="modal-layer"
          label={dialog === 'create' ? t("Create Team") : t("Join Team")}
          onEscape={() => setDialog(null)}
          escapeDisabled={busy}
        >
          <div className="modal-card compact">
            <div className="modal-head">
              <div>
                <span className="eyebrow">{t("Teams")}</span>
                <h2>{dialog === 'create' ? t("Create Team") : t("Join Team")}</h2>
              </div>
              <button className="ico-btn" aria-label={t("Close team dialog")} onClick={() => !busy && setDialog(null)}>
                <Icon name="x" size={15} />
              </button>
            </div>
            {dialog === 'create' ? (
              <div className="form-stack">
                <label>{t("Team Name")}<input value={name} maxLength={40} onChange={(event) => setName(event.target.value)} autoFocus /></label>
                <label>{t("Description")}<textarea value={description} maxLength={200} rows={3} onChange={(event) => setDescription(event.target.value)} /></label>
                <div>
                  <span className="form-label">{t("Accent Color")}</span>
                  <div className="color-options">
                    {COLORS.map((value) => (
                      <button
                        key={value}
                        type="button"
                        className={color === value ? 'selected' : ''}
                        style={{ background: value }}
                        onClick={() => setColor(value)}
                        aria-label={t("Choose color {value}", { value: value })}
                      />
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="form-stack">
                <p className="modal-copy">{t("Enter a Team ID shared by the team owner. Your request will be sent for approval.")}</p>
                <label>{t("Team ID")}<input value={teamId} onChange={(event) => setTeamId(event.target.value)} autoFocus placeholder={t("xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx")} /></label>
              </div>
            )}
            {error && <div className="banner banner-error"><Icon name="warn" size={14} />{error}</div>}
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setDialog(null)} disabled={busy}>{t("Cancel")}</button>
              <button className="btn btn-obsidian" onClick={() => void (dialog === 'create' ? create() : join())} disabled={busy || (dialog === 'create' ? !name.trim() : !teamId.trim())}>
                {busy ? t("Working…") : dialog === 'create' ? t("Create") : t("Send Request")}
              </button>
            </div>
          </div>
        </FocusTrapDialog>
      )}</MotionPresence>
    </div>
  )
}

function TeamEmpty({ onCreate }: { onCreate: () => void }) {
  useI18n()
  const capabilities = useSpaceCapabilities()
  return (
    <div className="team-list-empty">
      <b>{EMPTY_COPY.teamsOwnedNone.title}</b>
      <span>{EMPTY_COPY.teamsOwnedNone.hint}</span>
      {emptyStateActions(capabilities, 'teams').includes('create-team') && (
        <button type="button" className="btn btn-obsidian btn-sm" onClick={onCreate}>
          <Icon name="plus" size={12} />{t("Create Team")}
        </button>
      )}
    </div>
  )
}

export default memo(TeamsPage)
