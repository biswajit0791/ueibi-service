-- AlterTable
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "subdomain" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "tenants_subdomain_key" ON "tenants"("subdomain");

-- AlterTable
ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "subdomain" TEXT;
ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "gstEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "chequeBankName" TEXT;
ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "chequeProofUrl" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "company_registrations_subdomain_key" ON "company_registrations"("subdomain");

-- CreateTable
CREATE TABLE IF NOT EXISTS "registration_drafts" (
    "id" TEXT NOT NULL,
    "draftToken" TEXT NOT NULL,
    "currentStep" INTEGER NOT NULL DEFAULT 1,
    "companyName" TEXT NOT NULL,
    "companyType" TEXT,
    "organizationStructureId" TEXT,
    "domainName" TEXT NOT NULL,
    "subdomain" TEXT,
    "logoUrl" TEXT,
    "fullName" TEXT,
    "designationId" TEXT,
    "designation" TEXT,
    "email" TEXT,
    "passwordHash" TEXT,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "verificationToken" TEXT,
    "hrNotRequired" BOOLEAN NOT NULL DEFAULT false,
    "hrEmail" TEXT,
    "hrName" TEXT,
    "financeNotRequired" BOOLEAN NOT NULL DEFAULT false,
    "financeEmail" TEXT,
    "financeName" TEXT,
    "licenseQuantity" INTEGER,
    "subscriptionYears" INTEGER NOT NULL DEFAULT 1,
    "couponCode" TEXT,
    "gstEnabled" BOOLEAN NOT NULL DEFAULT true,
    "gstin" TEXT,
    "paymentMethod" TEXT,
    "registrationId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'IN_PROGRESS',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "registration_drafts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "registration_drafts_draftToken_key" ON "registration_drafts"("draftToken");
CREATE INDEX IF NOT EXISTS "registration_drafts_email_idx" ON "registration_drafts"("email");
CREATE INDEX IF NOT EXISTS "registration_drafts_domainName_idx" ON "registration_drafts"("domainName");
CREATE INDEX IF NOT EXISTS "registration_drafts_status_idx" ON "registration_drafts"("status");
