/**
 * Unit & E2E Tests: Dynamic Role-Based Organization Hierarchy
 * Covers all 8 scenarios + Apex Infotech regression:
 * 0. Regression: SUPER_ADMIN (0 explicit managerId pointers) MUST sit above HR Head (3 direct reports) when both have managerId: null
 * 1. Super Admin -> HR Head -> Employees
 * 2. Super Admin -> Finance Head -> Finance Employees
 * 3. Super Admin -> Admin -> HR Head -> Junior HR -> Employees
 * 4. Super Admin -> Multiple Dept Heads -> Multiple Managers -> Employees
 * 5. Multiple managers reporting to one department head
 * 6. Multiple employees reporting to one manager
 * 7. Employee without an assigned reporting manager (never promoted above Super Admin)
 * 8. Small company with only Super Admin, HR and Employees
 * + Circular / self-referential managerId safety & GET /api/team/overview + GET /api/hierarchy/tree parity
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import app from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { signToken } from '../../src/lib/jwt.js';
import { buildDynamicOrgForest } from '../../src/services/roleHierarchy.service.js';

let server;
let baseUrl;
const tag = Date.now();
let tenantId;
let saId;
let hrHeadId;
let finHeadId;
let saToken;

async function api(path, { method = 'GET', token } = {}) {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: res.status, json: await res.json() };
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
      companyName: `HierarchyTestOrg ${tag}`,
      domainName: `hier-${tag}.internal`,
      tenantCode: `HT${tag}`,
      licenseLimit: 50,
      status: 'ACTIVE',
    },
  });
  tenantId = tenant.id;

  // Regression setup: SUPER_ADMIN, HR Head, Finance Head all have managerId: null,
  // while 3 employees have managerId: HR Head's id
  const sa = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `sa-${tag}@hier.local`,
      passwordHash: pwHash,
      name: 'CS Biswal',
      role: 'SUPER_ADMIN',
      designation: 'Chairman & Managing Director',
      status: 'ACTIVE',
    },
  });
  saId = sa.id;

  const hrHead = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `hr-${tag}@hier.local`,
      passwordHash: pwHash,
      name: 'HR Head',
      role: 'HR',
      designation: 'HR Head',
      status: 'ACTIVE',
    },
  });
  hrHeadId = hrHead.id;

  const finHead = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `fin-${tag}@hier.local`,
      passwordHash: pwHash,
      name: 'Finance Head',
      role: 'FINANCE',
      designation: 'Finance Head',
      status: 'ACTIVE',
    },
  });
  finHeadId = finHead.id;

  await prisma.tenantUser.createMany({
    data: [
      {
        tenantId,
        email: `e1-${tag}@hier.local`,
        passwordHash: pwHash,
        name: 'Emp One',
        role: 'EMPLOYEE',
        department: 'Engineering',
        managerId: hrHeadId,
        status: 'ACTIVE',
      },
      {
        tenantId,
        email: `e2-${tag}@hier.local`,
        passwordHash: pwHash,
        name: 'Emp Two',
        role: 'EMPLOYEE',
        department: 'IT',
        managerId: hrHeadId,
        status: 'ACTIVE',
      },
      {
        tenantId,
        email: `e3-${tag}@hier.local`,
        passwordHash: pwHash,
        name: 'Emp Three',
        role: 'EMPLOYEE',
        department: 'Product',
        managerId: hrHeadId,
        status: 'ACTIVE',
      },
    ],
  });

  saToken = signToken({ userId: saId, tenantId, role: 'SUPER_ADMIN' });
});

after(async () => {
  if (tenantId) {
    await prisma.tenantUser.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  }
  await prisma.$disconnect();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('0. Regression API parity: SUPER_ADMIN sits at top in both /team/overview and /hierarchy/tree even when HR Head has direct reports and managerId=null', async () => {
  const [overviewRes, treeRes] = await Promise.all([
    api('/team/overview', { token: saToken }),
    api('/hierarchy/tree', { token: saToken }),
  ]);

  assert.equal(overviewRes.status, 200);
  assert.equal(overviewRes.json.orgPreview.root.id, saId);
  assert.equal(overviewRes.json.orgPreview.root.name, 'CS Biswal');
  const overviewChildNames = overviewRes.json.orgPreview.directReports.map((d) => d.name);
  assert.ok(overviewChildNames.includes('HR Head'));
  assert.ok(overviewChildNames.includes('Finance Head'));

  assert.equal(treeRes.status, 200);
  assert.equal(treeRes.json.tree.length, 1, 'Only SUPER_ADMIN should be at Level 0');
  assert.equal(treeRes.json.tree[0].id, saId);
  const lvl1 = treeRes.json.tree[0].subordinates;
  assert.equal(lvl1.length, 2);
  const hrNode = lvl1.find((n) => n.id === hrHeadId);
  assert.ok(hrNode, 'HR Head should be under SUPER_ADMIN');
  assert.equal(hrNode.subordinates.length, 3, 'HR Head should retain all 3 direct reports at Level 2');
});

test('Scenarios 1 & 2: Super Admin -> HR Head -> Employees & Finance Head -> Finance Employees', () => {
  const { roots } = buildDynamicOrgForest([
    { id: 'sa', name: 'Super Admin', role: 'SUPER_ADMIN', managerId: null },
    { id: 'hr', name: 'HR Head', role: 'HR', managerId: 'sa' },
    { id: 'fin', name: 'Finance Head', role: 'FINANCE', managerId: 'sa' },
    { id: 'e1', name: 'HR Exec', role: 'EMPLOYEE', managerId: 'hr' },
    { id: 'f1', name: 'Accountant', role: 'EMPLOYEE', managerId: 'fin' },
  ]);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].id, 'sa');
  assert.equal(roots[0].subordinates.length, 2);
  assert.equal(roots[0].subordinates[0].id, 'hr');
  assert.equal(roots[0].subordinates[0].subordinates[0].id, 'e1');
  assert.equal(roots[0].subordinates[1].id, 'fin');
  assert.equal(roots[0].subordinates[1].subordinates[0].id, 'f1');
});

test('Scenario 3: Super Admin -> Admin -> HR Head -> Junior HR -> Employees (5 levels)', () => {
  const { roots } = buildDynamicOrgForest([
    { id: 'sa', name: 'Super Admin', role: 'SUPER_ADMIN', managerId: null },
    { id: 'adm', name: 'Admin', role: 'ADMIN', managerId: 'sa' },
    { id: 'hrh', name: 'HR Head', role: 'HR', managerId: 'adm' },
    { id: 'jhr', name: 'Junior HR', role: 'HR', managerId: 'hrh' },
    { id: 'emp', name: 'Employee', role: 'EMPLOYEE', managerId: 'jhr' },
  ]);
  assert.equal(roots[0].id, 'sa');
  const adm = roots[0].subordinates[0];
  const hrh = adm.subordinates[0];
  const jhr = hrh.subordinates[0];
  const emp = jhr.subordinates[0];
  assert.equal(adm.depth, 1);
  assert.equal(hrh.depth, 2);
  assert.equal(jhr.depth, 3);
  assert.equal(emp.depth, 4);
  assert.equal(emp.id, 'emp');
});

test('Scenarios 4, 5 & 6: Multiple Dept Heads -> Multiple Managers -> Multiple Employees', () => {
  const { roots } = buildDynamicOrgForest([
    { id: 'sa', name: 'Super Admin', role: 'SUPER_ADMIN', managerId: null },
    { id: 'dh1', name: 'Eng Head', role: 'ADMIN', managerId: 'sa' },
    { id: 'dh2', name: 'Sales Head', role: 'ADMIN', managerId: 'sa' },
    { id: 'm1', name: 'Manager 1', role: 'MANAGER', managerId: 'dh1' },
    { id: 'm2', name: 'Manager 2', role: 'MANAGER', managerId: 'dh1' },
    { id: 'e1', name: 'Emp 1', role: 'EMPLOYEE', managerId: 'm1' },
    { id: 'e2', name: 'Emp 2', role: 'EMPLOYEE', managerId: 'm1' },
    { id: 'e3', name: 'Emp 3', role: 'EMPLOYEE', managerId: 'm2' },
  ]);
  assert.equal(roots[0].subordinates.length, 2);
  const dh1 = roots[0].subordinates.find((n) => n.id === 'dh1');
  assert.equal(dh1.subordinates.length, 2);
  const m1 = dh1.subordinates.find((n) => n.id === 'm1');
  assert.equal(m1.subordinates.length, 2);
});

test('Scenario 7 & Cycle Guard: Employee without manager & cyclic manager pointers never promote above Super Admin', () => {
  const { roots } = buildDynamicOrgForest([
    { id: 'sa', name: 'Super Admin', role: 'SUPER_ADMIN', managerId: null },
    { id: 'solo', name: 'Unassigned Emp', role: 'EMPLOYEE', managerId: null },
    { id: 'c1', name: 'Cyclic A', role: 'MANAGER', managerId: 'c2' },
    { id: 'c2', name: 'Cyclic B', role: 'EMPLOYEE', managerId: 'c1' },
  ]);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].id, 'sa');
  const childIds = roots[0].subordinates.map((s) => s.id);
  assert.ok(childIds.includes('solo'), 'Unassigned employee anchored under Super Admin');
});

test('Scenario 8: Small company with only Super Admin, HR and Employees', () => {
  const { roots } = buildDynamicOrgForest([
    { id: 'sa', name: 'Founder', role: 'SUPER_ADMIN', managerId: null },
    { id: 'hr', name: 'HR', role: 'HR', managerId: null },
    { id: 'e1', name: 'Dev', role: 'EMPLOYEE', managerId: 'hr' },
  ]);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].id, 'sa');
  assert.equal(roots[0].subordinates[0].id, 'hr');
  assert.equal(roots[0].subordinates[0].subordinates[0].id, 'e1');
});
