-- AlterTable
ALTER TABLE "tenant_settings" ADD COLUMN     "allowEmployeeLicenseRelease" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "allowPurchasedLicenseRelease" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "allowWalletRenewalRedemption" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "annualReleaseLimit" INTEGER NOT NULL DEFAULT 10,
ADD COLUMN     "licenseReleasePolicyNotes" JSONB,
ADD COLUMN     "walletCreditPercentage" DECIMAL(5,2) NOT NULL DEFAULT 100.00,
ADD COLUMN     "walletCreditRule" TEXT NOT NULL DEFAULT 'PRO_RATA_REMAINING_MONTHS';

-- AlterTable
ALTER TABLE "tenant_users" ADD COLUMN     "activatedAt" TIMESTAMP(3),
ADD COLUMN     "inviteResentCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "inviteSentAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "license_releases" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "releaseType" TEXT NOT NULL,
    "calendarYear" INTEGER NOT NULL,
    "seatsReleased" INTEGER NOT NULL DEFAULT 1,
    "employeeId" TEXT,
    "employeeName" TEXT,
    "employeeEmail" TEXT,
    "employeeCode" TEXT,
    "reason" TEXT,
    "releasedValue" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "walletCredit" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "walletTransactionId" TEXT,
    "idempotencyKey" TEXT,
    "performedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "license_releases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "license_releases_walletTransactionId_key" ON "license_releases"("walletTransactionId");

-- CreateIndex
CREATE UNIQUE INDEX "license_releases_idempotencyKey_key" ON "license_releases"("idempotencyKey");

-- CreateIndex
CREATE INDEX "license_releases_tenantId_calendarYear_idx" ON "license_releases"("tenantId", "calendarYear");

-- CreateIndex
CREATE INDEX "license_releases_tenantId_createdAt_idx" ON "license_releases"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "license_releases_employeeId_idx" ON "license_releases"("employeeId");

-- AddForeignKey
ALTER TABLE "license_releases" ADD CONSTRAINT "license_releases_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "license_releases" ADD CONSTRAINT "license_releases_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "tenant_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "license_releases" ADD CONSTRAINT "license_releases_performedById_fkey" FOREIGN KEY ("performedById") REFERENCES "tenant_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
