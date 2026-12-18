import { invoke } from '@tauri-apps/api/core'
import { useStore } from '../store/index.js'
import { withDeploymentStates } from './deployment-skills.js'
import { captureSessionScope, sessionScopeMatches, type SessionScope } from './session-scope.js'

export type DeploymentIntent = 'unset' | 'enabled' | 'disabled'
export type DeploymentState = 'active' | 'missing_link' | 'disabled_residual' | 'waiting_for_agent' | 'unmanaged_only' | 'unmanaged_conflict' | 'off' | 'pending_download' | 'projection_broken'
export type DeploymentRow = { assetKey: string; skillId: string; agentKey: string; slot: string; intent: DeploymentIntent; state: DeploymentState; error: string | null }
export type DevicePolicy = { autoEnableMode: 'library_only' | 'default_agents'; defaultAgents: string[] }
export type DeploymentSnapshot = { generation: number; devicePolicy: DevicePolicy; rows: DeploymentRow[] }
export type AccountSwitchReport = { skillsCount: number; activeLinksCount: number; waitingCount: number; conflictsCount: number; pendingDownloadCount: number; refreshRunningAgents: boolean; generation: number }
export type DeploymentFilter = 'All' | 'Enabled' | 'Attention' | 'Off'

export function attention(row: DeploymentRow): boolean {
  return ['missing_link', 'disabled_residual', 'unmanaged_conflict', 'projection_broken', 'pending_download'].includes(row.state)
}
export function filteredDeployments(rows: DeploymentRow[], agent: string, filter: DeploymentFilter, query: string): DeploymentRow[] {
  const search = query.trim().toLowerCase()
  return rows.filter(row => row.agentKey === agent && row.skillId.toLowerCase().includes(search)
    && (filter === 'All' || (filter === 'Enabled' ? row.intent === 'enabled' : filter === 'Attention' ? attention(row) : row.intent !== 'enabled')))
}
export function deploymentBatchScope(visible: DeploymentRow[], selected: ReadonlySet<string>): string[] {
  const subset = visible.filter(row => selected.has(row.assetKey))
  return (subset.length ? subset : visible).map(row => row.skillId)
}
export function acceptDeployments(snapshot: DeploymentSnapshot, expectedSpace: ReturnType<typeof useStore.getState>['activeSpace']): void {
  const state = useStore.getState()
  if (state.activeSpace !== expectedSpace || state.spacePending || (expectedSpace && expectedSpace.generation !== snapshot.generation)) return
  let teamsChanged = false
  const teamSkills = Object.fromEntries(Object.entries(state.teamSkills ?? {}).map(([id, skills]) => {
    const next = withDeploymentStates(skills, snapshot)
    teamsChanged ||= next !== skills
    return [id, next]
  }))
  useStore.setState({ deployments: snapshot, skills: withDeploymentStates(state.skills, snapshot),
    teamSkills: teamsChanged ? teamSkills : state.teamSkills,
    marketplaceSkills: withDeploymentStates(state.marketplaceSkills ?? [], snapshot),
  })
}
const snapshots = new Map<string, Promise<void>>()
let revision = 0
let writing = 0
let writeTail: Promise<unknown> = Promise.resolve()
function writeDeployment<T>(operation: () => Promise<T>): Promise<T> {
  writing++
  revision++
  snapshots.clear()
  const request = writeTail.catch(() => {}).then(operation).finally(() => {
    writing--
    revision++
    snapshots.clear()
  })
  writeTail = request
  return request
}
export function refreshDeployments(repair = false): Promise<void> {
  if (repair) {
    const space = useStore.getState().activeSpace
    return writeDeployment(async () => {
      if (useStore.getState().activeSpace !== space) return
      acceptDeployments(await invoke<DeploymentSnapshot>('deployment_reconcile', { dryRun: false }), space)
    })
  }
  if (writing) return writeTail.catch(() => {}).then(() => refreshDeployments())
  const started = revision
  const space = useStore.getState().activeSpace
  const identity = JSON.stringify([space?.spaceId, space?.generation, useStore.getState().currentUser?.id])
  const pending = snapshots.get(identity)
  if (pending) return pending
  const request = invoke<DeploymentSnapshot>('deployment_snapshot', {})
    .then(snapshot => { if (started === revision && !writing) acceptDeployments(snapshot, space) })
    .finally(() => { if (snapshots.get(identity) === request) snapshots.delete(identity) })
  snapshots.set(identity, request)
  return request
}
export async function batchDeployments(skillIds: string[], agents: string[], enabled: boolean, scope: SessionScope = captureSessionScope()): Promise<DeploymentSnapshot> {
  const space = scope.space
  if (!space) throw new Error('Workspace is not ready. Try again.')
  return writeDeployment(async () => {
    if (!sessionScopeMatches(scope)) throw new Error('Workspace changed. Result discarded.')
    const snapshot = await invoke<DeploymentSnapshot>('deployment_batch', { space, skillIds, agents, enabled })
    if (!sessionScopeMatches(scope) || snapshot.generation !== space.generation) throw new Error('Workspace changed. Result discarded.')
    // A batch returns only the pairs it reconciled; retain unrelated observations.
    const changed = new Set(snapshot.rows.map(row => JSON.stringify([row.skillId, row.agentKey])))
    const previous = useStore.getState().deployments
    acceptDeployments({ ...snapshot, rows: [...(previous?.rows ?? []).filter(row => !changed.has(JSON.stringify([row.skillId, row.agentKey]))), ...snapshot.rows] }, space)
    return snapshot
  })
}
export async function setDevicePolicy(policy: DevicePolicy): Promise<void> {
  await invoke<DevicePolicy>('deployment_set_policy', { policy })
  await refreshDeployments()
}
