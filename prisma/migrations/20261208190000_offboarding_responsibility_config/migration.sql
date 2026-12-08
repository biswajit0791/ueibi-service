BEGIN;
ALTER TABLE tenant_settings ADD COLUMN "offboardingConfig" JSONB;
COMMIT;
