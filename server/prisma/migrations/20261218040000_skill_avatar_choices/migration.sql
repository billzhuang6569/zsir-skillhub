BEGIN;

CREATE UNIQUE INDEX "skills_id_authorId_key" ON "skills"("id", "authorId");
CREATE TABLE "skill_avatar_choices" (
    "id" TEXT PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "skillId" TEXT,
    "entryId" TEXT,
    "revision" INTEGER NOT NULL CHECK ("revision" > 0),
    "customAssetId" TEXT,
    "customUrl" TEXT,
    "customUpdatedAt" TIMESTAMP(3),
    "restoreJobId" TEXT,
    CONSTRAINT "skill_avatar_choices_one_target" CHECK (num_nonnulls("skillId", "entryId") = 1),
    CONSTRAINT "skill_avatar_choices_restore_has_image" CHECK ("restoreJobId" IS NULL OR "customUrl" IS NOT NULL),
    CONSTRAINT "skill_avatar_choices_skillId_ownerId_fkey" FOREIGN KEY ("skillId", "ownerId")
        REFERENCES "skills"("id", "authorId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "skill_avatar_choices_entryId_ownerId_fkey" FOREIGN KEY ("entryId", "ownerId")
        REFERENCES "library_entries"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "skill_avatar_choices_owner_skill_key"
    ON "skill_avatar_choices"("skillId", "ownerId") WHERE "skillId" IS NOT NULL;
CREATE UNIQUE INDEX "skill_avatar_choices_owner_entry_key"
    ON "skill_avatar_choices"("ownerId", "entryId") WHERE "entryId" IS NOT NULL;
CREATE INDEX "skill_avatar_choices_restoreJobId_idx" ON "skill_avatar_choices"("restoreJobId");
ALTER TABLE "media_assets" ADD COLUMN "avatarCleanupAfter" TIMESTAMP(3);
CREATE INDEX "media_assets_staged_avatar_cleanup_idx" ON "media_assets"("createdAt")
    WHERE "status" IN ('staged', 'deleting', 'uploading') AND "ownerRef" LIKE 'skill-avatar-operation:%';

-- The two old read models may disagree about history. Seed only a custom
-- selection they both identify and agree on, and leave all task keys intact.
INSERT INTO "skill_avatar_choices" (
    "id", "ownerId", "skillId", "entryId", "revision", "customAssetId", "customUrl", "customUpdatedAt"
)
SELECT a."id", a."ownerId", s."id", e."id", v."revision", a."customAssetId", a."customUrl", a."customUpdatedAt"
FROM "skill_avatars" a
JOIN "avatar_selections" v ON v."logicalSkillId" = a."id" AND v."ownerId" = a."ownerId"
LEFT JOIN "skills" s ON s."id" = a."skillId" AND s."authorId" = a."ownerId" AND s."deletedAt" IS NULL
LEFT JOIN "library_entries" e ON a."skillId" IS NULL AND e."id" = a."localSkillId"
    AND e."userId" = a."ownerId" AND e."deletedAt" IS NULL AND e."sourceKind" = 'local' AND e."authorSkillId" IS NULL
WHERE a."status" <> 'superseded' AND a."source" = 'custom' AND v."source" = 'custom'
  AND a."customUrl" IS NOT NULL AND a."customUrl" = v."customUrl"
  AND a."customAssetId" IS NOT DISTINCT FROM v."customAssetId"
  AND (s."id" IS NOT NULL OR e."id" IS NOT NULL)
  AND (e."id" IS NULL OR NOT EXISTS (
    SELECT 1 FROM "skill_card_grants" g WHERE g."userId" = e."userId" AND g."cardSha256" = e."cardSha256" AND g."reason" = 'catalog'
  ))
  AND NOT EXISTS (
    SELECT 1 FROM "library_entries" conflicting
    WHERE conflicting."id" = a."localSkillId" AND s."id" IS NOT NULL
      AND (conflicting."deletedAt" IS NOT NULL OR conflicting."userId" <> a."ownerId"
        OR conflicting."authorSkillId" IS DISTINCT FROM s."id")
  )
  AND NOT EXISTS (
    SELECT 1 FROM "skill_avatar_aliases" alias
    WHERE alias."ownerId" = a."ownerId" AND (
      (alias."aliasLocalId" = a."localSkillId" AND alias."avatarId" <> a."id") OR
      (alias."avatarId" = a."id" AND EXISTS (
        SELECT 1 FROM "skill_avatars" shadow WHERE shadow."ownerId" = a."ownerId"
          AND shadow."localSkillId" = alias."aliasLocalId" AND shadow."id" <> a."id" AND shadow."status" <> 'superseded'
      ))
    )
  );

UPDATE "skills" s SET "avatarUrl" = c."customUrl", "avatarStatus" = 'ready'
FROM "skill_avatar_choices" c WHERE c."skillId" = s."id" AND c."ownerId" = s."authorId";

-- The legacy Skill copy has several writers, including recovery. Protect the
-- selected custom URL at the common write point without changing job evidence.
CREATE FUNCTION preserve_skill_avatar_choice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE chosen_url TEXT;
DECLARE task_status TEXT;
DECLARE task_url TEXT;
BEGIN
    SELECT "customUrl" INTO chosen_url FROM "skill_avatar_choices"
    WHERE "skillId" = NEW."id" AND "ownerId" = NEW."authorId";
    IF chosen_url IS NOT NULL THEN
        NEW."avatarUrl" := chosen_url;
        NEW."avatarStatus" := 'ready';
    ELSIF FOUND THEN
        -- A completed reset also outranks the old task's custom display.
        SELECT "status", "url" INTO task_status, task_url FROM "skill_avatars"
        WHERE "skillId" = NEW."id" AND "ownerId" = NEW."authorId"
          AND "source" = 'custom' AND "customUrl" = NEW."avatarUrl";
        IF FOUND THEN
            NEW."avatarUrl" := CASE WHEN task_status = 'ready' THEN task_url END;
            NEW."avatarStatus" := CASE WHEN task_status IN ('ready', 'failed', 'needs_review') THEN task_status ELSE 'pending' END;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER preserve_skill_avatar_choice
    BEFORE UPDATE OF "avatarUrl", "avatarStatus" ON "skills"
    FOR EACH ROW EXECUTE FUNCTION preserve_skill_avatar_choice();

COMMIT;
