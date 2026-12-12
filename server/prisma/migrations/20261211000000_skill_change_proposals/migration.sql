-- CreateEnum
CREATE TYPE "SkillChangeProposalStatus" AS ENUM ('open', 'merged', 'closed');

-- CreateTable
CREATE TABLE "skill_change_proposals" (
    "id" TEXT NOT NULL,
    "skillId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "proposerId" TEXT NOT NULL,
    "baseVersionId" TEXT NOT NULL,
    "headCardSha256" TEXT NOT NULL,
    "note" VARCHAR(200) NOT NULL,
    "status" "SkillChangeProposalStatus" NOT NULL DEFAULT 'open',
    "mergedVersionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "skill_change_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "skill_change_proposals_skillId_status_createdAt_idx" ON "skill_change_proposals"("skillId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "skill_change_proposals_teamId_proposerId_status_idx" ON "skill_change_proposals"("teamId", "proposerId", "status");

-- CreateIndex
CREATE INDEX "skill_change_proposals_baseVersionId_skillId_idx" ON "skill_change_proposals"("baseVersionId", "skillId");

-- CreateIndex
CREATE INDEX "skill_change_proposals_mergedVersionId_skillId_idx" ON "skill_change_proposals"("mergedVersionId", "skillId");

-- CreateIndex
CREATE INDEX "skill_change_proposals_headCardSha256_idx" ON "skill_change_proposals"("headCardSha256");

-- CreateIndex
CREATE INDEX "skill_change_proposals_proposerId_idx" ON "skill_change_proposals"("proposerId");

-- AddForeignKey
ALTER TABLE "skill_change_proposals" ADD CONSTRAINT "skill_change_proposals_skillId_fkey" FOREIGN KEY ("skillId") REFERENCES "skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_change_proposals" ADD CONSTRAINT "skill_change_proposals_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_change_proposals" ADD CONSTRAINT "skill_change_proposals_proposerId_fkey" FOREIGN KEY ("proposerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_change_proposals" ADD CONSTRAINT "skill_change_proposals_baseVersionId_skillId_fkey" FOREIGN KEY ("baseVersionId", "skillId") REFERENCES "skill_versions"("id", "skillId") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "skill_change_proposals" ADD CONSTRAINT "skill_change_proposals_mergedVersionId_skillId_fkey" FOREIGN KEY ("mergedVersionId", "skillId") REFERENCES "skill_versions"("id", "skillId") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "skill_change_proposals" ADD CONSTRAINT "skill_change_proposals_headCardSha256_fkey" FOREIGN KEY ("headCardSha256") REFERENCES "skill_cards"("sha256") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Defense in depth; submission counts and writes also hold the Skill mutation lock.
CREATE UNIQUE INDEX "skill_change_proposals_one_open_member_idx"
ON "skill_change_proposals" ("skillId", "proposerId") WHERE "status" = 'open';
ALTER TABLE "skill_change_proposals" ADD CONSTRAINT "skill_change_proposals_note_check"
CHECK (char_length(btrim("note")) BETWEEN 1 AND 200);
ALTER TABLE "skill_change_proposals" ADD CONSTRAINT "skill_change_proposals_resolution_check"
CHECK (("status" = 'open' AND "resolvedAt" IS NULL AND "mergedVersionId" IS NULL)
    OR ("status" = 'closed' AND "resolvedAt" IS NOT NULL AND "mergedVersionId" IS NULL)
    OR ("status" = 'merged' AND "resolvedAt" IS NOT NULL AND "mergedVersionId" IS NOT NULL));
