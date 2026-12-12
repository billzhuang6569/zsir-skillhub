import type { LocalSkill } from '../store/index.js'
import type { DeploymentSnapshot } from './deployments.js'
import { matchesDeploymentAgents, skillDeploymentRows } from './deployment-skills.ts'

export function agentToggleState(skills: LocalSkill[], agent: string, snapshot: DeploymentSnapshot | null): { checked: boolean; mixed: boolean; blocked: boolean } {
  const enabled = skills.filter(skill => matchesDeploymentAgents(skill, [agent], snapshot)).length
  return {
    checked: skills.length > 0 && enabled === skills.length,
    mixed: enabled > 0 && enabled < skills.length,
    blocked: !skills.length || skills.some(skill => {
      const rows = skillDeploymentRows(skill, snapshot).filter(row => row.agentKey === agent)
      return skill.isSystem || !skill.localPath || Boolean(skill.cloudDownload)
        || (rows.length ? rows.some(row => ['unmanaged_conflict', 'projection_broken', 'disabled_residual'].includes(row.state)) : skill.agents[agent] === 'broken')
    }),
  }
}
