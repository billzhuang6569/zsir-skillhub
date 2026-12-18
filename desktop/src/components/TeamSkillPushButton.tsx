import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { useStore, type LocalSkill, type Team } from '../store/index.js'
import { ApiError, apiCreateSkillVersion, apiGetSkillVersionLimits, apiPushTeamVersion, apiTeamPushInfo, apiDownloadSkillPackage, sameSpace } from '../lib/api.js'
import { createSkillPackage, readSkillMd, inspectSkillMarkdown, getLocalSkills, getSkillVersionState, getSkillTree, recordSkillFormalVersion, getSkillPackageFileDiffs, type SkillPackageFileDiff, type SkillTreeEntry } from '../lib/tauri.js'
import { matchesPushContent, teamPushError, teamPushPlan, teamVersionLimitReached } from '../lib/team-push-plan.js'
import ConfirmModal from './ConfirmModal.js'
import FileDiffReview from './FileDiffReview.js'
import VersionChange from './VersionChange.js'
import InfoRows from './InfoRows.js'
import './TeamSkillPushButton.css'
import { toast } from './Toast.js'

export default function TeamSkillPushButton({ skill, team }: { skill: LocalSkill; team: Team }) {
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
  const request = useRef<Parameters<typeof apiCreateSkillVersion>[1] | null>(null)
  const published = useRef<string | null>(null)
  const receiptId = useRef<string | undefined>(undefined)
  const session = useRef<string | null>(null)
  const sessionKey = (): string => JSON.stringify([useStore.getState().activeSpace, useStore.getState().currentUser?.id])
  const same = Boolean(info && pack && matchesPushContent(info, pack))

  useEffect(() => {
    if (open) return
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
  }, [skill.id, skill.serverId, skill.workingCopyHash, skill.version, team.id, open])
  const prepare = async (refresh = false): Promise<void> => {
    const space = useStore.getState().activeSpace
    if (!skill.serverId || !space || (busy && !refresh)) return
    request.current = null
    published.current = null
    session.current = sessionKey()
    setVersion(null); setFileDiffs(null); setTree([])
    setOpen(true); setReviewOpen(false); setBusy(true); setError('')
    try {
      const [history, state, local, currentInfo, skills] = await Promise.all([apiGetSkillVersionLimits(skill.serverId, space), getSkillVersionState(skill.id, space), createSkillPackage(skill.id), apiTeamPushInfo(skill.serverId, team.id, space), getLocalSkills(space)])
      if (session.current !== sessionKey()) return
      const { versions, maxFormalVersions } = history
      currentInfo.versionLimit = maxFormalVersions
      setPack(local)
      setInfo(currentInfo)
      const fresh = skills.find(item => item.id === skill.id)
      const plan = teamPushPlan(versions, local, state, fresh?.version ?? skill.version, currentInfo.versionId, Boolean(fresh && !fresh.hasWorkingCopy), currentInfo.version)
      let existing = plan.existing
      receiptId.current = plan.receiptId
      published.current = existing?.id ?? null
      if (existing) setNote(existing.changelog ?? '')
      const before = await apiDownloadSkillPackage(skill.serverId, space, team.id)
      if (before.version !== currentInfo.version || (currentInfo.versionId && before.versionId && currentInfo.versionId !== before.versionId)) throw new Error(t("The team version has changed. Please review it again."))
      const [byFile, localTree] = await Promise.all([
        getSkillPackageFileDiffs(skill.id, before.base64, before.sha256),
        getSkillTree(skill.id),
      ])
      setFileDiffs(byFile); setTree(localTree)
      if (byFile.length === 0) {
        setInfo({ ...currentInfo, contentIdentity: local })
        existing = versions.find(item => item.id === currentInfo.versionId) ?? existing
        published.current = existing?.id ?? null
      }
      if (session.current !== sessionKey()) throw new Error(t("Account changed. Reopen the push confirmation."))
      setVersion(existing?.version ?? plan.version)
      setFull(teamVersionLimitReached(Boolean(existing), versions.length, currentInfo.versionLimit))
      if (!existing && state.pending) setError(t("The local version has not finished syncing with your account. Sync it, then reopen the push window."))
    } catch (reason) { setError(teamPushError(reason)) }
    finally { setBusy(false) }
  }
  const push = async (): Promise<void> => {
    const { activeSpace, currentUser } = useStore.getState()
    if (!activeSpace || !currentUser || !skill.serverId || !pack || !version || !info || busy) return
    const current = (): boolean => sameSpace(activeSpace, useStore.getState().activeSpace) && currentUser.id === useStore.getState().currentUser?.id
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
      await apiPushTeamVersion(skill.serverId, team.id, published.current, info.versionId, activeSpace)
      if (!current()) return
      const state = useStore.getState()
      state.setSkills(state.skills.map(item => item.id === skill.id ? { ...item, sharedTo: { ...item.sharedTo, [team.id]: { version, envShared: false } } } : item))
      setInfo(await apiTeamPushInfo(skill.serverId, team.id, activeSpace))
      request.current = null; published.current = null; setOpen(false); setReviewOpen(false)
      window.dispatchEvent(new Event('skillhub:refresh-team-shares'))
      toast(t("Published and pushed to the current team"))
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409 && reason.code === 'TEAM_VERSION_CHANGED') {
        await prepare(true)
        setError(t("The team version has changed. Please review it again."))
      } else setError(teamPushError(reason))
    }
    finally { setBusy(false) }
  }

  return <>
    {!same && info && <span className="chip">{t("Unpushed changes")}</span>}
    <button className="btn btn-soft btn-sm" disabled={same || busy || !info || !pack} title={error || undefined} onClick={() => void prepare()}>{same ? t("Up to date") : t("Push update")}</button>
    <MotionPresence>{open && <ConfirmModal eyebrow={t("Team push")} title={t("Push to {name}", { name: team.name })} description={t("Publishing this version notifies team members who have this Skill. Other teams are unaffected.")}
      confirmLabel={same ? t("Up to date") : t("Publish and push")} busy={busy} covered={reviewOpen} confirmDisabled={full || !version || same}
      onCancel={() => setOpen(false)} onConfirm={() => void push()}>
      <div className="team-push-confirm-body">
        <VersionChange current={info?.version ?? t("Checking…")} next={version ?? (error ? t("Pending review") : t("Checking…"))} />
        <InfoRows rows={[{ label: t("Changed files"), value: fileDiffs ? t("{length} files", { length: fileDiffs.length }) : '—' }, { label: t("Recipients"), value: t("{value} people", { value: info?.recipientCount ?? 0 }) }]} />
        <button type="button" className="btn btn-soft team-push-review-link" onClick={() => setReviewOpen(true)} disabled={busy || !fileDiffs}>{t("View changes")}</button>
        <div className="form-stack"><label>{t("Release notes (optional)")}<textarea autoFocus value={note} onChange={event => setNote(event.target.value)} disabled={busy || Boolean(request.current) || Boolean(published.current)} maxLength={500} rows={3} /></label></div>
        {full && <div className="banner banner-warn" role="alert">{t("The {limit}-version limit has been reached. Cannot publish.", { limit: info?.versionLimit ?? '' })}</div>}{error && <div role="alert" className="banner banner-error">{error}</div>}
      </div>
    </ConfirmModal>}</MotionPresence>
    <MotionPresence>{open && reviewOpen && fileDiffs && <FileDiffReview title={t("Review update")} eyebrow={t("Team push")} files={fileDiffs} tree={tree}
      summary={<><VersionChange current={info?.version ?? '—'} next={version ?? '—'} /><InfoRows rows={[{ label: t("Changed files"), value: t("{length} files", { length: fileDiffs.length }) }, { label: t("Recipients"), value: t("{value} people", { value: info?.recipientCount ?? 0 }) }]} /></>}
      form={<div className="form-stack"><label>{t("Release notes (optional)")}<textarea value={note} onChange={event => setNote(event.target.value)} disabled={busy || Boolean(request.current) || Boolean(published.current)} maxLength={500} rows={2} /></label></div>}
      notices={<>{error && <div role="alert" className="banner banner-error">{error}</div>}{full && <div role="alert" className="banner banner-warn">{t("The {limit}-version limit has been reached. Cannot publish.", { limit: info?.versionLimit ?? '' })}</div>}</>}
      busy={busy} submitDisabled={full || !version || same} submitLabel="Publish and push"
      onBack={() => setReviewOpen(false)} onCancel={() => { setReviewOpen(false); setOpen(false) }} onSubmit={() => void push()} /> }</MotionPresence>
  </>
}
