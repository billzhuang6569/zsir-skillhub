import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PrismaClient } from '@prisma/client'

type DiagnosticCount = { category: string; count: string }

/** One snapshot and aggregate-only output, including on instances using legacy avatar reads. */
export async function diagnoseSkillTargets(client: Pick<PrismaClient, '$transaction'>): Promise<DiagnosticCount[]> {
  return client.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    return tx.$queryRaw<DiagnosticCount[]>`
      WITH anchors AS (
        SELECT id, "ownerId", "localSkillId", "skillId" FROM skill_avatars WHERE status <> 'superseded'
      ), entries AS (
        SELECT id, "userId", "authorSkillId" FROM library_entries WHERE "deletedAt" IS NULL
      ), entry_keys AS (
        SELECT e.id, e."userId", e."authorSkillId", a.id AS "anchorId"
        FROM entries e JOIN anchors a ON a."ownerId" = e."userId" AND a."localSkillId" = e.id
        UNION
        SELECT e.id, e."userId", e."authorSkillId", a.id AS "anchorId"
        FROM entries e JOIN skill_avatar_aliases k ON k."ownerId" = e."userId" AND k."aliasLocalId" = e.id
        JOIN anchors a ON a.id = k."avatarId" AND a."ownerId" = k."ownerId"
      )
      SELECT category, total::text AS count FROM (
        SELECT 'legacy_key_without_entry' AS category, count(*) AS total
        FROM anchors a LEFT JOIN library_entries e ON e.id = a."localSkillId"
        WHERE a."localSkillId" IS NOT NULL AND e.id IS NULL
        UNION ALL
        SELECT 'alias_shadows_distinct_anchor', count(*) FROM skill_avatar_aliases k
        JOIN anchors a ON a."ownerId" = k."ownerId" AND a."localSkillId" = k."aliasLocalId"
        JOIN anchors aliased ON aliased.id = k."avatarId" AND aliased."ownerId" = k."ownerId" AND aliased.id <> a.id
        UNION ALL
        SELECT 'alias_owner_mismatch', count(*) FROM skill_avatar_aliases k
        JOIN anchors a ON a.id = k."avatarId" WHERE a."ownerId" <> k."ownerId"
        UNION ALL
        SELECT 'entry_and_author_have_distinct_anchors', count(DISTINCT k.id) FROM entry_keys k
        JOIN anchors a ON a."skillId" = k."authorSkillId" AND a."ownerId" = k."userId" AND a.id <> k."anchorId"
        UNION ALL
        SELECT 'anchor_referenced_by_multiple_entries', count(*) FROM (
          SELECT "anchorId" FROM entry_keys GROUP BY "anchorId" HAVING count(*) > 1
        ) shared
        UNION ALL
        SELECT 'anchor_entry_conflict', count(*) FROM anchors a
        JOIN library_entries e ON e.id = a."localSkillId"
        WHERE e."userId" <> a."ownerId" OR e."deletedAt" IS NOT NULL
           OR (a."skillId" IS NOT NULL AND e."authorSkillId" IS DISTINCT FROM a."skillId")
        UNION ALL
        SELECT 'anchor_author_conflict', count(*) FROM anchors a
        JOIN skills s ON s.id = a."skillId" WHERE s."authorId" <> a."ownerId" OR s."deletedAt" IS NOT NULL
        UNION ALL
        SELECT 'entry_author_conflict', count(*) FROM entries e
        JOIN skills s ON s.id = e."authorSkillId" WHERE s."authorId" <> e."userId" OR s."deletedAt" IS NOT NULL
        UNION ALL
        SELECT 'anchor_without_selection', count(*) FROM anchors a
        LEFT JOIN avatar_selections selection ON selection."logicalSkillId" = a.id AND selection."ownerId" = a."ownerId"
        WHERE selection."logicalSkillId" IS NULL
        UNION ALL
        SELECT 'share_without_pin', count(*) FROM skill_team_shares WHERE "versionId" IS NULL
        UNION ALL
        SELECT 'share_version_skill_mismatch', count(*) FROM skill_team_shares share
        JOIN skill_versions v ON v.id = share."versionId" WHERE v."skillId" <> share."skillId"
      ) counts ORDER BY category
    `
  }, { timeout: 60_000 })
}

async function main(): Promise<void> {
  if (process.argv.length !== 2) throw new Error('Unexpected arguments')
  process.env.SKILLHUB_BACKUP_QUIET_DB = '1'
  const { db } = await import('../db.js')
  try {
    process.stdout.write(`${JSON.stringify(await diagnoseSkillTargets(db))}\n`)
  } finally {
    await db.$disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stderr.write('SKILL_TARGET_DIAGNOSTICS_FAILED\n')
    process.exitCode = 1
  })
}
