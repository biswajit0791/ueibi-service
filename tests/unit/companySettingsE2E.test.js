/**
 * End-to-End Test: Company Settings Module (/api/company/settings, /api/admin/leave-types, /api/admin/wfh/policy)
 * Covers all 6 tabs:
 * 1. General Settings (milestoneWatcherDomains, milestoneAlert*)
 * 2. Working Hours & Schedule (workStartTime, workEndTime, breakDurationMinutes, effectiveFrom, workingDays)
 * 3. Leave Settings & Annual Holiday List (holidayItems -> auto-syncs workingHours.holidays, leave-types CRUD)
 * 4. WFH Policy Settings (PUT /api/admin/wfh/policy + workingHours.wfhMeta)
 * 5. Appraisal & Milestone Rules (financialYearStartMonth/Day, milestoneRequireApproval)
 * 6. RBAC (EMPLOYEE gets 403 on PATCH /company/settings and PUT /admin/wfh/policy) & Tenant Isolation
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

let tenantAId;
let tenantBId;
let regAId;
let hrToken;
let empToken;
let tenantBToken;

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

  const regA = await prisma.companyRegistration.create({
    data: {
      companyName: `Karyam Settings A ${tag}`,
      companyType: 'Private Limited',
      domainName: `kset-a-${tag}.internal`,
      subdomain: `kseta${tag}`,
      tenantCode: `KSA${tag}`,
      fullName: 'Settings Admin',
      designation: 'HR Head',
      email: `cmd-a-${tag}@kset.internal`,
      passwordHash: pwHash,
      acceptedTermsAt: new Date(),
    },
  });
  regAId = regA.id;

  const tenantA = await prisma.tenant.create({
    data: {
      companyName: `Karyam Settings A ${tag}`,
      domainName: `kset-a-${tag}.internal`,
      subdomain: `kseta${tag}`,
      tenantCode: `KSA${tag}`,
      registrationId: regAId,
      licenseLimit: 50,
      status: 'ACTIVE',
    },
  });
  tenantAId = tenantA.id;

  const hr = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `hr-${tag}@kset-a.internal`,
      passwordHash: pwHash,
      name: 'Super Admin',
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
    },
  });

  const emp = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `emp-${tag}@kset-a.internal`,
      passwordHash: pwHash,
      name: 'Regular Employee',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
    },
  });

  const tenantB = await prisma.tenant.create({
    data: {
      companyName: `Other Tenant B ${tag}`,
      domainName: `kset-b-${tag}.internal`,
      subdomain: `ksetb${tag}`,
      tenantCode: `KSB${tag}`,
      licenseLimit: 10,
      status: 'ACTIVE',
    },
  });
  tenantBId = tenantB.id;

  const hrB = await prisma.tenantUser.create({
    data: {
      tenantId: tenantBId,
      email: `hrb-${tag}@kset-b.internal`,
      passwordHash: pwHash,
      name: 'HR B',
      role: 'HR',
      status: 'ACTIVE',
    },
  });

  hrToken = signToken({ userId: hr.id, tenantId: tenantAId, role: 'SUPER_ADMIN', userType: 'TENANT_USER' });
  empToken = signToken({ userId: emp.id, tenantId: tenantAId, role: 'EMPLOYEE', userType: 'TENANT_USER' });
  tenantBToken = signToken({ userId: hrB.id, tenantId: tenantBId, role: 'HR', userType: 'TENANT_USER' });
});

after(async () => {
  await prisma.leaveAuditLog.deleteMany({ where: { tenantId: { in: [tenantAId, tenantBId] } } }).catch(() => {});
  await prisma.leaveBalance.deleteMany({ where: { tenantId: { in: [tenantAId, tenantBId] } } }).catch(() => {});
  await prisma.wfhPolicy.deleteMany({ where: { tenantId: { in: [tenantAId, tenantBId] } } }).catch(() => {});
  await prisma.leaveType.deleteMany({ where: { tenantId: { in: [tenantAId, tenantBId] } } }).catch(() => {});
  await prisma.tenantSettings.deleteMany({ where: { tenantId: { in: [tenantAId, tenantBId] } } }).catch(() => {});
  await prisma.tenantUser.deleteMany({ where: { tenantId: { in: [tenantAId, tenantBId] } } }).catch(() => {});
  await prisma.tenant.deleteMany({ where: { id: { in: [tenantAId, tenantBId] } } }).catch(() => {});
  if (regAId) await prisma.companyRegistration.delete({ where: { id: regAId } }).catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('1. GET /api/company/settings returns defaults with breakDurationMinutes and holidayItems', async () => {
  const { status, json } = await api('/company/settings', { token: hrToken });
  assert.equal(status, 200);
  assert.ok(json.settings);
  assert.equal(json.settings.workingHours.breakDurationMinutes, 60);
  assert.deepEqual(json.settings.workingHours.holidayItems, []);
  assert.deepEqual(json.settings.workingHours.workingDays, [1, 2, 3, 4, 5]);
});

test('2. Tab 1 (General Settings) persists authorized domains and milestone alerts', async () => {
  const { status, json } = await api('/company/settings', {
    method: 'PATCH',
    token: hrToken,
    body: {
      milestoneWatcherDomains: ['acmecorp.com', 'acmeconsulting.com'],
      milestoneAlertEnabled: true,
      milestoneAlertDaysBefore: 2,
      milestoneAlertFrequencyDays: 1,
      milestoneAlertOnlyNoProgress: false,
      milestoneAlertSubject: 'Custom subject: {{milestoneTitle}}',
      milestoneAlertBody: 'Custom body for {{taskTitle}}',
    },
  });
  assert.equal(status, 200);
  assert.deepEqual(json.settings.milestoneWatcherDomains, ['acmecorp.com', 'acmeconsulting.com']);
  assert.equal(json.settings.milestoneAlertDaysBefore, 2);
  assert.equal(json.settings.milestoneAlertOnlyNoProgress, false);
  assert.equal(json.settings.milestoneAlertSubject, 'Custom subject: {{milestoneTitle}}');
});

test('3. Tab 2 (Working Hours & Schedule) persists schedule, breakDurationMinutes, effectiveFrom and validates format', async () => {
  const bad = await api('/company/settings', {
    method: 'PATCH',
    token: hrToken,
    body: { workingHours: { workStartTime: '9am' } },
  });
  assert.equal(bad.status, 400);

  const { status, json } = await api('/company/settings', {
    method: 'PATCH',
    token: hrToken,
    body: {
      workingHours: {
        workStartTime: '09:30',
        workEndTime: '18:30',
        breakDurationMinutes: 45,
        effectiveFrom: '2026-04-01',
        workingDays: [1, 2, 3, 4, 5, 6],
      },
    },
  });
  assert.equal(status, 200);
  assert.equal(json.settings.workingHours.workStartTime, '09:30');
  assert.equal(json.settings.workingHours.workEndTime, '18:30');
  assert.equal(json.settings.workingHours.breakDurationMinutes, 45);
  assert.equal(json.settings.workingHours.effectiveFrom, '2026-04-01');
  assert.deepEqual(json.settings.workingHours.workingDays, [1, 2, 3, 4, 5, 6]);
});

test('4. Tab 3 (Leave Settings & Annual Holiday List) syncs active holidayItems to workingHours.holidays', async () => {
  const { status, json } = await api('/company/settings', {
    method: 'PATCH',
    token: hrToken,
    body: {
      workingHours: {
        holidayItems: [
          {
            id: 'hol-1',
            name: 'Republic Day',
            date: '2026-01-26',
            description: 'National Holiday',
            isActive: true,
          },
          {
            id: 'hol-2',
            name: 'Optional Holiday',
            date: '2026-03-04',
            description: 'Inactive test',
            isActive: false,
          },
        ],
      },
    },
  });
  assert.equal(status, 200);
  assert.equal(json.settings.workingHours.holidayItems.length, 2);
  assert.deepEqual(json.settings.workingHours.holidays, ['2026-01-26']);
  // Preserves Tab 2 workingHours fields
  assert.equal(json.settings.workingHours.workStartTime, '09:30');

  // Leave type creation
  const ltRes = await api('/admin/leave-types', {
    method: 'POST',
    token: hrToken,
    body: {
      name: 'Annual Leave',
      code: 'ANNUAL',
      defaultDays: 18,
      allocationType: 'ANNUAL',
      isPaid: true,
      allowHalfDay: true,
      requiresApproval: true,
    },
  });
  assert.equal(ltRes.status, 201);
});

test('5. Tab 4 (WFH Policy Settings) persists WFH policy and wfhMeta', async () => {
  const wfhRes = await api('/admin/wfh/policy', {
    method: 'PUT',
    token: hrToken,
    body: {
      isEnabled: true,
      annualDays: 24,
      requiresApproval: true,
      maxConsecutiveDays: 3,
      minNoticeDays: 1,
      monthlyLimit: 4,
    },
  });
  assert.equal(wfhRes.status, 200);

  const metaRes = await api('/company/settings', {
    method: 'PATCH',
    token: hrToken,
    body: {
      workingHours: {
        wfhMeta: {
          policyName: 'Standard WFH',
          policyCode: 'WFH-STD',
          description: 'Hybrid remote policy',
          frequency: 'ANNUAL',
          carryForwardAllowed: false,
          requiresDocument: false,
        },
      },
    },
  });
  assert.equal(metaRes.status, 200);
  assert.equal(metaRes.json.settings.workingHours.wfhMeta.policyCode, 'WFH-STD');

  const getWfh = await api('/wfh/policy', { token: empToken });
  assert.equal(getWfh.status, 200);
  const policy = getWfh.json.policy || getWfh.json;
  assert.equal(policy.annualDays, 24);
});

test('6. Tab 5 (Appraisal & Milestone Rules) persists FY start and milestoneRequireApproval', async () => {
  const { status, json } = await api('/company/settings', {
    method: 'PATCH',
    token: hrToken,
    body: {
      financialYearStartMonth: 7,
      financialYearStartDay: 1,
      milestoneRequireApproval: false,
    },
  });
  assert.equal(status, 200);
  assert.equal(json.settings.financialYearStartMonth, 7);
  assert.equal(json.settings.financialYearStartDay, 1);
  assert.equal(json.settings.milestoneRequireApproval, false);
});

test('7. RBAC and Tenant Isolation are enforced', async () => {
  const empPatch = await api('/company/settings', {
    method: 'PATCH',
    token: empToken,
    body: { milestoneRequireApproval: true },
  });
  assert.equal(empPatch.status, 403);

  const empWfh = await api('/admin/wfh/policy', {
    method: 'PUT',
    token: empToken,
    body: { isEnabled: false, annualDays: 0 },
  });
  assert.equal(empWfh.status, 403);

  const tenantBRes = await api('/company/settings', { token: tenantBToken });
  assert.equal(tenantBRes.status, 200);
  assert.deepEqual(tenantBRes.json.settings.milestoneWatcherDomains, []);
  assert.deepEqual(tenantBRes.json.settings.workingHours.holidayItems, []);
});
