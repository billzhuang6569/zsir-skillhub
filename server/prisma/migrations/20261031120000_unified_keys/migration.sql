-- AlterTable
ALTER TABLE "team_credentials" ADD COLUMN     "switchedAt" TIMESTAMP(3),
ADD COLUMN     "switchedToKeyId" TEXT;

-- CreateTable
CREATE TABLE "keys" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "envName" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'active',
    "createOperationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "key_versions" (
    "keyId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "envName" TEXT NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "tag" BYTEA NOT NULL,
    "wrappedDek" BYTEA NOT NULL,
    "wrapIv" BYTEA NOT NULL,
    "wrapTag" BYTEA NOT NULL,
    "kekVersion" INTEGER NOT NULL,
    "aadVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "key_versions_pkey" PRIMARY KEY ("keyId","revision")
);

-- CreateTable
CREATE TABLE "key_grants" (
    "id" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "userId" TEXT,
    "teamId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "key_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_key_selections" (
    "userId" TEXT NOT NULL,
    "skillKind" TEXT NOT NULL,
    "skillId" TEXT NOT NULL,
    "sourceTeamId" TEXT NOT NULL DEFAULT '',
    "envName" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "skill_key_selections_pkey" PRIMARY KEY ("userId","skillKind","skillId","sourceTeamId","envName")
);

-- CreateTable
CREATE TABLE "key_usage_events" (
    "id" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "revision" INTEGER,
    "actorId" TEXT,
    "skillKind" TEXT NOT NULL,
    "skillId" TEXT,
    "versionId" TEXT,
    "sourceTeamId" TEXT,
    "runId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "key_usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "key_access_notices" (
    "id" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "envName" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ackAt" TIMESTAMP(3),
    "notifiedAt" TIMESTAMP(3),

    CONSTRAINT "key_access_notices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy_team_credential_migrations" (
    "credentialId" TEXT NOT NULL,
    "keyId" TEXT,
    "aliasKeyIds" JSONB NOT NULL DEFAULT '{}',
    "confirmedById" TEXT NOT NULL,
    "operationId" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL,

    CONSTRAINT "legacy_team_credential_migrations_pkey" PRIMARY KEY ("credentialId")
);

-- CreateIndex
CREATE UNIQUE INDEX "keys_createOperationId_key" ON "keys"("createOperationId");

-- CreateIndex
CREATE INDEX "keys_ownerId_status_idx" ON "keys"("ownerId", "status");

-- CreateIndex
CREATE INDEX "key_grants_userId_idx" ON "key_grants"("userId");

-- CreateIndex
CREATE INDEX "key_grants_teamId_idx" ON "key_grants"("teamId");

-- CreateIndex
CREATE INDEX "key_grants_keyId_idx" ON "key_grants"("keyId");

-- CreateIndex
CREATE INDEX "key_usage_events_keyId_createdAt_idx" ON "key_usage_events"("keyId", "createdAt");
CREATE INDEX "key_usage_events_actorId_createdAt_idx" ON "key_usage_events"("actorId", "createdAt");
CREATE INDEX "key_usage_events_actorId_runId_idx" ON "key_usage_events"("actorId", "runId");
CREATE INDEX "credential_audit_events_teamId_createdAt_idx" ON "credential_audit_events"("teamId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "key_usage_events_keyId_runId_key" ON "key_usage_events"("keyId", "runId");

-- CreateIndex
CREATE UNIQUE INDEX "key_access_notices_dedupeKey_key" ON "key_access_notices"("dedupeKey");

-- CreateIndex
CREATE INDEX "key_access_notices_recipientId_ackAt_idx" ON "key_access_notices"("recipientId", "ackAt");
CREATE INDEX "key_access_notices_pending_createdAt_idx" ON "key_access_notices"("createdAt") WHERE "notifiedAt" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "legacy_team_credential_migrations_operationId_key" ON "legacy_team_credential_migrations"("operationId");

-- AddForeignKey
ALTER TABLE "team_credentials" ADD CONSTRAINT "team_credentials_switchedToKeyId_fkey" FOREIGN KEY ("switchedToKeyId") REFERENCES "keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "keys" ADD CONSTRAINT "keys_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_versions" ADD CONSTRAINT "key_versions_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_grants" ADD CONSTRAINT "key_grants_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_grants" ADD CONSTRAINT "key_grants_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_grants" ADD CONSTRAINT "key_grants_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_key_selections" ADD CONSTRAINT "skill_key_selections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_key_selections" ADD CONSTRAINT "skill_key_selections_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_usage_events" ADD CONSTRAINT "key_usage_events_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_usage_events" ADD CONSTRAINT "key_usage_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_access_notices" ADD CONSTRAINT "key_access_notices_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_access_notices" ADD CONSTRAINT "key_access_notices_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_team_credential_migrations" ADD CONSTRAINT "legacy_team_credential_migrations_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "team_credentials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_team_credential_migrations" ADD CONSTRAINT "legacy_team_credential_migrations_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_team_credential_migrations" ADD CONSTRAINT "legacy_team_credential_migrations_confirmedById_fkey" FOREIGN KEY ("confirmedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "key_grants" ADD CONSTRAINT "key_grants_target_check" CHECK (("userId" IS NULL) <> ("teamId" IS NULL));
CREATE UNIQUE INDEX "key_grants_key_user_unique" ON "key_grants" ("keyId", "userId") WHERE "userId" IS NOT NULL;
CREATE UNIQUE INDEX "key_grants_key_team_unique" ON "key_grants" ("keyId", "teamId") WHERE "teamId" IS NOT NULL;
ALTER TABLE "keys" ADD CONSTRAINT "keys_status_check" CHECK ("status" IN ('active', 'deleted'));
ALTER TABLE "keys" ADD CONSTRAINT "keys_revision_check" CHECK ("revision" > 0);
ALTER TABLE "legacy_team_credential_migrations" ADD CONSTRAINT "legacy_key_migration_status_check"
  CHECK (("status" = 'migrated' AND "keyId" IS NOT NULL) OR ("status" = 'stopped' AND "keyId" IS NULL));
CREATE FUNCTION prevent_key_owner_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."ownerId" IS DISTINCT FROM OLD."ownerId" THEN
    RAISE EXCEPTION 'Key ownership is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "keys_owner_immutable" BEFORE UPDATE ON "keys"
  FOR EACH ROW EXECUTE FUNCTION prevent_key_owner_change();
