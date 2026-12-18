import { Prisma } from '@prisma/client'

export const teamVersionDependencySelect = {
  envDependencies: true,
  teamDependencySnapshot: { select: { envDependencies: true } },
} satisfies Prisma.SkillVersionSelect

export type TeamVersionDependencies = Prisma.SkillVersionGetPayload<{ select: typeof teamVersionDependencySelect }>

export function teamVersionDependencies(version?: TeamVersionDependencies | null): Prisma.JsonValue {
  return version?.teamDependencySnapshot?.envDependencies ?? version?.envDependencies ?? null
}

export async function preserveTeamVersionDependencies(
  tx: Prisma.TransactionClient, version: { id: string; envDependencies: Prisma.JsonValue }, verified: Prisma.InputJsonArray,
): Promise<void> {
  if (Array.isArray(version.envDependencies)) return
  await tx.skillTeamVersionDependencySnapshot.upsert({
    where: { versionId: version.id },
    create: { versionId: version.id, envDependencies: verified },
    update: {},
  })
}

export type TeamShareState = {
  shared: boolean
  versionId: string | null
  version: string | null
  shareRevision: number
  membershipId: string
}

export async function readTeamShareState(
  tx: Prisma.TransactionClient, skillId: string, teamId: string, shareLifecycleRevision: number, membershipId: string,
): Promise<TeamShareState> {
  const where = { skillId_teamId: { skillId, teamId } }
  const share = await tx.skillTeamShare.findUnique({
    where, select: { versionId: true, version: { select: { version: true } } },
  })
  const ledger = await tx.skillTeamShareRevision.findUnique({ where, select: { revision: true } })
  return {
    shared: share !== null,
    versionId: share?.versionId ?? null,
    version: share?.version?.version ?? null,
    shareRevision: shareLifecycleRevision + (ledger?.revision ?? 0),
    membershipId,
  }
}

// Call while holding the Team lock, including when the share is already absent.
export async function advanceTeamShareRevision(
  tx: Prisma.TransactionClient, skillId: string, teamId: string,
): Promise<void> {
  await tx.skillTeamShareRevision.upsert({
    where: { skillId_teamId: { skillId, teamId } },
    create: { skillId, teamId, revision: 1 },
    update: { revision: { increment: 1 } },
  })
}

// Team lifecycle paths hold only the Team lock. All writers to these pairs
// already serialize on it, so there is no need to acquire Skill locks here.
export async function advanceTeamShareRevisions(
  tx: Prisma.TransactionClient, teamId: string, authorId?: string,
): Promise<void> {
  const author = authorId === undefined ? Prisma.empty : Prisma.sql`AND skill."authorId" = ${authorId}`
  await tx.$executeRaw`
    INSERT INTO "skill_team_share_revisions" ("skillId", "teamId", "revision")
    SELECT share."skillId", share."teamId", 1
    FROM "skill_team_shares" share JOIN "skills" skill ON skill.id = share."skillId"
    WHERE share."teamId" = ${teamId} ${author}
    ORDER BY share."skillId"
    ON CONFLICT ("skillId", "teamId")
    DO UPDATE SET "revision" = "skill_team_share_revisions"."revision" + 1
  `
}
