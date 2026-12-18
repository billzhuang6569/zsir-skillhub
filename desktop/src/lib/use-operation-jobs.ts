import { useEffect } from 'react'
import { create } from 'zustand'
import { useStore } from '../store/index.js'
import { apiGetTeams, sameSpace } from './api.js'
import { listenOperationChanges, listOperationJobs, wakeOperations, type OperationJob } from './operation-runner.js'
import { confirmedShare } from './team-share-operation.js'
import type { SpaceHandle } from './tauri.js'
import { captureSessionScope, sessionScopeMatches, useSessionEpoch } from './session-scope.js'

const noJobs: readonly OperationJob[] = []
const useJobs = create<{ space: SpaceHandle | null; epoch: number; jobs: readonly OperationJob[]; ready: boolean; online: boolean }>(() => ({
  space: null,
  epoch: -1,
  jobs: noJobs,
  ready: false,
  online: typeof navigator === 'undefined' || navigator.onLine,
}))
const refreshEvent = 'skillhub-operation-jobs-refresh'

export function refreshOperationJobs(): void {
  window.dispatchEvent(new Event(refreshEvent))
}

export function useOperationJobs(): readonly OperationJob[] {
  const space = useStore(state => state.spacePending || !state.currentUser ? null : state.authSpace)
  const epoch = useSessionEpoch()
  return useJobs(state => state.epoch === epoch && sameSpace(state.space, space) ? state.jobs : noJobs)
}

export function useOperationJobsReady(): boolean {
  const space = useStore(state => state.spacePending || !state.currentUser ? null : state.authSpace)
  const epoch = useSessionEpoch()
  return useJobs(state => state.ready && state.epoch === epoch && sameSpace(state.space, space))
}

export function useOperationOnline(): boolean {
  return useJobs(state => state.online)
}

/** One listener for every surface, fenced against stale reads during a session change. */
export function useOperationJobPolling(): void {
  const space = useStore(state => state.spacePending || !state.currentUser ? null : state.authSpace)
  const epoch = useSessionEpoch()
  useEffect(() => {
    const session = captureSessionScope()
    useJobs.setState({ space, epoch, jobs: noJobs, ready: false })
    let active = true
    let readSequence = 0
    const observed = new Set<string>()
    let loaded = false
    const current = (): boolean => active && epoch === session.epoch && sessionScopeMatches(session)
    const refresh = (): void => {
      if (!space || !current()) return
      const read = ++readSequence
      void listOperationJobs(space).then(jobs => {
        if (read !== readSequence || !current()) return
        useJobs.setState({ jobs, ready: true })
        const complete = jobs.filter(job => confirmedShare(job) && !observed.has(job.clientOperationId))
        complete.forEach(job => observed.add(job.clientOperationId))
        if (complete.length && (loaded || complete.some(job => Date.now() - (job.firstDispatchAtMs ?? 0) < 30_000))) {
          window.dispatchEvent(new Event('skillhub:refresh-team-shares'))
          void apiGetTeams(space).then(teams => { if (current()) useStore.getState().setTeams(teams) }).catch(() => {})
        }
        loaded = true
      }).catch(() => { /* Native state is authoritative. Keep the last scoped read on temporary failure. */ })
    }
    const network = (event?: Event): void => {
      useJobs.setState({ online: navigator.onLine })
      if (event?.type === 'online' && space && current()) void wakeOperations(space).catch(() => {})
      refresh()
    }
    const subscription = space ? listenOperationChanges(space, refresh).then(unlisten => {
      if (active) refresh()
      return unlisten
    }).catch(() => { refresh(); return undefined }) : undefined
    network()
    window.addEventListener('online', network)
    window.addEventListener('offline', network)
    window.addEventListener('focus', refresh)
    window.addEventListener(refreshEvent, refresh)
    return () => {
      active = false
      void subscription?.then(unlisten => unlisten?.())
      window.removeEventListener('online', network)
      window.removeEventListener('offline', network)
      window.removeEventListener('focus', refresh)
      window.removeEventListener(refreshEvent, refresh)
    }
  }, [space, epoch])
}
