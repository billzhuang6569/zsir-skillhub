import type { LocalSkill } from '../store/index.js'
import { isNewerSkillVersion } from './skill-library.ts'
import { UNCLASSIFIED, taxonomyLabel } from './taxonomy.ts'

export function teamSkillCategories(skill: Pick<LocalSkill, 'category' | 'labels' | 'teamClassification'>, scoped = skill.teamClassification !== undefined): string[] {
  if (scoped) return [skill.teamClassification?.category?.id ?? (skill.teamClassification?.category ? `legacy:${skill.teamClassification.category.name}` : UNCLASSIFIED)]
  return [...new Set([skill.category, ...skill.labels].map(value => value?.trim()).filter((value): value is string => Boolean(value)))]
}

export function matchesTeamPortal(skill: LocalSkill, query: string, category: string, keysOnly: boolean, scoped = skill.teamClassification !== undefined): boolean {
  const needle = query.trim().toLocaleLowerCase()
  return (!needle || [skill.name, skill.displayName, skill.description, skill.authorName, skill.sharedBy?.displayName, skill.teamClassification?.category?.name, skill.teamClassification?.category ? taxonomyLabel(skill.teamClassification.category, 'en') : '', ...(skill.teamClassification?.tags.flatMap(tag => [tag.name, taxonomyLabel(tag, 'en')]) ?? []), ...teamSkillCategories(skill, scoped)].some(value => value?.toLocaleLowerCase().includes(needle)))
    && (!category || teamSkillCategories(skill, scoped).includes(category))
    && (!keysOnly || (skill.teamEnvDeps ?? skill.envDeps).some(dep => dep.required))
}

/** Use real install signals; old Servers without them get a stable name/id order. */
export function teamSpotlight(skills: readonly LocalSkill[]): { top: LocalSkill[]; recent: LocalSkill[] } {
  const stable = (a: LocalSkill, b: LocalSkill): number => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id, 'en')
  const stamp = (skill: LocalSkill): number => {
    const values = [skill.updatedAt, skill.sharedAt, skill.createdAt].map(value => Date.parse(value ?? '')).filter(Number.isFinite)
    return values.length ? Math.max(...values) : 0
  }
  return {
    top: [...skills].sort((a, b) => (b.installCount || 0) - (a.installCount || 0) || Number(Boolean(b.localPath)) - Number(Boolean(a.localPath)) || stable(a, b)).slice(0, 3),
    recent: [...skills].sort((a, b) => stamp(b) - stamp(a) || (isNewerSkillVersion(b.latestVersion || b.version, a.latestVersion || a.version) ? 1 : isNewerSkillVersion(a.latestVersion || a.version, b.latestVersion || b.version) ? -1 : stable(a, b))).slice(0, 3),
  }
}
