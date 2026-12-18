import { useRef, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { t, useI18n } from '../lib/i18n.js'
import { sameSpace } from '../lib/api.js'
import { retryOperation } from '../lib/operation-runner.js'
import { isShareJobForSkill, operationDisplayState, preparationFor, retryableOperation } from '../lib/team-share-operation.js'
import { refreshOperationJobs, useOperationJobs, useOperationOnline } from '../lib/use-operation-jobs.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import MotionPresence from './MotionPresence.js'
import TeamShareDialog from './TeamShareDialog.js'

export default function TeamShareAction({ skill }: { skill: LocalSkill }) {
  useI18n()
  const teams = useStore(state => state.teams)
  const space = useStore(state => state.authSpace)
  const userId = useStore(state => state.currentUser?.id)
  const jobs = useOperationJobs()
  const online = useOperationOnline()
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const running = useRef(false)
  const [retrying, setRetrying] = useState(false)
  const recent = jobs.filter(job => job.intent.type === 'shareVersion'
    && !['complete', 'cancelled'].includes(job.phase)
    && teams.some(team => job.intent.type === 'shareVersion' && team.id === job.intent.teamId && team.membershipId === job.intent.membershipId)
    && isShareJobForSkill(job, skill, preparationFor(job, jobs)))
    .sort((left, right) => right.sequence - left.sequence)
  const job = recent[0]
  const preparation = job && preparationFor(job, jobs)
  const status = job && operationDisplayState(job, preparation, online)
  const retryable = job && retryableOperation(job, preparation)
  const shared = teams.filter(team => skill.sharedTo?.[team.id])
  const sharedLabel = shared.length === 1 ? t('Shared to {team}', { team: shared[0].name }) : t('Shared')
  const disabled = retrying || status === 'working' || status === 'waiting' || status === 'offline' || status === 'verify'
  const retry = async (): Promise<void> => {
    if (!space || !retryable || running.current) return
    running.current = true
    setRetrying(true)
    try { await retryOperation(space, retryable.clientOperationId) }
    catch { if (sameSpace(space, useStore.getState().authSpace) && useStore.getState().currentUser?.id === userId) toast(t('Could not retry this task.'), 'error') }
    finally { refreshOperationJobs(); running.current = false; setRetrying(false) }
  }
  return <>
    <button type="button" ref={button} className={`btn team-share-action ${retryable ? 'btn-obsidian' : 'btn-white'}`}
      aria-disabled={disabled || undefined} aria-live="polite"
      aria-label={!job && shared.length ? `${sharedLabel} · ${t('Share to another team')}` : undefined}
      onClick={() => {
        if (disabled) return
        if (retryable) void retry()
        else setOpen(true)
      }}>
      <Icon name={retryable ? 'rotate-ccw' : status === 'failed' ? 'alert-circle' : status === 'offline' ? 'cloud' : disabled ? 'clock' : shared.length ? 'check' : 'share-2'} size={13} />
      {!job && shared.length ? sharedLabel : t(retrying ? 'Sharing…' : status === 'offline' ? 'Waiting for connection' : status === 'failed'
        ? retryable ? 'Share incomplete · Retry' : 'Review sharing' : disabled ? 'Sharing…' : 'Share to Team')}
      {!job && shared.length > 0 && <Icon name="chevron-down" size={12} />}
    </button>
    <MotionPresence>{open && <TeamShareDialog skills={[skill]} onClose={() => { setOpen(false); button.current?.focus() }} />}</MotionPresence>
  </>
}
