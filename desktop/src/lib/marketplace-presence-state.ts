import type { LocalSkill } from '../store/index.js'

export function marketplaceManagedListingIds(skills: LocalSkill[]): string[] {
  return [...new Set(skills.flatMap((skill) => (
    skill.localPath && skill.serverId && skill.acquisitionSource === 'marketplace' ? [skill.serverId] : []
  )))].sort()
}

/** Legacy snapshots replace the whole device set; never split them into pages. */
export function marketplacePresenceBatches(ids: string[], deltaSupported: boolean): string[][] {
  if (ids.length <= 500) return [ids]
  if (!deltaSupported) return []
  return Array.from({ length: Math.ceil(ids.length / 500) }, (_, index) => ids.slice(index * 500, (index + 1) * 500))
}
