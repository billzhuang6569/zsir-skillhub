import { createHash } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { requireCardAuthorship } from './skill-cards.js'

type TargetReader = Pick<Prisma.TransactionClient, 'libraryEntry' | 'skill' | 'teamMember' | 'skillVersion' | 'cardGrant'>

export type SkillOperationTarget =
  | { kind: 'author'; skillId: string }
  | { kind: 'entry'; entryId: string; expectedRevision: number; expectedAuthorSkillId: string | null }

type ResolvedTarget =
  | { kind: 'author'; skillId: string }
  | { kind: 'entry'; entryId: string; revision: number; skillId: string | null }

type ShareVersion = Prisma.SkillVersionGetPayload<{
  select: { id: true; version: true; cardSha256: true; packageSha256: true; packageData: true; envDependencies: true }
}>
type TeamShareTarget = {
  target: ResolvedTarget
  team: { id: string; name: string; dissolvedAt: Date | null }
  version: ShareVersion
}

type TargetErrorCode =
  | 'SKILL_NOT_FOUND' | 'ENTRY_NOT_FOUND' | 'ENTRY_DELETED'
  | 'ENTRY_CHANGED' | 'ENTRY_SOURCE_READ_ONLY' | 'ENTRY_AUTHOR_UNAVAILABLE'
  | 'AUTHOR_SKILL_REQUIRED' | 'TEAM_MEMBERSHIP_REQUIRED' | 'TEAM_DISSOLVED'
  | 'VERSION_NOT_OWNED_BY_SKILL' | 'VERSION_PACKAGE_REQUIRED'

export class SkillTargetError extends Error {
  constructor(readonly statusCode: number, readonly code: TargetErrorCode) {
    super(code)
    this.name = 'SkillTargetError'
  }
}

async function findOwnedSkill(reader: TargetReader, userId: string, skillId: string): Promise<{ id: string } | null> {
  return reader.skill.findFirst({ where: { id: skillId, authorId: userId, deletedAt: null }, select: { id: true } })
}

/** Read the explicit business object. Repeat inside the caller's mutation transaction under its normal locks. */
export async function resolveSkillOperationTarget(
  reader: TargetReader, userId: string, target: SkillOperationTarget,
): Promise<ResolvedTarget> {
  if (target.kind === 'author') {
    const skill = await findOwnedSkill(reader, userId, target.skillId)
    if (!skill) throw new SkillTargetError(404, 'SKILL_NOT_FOUND')
    return { kind: 'author', skillId: skill.id }
  }

  const entry = await reader.libraryEntry.findFirst({
    where: { id: target.entryId, userId },
    select: { id: true, deletedAt: true, revision: true, authorSkillId: true, sourceKind: true, cardSha256: true },
  })
  if (!entry) throw new SkillTargetError(404, 'ENTRY_NOT_FOUND')
  if (entry.deletedAt) throw new SkillTargetError(409, 'ENTRY_DELETED')
  if (entry.revision !== target.expectedRevision || entry.authorSkillId !== target.expectedAuthorSkillId) {
    throw new SkillTargetError(409, 'ENTRY_CHANGED')
  }
  // Publishing a personal copy keeps its provenance. The active author binding
  // checked below is the evidence that this copy can be edited as an author asset.
  const fromTeamOrMarketplace = entry.sourceKind === 'team' || entry.sourceKind === 'marketplace'
  if (entry.sourceKind !== 'local' && !(fromTeamOrMarketplace && entry.authorSkillId)) {
    throw new SkillTargetError(403, 'ENTRY_SOURCE_READ_ONLY')
  }
  await requireCardAuthorship(reader, userId, entry.cardSha256)
  if (entry.authorSkillId && !await findOwnedSkill(reader, userId, entry.authorSkillId)) {
    throw new SkillTargetError(409, 'ENTRY_AUTHOR_UNAVAILABLE')
  }
  return { kind: 'entry', entryId: entry.id, revision: entry.revision, skillId: entry.authorSkillId }
}

/**
 * Resolve the exact version under the same ownership rules, with the team's current membership.
 * The caller verifies package bytes outside mutation locks and rechecks the target and package
 * pointer under User → Skill → Team locks before writing.
 */
export async function resolveTeamShareTarget(
  reader: TargetReader, userId: string, target: SkillOperationTarget, teamId: string, versionId: string,
): Promise<TeamShareTarget> {
  const resolved = await resolveSkillOperationTarget(reader, userId, target)
  if (!resolved.skillId) throw new SkillTargetError(409, 'AUTHOR_SKILL_REQUIRED')
  const membership = await reader.teamMember.findUnique({
    where: { teamId_userId: { teamId, userId } },
    select: { team: { select: { id: true, name: true, dissolvedAt: true } } },
  })
  if (!membership) throw new SkillTargetError(403, 'TEAM_MEMBERSHIP_REQUIRED')
  if (membership.team.dissolvedAt) throw new SkillTargetError(410, 'TEAM_DISSOLVED')

  const version = await reader.skillVersion.findFirst({
    where: { id: versionId, skillId: resolved.skillId },
    select: { id: true, version: true, cardSha256: true, packageSha256: true, packageData: true, envDependencies: true },
  })
  if (!version) throw new SkillTargetError(400, 'VERSION_NOT_OWNED_BY_SKILL')
  const packageHash = version.cardSha256 ?? (version.packageData?.length
    ? version.packageSha256 ?? createHash('sha256').update(version.packageData).digest('hex')
    : null)
  if (!packageHash) throw new SkillTargetError(409, 'VERSION_PACKAGE_REQUIRED')
  await requireCardAuthorship(reader, userId, packageHash)
  return { target: resolved, team: membership.team, version }
}
