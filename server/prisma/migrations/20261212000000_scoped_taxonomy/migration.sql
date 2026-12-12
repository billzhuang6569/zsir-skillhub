BEGIN;
SET LOCAL lock_timeout = '10s';
-- CreateTable
CREATE TABLE "taxonomy_scopes" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "teamId" TEXT,
    "taxonomyVersion" INTEGER NOT NULL DEFAULT 1,
    "catalogRevision" INTEGER NOT NULL DEFAULT 1,
    "allowAiNewTags" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "taxonomy_scopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "taxonomy_categories" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "presetKey" TEXT,
    "origin" TEXT NOT NULL DEFAULT 'manual',
    "retiredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "taxonomy_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "taxonomy_tags" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "presetKey" TEXT,
    "origin" TEXT NOT NULL DEFAULT 'manual',
    "retiredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "taxonomy_tags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_classifications" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "userId" TEXT,
    "entryId" TEXT,
    "teamId" TEXT,
    "skillId" TEXT,
    "categoryId" TEXT,
    "legacyCategoryName" TEXT,
    "categorySource" TEXT NOT NULL DEFAULT 'ai',
    "tagsSource" TEXT NOT NULL DEFAULT 'ai',
    "manualRevision" INTEGER NOT NULL DEFAULT 0,
    "resultRevision" INTEGER NOT NULL DEFAULT 0,
    "targetTaxonomyVersion" INTEGER NOT NULL,
    "appliedTaxonomyVersion" INTEGER NOT NULL DEFAULT 0,
    "targetInputKey" TEXT NOT NULL,
    "appliedInputKey" TEXT,
    "classificationStatus" TEXT NOT NULL DEFAULT 'pending',
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "leaseToken" TEXT,
    "lastError" TEXT,
    "dependencyEpoch" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "skill_classifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "classification_tags" (
    "scopeId" TEXT NOT NULL,
    "classificationId" TEXT NOT NULL,
    "tagId" TEXT NOT NULL,

    CONSTRAINT "classification_tags_pkey" PRIMARY KEY ("classificationId","tagId")
);

-- CreateTable
CREATE TABLE "taxonomy_reconcile_cursors" (
    "scopeId" TEXT NOT NULL,
    "scanKind" TEXT NOT NULL,
    "targetVersion" INTEGER NOT NULL DEFAULT 1,
    "afterKey" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "taxonomy_reconcile_cursors_pkey" PRIMARY KEY ("scopeId","scanKind")
);

-- CreateTable
CREATE TABLE "taxonomy_dependency" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "epoch" INTEGER NOT NULL DEFAULT 1,
    "fingerprint" TEXT NOT NULL,
    "blockedUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),

    CONSTRAINT "taxonomy_dependency_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_scopes_userId_key" ON "taxonomy_scopes"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_scopes_teamId_key" ON "taxonomy_scopes"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_scopes_id_userId_key" ON "taxonomy_scopes"("id", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_scopes_id_teamId_key" ON "taxonomy_scopes"("id", "teamId");

-- CreateIndex
CREATE INDEX "taxonomy_categories_scopeId_position_idx" ON "taxonomy_categories"("scopeId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_categories_scopeId_id_key" ON "taxonomy_categories"("scopeId", "id");

-- CreateIndex
CREATE INDEX "taxonomy_tags_scopeId_position_idx" ON "taxonomy_tags"("scopeId", "position");

-- CreateIndex
CREATE INDEX "taxonomy_tags_scopeId_nameKey_retiredAt_idx" ON "taxonomy_tags"("scopeId", "nameKey", "retiredAt");

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_tags_scopeId_id_key" ON "taxonomy_tags"("scopeId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "skill_classifications_entryId_key" ON "skill_classifications"("entryId");

-- CreateIndex
CREATE INDEX "skill_classifications_scopeId_targetTaxonomyVersion_id_idx" ON "skill_classifications"("scopeId", "targetTaxonomyVersion", "id");

-- CreateIndex
CREATE INDEX "skill_classifications_scopeId_categoryId_idx" ON "skill_classifications"("scopeId", "categoryId");

-- CreateIndex
CREATE INDEX "skill_classifications_classificationStatus_nextRetryAt_leas_idx" ON "skill_classifications"("classificationStatus", "nextRetryAt", "leaseUntil");

-- CreateIndex
CREATE UNIQUE INDEX "skill_classifications_skillId_teamId_key" ON "skill_classifications"("skillId", "teamId");

-- CreateIndex
CREATE UNIQUE INDEX "skill_classifications_entryId_userId_key" ON "skill_classifications"("entryId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "skill_classifications_scopeId_id_key" ON "skill_classifications"("scopeId", "id");

-- CreateIndex
CREATE INDEX "taxonomy_reconcile_cursors_leaseUntil_idx" ON "taxonomy_reconcile_cursors"("leaseUntil");

-- CreateIndex
CREATE UNIQUE INDEX "library_entries_id_userId_key" ON "library_entries"("id", "userId");

-- AddForeignKey
ALTER TABLE "taxonomy_scopes" ADD CONSTRAINT "taxonomy_scopes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "taxonomy_scopes" ADD CONSTRAINT "taxonomy_scopes_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "taxonomy_categories" ADD CONSTRAINT "taxonomy_categories_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "taxonomy_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "taxonomy_tags" ADD CONSTRAINT "taxonomy_tags_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "taxonomy_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_classifications" ADD CONSTRAINT "skill_classifications_scopeId_userId_fkey" FOREIGN KEY ("scopeId", "userId") REFERENCES "taxonomy_scopes"("id", "userId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "skill_classifications" ADD CONSTRAINT "skill_classifications_scopeId_teamId_fkey" FOREIGN KEY ("scopeId", "teamId") REFERENCES "taxonomy_scopes"("id", "teamId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "skill_classifications" ADD CONSTRAINT "skill_classifications_entryId_userId_fkey" FOREIGN KEY ("entryId", "userId") REFERENCES "library_entries"("id", "userId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "skill_classifications" ADD CONSTRAINT "skill_classifications_skillId_teamId_fkey" FOREIGN KEY ("skillId", "teamId") REFERENCES "skill_team_shares"("skillId", "teamId") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "skill_classifications" ADD CONSTRAINT "skill_classifications_scopeId_categoryId_fkey" FOREIGN KEY ("scopeId", "categoryId") REFERENCES "taxonomy_categories"("scopeId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "classification_tags" ADD CONSTRAINT "classification_tags_scopeId_classificationId_fkey" FOREIGN KEY ("scopeId", "classificationId") REFERENCES "skill_classifications"("scopeId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "classification_tags" ADD CONSTRAINT "classification_tags_scopeId_tagId_fkey" FOREIGN KEY ("scopeId", "tagId") REFERENCES "taxonomy_tags"("scopeId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "taxonomy_reconcile_cursors" ADD CONSTRAINT "taxonomy_reconcile_cursors_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "taxonomy_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Prisma 5 cannot express CHECKs or partial unique indexes.
ALTER TABLE "taxonomy_scopes" ADD CONSTRAINT "taxonomy_scope_owner_check"
  CHECK (("userId" IS NOT NULL AND "teamId" IS NULL) OR ("userId" IS NULL AND "teamId" IS NOT NULL));
ALTER TABLE "skill_classifications" ADD CONSTRAINT "classification_owner_check" CHECK (
 ("userId" IS NOT NULL AND "entryId" IS NOT NULL AND "teamId" IS NULL AND "skillId" IS NULL) OR
 ("userId" IS NULL AND "entryId" IS NULL AND "teamId" IS NOT NULL AND "skillId" IS NOT NULL));
ALTER TABLE "skill_classifications" ADD CONSTRAINT "classification_sources_check"
 CHECK ("categorySource" IN ('ai','manual') AND "tagsSource" IN ('ai','manual'));
ALTER TABLE "skill_classifications" ADD CONSTRAINT "classification_status_check"
 CHECK ("classificationStatus" IN ('pending','processing','ready','failed','waiting_dependency','parked'));
ALTER TABLE "taxonomy_categories" ADD CONSTRAINT "taxonomy_category_origin_check" CHECK ("origin" IN ('preset','manual'));
ALTER TABLE "taxonomy_tags" ADD CONSTRAINT "taxonomy_tag_origin_check" CHECK ("origin" IN ('preset','manual','ai'));
CREATE UNIQUE INDEX "taxonomy_categories_active_name" ON "taxonomy_categories" ("scopeId","nameKey") WHERE "retiredAt" IS NULL;
CREATE UNIQUE INDEX "taxonomy_tags_active_name" ON "taxonomy_tags" ("scopeId","nameKey") WHERE "retiredAt" IS NULL;

COMMIT;
