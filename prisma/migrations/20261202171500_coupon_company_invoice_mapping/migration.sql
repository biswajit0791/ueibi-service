-- Persist City, CityMaster ID, BDM Name, and Sales Rep attribution on company registrations and customer tenants
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "city" TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "cityId" TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "bdmName" TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "salesRepId" TEXT;

ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "city" TEXT;
ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "cityId" TEXT;
ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "bdmName" TEXT;
ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "salesRepId" TEXT;
