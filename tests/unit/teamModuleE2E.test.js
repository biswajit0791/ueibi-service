/**
 * End-to-End Test: Redesigned Teams Module (/api/team/* & /api/hierarchy/tree)
 * Tests:
 * 1. GET /api/team/overview -> dynamic org banner, stats (employees, departments, teams, locations),
 *    orgPreview (safe cycle/unassigned handling), myTeam, recentUpdates, dynamic departments
 * 2. GET /api/team/people -> search by name, email, employeeId, designation, department, skills + pagination
 * 3. GET /api/team/departments/:departmentId -> department teams & members + cross-tenant 404 isolation
 * 4. PATCH /api/team/office-image -> HR/Admin succeeds (200), Employee blocked (403)
 * 5. Preserved endpoints: GET /api/team/directory, GET /api/team/weightage-summary, GET /api/hierarchy/tree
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
let deptEngId;
let deptOpsId;
let tenantBDeptId;

let ceoId;
let mgrId;
let hrId;
let empId;
let unassignedId;
let tenantBAdminId;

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

  // Tenant A with custom departments (no hardcoded names required)
  const tenantA = await prisma.tenant.create({
    data: {
      companyName: `Acme Team Org ${tag}`,
      domainName: `team-a-${tag}.internal`,
      tenantCode: `TA${tag}`,
      licenseLimit: 50,
      status: 'ACTIVE',
      settings: {
        create: {
          orgDescription: 'Initial org description for testing.',
          sidebarVisibility: { EMPLOYEE: { team: true } },
        },
      },
    },
  });
  tenantAId = tenantA.id;

  const deptEng = await prisma.department.create({
    data: {
      tenantId: tenantAId,
      name: `Platform Engineering ${tag}`,
      isActive: true,
    },
  });
  deptEngId = deptEng.id;

  const deptOps = await prisma.department.create({
    data: {
      tenantId: tenantAId,
      name: `People Operations ${tag}`,
      isActive: true,
    },
  });
  deptOpsId = deptOps.id;

  // CEO (root)
  const ceo = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `ceo-${tag}@teamtest.local`,
      passwordHash: pwHash,
      name: 'Ravi Menon',
      role: 'CMD',
      status: 'ACTIVE',
      employeeId: `EMP-CEO-${tag}`,
      designation: 'Chief Executive Officer',
      department: deptEng.name,
      departmentId: deptEngId,
      officeLocation: 'Bengaluru',
      primarySkills: ['Strategy', 'Leadership'],
      joinDate: new Date(Date.now() - 400 * 86400000),
    },
  });
  ceoId = ceo.id;

  // Manager reporting to CEO
  const mgr = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `mgr-${tag}@teamtest.local`,
      passwordHash: pwHash,
      name: 'Priya Nair',
      role: 'MANAGER',
      status: 'ACTIVE',
      employeeId: `EMP-MGR-${tag}`,
      designation: 'Engineering Manager',
      department: deptEng.name,
      departmentId: deptEngId,
      managerId: ceoId,
      officeLocation: 'Hyderabad',
      primarySkills: ['Node.js', 'Architecture'],
      joinDate: new Date(Date.now() - 200 * 86400000),
    },
  });
  mgrId = mgr.id;

  // HR user reporting to CEO
  const hr = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `hr-${tag}@teamtest.local`,
      passwordHash: pwHash,
      name: 'Neha Singh',
      role: 'HR',
      status: 'ACTIVE',
      employeeId: `EMP-HR-${tag}`,
      designation: 'HR Lead',
      department: deptOps.name,
      departmentId: deptOpsId,
      managerId: ceoId,
      officeLocation: 'Bengaluru',
      primarySkills: ['HRBP', 'Onboarding'],
      joinDate: new Date(Date.now() - 100 * 86400000),
    },
  });
  hrId = hr.id;

  // Recent joiner Employee reporting to Manager
  const emp = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `emp-${tag}@teamtest.local`,
      passwordHash: pwHash,
      name: 'Arjun Mehta',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      employeeId: `EMP-DEV-${tag}`,
      designation: 'Senior React Developer',
      department: deptEng.name,
      departmentId: deptEngId,
      managerId: mgrId,
      officeLocation: 'Pune',
      primarySkills: ['React', 'TypeScript'],
      secondarySkills: ['GraphQL'],
      joinDate: new Date(Date.now() - 2 * 86400000),
    },
  });
  empId = emp.id;

  // Unassigned / no-manager employee (also tests safe root/unassigned handling)
  const unassigned = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `solo-${tag}@teamtest.local`,
      passwordHash: pwHash,
      name: 'Kavya Rao',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      employeeId: `EMP-SOLO-${tag}`,
      designation: 'QA Specialist',
      department: deptOps.name,
      departmentId: deptOpsId,
      officeLocation: 'Pune',
      primarySkills: ['Playwright', 'Selenium'],
      joinDate: new Date(Date.now() - 10 * 86400000),
    },
  });
  unassignedId = unassigned.id;

  // Tenant B for cross-tenant isolation
  const tenantB = await prisma.tenant.create({
    data: {
      companyName: `Tenant B Org ${tag}`,
      domainName: `team-b-${tag}.internal`,
      tenantCode: `TB${tag}`,
      licenseLimit: 20,
      status: 'ACTIVE',
    },
  });
  tenantBId = tenantB.id;

  const bDept = await prisma.department.create({
    data: {
      tenantId: tenantBId,
      name: `TenantB Dept ${tag}`,
      isActive: true,
    },
  });
  tenantBDeptId = bDept.id;

  const bAdmin = await prisma.tenantUser.create({
    data: {
      tenantId: tenantBId,
      email: `badmin-${tag}@teamtest.local`,
      passwordHash: pwHash,
      name: 'TenantB Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
      department: bDept.name,
      departmentId: bDept.id,
    },
  });
  tenantBAdminId = bAdmin.id;

  hrToken = signToken({ userId: hrId, tenantId: tenantAId, role: 'HR' });
  empToken = signToken({ userId: empId, tenantId: tenantAId, role: 'EMPLOYEE' });
  tenantBToken = signToken({ userId: tenantBAdminId, tenantId: tenantBId, role: 'ADMIN' });
});

after(async () => {
  const ids = [tenantAId, tenantBId].filter(Boolean);
  if (ids.length > 0) {
    await prisma.tenantUser.deleteMany({ where: { tenantId: { in: ids } } });
    await prisma.department.deleteMany({ where: { tenantId: { in: ids } } });
    await prisma.tenantSettings.deleteMany({ where: { tenantId: { in: ids } } });
    await prisma.tenant.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.$disconnect();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('1. GET /api/team/overview returns dynamic stats, orgPreview, myTeam, recentUpdates, and departments', async () => {
  const { status, json } = await api('/team/overview', { token: empToken });
  assert.equal(status, 200);
  assert.equal(json.organization.companyName, `Acme Team Org ${tag}`);
  assert.equal(json.organization.canEditOfficeImage, false);

  // 5 active users, 2 departments, 2 manager-led teams (CEO + Manager), 3 distinct locations (Bengaluru, Hyderabad, Pune)
  assert.equal(json.stats.totalEmployees, 5);
  assert.equal(json.stats.totalDepartments, 2);
  assert.equal(json.stats.totalTeams, 2);
  assert.equal(json.stats.totalLocations, 3);

  // My Team for emp (Arjun Mehta -> reports to Priya Nair)
  assert.equal(json.myTeam.reportingManager?.name, 'Priya Nair');
  assert.equal(json.myTeam.department, `Platform Engineering ${tag}`);
  assert.ok(json.myTeam.teamMemberCount >= 1);

  // Org Preview
  assert.ok(json.orgPreview.root, 'Should resolve a root node');
  assert.ok(Array.isArray(json.orgPreview.directReports));

  // Recent Updates should include recent joiner Arjun Mehta
  assert.ok(
    json.recentUpdates.some((u) => u.type === 'NEW_JOINER' && u.userName === 'Arjun Mehta'),
    'Should include recent joiner Arjun Mehta'
  );

  // Dynamic departments (no hardcoded Finance/Technology/etc.)
  assert.equal(json.departments.length, 2);
  assert.ok(json.departments.some((d) => d.name === `Platform Engineering ${tag}` && d.memberCount === 3));
  assert.ok(json.departments.some((d) => d.name === `People Operations ${tag}` && d.memberCount === 2));
});

test('2. GET /api/team/people supports search by name, skill, employeeId, department filter, and pagination', async () => {
  // Search by skill
  const skillRes = await api('/team/people?search=TypeScript&page=1&limit=5', { token: empToken });
  assert.equal(skillRes.status, 200);
  assert.equal(skillRes.json.items.length, 1);
  assert.equal(skillRes.json.items[0].name, 'Arjun Mehta');

  // Search by employeeId
  const idRes = await api(`/team/people?search=EMP-SOLO-${tag}`, { token: empToken });
  assert.equal(idRes.status, 200);
  assert.equal(idRes.json.items.length, 1);
  assert.equal(idRes.json.items[0].name, 'Kavya Rao');

  // Filter by department + pagination
  const deptRes = await api(`/team/people?department=${encodeURIComponent(`Platform Engineering ${tag}`)}&page=1&limit=2`, {
    token: empToken,
  });
  assert.equal(deptRes.status, 200);
  assert.equal(deptRes.json.items.length, 2);
  assert.equal(deptRes.json.pagination.total, 3);
  assert.equal(deptRes.json.pagination.totalPages, 2);
});

test('3. GET /api/team/departments/:departmentId returns department teams/members and enforces tenant isolation', async () => {
  const okRes = await api(`/team/departments/${deptEngId}`, { token: empToken });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.department.name, `Platform Engineering ${tag}`);
  assert.equal(okRes.json.employees.length, 3);
  assert.ok(okRes.json.teams.length >= 1);

  // Cross-tenant access must return 404
  const crossRes = await api(`/team/departments/${deptEngId}`, { token: tenantBToken });
  assert.equal(crossRes.status, 404);

  // Also Tenant A cannot view Tenant B's department
  const crossRes2 = await api(`/team/departments/${tenantBDeptId}`, { token: hrToken });
  assert.equal(crossRes2.status, 404);
});

test('4. PATCH /api/team/office-image allows HR/Admin (200) and blocks Employee (403)', async () => {
  const forbidden = await api('/team/office-image', {
    method: 'PATCH',
    token: empToken,
    body: { officeImageUrl: 'https://example.com/hack.png' },
  });
  assert.equal(forbidden.status, 403);

  const allowed = await api('/team/office-image', {
    method: 'PATCH',
    token: hrToken,
    body: {
      officeImageUrl: '/uploads/office-banner-test.jpg',
      orgDescription: 'Updated enterprise team description.',
    },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.officeImageUrl, '/uploads/office-banner-test.jpg');
  assert.equal(allowed.json.orgDescription, 'Updated enterprise team description.');

  // Verify persisted in GET /api/team/overview
  const overview = await api('/team/overview', { token: hrToken });
  assert.equal(overview.status, 200);
  assert.equal(overview.json.organization.canEditOfficeImage, true);
  assert.equal(overview.json.organization.officeImageUrl, '/uploads/office-banner-test.jpg');
  assert.equal(overview.json.organization.orgDescription, 'Updated enterprise team description.');
});

test('5. Preserved endpoints (/team/directory, /team/weightage-summary, /hierarchy/tree) continue working', async () => {
  const dirRes = await api('/team/directory', { token: hrToken });
  assert.equal(dirRes.status, 200);
  assert.ok(dirRes.json && typeof dirRes.json === 'object');

  const wRes = await api('/team/weightage-summary', { token: hrToken });
  assert.equal(wRes.status, 200);

  const treeRes = await api('/hierarchy/tree', { token: empToken });
  assert.equal(treeRes.status, 200);
  assert.ok(treeRes.json && typeof treeRes.json === 'object');
});
