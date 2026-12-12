import { invoke } from '@tauri-apps/api/core'
import { useStore } from '../store/index.js'
import { withDeploymentStates } from './deployment-skills.js'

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
  useStore.setState({ deployments: snapshot, skills: withDeploymentStates(state.skills, snapshot) })
}
export async function refreshDeployments(repair = false): Promise<void> {
  const space = useStore.getState().activeSpace
  const snapshot = await invoke<DeploymentSnapshot>(repair ? 'deployment_reconcile' : 'deployment_snapshot', repair ? { dryRun: false } : {})
  acceptDeployments(snapshot, space)
}
export async function batchDeployments(skillIds: string[], agents: string[], enabled: boolean): Promise<DeploymentSnapshot> {
  const space = useStore.getState().activeSpace
  if (!space) throw new Error('Workspace is not ready. Try again.')
  const snapshot = await invoke<DeploymentSnapshot>('deployment_batch', { space, skillIds, agents, enabled })
  if (useStore.getState().activeSpace !== space || useStore.getState().spacePending || snapshot.generation !== space.generation) throw new Error('Workspace changed. Result discarded.')
  acceptDeployments(snapshot, space)
  return snapshot
}
export async function setDevicePolicy(policy: DevicePolicy): Promise<void> {
  await invoke<DevicePolicy>('deployment_set_policy', { policy })
  await refreshDeployments()
}
