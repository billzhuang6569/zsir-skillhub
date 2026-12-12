import { t } from './i18n.ts'
import type { AgentInfo } from './tauri.js'

/**
 * Names of every detected Agent that reads the same projection folder as
 * `key` (including itself), or `[]` when that folder belongs to one Agent.
 * Disabling one of them removes the shared projection for all of them, so the
 * UI names the whole group before the click instead of behind a confirm.
 */
export function sharedProjectionAgents(key: string, agents: AgentInfo[]): string[] {
  const agent = agents.find((item) => item.key === key)
  if (!agent?.dir) return []
  const shared = agents.filter((item) => item.dir === agent.dir).map((item) => item.name)
  return shared.length > 1 ? shared : []
}

/** Accessible label and tooltip of an installed Agent button: the click disables directly. */
export function disableAgentLabel(name: string, sharedWith: string[]): string {
  return sharedWith.length > 1
    ? t("{name} is installed. Click to disable ({value2} share a folder and will all be disabled)", { name: name, value2: sharedWith.join(', ') })
    : t("{name} is installed. Click to disable", { name: name })
}

/** Toast after a direct disable; the undo re-enables the same Agent. */
export function disabledToastMessage(name: string, sharedWith: string[]): string {
  return sharedWith.length > 1
    ? t("Disabled for {value} (shared folder). Still in SkillHub.", { value: sharedWith.join(', ') })
    : t("Disabled for {name}. Still in SkillHub.", { name: name })
}

/** Inline note listing shared projection folders among the installed Agents. */
export function sharedProjectionNote(installedKeys: string[], agents: AgentInfo[]): string | null {
  const groups = new Set<string>()
  for (const key of installedKeys) {
    const shared = sharedProjectionAgents(key, agents)
    if (shared.length > 1) groups.add(shared.join(', '))
  }
  if (groups.size === 0) return null
  return t("{value} share a folder. Disabling one disables the others.", { value: Array.from(groups).join('; ') })
}
