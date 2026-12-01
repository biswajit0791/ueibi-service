-- AlterTable
ALTER TABLE "cxo_messages" ADD COLUMN IF NOT EXISTS "attachments" JSONB DEFAULT '[]'::jsonb;
