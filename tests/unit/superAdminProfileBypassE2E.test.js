/**
 * End-to-End Test: SUPER_ADMIN Profile Approval Bypass & Role Hierarchy Preservation
 * Scenarios:
 * 1. SUPER_ADMIN completes initial profile setup -> Automatically approved, zero approval requests/notifications
 * 2. SUPER_ADMIN edits already-approved profile -> Saved directly without HR/Admin approval
 * 3. EMPLOYEE submits profile -> Routed to HR (PENDING, official data preserved)
 * 4. HR submits profile -> Routed to SUPER_ADMIN (PENDING)
 * 5. MANAGER submits profile -> Routed to HR/higher authority (PENDING)
 * 6. Non-SUPER_ADMIN with no higher-level approver -> Blocked with 403 NO_HIGHER_APPROVER_AVAILABLE
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import app from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { signToken } from '../../src/lib/jwt.js';

let server;
let baseUrl;
const tag = Date.now();

let tenantId;
let saId;
let hrId;
let mgrId;
let empId;
let saToken;
let hrToken;
let mgrToken;
let empToken;

let orphanTenantId;
let orphanAdminId;
let orphanAdminToken;

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  const pwHash = await bcrypt.hash('Test@1234', 10);

  const tenant = await prisma.tenant.create({
    data: {
      companyName: `SABypassOrg ${tag}`,
      domainName: `sabypass-${tag}.internal`,
      tenantCode: `SA${tag}`,
      licenseLimit: 50,
      status: 'ACTIVE',
    },
  });
  tenantId = tenant.id;

  const sa = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `sa-${tag}@sabypass.local`,
      passwordHash: pwHash,
      name: 'Top Super Admin',
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      onboardingStatus: 'COMPLETED',
    },
  });
  saId = sa.id;

  const hr = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `hr-${tag}@sabypass.local`,
      passwordHash: pwHash,
      name: 'HR User',
      role: 'HR',
      managerId: saId,
      status: 'ACTIVE',
      onboardingStatus: 'COMPLETED',
    },
  });
  hrId = hr.id;

  const mgr = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `mgr-${tag}@sabypass.local`,
      passwordHash: pwHash,
      name: 'Manager User',
      role: 'MANAGER',
      managerId: hrId,
      status: 'ACTIVE',
      onboardingStatus: 'COMPLETED',
    },
  });
  mgrId = mgr.id;

  const emp = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `emp-${tag}@sabypass.local`,
      passwordHash: pwHash,
      name: 'Employee User',
      role: 'EMPLOYEE',
      managerId: mgrId,
      status: 'ACTIVE',
      onboardingStatus: 'COMPLETED',
    },
  });
  empId = emp.id;

  // Tenant with only an ADMIN (no SUPER_ADMIN) to test scenario 6
  const orphanTenant = await prisma.tenant.create({
    data: {
      companyName: `OrphanAdminOrg ${tag}`,
      domainName: `orphan-${tag}.internal`,
      tenantCode: `OA${tag}`,
      licenseLimit: 10,
      status: 'ACTIVE',
    },
  });
  orphanTenantId = orphanTenant.id;

  const orphanAdmin = await prisma.tenantUser.create({
    data: {
      tenantId: orphanTenantId,
      email: `admin-${tag}@orphan.local`,
      passwordHash: pwHash,
      name: 'Solo Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
      onboardingStatus: 'COMPLETED',
    },
  });
  orphanAdminId = orphanAdmin.id;

  saToken = signToken({ userId: saId, tenantId, role: 'SUPER_ADMIN' });
  hrToken = signToken({ userId: hrId, tenantId, role: 'HR' });
  mgrToken = signToken({ userId: mgrId, tenantId, role: 'MANAGER' });
  empToken = signToken({ userId: empId, tenantId, role: 'EMPLOYEE' });
  orphanAdminToken = signToken({ userId: orphanAdminId, tenantId: orphanTenantId, role: 'ADMIN' });
});

after(async () => {
  const tIds = [tenantId, orphanTenantId].filter(Boolean);
  if (tIds.length > 0) {
    await prisma.notification.deleteMany({ where: { tenantId: { in: tIds } } });
    await prisma.profileAuditLog.deleteMany({ where: { tenantId: { in: tIds } } });
    await prisma.profileSectionState.deleteMany({ where: { tenantId: { in: tIds } } });
    await prisma.profileChangeRequest.deleteMany({ where: { tenantId: { in: tIds } } });
    await prisma.tenantUser.deleteMany({ where: { tenantId: { in: tIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tIds } } });
  }
  await prisma.$disconnect();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('1. SUPER_ADMIN completes initial profile setup -> auto-approved directly, no approval request or notification', async () => {
  const res = await api(`/profile/${saId}/change-requests`, {
    method: 'POST',
    token: saToken,
    body: {
      section: 'basic_info',
      action: 'UPDATE',
      values: {
        gender: 'Male',
        bloodGroup: 'B+',
        nationality: 'Indian',
        maritalStatus: 'Single',
      },
    },
  });
  assert.equal(res.status, 201);

  const dbSa = await prisma.tenantUser.findUnique({ where: { id: saId } });
  assert.equal(dbSa.gender, 'Male');
  assert.equal(dbSa.bloodGroup, 'B+');
  assert.equal(dbSa.nationality, 'Indian');

  const secState = await prisma.profileSectionState.findUnique({
    where: { tenantId_employeeId_sectionKey: { tenantId, employeeId: saId, sectionKey: 'basic_info' } },
  });
  assert.equal(secState?.status, 'APPROVED');

  const pendingReqs = await prisma.profileChangeRequest.count({ where: { tenantId, employeeId: saId } });
  assert.equal(pendingReqs, 0, 'SUPER_ADMIN should not generate approval request rows');

  const notifs = await prisma.notification.count({ where: { tenantId, senderId: saId } });
  assert.equal(notifs, 0, 'SUPER_ADMIN self-save should not emit approval notifications');

  const audit = await prisma.profileAuditLog.findFirst({
    where: { tenantId, employeeId: saId, sectionKey: 'basic_info', action: 'SUPER_ADMIN_SELF_SAVED' },
  });
  assert.ok(audit, 'Audit log should record SUPER_ADMIN_SELF_SAVED');
});

test('2. SUPER_ADMIN edits already-approved profile -> saved directly without HR/Admin approval', async () => {
  const res = await api(`/profile/${saId}/change-requests`, {
    method: 'POST',
    token: saToken,
    body: {
      section: 'basic_info',
      action: 'UPDATE',
      values: {
        gender: 'Male',
        bloodGroup: 'O+',
        nationality: 'Indian',
        maritalStatus: 'Married',
      },
    },
  });
  assert.equal(res.status, 201);

  const dbSa = await prisma.tenantUser.findUnique({ where: { id: saId } });
  assert.equal(dbSa.bloodGroup, 'O+');
  assert.equal(dbSa.maritalStatus, 'Married');
});

test('3. EMPLOYEE submits profile -> routed to HR approval (PENDING, official data preserved)', async () => {
  const res = await api(`/profile/${empId}/change-requests`, {
    method: 'POST',
    token: empToken,
    body: {
      section: 'basic_info',
      action: 'UPDATE',
      values: { gender: 'Female', bloodGroup: 'A+', nationality: 'Indian' },
    },
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.request?.status, 'PENDING');

  const dbEmp = await prisma.tenantUser.findUnique({ where: { id: empId } });
  assert.equal(dbEmp.bloodGroup, null, 'Employee official data must remain untouched until HR approves');
});

test('4. HR submits profile -> routed to higher-level approver (SUPER_ADMIN)', async () => {
  const res = await api(`/profile/${hrId}/change-requests`, {
    method: 'POST',
    token: hrToken,
    body: {
      section: 'basic_info',
      action: 'UPDATE',
      values: { gender: 'Female', bloodGroup: 'AB+', nationality: 'Indian' },
    },
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.request?.status, 'PENDING');
  assert.equal(res.json.request?.assignedApproverId, saId);
});

test('5. MANAGER submits profile -> routed to hierarchy-based approver (PENDING)', async () => {
  const res = await api(`/profile/${mgrId}/change-requests`, {
    method: 'POST',
    token: mgrToken,
    body: {
      section: 'basic_info',
      action: 'UPDATE',
      values: { gender: 'Male', bloodGroup: 'O-', nationality: 'Indian' },
    },
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.request?.status, 'PENDING');
});

test('6. Non-SUPER_ADMIN without higher-level approver -> blocked with 403 NO_HIGHER_APPROVER_AVAILABLE', async () => {
  const res = await api(`/profile/${orphanAdminId}/change-requests`, {
    method: 'POST',
    token: orphanAdminToken,
    body: {
      section: 'basic_info',
      action: 'UPDATE',
      values: { gender: 'Male', bloodGroup: 'B+', nationality: 'Indian' },
    },
  });
  assert.equal(res.status, 403);
  assert.equal(res.json.code, 'NO_HIGHER_APPROVER_AVAILABLE');
});
