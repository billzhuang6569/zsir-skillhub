import type { LocalSkill } from '../store/index.js'
import type { DeploymentSnapshot } from './deployments.js'

type SkillIdentity = Pick<LocalSkill, 'id' | 'libraryEntryId' | 'marketplaceLocalId'>
type Row = DeploymentSnapshot['rows'][number]
export type DeploymentCounts = { active: number; desired: number; missing: number; conflicts: number; broken: number; waiting: number; pendingDl: number; attention: number }
type DeploymentIndex = { byAsset: Map<string, Row[]>; bySkill: Map<string, Row[]>; byLocalSkill: Map<string, Row[]>; byAgent: Map<string, Row[]>; counts: Map<string, DeploymentCounts> }
const indexes = new WeakMap<DeploymentSnapshot, DeploymentIndex>()
const emptyRows: Row[] = []
export const emptyDeploymentCounts: DeploymentCounts = { active: 0, desired: 0, missing: 0, conflicts: 0, broken: 0, waiting: 0, pendingDl: 0, attention: 0 }

/** A snapshot is immutable: each row is indexed once for all list consumers. */
export function deploymentIndex(snapshot: DeploymentSnapshot): DeploymentIndex {
  const known = indexes.get(snapshot)
  if (known) return known
  const index: DeploymentIndex = { byAsset: new Map(), bySkill: new Map(), byLocalSkill: new Map(), byAgent: new Map(), counts: new Map() }
  const add = (map: Map<string, Row[]>, key: string, row: Row): void => {
    const group = map.get(key)
    if (group) group.push(row)
    else map.set(key, [row])
  }
  for (const row of snapshot.rows) {
    add(index.byAsset, row.assetKey, row)
    add(index.bySkill, row.skillId, row)
    if (row.assetKey === `local:${row.skillId}`) add(index.byLocalSkill, row.skillId, row)
    add(index.byAgent, row.agentKey, row)
    const counts = index.counts.get(row.agentKey) ?? { ...emptyDeploymentCounts }
    counts.active += Number(row.state === 'active')
    counts.desired += Number(row.intent === 'enabled')
    counts.missing += Number(row.state === 'missing_link')
    counts.conflicts += Number(row.state === 'unmanaged_conflict')
    counts.broken += Number(row.state === 'projection_broken')
    counts.waiting += Number(row.state === 'waiting_for_agent')
    counts.pendingDl += Number(row.state === 'pending_download')
    counts.attention += Number(['missing_link', 'disabled_residual', 'unmanaged_conflict', 'projection_broken', 'pending_download'].includes(row.state))
    index.counts.set(row.agentKey, counts)
  }
  indexes.set(snapshot, index)
  return index
}

export function skillDeploymentRows(skill: SkillIdentity, snapshot: DeploymentSnapshot | null): DeploymentSnapshot['rows'] {
  if (!snapshot) return emptyRows
  const index = deploymentIndex(snapshot)
  const entry = skill.libraryEntryId ? index.byAsset.get(`entry:${skill.libraryEntryId}`) : undefined
  return entry?.length ? entry : (skill.libraryEntryId ? index.byLocalSkill : index.bySkill).get(skill.marketplaceLocalId ?? skill.id) ?? emptyRows
}

/** The deployment ledger owns projection state; file scans only supply a fallback. */
export function withDeploymentStates<T extends SkillIdentity & Pick<LocalSkill, 'agents'>>(skills: T[], snapshot: DeploymentSnapshot | null): T[] {
  if (!snapshot) return skills
  let changed = false
  const next = skills.map(skill => {
    const rows = skillDeploymentRows(skill, snapshot)
    if (!rows.length) return skill
    let agents = skill.agents
    for (const row of rows) {
      const status = row.state === 'active' ? 'on' : row.state === 'projection_broken' ? 'broken' : 'off'
      if (agents[row.agentKey] === status) continue
      if (agents === skill.agents) agents = { ...agents }
      agents[row.agentKey] = status
    }
    if (agents === skill.agents) return skill
    changed = true
    return { ...skill, agents }
  })
  return changed ? next : skills
}

/** Multiple Agent selections form a union, intersected with the page's other filters. */
export function matchesDeploymentAgents(skill: SkillIdentity & Pick<LocalSkill, 'agents'>, selected: readonly string[], snapshot: DeploymentSnapshot | null): boolean {
  if (!selected.length) return true
  const current = withDeploymentStates([skill], snapshot)[0]
  return selected.some(key => current.agents[key] === 'on')
}
