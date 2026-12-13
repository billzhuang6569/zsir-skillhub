import type { LocalSkill } from '../store/index.js'
import type { DeploymentSnapshot } from './deployments.js'

type SkillIdentity = Pick<LocalSkill, 'id' | 'libraryEntryId' | 'marketplaceLocalId'>

export function skillDeploymentRows(skill: SkillIdentity, snapshot: DeploymentSnapshot | null): DeploymentSnapshot['rows'] {
  const rows = snapshot?.rows ?? []
  const entry = skill.libraryEntryId ? rows.filter(row => row.assetKey === `entry:${skill.libraryEntryId}`) : []
  return entry.length ? entry : rows.filter(row => row.skillId === (skill.marketplaceLocalId ?? skill.id)
    && (!skill.libraryEntryId || row.assetKey === `local:${row.skillId}`))
}

/** The deployment ledger owns projection state; file scans only supply a fallback. */
export function withDeploymentStates<T extends SkillIdentity & Pick<LocalSkill, 'agents'>>(skills: T[], snapshot: DeploymentSnapshot | null): T[] {
  if (!snapshot) return skills
  return skills.map(skill => {
    const rows = skillDeploymentRows(skill, snapshot)
    if (!rows.length) return skill
    const agents = { ...skill.agents }
    for (const row of rows) agents[row.agentKey] = row.state === 'active' ? 'on' : row.state === 'projection_broken' ? 'broken' : 'off'
    return { ...skill, agents }
  })
}

/** Multiple Agent selections form a union, intersected with the page's other filters. */
export function matchesDeploymentAgents(skill: SkillIdentity & Pick<LocalSkill, 'agents'>, selected: readonly string[], snapshot: DeploymentSnapshot | null): boolean {
  if (!selected.length) return true
  const current = withDeploymentStates([skill], snapshot)[0]
  return selected.some(key => current.agents[key] === 'on')
}
