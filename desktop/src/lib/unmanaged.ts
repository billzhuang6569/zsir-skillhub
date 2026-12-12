import type { UnmanagedSkill } from './tauri.ts'
import { isGenericLocalSkill } from './skill-library.ts'
export function matchesUnmanaged(skill: UnmanagedSkill, query: string, agent: string): boolean {
  const needle = query.trim().toLocaleLowerCase()
  return (!needle || [skill.name, skill.displayName, skill.localPath, ...skill.sources.flatMap(source => [source.agentKey, source.agentName])].some(value => value.toLocaleLowerCase().includes(needle)))
    && (!agent || (agent === 'generic' ? isGenericLocalSkill(skill) : skill.sources.some(source => source.agentKey === agent)))
}
export function ignoredUnmanagedKey(spaceId: string, userId: string | null): string { return `skillhub.unmanaged.ignored.v1:${JSON.stringify([spaceId, userId ?? 'guest'])}` }
export function readIgnoredPaths(storage: Pick<Storage, 'getItem'> | null, key: string): string[] {
  try { const value: unknown = JSON.parse(storage?.getItem(key) ?? '[]'); return Array.isArray(value) ? [...new Set(value.filter((path): path is string => typeof path === 'string' && path.length > 0 && path.length < 32768))].slice(0, 5000) : [] } catch { return [] }
}
