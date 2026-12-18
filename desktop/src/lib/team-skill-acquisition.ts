import type { LocalSkill } from '../store/index.ts'
import { apiDownloadSkillPackage } from './api.ts'
import { currentSpace, importSkillPackage, syncUnifiedKeys, type SpaceHandle } from './tauri.ts'
import { hydrateDownloadedSkill, remoteManagedSkillId } from './skills.ts'

export function refreshTeamSkillKeys(skill: LocalSkill, space: SpaceHandle | null, userId?: string): void {
  if (skill.teamSharedFrom && userId && space) {
    void syncUnifiedKeys(space, userId).catch(() => { /* surfaced in Keys */ })
  }
}

/** Download into SkillHub only. Agent projection remains an explicit separate action. */
export async function acquireTeamSkill(skill: LocalSkill, userId: string, teamId: string, space?: SpaceHandle): Promise<LocalSkill> {
  if (skill.localPath) return skill
  if (!skill.serverId || !skill.serverOwnerId || !userId) throw new Error('Team Skill ownership information is missing. Refresh and try again.')
  const expectedSpace = space ?? await currentSpace()
  const requireExpectedSpace = async (): Promise<void> => {
    const active = await currentSpace()
    if (active.spaceId !== expectedSpace.spaceId || active.generation !== expectedSpace.generation) throw new Error('Space or account switched; previous request discarded.')
  }
  const data = await apiDownloadSkillPackage(skill.serverId, expectedSpace, teamId)
  await requireExpectedSpace()
  const imported = await importSkillPackage({
    skillId: remoteManagedSkillId(skill.name, skill.serverId), name: skill.name,
    packageBase64: data.base64, expectedSha256: data.sha256,
    sourceVersionId: data.versionId,
    serverId: skill.serverId, serverOwnerId: skill.serverOwnerId,
    displayName: skill.displayName, description: skill.description, sourceUrl: skill.sourceUrl,
    category: skill.category, labels: skill.labels, version: data.version,
    teamId, teamIds: [teamId], isOwn: skill.isOwn,
    acquisitionSource: 'team', acquiredByUserId: userId,
    installCount: skill.installCount + 1, createdAt: skill.createdAt, updatedAt: skill.updatedAt,
    triggerScenarios: skill.fitScenarios ?? [], compatibleAgents: skill.compatibleAgents,
    envDependencies: skill.envDeps.map(dependency => ({ ...dependency, sharedTeams: dependency.sharedTeams ?? [] })),
  }, expectedSpace)
  await requireExpectedSpace()
  void syncUnifiedKeys(expectedSpace, userId).catch(() => { /* visible in the unified keys state; acquisition remains successful */ })
  return hydrateDownloadedSkill({ ...skill, teamSharedFrom: teamId }, imported)
}
