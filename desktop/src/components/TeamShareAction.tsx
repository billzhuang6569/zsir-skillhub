import { useRef, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { t, useI18n } from '../lib/i18n.js'
import { sameSpace } from '../lib/api.js'
import { retryOperation, type OperationJob } from '../lib/operation-runner.js'
import { isShareJobForSkill, operationDisplayState, orphanedSharePreparations, preparationFor, retryableOperation, shareAttentionMessage } from '../lib/team-share-operation.js'
import { refreshOperationJobs, useOperationJobs, useOperationOnline } from '../lib/use-operation-jobs.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import MotionPresence from './MotionPresence.js'
import TeamShareDialog from './TeamShareDialog.js'

export default function TeamShareAction({ skill }: { skill: LocalSkill }) {
  useI18n()
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="btn btn-obsidian team-share-action" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="share-2" size={14} />{t('Share to Team')}
    </button>
    <MotionPresence>{open && <TeamShareDialog skills={[skill]} onClose={() => setOpen(false)} />}</MotionPresence>
  </>
}

export function PendingTeamShares({ skill, heading }: { skill: LocalSkill; heading?: boolean }) {
  useI18n()
  const teams = useStore(state => state.teams)
  const space = useStore(state => state.authSpace)
  const userId = useStore(state => state.currentUser?.id)
  const jobs = useOperationJobs()
  const online = useOperationOnline()
  const [open, setOpen] = useState<{ preparation?: OperationJob } | null>(null)
  const running = useRef(false)
  const [retrying, setRetrying] = useState(false)
  const recent = jobs.filter(job => job.intent.type === 'shareVersion'
    && !['complete', 'cancelled'].includes(job.phase)
    && teams.some(team => job.intent.type === 'shareVersion' && team.id === job.intent.teamId && team.membershipId === job.intent.membershipId)
    && isShareJobForSkill(job, skill, preparationFor(job, jobs)))
    .sort((left, right) => right.sequence - left.sequence)
  const orphan = orphanedSharePreparations(skill, jobs).find(job => {
    if (job.intent.type !== 'prepareVersion' || (job.intent.versionLabel !== skill.version && job.intent.versionLabel !== skill.formalLabel)) return false
    const target = job.intent.target.type === 'libraryEntry' ? job.intent.target.sharePreparation : undefined
    return !target || teams.some(team => team.id === target.teamId && team.membershipId === target.membershipId && !skill.sharedTo?.[team.id])
  })
  const retry = async (job: OperationJob): Promise<void> => {
    if (!space || running.current) return
    running.current = true
    setRetrying(true)
    try { await retryOperation(space, job.clientOperationId) }
    catch { if (sameSpace(space, useStore.getState().authSpace) && useStore.getState().currentUser?.id === userId) toast(t('Could not retry this task.'), 'error') }
    finally { refreshOperationJobs(); running.current = false; setRetrying(false) }
  }
  return <>
    {heading && (recent.length > 0 || orphan) && <div className="insp-sec-title"><span>{t('Pending share')}</span></div>}
    {recent.map(job => {
      if (job.intent.type !== 'shareVersion') return null
      const intent = job.intent
      const preparation = preparationFor(job, jobs)
      const status = operationDisplayState(job, preparation, online)
      const retryable = retryableOperation(job, preparation)
      const message = status === 'failed' ? shareAttentionMessage(job, preparation)
        : status === 'offline' ? 'Will resume when online' : status === 'verify' ? 'Checking the result before continuing…'
          : status === 'waiting' ? 'Waiting for this version to finish uploading.' : 'Sharing…'
      return <div key={job.clientOperationId} className="team-share-pending">
        <div><b>{teams.find(team => team.id === intent.teamId)?.name}</b><p role="status">{t(message)}</p></div>
        {status === 'failed' && <button type="button" className="btn btn-white btn-sm" disabled={retrying}
          onClick={() => retryable ? void retry(retryable) : setOpen({})}>{t(retryable ? 'Retry' : 'Review sharing')}</button>}
      </div>
    })}
    {orphan && <div className="team-share-pending">
      <div><b>{orphan.intent.type === 'prepareVersion' ? orphan.intent.versionLabel : skill.version}</b>
        <p role="status">{t('Version saved, not yet shared')}</p></div>
      <button type="button" className="btn btn-white btn-sm" onClick={() => setOpen({ preparation: orphan })}>{t('Continue sharing')}</button>
    </div>}
    <MotionPresence>{open && <TeamShareDialog skills={[skill]} resume={open.preparation} onClose={() => setOpen(null)} />}</MotionPresence>
  </>
}
