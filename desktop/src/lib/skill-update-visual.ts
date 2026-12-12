import type { LocalSkill } from '../store/index.js'
import { teamSkillHasUpdate } from './skill-library.ts'
import { isMarketplaceUpgrade } from './marketplace-state.ts'

/** A display hint only; acquisition permissions remain with the existing action. */
export function skillUpdateVersions(skill: LocalSkill): { current: string; next: string } | null {
  if (teamSkillHasUpdate(skill)) return { current: skill.acquisitionVersion || skill.version, next: skill.latestVersion }
  if (skill.marketplaceLocalVersion && isMarketplaceUpgrade(skill.version, skill.marketplaceLocalVersion)) {
    return { current: skill.marketplaceLocalVersion, next: skill.version }
  }
  if (skill.acquisitionSource === 'marketplace' && isMarketplaceUpgrade(skill.latestVersion, skill.acquisitionVersion || skill.version)) {
    return { current: skill.acquisitionVersion || skill.version, next: skill.latestVersion }
  }
  return null
}

export function bareVersion(value: string): string { return value.trim().replace(/^v(?=\d)/, '') }
