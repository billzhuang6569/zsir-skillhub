import { useEffect, useId, useRef, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { apiGetSkillVersions, sameSpace } from '../lib/api.js'
import { cloudSelectionId } from '../lib/cloud-selection.js'
import { t, useI18n } from '../lib/i18n.js'
import { enqueueOperation, listOperationJobs, readOperationShareState, type OperationShareState } from '../lib/operation-runner.js'
import { canShareSkill, createShareSubmission, isShareJobForSkill, preparationFor, PERSONAL_SHARE_PREPARATION, shareVersionChoice, submitShare, supportsPinnedShare, type ShareSubmission } from '../lib/team-share-operation.js'
import type { LibraryEntryList } from '../lib/library-sync.js'
import { libraryListEntries, type SpaceHandle } from '../lib/tauri.js'
import { refreshOperationJobs, useOperationJobs, useOperationOnline } from '../lib/use-operation-jobs.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { TeamAvatar } from './TeamSwitcher.js'
import './SkillControls.css'

type Baseline = { skillId: string; teamId: string; membershipId: string; state: OperationShareState; publishedLabels?: Set<string> }
const shareBaselines = new WeakMap<SpaceHandle, Map<string, Baseline>>()

export default function TeamShareDialog({ skills, onClose, onShared }: { skills: LocalSkill[]; onClose: () => void; onShared?: () => void }) {
  useI18n()
  const [selected] = useState(() => skills)
  const [scope] = useState(() => {
    const state = useStore.getState()
    return { space: state.authSpace, userId: state.currentUser?.id }
  })
  const { space, userId } = scope
  const activeSpace = useStore(state => state.authSpace)
  const activeUserId = useStore(state => state.currentUser?.id)
  const spacePending = useStore(state => state.spacePending)
  const teams = useStore(state => state.teams)
  const cachedInventory = useStore(state => state.libraryEntries)
  const capabilities = useStore(state => state.serverInfo?.capabilities)
  const jobs = useOperationJobs()
  const online = useOperationOnline()
  const [teamId, setTeamId] = useState('')
  const teamDescriptionId = useId()
  const [preflight, setPreflight] = useState<{ teamId: string; states: Map<string, Baseline>; failures: Set<string> }>()
  const [attempt, setAttempt] = useState(0)
  const [inventoryRead, setInventoryRead] = useState<{ attempt: number; value: LibraryEntryList | null }>()
  const [allowEntryCreation, setAllowEntryCreation] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [failures, setFailures] = useState<Set<string>>(new Set())
  const submitted = useRef(new Set<string>())
  const submissions = useRef(new Map<string, ShareSubmission>())
  const running = useRef(false)
  const matchesScope = (): boolean => {
    const current = useStore.getState()
    return Boolean(userId && current.currentUser?.id === userId && sameSpace(space, current.authSpace) && !current.spacePending)
  }
  const supported = supportsPinnedShare(capabilities)
  const team = teams.find(item => item.id === teamId)
  const membershipId = team?.membershipId
  const personalPreparation = capabilities?.includes(PERSONAL_SHARE_PREPARATION) === true
  const needsInventory = selected.some(skill => skill.libraryEntryId || skill.libraryAccountId)
  const offlineInventory = !online && cachedInventory?.userId === userId && cachedInventory?.space
    && sameSpace(space, cachedInventory.space) ? cachedInventory : null
  const inventory = inventoryRead?.attempt === attempt ? inventoryRead.value : offlineInventory
  const inventoryFailed = needsInventory && inventoryRead?.attempt === attempt && !inventory

  useEffect(() => {
    if (spacePending || activeUserId !== userId || !sameSpace(activeSpace, space)) onClose()
  }, [activeSpace, activeUserId, spacePending, onClose, userId, space])

  useEffect(() => {
    if (!space || !online || !userId || !supported || !needsInventory) return
    let active = true
    void libraryListEntries(space).then(result => {
      if (!active || !matchesScope()) return
      if (result.userId !== userId || (result.space && !sameSpace(space, result.space))) throw new Error('Account changed')
      setInventoryRead({ attempt, value: result })
      if (result.space) useStore.getState().setLibraryEntries(result)
    }).catch(() => {
      if (active && matchesScope()) setInventoryRead({ attempt, value: null })
    })
    return () => { active = false }
  }, [space, online, userId, supported, needsInventory, attempt])

  useEffect(() => {
    if (!space || !userId || !teamId || !membershipId || !supported) return
    let active = true
    let cache = shareBaselines.get(space)
    if (!cache) {
      cache = new Map()
      shareBaselines.set(space, cache)
    }
    const previous = cache
    const targets = new Map<string, boolean>()
    for (const skill of selected) {
      const version = shareVersionChoice(skill, userId, inventory, personalPreparation)
      const id = version?.skillId ?? version?.previousSkillId
      if (id) targets.set(id, Boolean(targets.get(id) || (version?.versionId === undefined && version?.target.type === 'existingAuthor')))
    }
    const ids = [...targets.keys()]
    setPreflight(undefined)
    void (async (): Promise<void> => {
      const states = new Map<string, Baseline>()
      const errors = new Set<string>()
      // Bound concurrent requests for large selections. No account sync or package work here.
      for (let start = 0; start < ids.length && active && matchesScope(); start += 5) {
        await Promise.all(ids.slice(start, start + 5).map(async skillId => {
          const key = JSON.stringify([userId, skillId, teamId, membershipId])
          try {
            if (!online) {
              const cached = previous.get(key)
              if (cached && (!targets.get(skillId) || cached.publishedLabels)) { states.set(skillId, cached); return }
              errors.add(skillId)
              return
            }
            const [state, versions] = await Promise.all([
              readOperationShareState(space, skillId, teamId),
              targets.get(skillId) ? apiGetSkillVersions(skillId, undefined, space) : undefined,
            ])
            if (!active || !matchesScope()) return
            if (state.membershipId !== membershipId || !Number.isSafeInteger(state.shareRevision) || state.shareRevision < 0) {
              throw new Error('Team membership changed')
            }
            const publishedLabels = versions ? new Set(versions.filter(version => version.packageSha256
              && versions.filter(candidate => candidate.version === version.version).length === 1).map(version => version.version)) : undefined
            const baseline = { skillId, teamId, membershipId, state, publishedLabels }
            previous.set(key, baseline)
            states.set(skillId, baseline)
          } catch { errors.add(skillId) }
        }))
      }
      if (active && matchesScope()) setPreflight({ teamId, states, failures: errors })
    })()
    return () => { active = false }
  }, [space, userId, teamId, membershipId, supported, online, selected, attempt, inventory, personalPreparation])

  const rows = selected.map(skill => {
    const id = cloudSelectionId(skill)
    const version = userId ? shareVersionChoice(skill, userId, inventory, personalPreparation) : null
    const baselineId = version?.skillId ?? version?.previousSkillId
    const candidate = baselineId ? preflight?.states.get(baselineId) : undefined
    const baseline = candidate?.teamId === teamId && candidate?.membershipId === membershipId ? candidate : undefined
    const job = jobs.find(item => item.intent.type === 'shareVersion' && item.intent.teamId === teamId
      && (item.phase !== 'needsAttention' ? !['complete', 'cancelled'].includes(item.phase) : item.retryable)
      && isShareJobForSkill(item, skill, preparationFor(item, jobs)))
    let reason: string | undefined
    if (submitted.current.has(id)) reason = t('Sharing…')
    else if (skill.hasWorkingCopy) reason = t('Resolve unsaved changes first')
    else if (skill.cloudDownload || !skill.localPath) reason = t('Download is not complete')
    else if (!online && (skill.libraryEntryId || skill.libraryAccountId) && !version?.skillId && !submissions.current.has(id)) {
      reason = t('Connect to verify sharing status.')
    }
    else if ((skill.libraryEntryId || skill.libraryAccountId) && !inventory && !submissions.current.has(id)) {
      reason = t(!online ? 'Connect to verify sharing status.' : inventoryFailed
        ? 'Could not verify sharing status.' : 'Checking team access and sharing status')
    }
    else if (skill.libraryEntryId && inventory && !inventory.entries.some(entry => entry.entryId === skill.libraryEntryId && !entry.deleted)
      && !submissions.current.has(id)) {
      reason = t('This Skill is missing from your account library. Refresh My Skills and reopen sharing.')
    }
    else if (!userId || !canShareSkill(skill, userId, inventory)) {
      reason = t('The current account does not have author permissions')
    } else if (submissions.current.has(id)) {
      // The retry uses the already-confirmed submission even if a newer receipt arrives.
      reason = undefined
    } else if (!version && !personalPreparation
      && inventory?.entries.some(entry => entry.entryId === skill.libraryEntryId && entry.authorSkillId === null && !entry.deleted)) {
      reason = t('Update the server to share this Skill from your account library.')
    } else if (!version) reason = t('A saved version could not be verified.')
    else if (job) reason = t(job.phase === 'needsAttention' || preparationFor(job, jobs)?.phase === 'needsAttention' ? 'Check this task in Notifications' : 'Already queued')
    else if (baseline?.state.shared) reason = t('Already shared')
    else if (baselineId && team && !baseline) {
      reason = preflight?.failures.has(baselineId)
        ? t(online ? 'Could not verify sharing status.' : 'Connect to verify sharing status.')
        : t('Checking team access and sharing status')
    } else if (version.versionId === undefined && version.target.type === 'existingAuthor' && baseline
      && !baseline.publishedLabels?.has(version.label)) {
      reason = t('Publish this saved version from the Skill details, then reopen sharing.')
    } else if (version.versionId === undefined && version.target.type === 'createLibraryEntry' && !allowEntryCreation) {
      reason = t('Account library approval required')
    }
    return { skill, id, version, baseline, reason }
  })
  const canCreateEntry = rows.some(row => row.version && row.version.versionId === undefined && row.version.target.type === 'createLibraryEntry')
  const eligible = rows.filter(row => !row.reason)
  const title = selected.length === 1
    ? t('Share {name}', { name: selected[0].displayName })
    : t('Share {length} Skills with team', { length: selected.length })

  const submit = async (): Promise<void> => {
    if (!space || !userId || !team || !membershipId || running.current || !matchesScope() || !supported) return
    running.current = true
    setSubmitting(true)
    const failed = new Set<string>()
    try {
      for (const row of eligible) {
        if (!matchesScope()) return
        let submission = submissions.current.get(row.id)
        if (!submission && row.version) {
          const { version } = row
          const baseline = row.baseline
          const live = useStore.getState().skills.find(skill => cloudSelectionId(skill) === row.id)
          if (live && (live.hasWorkingCopy || live.version !== row.skill.version
            || live.formalVersionId !== row.skill.formalVersionId || live.versionReceiptId !== row.skill.versionReceiptId
            || live.libraryEntryId !== row.skill.libraryEntryId || live.libraryAccountId !== row.skill.libraryAccountId
            || live.serverId !== row.skill.serverId || live.serverOwnerId !== row.skill.serverOwnerId
            || (version.versionId === undefined && version.payload.expectedGitHash
              && !live.versions.some(item => item.isCurrent && item.gitHash === version.payload.expectedGitHash)))) {
            failed.add(row.id)
            continue
          }
          if ((version.skillId || version.previousSkillId) && (!baseline || baseline.teamId !== team.id || baseline.membershipId !== membershipId)) {
            failed.add(row.id)
            continue
          }
          submission = createShareSubmission(version, team.id, membershipId, baseline?.state) ?? undefined
          if (!submission) { failed.add(row.id); continue }
          submissions.current.set(row.id, submission)
        }
        if (!submission) { failed.add(row.id); continue }
        try {
          await submitShare(submission, matchesScope, async (id, intent, payload) => {
            await enqueueOperation(space, id, intent, payload)
          }, () => listOperationJobs(space))
          if (!matchesScope()) return
          submitted.current.add(row.id)
        } catch { failed.add(row.id) }
        finally { refreshOperationJobs() }
      }
      if (matchesScope()) {
        setFailures(failed)
        if (!failed.size) { onShared?.(); onClose() }
      }
    } finally {
      running.current = false
      setSubmitting(false)
    }
  }
  return <FocusTrapDialog className="modal-layer above-sheet" label={title} onEscape={() => { if (!running.current) onClose() }}>
    <div className="modal-card skill-dialog team-share-dialog">
      <div className="modal-head"><h2>{title}</h2><button type="button" className="ico-btn sm" aria-label={t('Close')} disabled={submitting} onClick={onClose}><Icon name="x" size={13} /></button></div>
      <div className="skill-batch-items team-share-versions">
        {rows.map(({ id, skill, version, reason }) => <div key={id}>
          <div><strong>{skill.displayName}</strong>{(reason || failures.has(id)) && <small>{failures.has(id) ? t('Could not queue this share. Try again or reopen sharing.') : reason}</small>}</div>
          <span className="chip mono">{version?.label ?? (skill.version || '—')}</span>
        </div>)}
      </div>
      <p className="modal-copy">{t('Keys stay private.')}</p>
      {supported ? <div role="radiogroup" aria-label={t('Destination team')} className="team-share-destinations">
        {teams.map((destination, index) => {
          const selectedTeam = destination.id === teamId
          const note = selectedTeam
            ? selected.length > 1 && preflight?.teamId === teamId ? t('{count} of {total} can be shared', { count: eligible.length, total: selected.length }) : undefined
            : rows.some(row => row.version && !row.skill.sharedTo?.[destination.id]) ? undefined : t('No shareable Skills')
          const descriptionId = note ? `${teamDescriptionId}-${index}` : undefined
          return <label className="marketplace-share-card" key={destination.id}>
            <input type="radio" name={teamDescriptionId} checked={selectedTeam} aria-label={destination.name} aria-describedby={descriptionId}
              disabled={submitting || submissions.current.size > 0 || !destination.membershipId}
              onChange={() => setTeamId(destination.id)} />
            <TeamAvatar team={destination} />
            <span className="marketplace-share-copy"><b>{destination.name}</b>
              {note && <span id={descriptionId}>{note}</span>}
            </span>
          </label>
        })}
      </div> : <p className="modal-copy" role="status">{t(capabilities ? 'This server does not support exact version sharing.' : 'Connect to verify exact version sharing is available.')}</p>}
      {supported && canCreateEntry && <label className="team-share-entry-consent"><input type="checkbox" checked={allowEntryCreation}
        disabled={submitting || submissions.current.size > 0} onChange={event => setAllowEntryCreation(event.target.checked)} />{t('Add selected local Skills to my account library')}</label>}
      {supported && !teams.length && <p className="modal-copy">{t('No teams available')}</p>}
      <div className="modal-actions">
        <button className="btn btn-ghost" disabled={submitting} onClick={onClose}>{t(submissions.current.size ? 'Close' : 'Cancel')}</button>
        {online && (inventoryFailed || Boolean(preflight?.failures.size)) && !submitting && <button className="btn btn-white" onClick={() => setAttempt(value => value + 1)}>{t('Retry verification')}</button>}
        <button className="btn btn-obsidian" disabled={submitting || !supported || !membershipId || !eligible.length} onClick={() => void submit()}>
          <Icon name="share-2" size={12} />{t(submitting ? 'Queueing shares…' : failures.size ? 'Retry' : 'Share')}
        </button>
      </div>
    </div>
  </FocusTrapDialog>
}
