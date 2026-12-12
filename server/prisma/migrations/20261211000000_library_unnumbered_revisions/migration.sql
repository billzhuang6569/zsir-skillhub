-- Defaults backfill historical receipts without changing their labels or identities.
ALTER TABLE "library_entry_versions"
  ALTER COLUMN "label" DROP NOT NULL,
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'local_edit',
  ADD COLUMN "publishable" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "publishError" VARCHAR(64),
  ADD COLUMN "deviceLabel" VARCHAR(120),
  ADD CONSTRAINT "library_entry_versions_source_check" CHECK ("source" IN
    ('local_edit', 'agent_session', 'sync_landing', 'restore', 'team_update', 'copy', 'proposal'));

-- Keep the same uniqueness for legacy labels, while allowing any number of NULLs.
DROP INDEX "library_entry_versions_entryId_label_key";
CREATE UNIQUE INDEX "library_entry_versions_entryId_label_key"
  ON "library_entry_versions"("entryId", "label") WHERE "label" IS NOT NULL;
CREATE INDEX "library_entry_versions_entryId_idx" ON "library_entry_versions"("entryId");
