import { useStore } from '../store/index.js'
import { getInstalledAgents, type AgentInfo } from './tauri.js'
import { runLatestAgentDetection, type AgentDetectionResult } from './agent-detection-state.js'

export async function refreshAgentCapabilities(
  detect: () => Promise<AgentInfo[]> = getInstalledAgents,
): Promise<AgentDetectionResult<AgentInfo[]>> {
  return runLatestAgentDetection(
    detect,
    (agents) => { lastDetectionAt = Date.now(); useStore.getState().setAgentCapabilities(agents) },
    (status) => useStore.getState().setAgentDetectionStatus(status),
  )
}

/** Agent probing scans the filesystem; navigation reuses a recent result instead of re-probing. */
export const AGENT_DETECTION_MAX_AGE_MS = 30_000
let lastDetectionAt = 0

export async function refreshAgentCapabilitiesIfStale(
  maxAgeMs: number = AGENT_DETECTION_MAX_AGE_MS,
  now: () => number = Date.now,
): Promise<AgentDetectionResult<AgentInfo[]>> {
  const state = useStore.getState()
  if (state.agentDetectionStatus === 'success' && state.agentCapabilities.length && now() - lastDetectionAt < maxAgeMs) {
    return { status: 'success', value: state.agentCapabilities }
  }
  const result = await refreshAgentCapabilities()
  if (result.status === 'success') lastDetectionAt = now()
  return result
}
