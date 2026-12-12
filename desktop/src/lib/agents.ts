import { t } from './i18n.ts'
export const AGENT_KEYS = ['claude', 'codex', 'workbuddy', 'workbuddy-ai', 'doubao', 'cursor', 'opencode', 'openclaw', 'gemini', 'trae'] as const

export const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'ChatGPT',
  workbuddy: 'WorkBuddy',
  'workbuddy-ai': 'WorkBuddy AI',
  doubao: 'Doubao',
  cursor: 'Cursor',
  // Kept for previously stored server metadata; native clients no longer
  // expose this historical pseudo-Agent as an install target.
  'agent-skills': 'Universal Agent Skills',
  opencode: 'OpenCode',
  openclaw: 'OpenClaw',
  gemini: 'Gemini CLI',
  trae: 'Trae',
}

export function agentDisplayName(key: string): string {
  return AGENT_NAMES[key] ?? key
}

export function emptyAgentStates(): Record<string, 'on' | 'off' | 'broken' | null> {
  return Object.fromEntries(AGENT_KEYS.map((key) => [key, null]))
}

export function orderedAgentEntries<T>(states: Record<string, T>): [string, T][] {
  const order = new Map<string, number>(AGENT_KEYS.map((key, index) => [key, index]))
  return (Object.entries(states) as [string, T][])
    .sort(([left], [right]) => (order.get(left) ?? Number.MAX_SAFE_INTEGER) - (order.get(right) ?? Number.MAX_SAFE_INTEGER))
}

/** Reads the per-device list of detected Agents the user hid from Skill cards. */
export function parseHiddenCardAgents(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return Array.from(new Set(parsed.filter((key): key is string => typeof key === 'string' && key.length > 0)))
  } catch {
    return []
  }
}

/**
 * Agents shown as quick toggles on a Skill card: every detected Agent the
 * user has not hidden. Hiding is only a display preference, so an Agent that
 * currently holds this Skill (installed or broken) always stays visible.
 */
export function cardAgentOptions<T extends { key: string; detected: boolean; skillsStatus?: string }>(
  agents: readonly T[],
  skillAgents: Record<string, 'on' | 'off' | 'broken' | null>,
  hiddenKeys: readonly string[],
): T[] {
  const hidden = new Set(hiddenKeys)
  return agents.filter((agent) => {
    if (!agent.detected) return false
    const status = skillAgents[agent.key]
    if (status === 'on' || status === 'broken') return true
    // 目录未确认时原生端拒绝写入，不提供新的快捷安装入口。
    return agentAcceptsSkillWrites(agent) && !hidden.has(agent.key)
  })
}

export function activeAgentEntries(
  states: Record<string, 'on' | 'off' | 'broken' | null>,
): [string, 'on' | 'broken'][] {
  return orderedAgentEntries(states)
    .filter((entry): entry is [string, 'on' | 'broken'] => (
      entry[1] === 'on' || entry[1] === 'broken'
    ))
}

type AgentDetectionView = {
  detected: boolean
  detectionSource: 'application' | 'cli' | 'none'
  detectionState?: 'detected' | 'notFound' | 'incomplete'
  detectionIssues?: string[]
  skillsStatus?: string
}

/** Settings status label: only native `incomplete` shows Partial detection; write admission stays unchanged. */
export function agentStateLabel(agent: AgentDetectionView): string {
  if (!agent.detected) return agent.detectionState === 'incomplete' ? t("Partial detection") : t("Not detected")
  return agent.detectionSource === 'application' ? t("App detected") : t("CLI detected")
}

/** Detection diagnostics shown on hover only when issues exist. */
export function agentStateTitle(agent: AgentDetectionView): string | undefined {
  const issues = agent.detectionIssues ?? []
  if (issues.length === 0) return undefined
  const lead = !agent.detected
    ? t("Some detection sources failed to read:")
    : agent.skillsStatus === 'unconfirmed' ? t("Detected, with warnings:") : t("Detected, though some sources failed to read:")
  return [lead, ...issues].join('\n')
}

/** Shared hint when the native layer marks a skill root as `unconfirmed`. */
export const UNCONFIRMED_SKILL_ROOT_HINT = 'Skill directory unconfirmed: custom directory override (such as CODEX_HOME) is set; default folder writes are disabled.'

/** 与原生 `admits_skill_writes` 一致：已检测且 Skill 目录未被覆盖变量置为未确认。 */
export function agentAcceptsSkillWrites(agent: { detected: boolean; skillsStatus?: string }): boolean {
  return agent.detected && agent.skillsStatus !== 'unconfirmed'
}
