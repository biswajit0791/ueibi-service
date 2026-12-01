-- CreateEnum
CREATE TYPE "CxoDeliveryStatus" AS ENUM ('SENT', 'DELIVERED', 'READ');

-- AlterTable: tenant_users.lastSeenAt
ALTER TABLE "tenant_users" ADD COLUMN IF NOT EXISTS "lastSeenAt" TIMESTAMP(3);

-- AlterTable: cxo_messages.deliveredAt
ALTER TABLE "cxo_messages" ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3);

-- AlterTable: cxo_message_replies receipts & clientId idempotency
ALTER TABLE "cxo_message_replies"
  ADD COLUMN IF NOT EXISTS "clientId" TEXT,
  ADD COLUMN IF NOT EXISTS "deliveryStatus" "CxoDeliveryStatus" NOT NULL DEFAULT 'SENT',
  ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "readAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "cxo_message_replies_tenantId_clientId_key"
  ON "cxo_message_replies"("tenantId", "clientId");
