-- Add Company GST / Billing Address storage across BDM Coupons, Drafts, Registrations, Tenants, and Invoices
ALTER TABLE "coupons" ADD COLUMN IF NOT EXISTS "gstAddress" TEXT;
ALTER TABLE "registration_drafts" ADD COLUMN IF NOT EXISTS "gstAddress" TEXT;
ALTER TABLE "company_registrations" ADD COLUMN IF NOT EXISTS "gstAddress" TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "gstAddress" TEXT;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "billToAddress" TEXT;
