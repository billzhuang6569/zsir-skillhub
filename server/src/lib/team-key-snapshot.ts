import type { Prisma } from '@prisma/client'

// Revocation deletes KeyGrant rows; this schema has no revokedAt column.
export const activeTeamKey = { status: 'active', deletedAt: null } as const
export const activeLegacyTeamKey = { status: 'active', switchedAt: null, currentRevision: { gt: 0 } } as const

export async function unifiedTeamKeyCounts(tx: Prisma.TransactionClient, teamIds: string[]): Promise<Map<string, number>> {
  if (!teamIds.length) return new Map()
  const grants = await tx.keyGrant.findMany({
    where: { teamId: { in: teamIds }, key: activeTeamKey },
    select: { teamId: true, keyId: true }, distinct: ['teamId', 'keyId'],
  })
  const counts = new Map<string, number>()
  for (const grant of grants) if (grant.teamId) counts.set(grant.teamId, (counts.get(grant.teamId) ?? 0) + 1)
  return counts
}

/** Metadata only. Both row types use the same predicates as team summaries. */
export type TeamSharedKeyMetadata = {
  kind: 'unified' | 'legacy'
  id: string
  envName: string
  note: string
  status: string
  owner: { id: string; displayName: string } | null
}
export async function teamKeySnapshot(tx: Prisma.TransactionClient, teamId: string): Promise<{ teamId: string; keys: TeamSharedKeyMetadata[]; total: number }> {
  const [keys, legacy] = await Promise.all([
    tx.key.findMany({ where: { ...activeTeamKey, grants: { some: { teamId } } },
      select: { id: true, envName: true, note: true, status: true, owner: { select: { id: true, displayName: true } } },
      orderBy: [{ envName: 'asc' }, { id: 'asc' }],
    }),
    tx.teamCredential.findMany({ where: { teamId, ...activeLegacyTeamKey },
      select: { id: true, envKey: true, createdBy: { select: { id: true, displayName: true } } },
      orderBy: [{ envKey: 'asc' }, { id: 'asc' }],
    }),
  ])
  const rows = [
    ...keys.map(key => ({ kind: 'unified' as const, id: key.id, envName: key.envName, note: key.note, status: key.status, owner: key.owner })),
    ...legacy.map(key => ({ kind: 'legacy' as const, id: key.id, envName: key.envKey, note: '', status: 'active', owner: key.createdBy })),
  ]
  return { teamId, keys: rows, total: rows.length }
}
