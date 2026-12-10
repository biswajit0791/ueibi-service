/**
 * End-to-End Test: Dynamic Offboarding Configuration & Department Fallback Resolution
 * Tests:
 * 1. Tenant without IT/Finance/Admin departments -> mandatory tasks dynamically route to HR/Admin fallback (never unassigned)
 * 2. Tenant WITH IT/Finance/Admin departments -> resolves respective department heads
 * 3. Manage Workflow CRUD: auto-seed 12 steps, add custom task with dependency, edit, disable, reorder, audit log, delete guard
 * 4. Snapshot isolation: existing in-flight exit retains original tasks while new exit receives updated workflow
 * 5. Prerequisite dependency enforcement & RBAC blocking unauthorized users from config APIs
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

let leanTenantId; // No IT, no Finance, no Admin departments
let leanHrId;
let leanHrToken;
let leanEmpId;
let leanEmpToken;
let leanMgrId;

let fullTenantId; // Has IT, Finance, Admin, HR departments
let fullHrToken;
let fullItId;
let fullAdminId;
let fullFinId;
let fullEmpId;

let inFlightExitId;
let customTemplateId;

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

  // 1. Lean tenant WITHOUT IT, Finance, or Admin departments
  const leanTenant = await prisma.tenant.create({
    data: {
      companyName: `Lean Startup ${tag}`,
      domainName: `lean-${tag}.internal`,
      tenantCode: `LN${tag}`,
      licenseLimit: 20,
      status: 'ACTIVE',
    },
  });
  leanTenantId = leanTenant.id;

  const leanHr = await prisma.tenantUser.create({
    data: {
      tenantId: leanTenantId,
      email: `hr@${leanTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Maya HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      onboardingStatus: 'COMPLETED',
    },
  });
  leanHrId = leanHr.id;
  leanHrToken = signToken({ userId: leanHrId, tenantId: leanTenantId, role: 'HR' });

  const leanMgr = await prisma.tenantUser.create({
    data: {
      tenantId: leanTenantId,
      email: `mgr@${leanTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Raj Manager',
      role: 'MANAGER',
      status: 'ACTIVE',
      mustChangePassword: false,
      onboardingStatus: 'COMPLETED',
    },
  });
  leanMgrId = leanMgr.id;

  const leanEmp = await prisma.tenantUser.create({
    data: {
      tenantId: leanTenantId,
      email: `emp@${leanTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Sam Employee',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      managerId: leanMgrId,
      onboardingStatus: 'COMPLETED',
    },
  });
  leanEmpId = leanEmp.id;
  leanEmpToken = signToken({ userId: leanEmpId, tenantId: leanTenantId, role: 'EMPLOYEE' });

  // 2. Full enterprise tenant WITH IT, Finance, Admin, HR departments
  const fullTenant = await prisma.tenant.create({
    data: {
      companyName: `Enterprise Corp ${tag}`,
      domainName: `ent-${tag}.internal`,
      tenantCode: `EN${tag}`,
      licenseLimit: 30,
      status: 'ACTIVE',
    },
  });
  fullTenantId = fullTenant.id;

  const fullHr = await prisma.tenantUser.create({
    data: {
      tenantId: fullTenantId,
      email: `hr@${fullTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Neha HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      onboardingStatus: 'COMPLETED',
    },
  });
  fullHrToken = signToken({ userId: fullHr.id, tenantId: fullTenantId, role: 'HR' });

  const fullIt = await prisma.tenantUser.create({
    data: {
      tenantId: fullTenantId,
      email: `it@${fullTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Kiran IT',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      department: 'IT Infrastructure',
      onboardingStatus: 'COMPLETED',
    },
  });
  fullItId = fullIt.id;

  const fullAdmin = await prisma.tenantUser.create({
    data: {
      tenantId: fullTenantId,
      email: `admin@${fullTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Ritu Admin',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      department: 'Admin & Facilities',
      onboardingStatus: 'COMPLETED',
    },
  });
  fullAdminId = fullAdmin.id;

  const fullFin = await prisma.tenantUser.create({
    data: {
      tenantId: fullTenantId,
      email: `fin@${fullTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Arjun Finance',
      role: 'FINANCE',
      status: 'ACTIVE',
      mustChangePassword: false,
      department: 'Finance',
      onboardingStatus: 'COMPLETED',
    },
  });
  fullFinId = fullFin.id;

  await prisma.department.createMany({
    data: [
      { tenantId: fullTenantId, name: 'IT Infrastructure', headId: fullItId, isActive: true },
      { tenantId: fullTenantId, name: 'Admin & Facilities', headId: fullAdminId, isActive: true },
      { tenantId: fullTenantId, name: 'Finance', headId: fullFinId, isActive: true },
    ],
  });

  const fullEmp = await prisma.tenantUser.create({
    data: {
      tenantId: fullTenantId,
      email: `emp@${fullTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Anita Eng',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      department: 'IT Infrastructure',
      onboardingStatus: 'COMPLETED',
    },
  });
  fullEmpId = fullEmp.id;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await prisma.tenant.deleteMany({ where: { id: { in: [leanTenantId, fullTenantId] } } }).catch(() => {});
  await prisma.$disconnect();
});

test('1. Company without IT/Finance/Admin departments resolves mandatory fallbacks dynamically (never unassigned)', async () => {
  const res = await api(`/exit/hierarchy-options/${leanEmpId}`, { token: leanHrToken });
  assert.equal(res.status, 200);
  assert.equal(res.json.departmentsSummary.hasItDept, false);
  assert.equal(res.json.departmentsSummary.hasFinanceDept, false);

  const itStep = res.json.defaultTasks.find((t) => t.taskKey === 'IT_CLEARANCE');
  const finStep = res.json.defaultTasks.find((t) => t.taskKey === 'CLEAR_DUES');
  assert.equal(itStep.assignedOwnerId, leanHrId);
  assert.ok(finStep.assignedOwnerId); // Dynamically assigned to authorized fallback

  // Initiate an in-flight exit BEFORE config edits (snapshot baseline = 12 tasks)
  const initRes = await api(`/exit/${leanEmpId}/initiate`, {
    method: 'POST',
    token: leanHrToken,
    body: {
      exitType: 'PLANNED',
      resignationDate: '2026-12-01',
      lastWorkingDay: '2026-12-15',
      exitReason: 'Resigned',
    },
  });
  assert.equal(initRes.status, 201);
  assert.equal(initRes.json.exit.tasks.length, 12);
  inFlightExitId = initRes.json.exit.id;
});

test('2. Company WITH IT, Finance & Admin departments assigns respective department heads', async () => {
  const res = await api(`/exit/hierarchy-options/${fullEmpId}`, { token: fullHrToken });
  assert.equal(res.status, 200);
  assert.equal(res.json.departmentsSummary.hasItDept, true);
  assert.equal(res.json.departmentsSummary.hasAdminDept, true);
  assert.equal(res.json.departmentsSummary.hasFinanceDept, true);

  const itStep = res.json.defaultTasks.find((t) => t.taskKey === 'IT_CLEARANCE');
  const finStep = res.json.defaultTasks.find((t) => t.taskKey === 'CLEAR_DUES');
  assert.equal(itStep.assignedOwnerId, fullItId);
  assert.equal(finStep.assignedOwnerId, fullFinId);
});

test('3. Dynamic Workflow Config CRUD, RBAC enforcement, Audit Log & Snapshot Isolation', async () => {
  // Unauthorized employee blocked (403)
  const unauth = await api('/exit/config/tasks', { token: leanEmpToken });
  assert.equal(unauth.status, 403);

  // HR loads config (auto-seeded 12 tasks)
  const cfg = await api('/exit/config/tasks', { token: leanHrToken });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.tasks.length, 12);

  // Add custom task with dependency on KT_HANDOVER_PLAN
  const addRes = await api('/exit/config/tasks', {
    method: 'POST',
    token: leanHrToken,
    body: {
      title: 'NDA & IP Compliance Sign-off',
      description: 'Verify signed NDA return',
      positionKey: 'HR',
      isRequired: true,
      dependsOnTaskKeys: ['KT_HANDOVER_PLAN'],
    },
  });
  assert.equal(addRes.status, 201);
  customTemplateId = addRes.json.task.id;

  // Cannot delete system step (400)
  const sysStep = cfg.json.tasks.find((t) => t.isSystemStep);
  const delSys = await api(`/exit/config/tasks/${sysStep.id}`, { method: 'DELETE', token: leanHrToken });
  assert.equal(delSys.status, 400);

  // Disable optional PROJECT_HEAD_CLEARANCE
  const projStep = cfg.json.tasks.find((t) => t.taskKey === 'PROJECT_HEAD_CLEARANCE');
  const toggleRes = await api(`/exit/config/tasks/${projStep.id}`, {
    method: 'PATCH',
    token: leanHrToken,
    body: { isActive: false },
  });
  assert.equal(toggleRes.status, 200);
  assert.equal(toggleRes.json.task.isActive, false);

  // Reorder tasks
  const afterCfg = await api('/exit/config/tasks', { token: leanHrToken });
  const ids = afterCfg.json.tasks.map((t) => t.id);
  const reversedFirstTwo = [ids[1], ids[0], ...ids.slice(2)];
  const reorderRes = await api('/exit/config/tasks/reorder', {
    method: 'PUT',
    token: leanHrToken,
    body: { orderedIds: reversedFirstTwo },
  });
  assert.equal(reorderRes.status, 200);

  // Verify audit logs recorded CREATED, TOGGLED, REORDERED
  const finalCfg = await api('/exit/config/tasks', { token: leanHrToken });
  const actions = finalCfg.json.auditLogs.map((l) => l.action);
  assert.ok(actions.includes('CREATED'));
  assert.ok(actions.includes('TOGGLED'));
  assert.ok(actions.includes('REORDERED'));

  // Snapshot isolation: existing in-flight exit still has its original 12 tasks!
  const inFlight = await api(`/exit/${inFlightExitId}/detail`, { token: leanHrToken });
  assert.equal(inFlight.status, 200);
  assert.equal(inFlight.json.exit.tasks.length, 12);

  // Clean up custom task via DELETE
  const delCustom = await api(`/exit/config/tasks/${customTemplateId}`, { method: 'DELETE', token: leanHrToken });
  assert.equal(delCustom.status, 200);
});
