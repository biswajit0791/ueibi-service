import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import app from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { env } from '../../src/config/env.js';

let server;
let baseUrl;
let tenantId;
let otherTenantId;
let hrId;
let itUserId;
let adminUserId;
let existingEmpId;
let newEmpId;
let onboardingId;

let hrToken;
let itToken;
let adminToken;
let existingEmpToken;
let newEmpToken;
let otherHrToken;

function signToken(payload) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: '1h' });
}

async function api(path, { method = 'GET', token = hrToken, body } = {}) {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

test.before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const tag = Date.now();
  const pwHash = await bcrypt.hash('Password@123', 10);

  const tenant = await prisma.tenant.create({
    data: {
      companyName: `Onboarding Tenant ${tag}`,
      domainName: `onb-${tag}.internal`,
      tenantCode: `OB${tag}`,
      licenseLimit: 25,
      status: 'ACTIVE',
    },
  });
  tenantId = tenant.id;

  await prisma.department.createMany({
    data: [
      { tenantId, name: 'Technology', isActive: true },
      { tenantId, name: 'Human Resources', isActive: true },
      { tenantId, name: 'IT Infrastructure', isActive: true },
      { tenantId, name: 'Admin & Facilities', isActive: true },
    ],
  });

  const otherTenant = await prisma.tenant.create({
    data: {
      companyName: `Foreign Tenant ${tag}`,
      domainName: `for-${tag}.internal`,
      tenantCode: `FT${tag}`,
      licenseLimit: 10,
      status: 'ACTIVE',
    },
  });
  otherTenantId = otherTenant.id;

  const hrUser = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `hr@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Meera HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP-HR-1',
      department: 'Human Resources',
      designation: 'HR Manager',
      onboardingStatus: 'COMPLETED',
    },
  });
  hrId = hrUser.id;
  hrToken = signToken({ userId: hrId, tenantId, role: 'HR' });

  const itUser = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `it@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Karthik IT',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP-IT-1',
      department: 'IT Infrastructure',
      designation: 'IT Lead',
      onboardingStatus: 'COMPLETED',
    },
  });
  itUserId = itUser.id;
  itToken = signToken({ userId: itUserId, tenantId, role: 'EMPLOYEE' });

  const adminUser = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `facilities@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Ritu Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP-ADM-1',
      department: 'Admin & Facilities',
      designation: 'Facilities Lead',
      onboardingStatus: 'COMPLETED',
    },
  });
  adminUserId = adminUser.id;
  adminToken = signToken({ userId: adminUserId, tenantId, role: 'ADMIN' });

  const existingEmp = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `veteran@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Veteran Employee',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP-VET-1',
      department: 'Technology',
      designation: 'Senior Engineer',
      onboardingStatus: 'COMPLETED',
    },
  });
  existingEmpId = existingEmp.id;
  existingEmpToken = signToken({ userId: existingEmpId, tenantId, role: 'EMPLOYEE' });

  const otherHr = await prisma.tenantUser.create({
    data: {
      tenantId: otherTenantId,
      email: `hr@${otherTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Foreign HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      onboardingStatus: 'COMPLETED',
    },
  });
  otherHrToken = signToken({ userId: otherHr.id, tenantId: otherTenantId, role: 'HR' });
});

test.after(async () => {
  await prisma.tenant.deleteMany({ where: { id: { in: [tenantId, otherTenantId].filter(Boolean) } } }).catch(() => {});
  await new Promise((resolve) => server.close(resolve));
});

test('1. Creating a new employee puts them in Onboarding (not normal Employee Records) without duplicating account', async () => {
  const domain = (await prisma.tenant.findUnique({ where: { id: tenantId } })).domainName;

  const createRes = await api('/employees', {
    method: 'POST',
    token: hrToken,
    body: {
      firstName: 'Aarav',
      lastName: 'Sharma',
      name: 'Aarav Sharma',
      email: `aarav.sharma@${domain}`,
      employeeId: 'EMP-ONB-101',
      empType: 'PERMANENT',
      designation: 'Software Engineer',
      department: 'Technology',
      phone: '9876543210',
      joinDate: new Date().toISOString().slice(0, 10),
      role: 'EMPLOYEE',
      sendWelcomeEmail: false,
    },
  });
  assert.equal(createRes.status, 201, JSON.stringify(createRes.json));
  assert.equal(createRes.json.user.onboardingStatus, 'PENDING');
  newEmpId = createRes.json.user.id;
  onboardingId = createRes.json.onboardingId;
  assert.ok(newEmpId);
  assert.ok(onboardingId);

  newEmpToken = signToken({ userId: newEmpId, tenantId, role: 'EMPLOYEE' });

  // Normal Employee Records MUST NOT list the new onboarding employee, while existing active employees stay present
  const empRecordsRes = await api('/employees?page=1&limit=50', { token: hrToken });
  assert.equal(empRecordsRes.status, 200);
  const listedIds = empRecordsRes.json.items.map((u) => u.id);
  assert.ok(listedIds.includes(existingEmpId), 'Existing completed employee must remain in Employee Records');
  assert.ok(!listedIds.includes(newEmpId), 'New onboarding employee must NOT appear in normal Employee Records');

  // Verify single TenantUser account in DB (zero duplicates)
  const dbCount = await prisma.tenantUser.count({
    where: { tenantId, email: `aarav.sharma@${domain}` },
  });
  assert.equal(dbCount, 1);

  // Onboarding tracker lists Aarav with 0 / 6 (0%)
  const trackerRes = await api('/onboarding?tab=onboarding', { token: hrToken });
  assert.equal(trackerRes.status, 200);
  const found = trackerRes.json.items.find((r) => r.employeeId === newEmpId);
  assert.ok(found, 'New employee must appear in Onboarding Tracker');
  assert.equal(found.completedTasksCount, 0);
  assert.equal(found.totalTasksCount, 6);
  assert.equal(found.progressPercent, 0);
  assert.equal(found.tasks.length, 6);

  // Check sidebar visibility includes onboarding for new employee and IT user
  const empVis = await api('/hierarchy/visibility', { token: newEmpToken });
  assert.equal(empVis.status, 200);
  assert.equal(empVis.json.mySidebarVisibility?.onboarding, true);

  const itVis = await api('/hierarchy/visibility', { token: itToken });
  assert.equal(itVis.status, 200);
  assert.equal(itVis.json.mySidebarVisibility?.onboarding, true);
});

test('2. Strict RBAC & Tenant Isolation: Employee self-only, department ownership, cross-employee & cross-tenant blocked', async () => {
  const empTrackerBlocked = await api('/onboarding', { token: newEmpToken });
  assert.equal(empTrackerBlocked.status, 403);

  // Veteran employee (another employee in same tenant) CANNOT read Aarav onboarding
  const crossEmpBlocked = await api(`/onboarding/${onboardingId}`, { token: existingEmpToken });
  assert.equal(crossEmpBlocked.status, 403);

  // Foreign tenant HR CANNOT read or modify Aarav onboarding
  const crossTenantRead = await api(`/onboarding/${onboardingId}`, { token: otherHrToken });
  assert.equal(crossTenantRead.status, 404);

  const myRes = await api('/onboarding/me', { token: newEmpToken });
  assert.equal(myRes.status, 200);
  const tasks = myRes.json.onboarding.tasks;
  const hrTask = tasks.find((t) => t.taskKey === 'HR_VERIFICATION');
  const itTask = tasks.find((t) => t.taskKey === 'IT_SETUP');
  const adminTask = tasks.find((t) => t.taskKey === 'ADMIN_FACILITIES');

  // Employee CANNOT complete HR, IT, or Admin tasks or write Team Remarks
  const empCheatHr = await api(`/onboarding/${onboardingId}/tasks/${hrTask.id}`, {
    method: 'PATCH',
    token: newEmpToken,
    body: { status: 'COMPLETED' },
  });
  assert.equal(empCheatHr.status, 403);

  const empCheatIt = await api(`/onboarding/${onboardingId}/tasks/${itTask.id}`, {
    method: 'PATCH',
    token: newEmpToken,
    body: { status: 'COMPLETED' },
  });
  assert.equal(empCheatIt.status, 403);

  const empCheatRemarks = await api(`/onboarding/${onboardingId}/tasks/${hrTask.id}`, {
    method: 'PATCH',
    token: newEmpToken,
    body: { teamRemarks: 'Self approved' },
  });
  assert.equal(empCheatRemarks.status, 403);

  // HR CANNOT update IT_SETUP or ADMIN_FACILITIES
  const hrTouchItBlocked = await api(`/onboarding/${onboardingId}/tasks/${itTask.id}`, {
    method: 'PATCH',
    token: hrToken,
    body: { status: 'COMPLETED' },
  });
  assert.equal(hrTouchItBlocked.status, 403);

  // IT CANNOT update HR_VERIFICATION or ADMIN_FACILITIES
  const itTouchHrBlocked = await api(`/onboarding/${onboardingId}/tasks/${hrTask.id}`, {
    method: 'PATCH',
    token: itToken,
    body: { status: 'COMPLETED' },
  });
  assert.equal(itTouchHrBlocked.status, 403);

  const itTouchAdminBlocked = await api(`/onboarding/${onboardingId}/tasks/${adminTask.id}`, {
    method: 'PATCH',
    token: itToken,
    body: { status: 'COMPLETED' },
  });
  assert.equal(itTouchAdminBlocked.status, 403);

  // Admin CANNOT approve HR_VERIFICATION or IT_SETUP
  const adminTouchItBlocked = await api(`/onboarding/${onboardingId}/tasks/${itTask.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: { status: 'COMPLETED' },
  });
  assert.equal(adminTouchItBlocked.status, 403);
});

test('3. End-to-end onboarding progression, document review, remarks & auto-transition to active Employee Records', async () => {
  const me1 = await api('/onboarding/me', { token: newEmpToken });
  const tasks = me1.json.onboarding.tasks;
  const tProfile = tasks.find((t) => t.taskKey === 'COMPLETE_PROFILE');
  const tDocs = tasks.find((t) => t.taskKey === 'DOCS_POLICY_SIGNOFF');
  const tHr = tasks.find((t) => t.taskKey === 'HR_VERIFICATION');
  const tAccess = tasks.find((t) => t.taskKey === 'SYSTEM_ACCESS');
  const tIt = tasks.find((t) => t.taskKey === 'IT_SETUP');
  const tAdmin = tasks.find((t) => t.taskKey === 'ADMIN_FACILITIES');

  // Employee uploads document & adds self remarks
  const uploadDoc = await api(`/onboarding/${onboardingId}/documents`, {
    method: 'POST',
    token: newEmpToken,
    body: {
      docType: 'PAN_CARD',
      title: 'PAN Card Copy',
      fileUrl: '/api/uploads/pan-sample.pdf',
      fileName: 'pan-sample.pdf',
    },
  });
  assert.equal(uploadDoc.status, 201);
  const docId = uploadDoc.json.document.id;

  // Employee completes Complete Employee Profile (1/6 = 17%)
  const step1 = await api(`/onboarding/${onboardingId}/tasks/${tProfile.id}`, {
    method: 'PATCH',
    token: newEmpToken,
    body: { status: 'COMPLETED', selfRemarks: 'All personal & bank info saved' },
  });
  assert.equal(step1.status, 200);
  assert.equal(step1.json.onboarding.completedTasksCount, 1);
  assert.equal(step1.json.onboarding.progressPercent, 17);
  assert.equal(step1.json.onboarding.overallStatus, 'IN_PROGRESS');

  // Employee signs off joining policies (2/6 = 33%)
  const signOff = await api(`/onboarding/${onboardingId}/sign-off`, {
    method: 'POST',
    token: newEmpToken,
    body: {
      acknowledgedPolicies: ['Code of Conduct & Workplace Ethics Policy', 'NDA Policy'],
      remarks: 'Policies acknowledged',
      markCompleted: true,
    },
  });
  assert.equal(signOff.status, 200);
  assert.equal(signOff.json.onboarding.completedTasksCount, 2);
  assert.equal(signOff.json.onboarding.progressPercent, 33);

  // HR approves document and completes HR_VERIFICATION + SYSTEM_ACCESS
  const docApprove = await api(`/onboarding/${onboardingId}/documents/${docId}`, {
    method: 'PATCH',
    token: hrToken,
    body: { verificationStatus: 'APPROVED', remarks: 'PAN verified' },
  });
  assert.equal(docApprove.status, 200);
  assert.equal(docApprove.json.document.verificationStatus, 'APPROVED');

  const step3 = await api(`/onboarding/${onboardingId}/tasks/${tHr.id}`, {
    method: 'PATCH',
    token: hrToken,
    body: { status: 'COMPLETED', teamRemarks: 'Documents & profile verified' },
  });
  assert.equal(step3.status, 200);
  assert.equal(step3.json.onboarding.completedTasksCount, 3);
  assert.equal(step3.json.onboarding.progressPercent, 50);

  // HR rejects & IT cannot complete early manual finalize while mandatory tasks pending
  const prematureComplete = await api(`/onboarding/${onboardingId}/complete`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(prematureComplete.status, 400);

  // IT user updates SYSTEM_ACCESS & IT_SETUP (5/6 = 83%)
  const step4 = await api(`/onboarding/${onboardingId}/tasks/${tAccess.id}`, {
    method: 'PATCH',
    token: itToken,
    body: { status: 'COMPLETED', teamRemarks: 'Google Workspace & HRMS provisioned' },
  });
  assert.equal(step4.status, 200);
  assert.equal(step4.json.onboarding.completedTasksCount, 4);

  const step5 = await api(`/onboarding/${onboardingId}/tasks/${tIt.id}`, {
    method: 'PATCH',
    token: itToken,
    body: { status: 'COMPLETED', teamRemarks: 'MacBook Pro assigned' },
  });
  assert.equal(step5.status, 200);
  assert.equal(step5.json.onboarding.completedTasksCount, 5);
  assert.equal(step5.json.onboarding.progressPercent, 83);

  // Admin completes final mandatory task -> auto-transitions Onboarding -> COMPLETED and moves to normal Employee Records!
  const step6 = await api(`/onboarding/${onboardingId}/tasks/${tAdmin.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: { status: 'COMPLETED', teamRemarks: 'Desk B-12 & RFID card issued' },
  });
  assert.equal(step6.status, 200);
  assert.equal(step6.json.onboarding.completedTasksCount, 6);
  assert.equal(step6.json.onboarding.progressPercent, 100);
  assert.equal(step6.json.onboarding.overallStatus, 'COMPLETED');
  assert.equal(step6.json.becameCompleted, true);

  // Now normal Employee Records MUST list Aarav automatically with zero duplicate user rows!
  const empRecordsAfter = await api('/employees?page=1&limit=50', { token: hrToken });
  assert.equal(empRecordsAfter.status, 200);
  const aaravRow = empRecordsAfter.json.items.find((u) => u.id === newEmpId);
  assert.ok(aaravRow, 'Completed onboarding employee must now appear in normal Employee Records');
  assert.equal(aaravRow.status, 'ACTIVE');

  // Notifications were recorded cleanly for participants
  const notifs = await prisma.notification.findMany({
    where: { tenantId, entityType: 'ONBOARDING', entityId: onboardingId },
  });
  assert.ok(notifs.length >= 2, 'Expected real onboarding notifications in DB');
});
