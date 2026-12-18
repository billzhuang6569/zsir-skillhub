BEGIN;

ALTER TABLE "skill_avatar_choices" ADD COLUMN "historyOverride" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE "skill_avatar_history" (
    "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    "ownerId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "skillId" TEXT,
    "entryId" TEXT,
    "url" TEXT,
    "urlDigest" BYTEA NOT NULL DEFAULT sha256(''::bytea),
    "source" TEXT NOT NULL,
    "assetId" TEXT,
    "imageSha256" CHAR(64),
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "skill_avatar_history_target_check" CHECK (num_nonnulls("skillId", "entryId") = 1),
    CONSTRAINT "skill_avatar_history_image_check" CHECK (
        ("source" = 'generated' AND "url" IS NULL AND "assetId" IS NULL AND "imageSha256" IS NULL)
        OR ("source" IN ('custom', 'generated') AND "url" <> '' AND "url" IS NOT NULL)
    ),
    CONSTRAINT "skill_avatar_history_skillId_ownerId_fkey" FOREIGN KEY ("skillId", "ownerId")
        REFERENCES "skills"("id", "authorId") ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT "skill_avatar_history_entryId_ownerId_fkey" FOREIGN KEY ("entryId", "ownerId")
        REFERENCES "library_entries"("id", "userId") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- Hash the URL for uniqueness. Provider URLs can exceed the B-tree entry limit.
CREATE FUNCTION set_skill_avatar_history_url_digest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW."urlDigest" := sha256(convert_to(coalesce(NEW.url, ''), 'UTF8'));
    RETURN NEW;
END;
$$;
CREATE TRIGGER set_skill_avatar_history_url_digest BEFORE INSERT OR UPDATE OF "url" ON "skill_avatar_history"
    FOR EACH ROW EXECUTE FUNCTION set_skill_avatar_history_url_digest();
CREATE UNIQUE INDEX "skill_avatar_history_skill_image_key"
    ON "skill_avatar_history" ("ownerId", "skillId", "urlDigest")
    WHERE "skillId" IS NOT NULL;
CREATE UNIQUE INDEX "skill_avatar_history_entry_image_key"
    ON "skill_avatar_history" ("ownerId", "entryId", "urlDigest")
    WHERE "entryId" IS NOT NULL;
CREATE INDEX "skill_avatar_history_url_idx" ON "skill_avatar_history" USING HASH ("url");
CREATE INDEX "skill_avatar_history_assetId_idx" ON "skill_avatar_history" ("assetId");

-- The choice table records a committed use, including the verified custom
-- selections migrated by #823. The staging ledger by itself proves no use.
INSERT INTO "skill_avatar_history" ("ownerId", "skillId", "entryId", "url", "source", "assetId", "imageSha256", "usedAt")
SELECT c."ownerId", c."skillId", c."entryId", c."customUrl", 'custom', c."customAssetId",
       CASE WHEN m."ownerRef" ~ '^skill-avatar:[^:]+:custom:[0-9a-f]{64}$' THEN right(m."ownerRef", 64) END,
       coalesce(c."customUpdatedAt", CURRENT_TIMESTAMP)
FROM "skill_avatar_choices" c
LEFT JOIN "media_assets" m ON m."assetId" = c."customAssetId" AND m.url = c."customUrl"
    AND m."uploadedById" = c."ownerId" AND m.purpose = 'avatar' AND m.visibility = 'public' AND m.status = 'ready'
WHERE c."customUrl" IS NOT NULL AND c."customUrl" <> ''
  AND (EXISTS (SELECT 1 FROM "skills" s WHERE s.id = c."skillId" AND s."deletedAt" IS NULL)
    OR EXISTS (SELECT 1 FROM "library_entries" e WHERE e.id = c."entryId" AND e."deletedAt" IS NULL
      AND e."sourceKind" = 'local' AND e."authorSkillId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "skill_card_grants" g WHERE g."userId" = e."userId"
        AND g."cardSha256" = e."cardSha256" AND g."reason" = 'catalog')))
  AND NOT EXISTS (SELECT 1 FROM "media_assets" m WHERE (m."assetId" = c."customAssetId" OR m."url" = c."customUrl")
    AND (m.status <> 'ready' OR m.visibility <> 'public'));

-- Only a ready image that both read models actually select is evidence.
-- A completed job or a variant behind a manual choice is insufficient.
INSERT INTO "skill_avatar_history" ("ownerId", "skillId", "entryId", "url", "source", "assetId", "imageSha256", "usedAt")
SELECT a."ownerId", s.id, e.id, a.url, 'generated', a."assetId", image."imageSha256", a."updatedAt"
FROM "skill_avatars" a
JOIN "avatar_selections" v ON v."logicalSkillId" = a.id AND v."ownerId" = a."ownerId"
JOIN "avatar_variants" image ON image.id = v."variantId" AND image.url = a.url
LEFT JOIN "skills" s ON s.id = a."skillId" AND s."authorId" = a."ownerId" AND s."deletedAt" IS NULL
LEFT JOIN "library_entries" e ON a."skillId" IS NULL AND e.id = a."localSkillId" AND e."userId" = a."ownerId"
    AND e."deletedAt" IS NULL AND e."sourceKind" = 'local' AND e."authorSkillId" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "skill_card_grants" g WHERE g."userId" = e."userId"
        AND g."cardSha256" = e."cardSha256" AND g."reason" = 'catalog')
WHERE a.status = 'ready' AND a.url <> '' AND (s.id IS NOT NULL OR e.id IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM "skill_avatar_choices" c WHERE c."ownerId" = a."ownerId"
    AND (c."skillId" = s.id OR c."entryId" = e.id) AND c."customUrl" IS NOT NULL)
  AND ((a.source = 'generated' AND v.source = 'generated') OR EXISTS (
    SELECT 1 FROM "skill_avatar_choices" c WHERE c."ownerId" = a."ownerId"
      AND (c."skillId" = s.id OR c."entryId" = e.id) AND c."customUrl" IS NULL))
  AND NOT EXISTS (SELECT 1 FROM "library_entries" bound WHERE bound.id = a."localSkillId" AND s.id IS NOT NULL
    AND (bound."deletedAt" IS NOT NULL OR bound."userId" <> a."ownerId" OR bound."authorSkillId" IS DISTINCT FROM s.id))
  AND NOT EXISTS (SELECT 1 FROM "skill_avatar_aliases" alias WHERE alias."ownerId" = a."ownerId" AND (
    (alias."aliasLocalId" = a."localSkillId" AND alias."avatarId" <> a.id) OR
    (alias."avatarId" = a.id AND EXISTS (SELECT 1 FROM "skill_avatars" shadow WHERE shadow."ownerId" = a."ownerId"
      AND shadow."localSkillId" = alias."aliasLocalId" AND shadow.id <> a.id AND shadow.status <> 'superseded'))))
  AND NOT EXISTS (SELECT 1 FROM "media_assets" m WHERE (m."assetId" = a."assetId" OR m.url = a.url)
    AND (m.status <> 'ready' OR m.visibility <> 'public'))
ON CONFLICT DO NOTHING;

-- Ownership changes must never cascade old account history to a new owner.
CREATE FUNCTION clear_transferred_skill_avatar_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD."authorId" IS DISTINCT FROM NEW."authorId" THEN
        DELETE FROM "skill_avatar_history" WHERE "skillId" = OLD.id AND "ownerId" = OLD."authorId";
        DELETE FROM "skill_avatar_choices" WHERE "skillId" = OLD.id AND "ownerId" = OLD."authorId";
        NEW."avatarUrl" := NULL;
        NEW."avatarStatus" := 'none';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER clear_transferred_skill_avatar_history BEFORE UPDATE OF "authorId" ON "skills"
    FOR EACH ROW EXECUTE FUNCTION clear_transferred_skill_avatar_history();

CREATE FUNCTION clear_transferred_entry_avatar_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD."userId" IS DISTINCT FROM NEW."userId" THEN
        DELETE FROM "skill_avatar_history" WHERE "entryId" = OLD.id AND "ownerId" = OLD."userId";
        DELETE FROM "skill_avatar_choices" WHERE "entryId" = OLD.id AND "ownerId" = OLD."userId";
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER clear_transferred_entry_avatar_history BEFORE UPDATE OF "userId" ON "library_entries"
    FOR EACH ROW EXECUTE FUNCTION clear_transferred_entry_avatar_history();

CREATE OR REPLACE FUNCTION preserve_skill_avatar_choice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE chosen_url TEXT;
DECLARE pinned BOOLEAN;
DECLARE task_status TEXT;
DECLARE task_url TEXT;
BEGIN
    SELECT "customUrl", "historyOverride" INTO chosen_url, pinned FROM "skill_avatar_choices"
    WHERE "skillId" = NEW."id" AND "ownerId" = NEW."authorId";
    IF chosen_url IS NOT NULL OR pinned THEN
        NEW."avatarUrl" := chosen_url;
        NEW."avatarStatus" := CASE WHEN chosen_url IS NOT NULL THEN 'ready' ELSE 'none' END;
    ELSIF FOUND THEN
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

COMMIT;
