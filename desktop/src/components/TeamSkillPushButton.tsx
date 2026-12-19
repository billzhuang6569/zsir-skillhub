import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { useStore, type LocalSkill, type Team } from '../store/index.js'
import { ApiError, apiCreateSkillVersion, apiGetSkillVersionLimits, apiPushTeamVersion, apiTeamPushInfo, apiDownloadSkillPackage, sameSpace } from '../lib/api.js'
import { createSkillPackage, readSkillMd, inspectSkillMarkdown, getLocalSkills, getSkillVersionState, getSkillTree, recordSkillFormalVersion, getSkillPackageFileDiffs, type SkillPackageFileDiff, type SkillTreeEntry } from '../lib/tauri.js'
import { matchesPushContent, teamPushError, teamPushPlan, teamVersionLimitReached } from '../lib/team-push-plan.js'
import { skillVersionOrdinal } from '../lib/versioning.js'
import ConfirmModal from './ConfirmModal.js'
import FileDiffReview from './FileDiffReview.js'
import VersionChange from './VersionChange.js'
import InfoRows from './InfoRows.js'
import { Icon } from './Icon.js'
import './TeamSkillPushButton.css'
import { toast } from './Toast.js'
import type { SpaceHandle } from '../lib/tauri.js'

type PushDestination = { team: Team; info: Awaited<ReturnType<typeof apiTeamPushInfo>> }
type LocalPushPackage = Awaited<ReturnType<typeof createSkillPackage>>

async function inspectDestination(skill: LocalSkill, team: Team, local: LocalPushPackage, space: SpaceHandle): Promise<PushDestination & { identical: boolean }> {
  const info = await apiTeamPushInfo(skill.serverId!, team.id, space)
  if (matchesPushContent(info, local)) return { team, info, identical: true }
  if (info.contentIdentity) return { team, info, identical: false }
  const before = await apiDownloadSkillPackage(skill.serverId!, space, team.id)
  if (before.version !== info.version || (info.versionId && before.versionId !== info.versionId)) {
    throw new Error(t("The team version has changed. Please review it again."))
  }
  return { team, info, identical: (await getSkillPackageFileDiffs(skill.id, before.base64, before.sha256)).length === 0 }
}

export function useTeamPushDestinations(skill: LocalSkill, candidates: Team[]): Set<string> {
  const space = useStore(state => state.activeSpace)
  const userId = useStore(state => state.currentUser?.id)
  const signature = JSON.stringify([skill.id, skill.serverId, skill.workingCopyHash, skill.version,
    candidates.map(team => [team.id, team.membershipId, skill.sharedTo[team.id].version])])
  const [checked, setChecked] = useState<{ signature: string; space: SpaceHandle; userId: string; ids: Set<string> }>()
  useEffect(() => {
    if (!space || !userId || !skill.serverId || !skill.localPath || !candidates.length) return
    let active = true
    let request = 0
    const refresh = async (): Promise<void> => {
      const next = ++request
      const local = await createSkillPackage(skill.id)
      if (!active || next !== request) return
      const results = await Promise.allSettled(candidates.map(team => inspectDestination(skill, team, local, space)))
      if (!active || next !== request || !sameSpace(space, useStore.getState().activeSpace) || userId !== useStore.getState().currentUser?.id) return
      setChecked({ signature, space, userId, ids: new Set(results.flatMap(result =>
        result.status === 'fulfilled' && !result.value.identical ? [result.value.team.id] : [])) })
    }
    const retry = (): void => { void refresh().catch(() => {}) }
    retry()
    window.addEventListener('online', retry)
    window.addEventListener('focus', retry)
    window.addEventListener('skillhub:refresh-team-shares', retry)
    return () => {
      active = false
      window.removeEventListener('online', retry)
      window.removeEventListener('focus', retry)
      window.removeEventListener('skillhub:refresh-team-shares', retry)
    }
  }, [signature, space, userId, skill.localPath])
  return checked?.signature === signature && checked.userId === userId && sameSpace(checked.space, space) ? checked.ids : new Set()
}

export default function TeamSkillPushButton({ skill, team, additionalTeams = [], allTeams = false, compact = false, visible = true }:
  { skill: LocalSkill; team: Team; additionalTeams?: Team[]; allTeams?: boolean; compact?: boolean; visible?: boolean }) {
  useI18n()
  const [info, setInfo] = useState<Awaited<ReturnType<typeof apiTeamPushInfo>> | null>(null)
  const [pack, setPack] = useState<Awaited<ReturnType<typeof createSkillPackage>> | null>(null)
  const [open, setOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [version, setVersion] = useState<string | null>(null)
  const [full, setFull] = useState(false)
  const [note, setNote] = useState('')
  const [fileDiffs, setFileDiffs] = useState<SkillPackageFileDiff[] | null>(null)
  const [tree, setTree] = useState<SkillTreeEntry[]>([])
  const [destinations, setDestinations] = useState<PushDestination[]>([])
  const [completed, setCompleted] = useState<Set<string>>(new Set())
  const request = useRef<Parameters<typeof apiCreateSkillVersion>[1] | null>(null)
  const published = useRef<string | null>(null)
  const receiptId = useRef<string | undefined>(undefined)
  const session = useRef<string | null>(null)
  const sending = useRef(false)
  const sessionKey = (): string => JSON.stringify([useStore.getState().activeSpace, useStore.getState().currentUser?.id])
  const same = Boolean(info && pack && matchesPushContent(info, pack))

  useEffect(() => {
    if (open || compact) return
    const { activeSpace } = useStore.getState()
    if (!activeSpace || !skill.serverId || !skill.localPath) return
    let active = true
    void Promise.all([apiTeamPushInfo(skill.serverId, team.id, activeSpace), createSkillPackage(skill.id)]).then(async ([remote, local]) => {
      if (!remote.contentIdentity) {
        const before = await apiDownloadSkillPackage(skill.serverId!, activeSpace, team.id)
        if (before.version !== remote.version || (remote.versionId && before.versionId !== remote.versionId)) return
        if ((await getSkillPackageFileDiffs(skill.id, before.base64, before.sha256)).length === 0) remote.contentIdentity = local
      }
      if (active && sameSpace(activeSpace, useStore.getState().activeSpace)) { setInfo(remote); setPack(local) }
    }).catch(() => { if (active) setError(t("Could not check the team version. Make sure the server supports team pushes and try again.")) })
    return () => { active = false }
  }, [skill.id, skill.serverId, skill.workingCopyHash, skill.version, team.id, open, compact])
  const prepare = async (refresh = false): Promise<void> => {
    const space = useStore.getState().activeSpace
    if (!skill.serverId || !space || (busy && !refresh)) return
    request.current = null
    published.current = null
    session.current = sessionKey()
    setVersion(null); setFileDiffs(null); setTree([]); setDestinations([]); setCompleted(new Set())
    setOpen(true); setReviewOpen(false); setBusy(true); setError('')
    try {
      const skillId = skill.serverId
      const [history, state, local, skills] = await Promise.all([apiGetSkillVersionLimits(skillId, space),
        getSkillVersionState(skill.id, space), createSkillPackage(skill.id), getLocalSkills(space),
      ])
      if (session.current !== sessionKey()) return
      const inspected = await Promise.all([team, ...additionalTeams].map(destination => inspectDestination(skill, destination, local, space)))
      if (session.current !== sessionKey()) return
      const targets = inspected.filter(destination => !destination.identical)
      const chosen = targets[0] ?? inspected[0]
      const currentInfo = chosen.info
      const { versions, maxFormalVersions } = history
      currentInfo.versionLimit = maxFormalVersions
      setPack(local)
      setInfo(targets.length ? currentInfo : { ...currentInfo, contentIdentity: local })
      setDestinations(targets)
      if (!targets.length) { setVersion(currentInfo.version); return }
      const fresh = skills.find(item => item.id === skill.id)
      const latest = targets.reduce((a, b) => (skillVersionOrdinal(a.info.version) ?? -1) >= (skillVersionOrdinal(b.info.version) ?? -1) ? a : b).info
      const plan = teamPushPlan(versions, local, state, fresh?.version ?? skill.version, latest.versionId, Boolean(fresh && !fresh.hasWorkingCopy), latest.version)
      const existing = plan.existing
      receiptId.current = plan.receiptId
      published.current = existing?.id ?? null
      if (existing) setNote(existing.changelog ?? '')
      const before = await apiDownloadSkillPackage(skill.serverId, space, chosen.team.id)
      if (before.version !== currentInfo.version || (currentInfo.versionId && before.versionId && currentInfo.versionId !== before.versionId)) throw new Error(t("The team version has changed. Please review it again."))
      const [byFile, localTree] = await Promise.all([
        getSkillPackageFileDiffs(skill.id, before.base64, before.sha256),
        getSkillTree(skill.id),
      ])
      setFileDiffs(byFile); setTree(localTree)
      if (session.current !== sessionKey()) throw new Error(t("Account changed. Reopen the push confirmation."))
      setVersion(existing?.version ?? plan.version)
      setFull(teamVersionLimitReached(Boolean(existing), versions.length, currentInfo.versionLimit))
      if (!existing && state.pending) setError(t("The local version has not finished syncing with your account. Sync it, then reopen the push window."))
    } catch (reason) { setError(teamPushError(reason)) }
    finally { setBusy(false) }
  }
  const push = async (): Promise<void> => {
    const { activeSpace, currentUser } = useStore.getState()
    if (!activeSpace || !currentUser || !skill.serverId || !pack || !version || !info || busy || sending.current || !destinations.length) return
    const current = (): boolean => sameSpace(activeSpace, useStore.getState().activeSpace) && currentUser.id === useStore.getState().currentUser?.id
    sending.current = true
    setBusy(true); setError('')
    try {
      if (session.current !== sessionKey()) throw new Error(t("Account changed. Reopen the push confirmation."))
      if (!request.current) {
        const [latest, skillMd] = await Promise.all([createSkillPackage(skill.id), readSkillMd(skill.id)])
        if (latest.sha256 !== pack.sha256) throw new Error(t("Content changed. Reopen the push confirmation."))
        request.current = { version, changelog: note.trim(), skillMd, packageBase64: pack.base64, packageSha256: pack.sha256, libraryVersionReceiptId: receiptId.current,
          envDependencies: (await inspectSkillMarkdown(skillMd)).envDeclaration.entries }
      }
      if (!current()) throw new Error(t("Account changed"))
      if (!published.current) published.current = (await apiCreateSkillVersion(skill.serverId, request.current)).id
      if (!current()) throw new Error(t("Account changed"))
      await recordSkillFormalVersion(skill.id, published.current, activeSpace)
      if (!current()) throw new Error(t("Account changed"))
      const done = new Set(completed)
      for (const destination of destinations) {
        if (!current()) return
        const teamId = destination.team.id
        if (done.has(teamId)) continue
        if (destination.info.versionId !== published.current) {
          await apiPushTeamVersion(skill.serverId, teamId, published.current, destination.info.versionId, activeSpace)
        }
        if (!current()) return
        done.add(teamId)
        setCompleted(new Set(done))
        const state = useStore.getState()
        state.setSkills(state.skills.map(item => item.id === skill.id ? { ...item, sharedTo: {
          ...item.sharedTo, [teamId]: { version, envShared: item.sharedTo[teamId]?.envShared ?? false },
        } } : item))
      }
      request.current = null; published.current = null; setOpen(false); setReviewOpen(false)
      toast(t(allTeams ? "Updated" : "Published and pushed to the current team"))
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409 && reason.code === 'TEAM_VERSION_CHANGED') {
        if (!allTeams) await prepare(true)
        setError(t("The team version has changed. Please review it again."))
      } else setError(teamPushError(reason))
    }
    finally {
      sending.current = false
      setBusy(false)
      if (current()) window.dispatchEvent(new Event('skillhub:refresh-team-shares'))
    }
  }

  const label = allTeams ? t("Push updates to all teams") : t("Push to {name}", { name: team.name })
  const pushTitle = allTeams ? t("Update all teams") : label
  const pushDisabled = full || !version || (same && !allTeams) || !destinations.length
  return <>
    {!compact && !same && info && <span className="chip">{t("Unpushed changes")}</span>}
    {compact ? visible ? <button type="button" className="ico-btn sm team-share-push" title={label} aria-label={label}
      disabled={busy || !skill.localPath || !skill.serverId} onClick={() => void prepare()}><Icon name="arrow-up" size={14} /></button>
      : <span className="team-share-control-space" aria-hidden="true" />
      : <button className="btn btn-soft btn-sm" disabled={same || busy || !info || !pack} title={error || undefined} onClick={() => void prepare()}>{same ? t("Up to date") : t("Push update")}</button>}
    <MotionPresence>{open && <ConfirmModal eyebrow={t("Team push")} title={pushTitle} description={t(allTeams ? "Key access stays unchanged." : "Publishing this version notifies team members who have this Skill. Other teams are unaffected.")}
      confirmLabel={same ? t("Up to date") : allTeams ? `${t("Push update")} · ${destinations.length - completed.size}` : t("Publish and push")} busy={busy} covered={reviewOpen} confirmDisabled={pushDisabled}
      onCancel={() => setOpen(false)} onConfirm={() => void push()}>
      <div className="team-push-confirm-body">
        <VersionChange push current={info?.version ?? t("Checking…")} next={version ?? (error ? t("Pending review") : t("Checking…"))} />
        {allTeams && <InfoRows rows={destinations.map(({ team: destination, info: current }) => ({
          label: destination.name, value: completed.has(destination.id) ? t("Updated") : `${current.version} → ${version ?? '—'}`,
        }))} />}
        <InfoRows rows={[{ label: t("Changed files"), value: fileDiffs ? t("{length} files", { length: fileDiffs.length }) : '—' }, { label: t("Recipients"), value: t("{value} people", { value: info?.recipientCount ?? 0 }) }]} />
        <button type="button" className="btn btn-soft team-push-review-link" onClick={() => setReviewOpen(true)} disabled={busy || !fileDiffs}>{t("View changes")}</button>
        <div className="form-stack"><label>{t("Release notes (optional)")}<textarea autoFocus value={note} onChange={event => setNote(event.target.value)} disabled={busy || Boolean(request.current) || Boolean(published.current)} maxLength={500} rows={3} /></label></div>
        {full && <div className="banner banner-warn" role="alert">{t("The {limit}-version limit has been reached. Cannot publish.", { limit: info?.versionLimit ?? '' })}</div>}{error && <div role="alert" className="banner banner-error">{error}</div>}
      </div>
    </ConfirmModal>}</MotionPresence>
    <MotionPresence>{open && reviewOpen && fileDiffs && <FileDiffReview title={t("Review update")} eyebrow={t("Team push")} files={fileDiffs} tree={tree}
      summary={<><VersionChange push current={info?.version ?? '—'} next={version ?? '—'} /><InfoRows rows={[{ label: t("Changed files"), value: t("{length} files", { length: fileDiffs.length }) }, { label: t("Recipients"), value: t("{value} people", { value: info?.recipientCount ?? 0 }) }]} /></>}
      form={<div className="form-stack"><label>{t("Release notes (optional)")}<textarea value={note} onChange={event => setNote(event.target.value)} disabled={busy || Boolean(request.current) || Boolean(published.current)} maxLength={500} rows={2} /></label></div>}
      notices={<>{error && <div role="alert" className="banner banner-error">{error}</div>}{full && <div role="alert" className="banner banner-warn">{t("The {limit}-version limit has been reached. Cannot publish.", { limit: info?.versionLimit ?? '' })}</div>}</>}
      busy={busy} submitDisabled={pushDisabled} submitLabel="Publish and push"
      onBack={() => setReviewOpen(false)} onCancel={() => { setReviewOpen(false); setOpen(false) }} onSubmit={() => void push()} /> }</MotionPresence>
  </>
}
