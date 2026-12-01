-- AlterTable: notifications
ALTER TABLE "notifications"
  ADD COLUMN IF NOT EXISTS "senderId" TEXT,
  ADD COLUMN IF NOT EXISTS "channel" TEXT NOT NULL DEFAULT 'Platform Message',
  ADD COLUMN IF NOT EXISTS "deliveryStatus" TEXT NOT NULL DEFAULT 'SENT',
  ADD COLUMN IF NOT EXISTS "metadata" JSONB;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'notifications_senderId_fkey'
  ) THEN
    ALTER TABLE "notifications"
      ADD CONSTRAINT "notifications_senderId_fkey"
      FOREIGN KEY ("senderId") REFERENCES "tenant_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "notifications_tenantId_entityType_createdAt_idx"
  ON "notifications"("tenantId", "entityType", "createdAt");

-- AlterTable: policies
ALTER TABLE "policies"
  ADD COLUMN IF NOT EXISTS "versionString" TEXT NOT NULL DEFAULT 'v1.0',
  ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);

-- AlterTable: policy_versions default
ALTER TABLE "policy_versions"
  ALTER COLUMN "versionString" SET DEFAULT 'v1.0';

-- AlterTable: policy_assignments & policy_acceptances
ALTER TABLE "policy_assignments"
  ADD COLUMN IF NOT EXISTS "policyVersionLabel" TEXT;

ALTER TABLE "policy_acceptances"
  ADD COLUMN IF NOT EXISTS "policyVersionLabel" TEXT;

-- Backfill clean vX.Y labels on existing policies & versions
UPDATE "policies"
SET "versionString" = 'v' || "version"::TEXT || '.0'
WHERE "versionString" = 'v1.0' AND "version" > 1;

UPDATE "policy_versions"
SET "versionString" = 'v' || "versionString"
WHERE "versionString" NOT LIKE 'v%';
