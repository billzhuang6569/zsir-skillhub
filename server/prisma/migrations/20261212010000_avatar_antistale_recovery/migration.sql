-- Expand only. No existing queue, ledger, selection or taxonomy rows are rewritten.
ALTER TABLE "skill_avatars"
  ADD COLUMN "lastProgressAt" TIMESTAMP(3),
  ADD COLUMN "recoveryCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "reconciliationCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "recoveryAfter" TIMESTAMP(3),
  ADD COLUMN "recoveryReason" TEXT,
  ADD COLUMN "dependencyEpoch" TEXT;
ALTER TABLE "avatar_generation_jobs"
  ADD COLUMN "lastProgressAt" TIMESTAMP(3),
  ADD COLUMN "recoveryCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "reconciliationCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "recoveryAfter" TIMESTAMP(3),
  ADD COLUMN "recoveryReason" TEXT,
  ADD COLUMN "dependencyEpoch" TEXT;
ALTER TABLE "skill_enrichments"
  ADD COLUMN "avatarCheckedAt" TIMESTAMP(3),
  ADD COLUMN "avatarRecoveryReason" TEXT;
CREATE INDEX "skill_enrichments_avatar_checked_idx" ON "skill_enrichments" ("avatarCheckedAt", "skillId");
CREATE INDEX "skill_avatars_recovery_idx" ON "skill_avatars" ("recoveryAfter", id)
  WHERE status IN ('failed', 'needs_review');
CREATE INDEX "avatar_jobs_recovery_idx" ON "avatar_generation_jobs" ("recoveryAfter", id)
  WHERE status IN ('failed', 'needs_review');
