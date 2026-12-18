ALTER TABLE "team_members" ADD COLUMN "membershipId" TEXT NOT NULL DEFAULT gen_random_uuid()::text;
CREATE UNIQUE INDEX "team_members_membershipId_key" ON "team_members"("membershipId");

ALTER TABLE "skills" ADD COLUMN "shareLifecycleRevision" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "skill_team_share_revisions" (
    "skillId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    CONSTRAINT "skill_team_share_revisions_pkey" PRIMARY KEY ("skillId", "teamId")
);

INSERT INTO "skill_team_share_revisions" ("skillId", "teamId", "revision")
SELECT "skillId", "teamId", 1 FROM "skill_team_shares";

CREATE TABLE "skill_team_share_push_confirmations" (
    "ownerId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'share.push' CHECK ("kind" = 'share.push'),
    "clientOperationId" TEXT NOT NULL,
    "shareRevision" INTEGER NOT NULL CHECK ("shareRevision" >= 0),
    "membershipId" TEXT NOT NULL,
    CONSTRAINT "skill_team_share_push_confirmations_pkey" PRIMARY KEY ("ownerId", "kind", "clientOperationId"),
    CONSTRAINT "skill_team_share_push_confirmations_receipt_fkey"
        FOREIGN KEY ("ownerId", "kind", "clientOperationId")
        REFERENCES "operation_receipts"("ownerId", "kind", "clientOperationId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "skill_team_version_dependency_snapshots" (
    "versionId" TEXT NOT NULL,
    "envDependencies" JSONB NOT NULL,
    CONSTRAINT "skill_team_version_dependency_snapshots_pkey" PRIMARY KEY ("versionId"),
    CONSTRAINT "skill_team_version_dependency_snapshots_versionId_fkey"
        FOREIGN KEY ("versionId") REFERENCES "skill_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
