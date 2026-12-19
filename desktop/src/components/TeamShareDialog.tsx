import { useEffect, useRef, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { apiGetSkillVersions, sameSpace } from '../lib/api.js'
import { cloudSelectionId } from '../lib/cloud-selection.js'
import { t, useI18n } from '../lib/i18n.js'
import { enqueueShareOperation, listOperationJobs, readOperationShareState, type OperationJob, type OperationShareState } from '../lib/operation-runner.js'
import { canShareSkill, createShareSubmission, isShareJobForSkill, orphanedSharePreparations, preparationFor, PERSONAL_SHARE_PREPARATION, resumeSharePreparation, shareAdmissionFailure, shareBatch, shareVersionChoice, submitShare, supportsPinnedShare } from '../lib/team-share-operation.js'
import type { LibraryEntryList } from '../lib/library-sync.js'
import { libraryListEntries, type SpaceHandle } from '../lib/tauri.js'
import { refreshOperationJobs, useOperationJobs, useOperationJobsReady, useOperationOnline } from '../lib/use-operation-jobs.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { TeamAvatar } from './TeamSwitcher.js'
import './SkillControls.css'

type Baseline = { skillId: string; teamId: string; membershipId: string; state: OperationShareState; publishedLabels?: Set<string> }
const shareBaselines = new WeakMap<SpaceHandle, Map<string, Baseline>>()

type ConfirmedBatch = NonNullable<ReturnType<typeof shareBatch>>
type Draft = { userId: string; teamIds: string[]; batches: Map<string, ConfirmedBatch>; preparation?: OperationJob }
const confirmedDrafts = new WeakMap<SpaceHandle, Map<string, Draft>>()
const baselineKey = (teamId: string, skillId: string): string => JSON.stringify([teamId, skillId])

export default function TeamShareDialog({ skills, onClose, onShared, resume }: { skills: LocalSkill[]; onClose: () => void; onShared?: () => void; resume?: OperationJob }) {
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
  const jobsReady = useOperationJobsReady()
  const online = useOperationOnline()
  const selectionKey = JSON.stringify(selected.map(cloudSelectionId).sort())
  const [draft, setDraft] = useState(() => {
    const candidate = space && confirmedDrafts.get(space)?.get(selectionKey)
    return candidate && candidate.userId === userId ? candidate : undefined
  })
  const [preparation, setPreparation] = useState(() => draft?.preparation ?? resume)
  const preparedTarget = preparation?.intent.type === 'prepareVersion' && preparation.intent.target.type === 'libraryEntry'
    ? preparation.intent.target.sharePreparation : undefined
  const [teamIds, setTeamIds] = useState(() => draft?.teamIds ?? (preparedTarget ? [preparedTarget.teamId] : []))
  const [query, setQuery] = useState('')
  const [preflight, setPreflight] = useState<{ states: Map<string, Baseline>; failures: Set<string> }>()
  const [attempt, setAttempt] = useState(0)
  const [inventoryRead, setInventoryRead] = useState<{ attempt: number; value: LibraryEntryList | null }>()
  const [allowEntryCreation, setAllowEntryCreation] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [failures, setFailures] = useState<Map<string, string>>(new Map())
  const [submitted, setSubmitted] = useState<Set<string>>(new Set())
  const running = useRef(false)
  const matchesScope = (): boolean => {
    const current = useStore.getState()
    return Boolean(userId && current.currentUser?.id === userId && sameSpace(space, current.authSpace) && !current.spacePending)
  }
  const supported = supportsPinnedShare(capabilities)
  const selectedTeams = teams.filter(team => teamIds.includes(team.id))
  const selectionSignature = JSON.stringify(selectedTeams.map(team => [team.id, team.membershipId]))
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
    if (!space || !userId || !supported) return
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
    if (preparedTarget?.previousSkillId && !targets.has(preparedTarget.previousSkillId)) targets.set(preparedTarget.previousSkillId, false)
    const checks = selectedTeams.flatMap(team => team.membershipId ? [...targets.keys()].map(skillId =>
      ({ teamId: team.id, membershipId: team.membershipId!, skillId })) : [])
    setPreflight({ states: new Map(), failures: new Set() })
    void (async (): Promise<void> => {
      const states = new Map<string, Baseline>()
      const errors = new Set<string>()
      // Bound concurrent requests for large selections. No account sync or package work here.
      for (let start = 0; start < checks.length && active && matchesScope(); start += 5) {
        await Promise.all(checks.slice(start, start + 5).map(async ({ teamId, membershipId, skillId }) => {
          const key = JSON.stringify([userId, skillId, teamId, membershipId])
          const pair = baselineKey(teamId, skillId)
          try {
            if (!online) {
              const cached = previous.get(key)
              if (cached && (!targets.get(skillId) || cached.publishedLabels)) { states.set(pair, cached); return }
              errors.add(pair)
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
            states.set(pair, baseline)
          } catch { errors.add(pair) }
        }))
      }
      if (active && matchesScope()) setPreflight({ states, failures: errors })
    })()
    return () => { active = false }
  }, [space, userId, selectionSignature, supported, online, selected, attempt, inventory, personalPreparation, preparedTarget])

  const skillRows = selected.map(skill => {
    const id = cloudSelectionId(skill)
    const version = userId ? shareVersionChoice(skill, userId, inventory, personalPreparation) : null
    let reason: string | undefined
    if (submitted.has(id)) reason = t('Sharing…')
    else if (draft?.batches.has(id)) reason = undefined
    else if (skill.hasWorkingCopy) reason = t('Resolve unsaved changes first')
    else if (skill.cloudDownload || !skill.localPath) reason = t('Download is not complete')
    else if (!online && (skill.libraryEntryId || skill.libraryAccountId) && !version?.skillId) {
      reason = t('Connect to verify sharing status.')
    }
    else if ((skill.libraryEntryId || skill.libraryAccountId) && !inventory) {
      reason = t(!online ? 'Connect to verify sharing status.' : inventoryFailed
        ? 'Could not verify sharing status.' : 'Checking team access and sharing status')
    } else if (skill.libraryEntryId && inventory && !inventory.entries.some(entry => entry.entryId === skill.libraryEntryId && !entry.deleted)) {
      reason = t('This Skill is missing from your account library. Refresh My Skills and reopen sharing.')
    } else if (!userId || !canShareSkill(skill, userId, inventory)) {
      reason = t('The current account does not have author permissions')
    } else if (!version && !personalPreparation
      && inventory?.entries.some(entry => entry.entryId === skill.libraryEntryId && entry.authorSkillId === null && !entry.deleted)) {
      reason = t('Update the server to share this Skill from your account library.')
    } else if (!version) reason = t('A saved version could not be verified.')
    else if (version.versionId === undefined && version.target.type === 'createLibraryEntry' && !allowEntryCreation) {
      reason = t('Account library approval required')
    }
    return { skill, id, version, reason }
  })

  const rows = skillRows.flatMap(row => selectedTeams.map(team => {
    const version = row.version
    const baselineId = version?.skillId ?? version?.previousSkillId
    const pair = baselineId ? baselineKey(team.id, baselineId) : undefined
    const candidate = pair ? preflight?.states.get(pair) : undefined
    const baseline = candidate?.membershipId === team.membershipId ? candidate : undefined
    const previousBaseline = preparedTarget?.previousSkillId
      ? preflight?.states.get(baselineKey(team.id, preparedTarget.previousSkillId))?.state : undefined
    const job = jobs.find(item => item.intent.type === 'shareVersion' && item.intent.teamId === team.id
      && item.intent.membershipId === team.membershipId && !['complete', 'cancelled'].includes(item.phase)
      && (item.phase !== 'needsAttention' || item.retryable)
      && (preparationFor(item, jobs)?.phase !== 'needsAttention' || preparationFor(item, jobs)?.retryable)
      && isShareJobForSkill(item, row.skill, preparationFor(item, jobs)))
    let reason = row.reason
    if (!reason && !team.membershipId) reason = t('Team access changed. Reopen sharing.')
    if (!reason && !draft?.batches.has(row.id)) {
      if (job) reason = t(job.phase === 'needsAttention' || preparationFor(job, jobs)?.phase === 'needsAttention'
        ? 'Check this task in Notifications' : 'Already queued')
      else if (baseline?.state.shared || (!baseline && row.skill.sharedTo?.[team.id])) reason = t('Already shared')
      else if (baselineId && !baseline) {
        reason = pair && preflight?.failures.has(pair)
          ? t(online ? 'Could not verify sharing status.' : 'Connect to verify sharing status.')
          : t('Checking team access and sharing status')
      } else if (version && version.versionId === undefined && version.target.type === 'existingAuthor' && baseline
        && !baseline.publishedLabels?.has(version.label)) {
        reason = t('Publish this saved version from the Skill details, then reopen sharing.')
      } else if (preparation && version && team.membershipId
        && !resumeSharePreparation(preparation, version, team.id, team.membershipId, baseline?.state, previousBaseline, () => 'preview')) {
        reason = t('The saved version or team access changed. Review the current version before sharing.')
      }
    }
    return { ...row, team, baseline, previousBaseline, reason }
  }))
  const canCreateEntry = skillRows.some(row => row.version?.versionId === undefined && row.version?.target.type === 'createLibraryEntry')
  const eligible = rows.filter(row => !row.reason)
  const readyTeams = new Set(eligible.map(row => row.team.id))
  const title = selected.length === 1 ? t('Share to Team') : t('Share {length} Skills with team', { length: selected.length })
  const availableTeams = teams.filter(team => (!preparedTarget || team.id === preparedTarget.teamId)
    && team.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const olderPreparation = !preparation && !draft && selected.length === 1
    ? orphanedSharePreparations(selected[0], jobs)[0] : undefined

  const remember = (next: Draft): void => {
    if (!space) return
    let drafts = confirmedDrafts.get(space)
    if (!drafts) { drafts = new Map(); confirmedDrafts.set(space, drafts) }
    if (next.batches.size) drafts.set(selectionKey, next)
    else drafts.delete(selectionKey)
    setDraft(next.batches.size ? next : undefined)
  }

  const submit = async (): Promise<void> => {
    if (!space || !userId || running.current || !matchesScope() || !supported || (!jobsReady && !draft)) return
    const next: Draft = draft ?? { userId, teamIds, preparation, batches: new Map() }
    const failed = new Map<string, string>()
    const done = new Set(submitted)
    if (!draft) {
      for (const row of skillRows) {
        const { id, version, skill } = row
        const destinations = eligible.filter(item => item.id === id)
        if (!version || !destinations.length) continue
        const live = useStore.getState().skills.find(item => cloudSelectionId(item) === id)
        if (live && (live.hasWorkingCopy || live.version !== skill.version
          || live.formalVersionId !== skill.formalVersionId || live.versionReceiptId !== skill.versionReceiptId
          || live.libraryEntryId !== skill.libraryEntryId || live.libraryAccountId !== skill.libraryAccountId
          || live.serverId !== skill.serverId || live.serverOwnerId !== skill.serverOwnerId
          || (version.versionId === undefined && version.payload.expectedGitHash
            && !live.versions.some(item => item.isCurrent && item.gitHash === version.payload.expectedGitHash)))) {
          failed.set(id, t('The saved version or team access changed. Review the current version before sharing.'))
          continue
        }
        const batch = shareBatch(destinations.flatMap(({ team, baseline, previousBaseline }) => {
          if (!team.membershipId) return []
          const submission = preparation
            ? resumeSharePreparation(preparation, version, team.id, team.membershipId, baseline?.state, previousBaseline)
            : createShareSubmission(version, team.id, team.membershipId, baseline?.state)
          return submission ? [submission] : []
        }))
        if (batch) next.batches.set(id, batch)
      }
    }
    running.current = true
    setSubmitting(true)
    remember(next)
    try {
      for (const [id, [primary, additional]] of next.batches) {
        if (!matchesScope()) return
        if ([primary, ...additional].some(({ intent }) => !useStore.getState().teams.some(team =>
          team.id === intent.teamId && team.membershipId === intent.membershipId))) {
          next.batches.delete(id)
          failed.set(id, t('Team access changed. Reopen sharing.'))
          continue
        }
        try {
          await submitShare(primary, additional, matchesScope, (share, others) => enqueueShareOperation(space, share, others),
            () => listOperationJobs(space))
          if (!matchesScope()) return
          done.add(id)
          next.batches.delete(id)
        } catch (error) {
          const outcome = shareAdmissionFailure(error, online)
          if (!outcome.retry) next.batches.delete(id)
          failed.set(id, t(outcome.message))
        } finally { refreshOperationJobs() }
      }
      if (matchesScope()) {
        remember(next)
        setSubmitted(done)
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
        {skillRows.map(({ id, skill, version, reason }) => <div key={id}>
          <div><strong>{skill.displayName}</strong>{(reason || failures.has(id)) && <small>{failures.get(id) ?? reason}</small>}</div>
          <span className="chip mono">{version?.label ?? (skill.version || '—')}</span>
        </div>)}
      </div>
      {preparation && <p className="modal-copy" role="status">{t('Version saved, not yet shared')}</p>}
      {olderPreparation && <p className="modal-copy" role="status">{t('A version was prepared earlier. Confirm the version and teams to share.')}</p>}
      {preparation && !draft && <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setPreparation(undefined); setTeamIds([]) }}>
        {t('Review current version')}
      </button>}
      {supported ? <>
        <label className="team-share-search"><Icon name="search" size={15} />
          <input autoFocus type="search" aria-label={t('Search teams')} placeholder={t('Search teams')} value={query}
            onChange={event => setQuery(event.target.value)} autoComplete="off" />
        </label>
        <div role="group" aria-label={t('Destination team')} className="team-share-destinations">
        {availableTeams.map(destination => {
          const selectedTeam = teamIds.includes(destination.id)
          const teamRows = rows.filter(row => row.team.id === destination.id)
          const shared = selected.every(skill => Boolean(skill.sharedTo?.[destination.id])) || (teamRows.length > 0
            && teamRows.every(row => row.baseline?.state.shared))
          const count = teamRows.filter(row => !row.reason).length
          const note = shared ? t('Already shared') : selectedTeam ? selected.length > 1
            ? t('{count} of {total} can be shared', { count, total: selected.length })
            : skillRows[0].reason ? undefined : teamRows[0]?.reason : undefined
          return <label className="marketplace-share-card" key={destination.id}>
            <TeamAvatar team={destination} />
            <span className="marketplace-share-copy"><b>{destination.name}</b>
              {note && <span>{note}</span>}
            </span>
            <input type="checkbox" checked={selectedTeam || shared} aria-label={destination.name}
              disabled={submitting || Boolean(draft) || shared || !destination.membershipId}
              onChange={event => {
                const checked = event.target.checked
                setTeamIds(ids => checked ? preparation ? [destination.id] : [...ids, destination.id] : ids.filter(id => id !== destination.id))
              }} />
          </label>
        })}
        {!teams.length ? <p className="modal-copy">{t('No teams available')}</p>
          : !availableTeams.length && <p className="modal-copy">{t('No matching teams')}</p>}
        </div>
      </> : <p className="modal-copy" role="status">{t(capabilities ? 'This server does not support exact version sharing.' : 'Connect to verify exact version sharing is available.')}</p>}
      {supported && canCreateEntry && <label className="team-share-entry-consent"><input type="checkbox" checked={allowEntryCreation}
        disabled={submitting || Boolean(draft)} onChange={event => setAllowEntryCreation(event.target.checked)} />{t('Add selected local Skills to my account library')}</label>}
      {supported && !jobsReady && <p role="status" className="modal-copy">{t('Checking queued shares…')}</p>}
      <p className="modal-copy">{t('Members can install this version. Keys are not shared automatically.')}</p>
      <div className="modal-actions">
        <button className="btn btn-ghost" disabled={submitting} onClick={onClose}>{t(draft ? 'Close' : 'Cancel')}</button>
        {online && (!jobsReady || inventoryFailed || Boolean(preflight?.failures.size)) && !submitting && <button className="btn btn-white" onClick={() => {
          refreshOperationJobs(); setAttempt(value => value + 1)
        }}>{t('Retry verification')}</button>}
        <button className="btn btn-obsidian" disabled={submitting || !supported || (!draft && (!jobsReady || !eligible.length))} onClick={() => void submit()}>
          <Icon name="share-2" size={12} />{t(submitting ? 'Queueing shares…' : draft ? 'Retry' : preparation ? 'Continue sharing' : 'Share')}
          {readyTeams.size > 0 && ` · ${readyTeams.size}`}
        </button>
      </div>
    </div>
  </FocusTrapDialog>
}
