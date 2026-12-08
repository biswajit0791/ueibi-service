BEGIN;
ALTER TABLE tenant_users ADD COLUMN "departmentId" TEXT;
CREATE UNIQUE INDEX "departments_tenantId_id_key" ON departments ("tenantId", id);
CREATE INDEX "tenant_users_tenantId_departmentId_idx" ON tenant_users ("tenantId","departmentId");
ALTER TABLE tenant_users ADD CONSTRAINT "tenant_users_tenantId_departmentId_fkey"
 FOREIGN KEY ("tenantId","departmentId") REFERENCES departments ("tenantId",id) ON DELETE RESTRICT ON UPDATE RESTRICT;
-- The existing unique (tenantId,name) constraint makes exact matches deterministic.
UPDATE tenant_users u SET "departmentId" = d.id FROM departments d
 WHERE d."tenantId" = u."tenantId" AND d.name = u.department AND d."isActive";
-- Preserve older import/onboarding writers. Unmapped text clears stale authority.
CREATE FUNCTION sync_employee_department_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'INSERT' OR NEW.department IS DISTINCT FROM OLD.department THEN
   IF NEW."departmentId" IS NULL OR TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW."departmentId" IS NOT DISTINCT FROM OLD."departmentId") THEN
     SELECT d.id INTO NEW."departmentId" FROM departments d
       WHERE d."tenantId" = NEW."tenantId" AND d.name = NEW.department AND d."isActive";
   END IF;
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER employee_department_membership BEFORE INSERT OR UPDATE OF department ON tenant_users
 FOR EACH ROW EXECUTE FUNCTION sync_employee_department_membership();
COMMIT;
