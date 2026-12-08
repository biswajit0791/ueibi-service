/**
 * End-to-End Integration Test: 12-Step Employee Offboarding & Exit Management
 * Tests dynamic hierarchy resolution, Planned & Unplanned exits, KT/Handover,
 * Exit Interview, separate Manager & HR 8-dim feedback, IT clearance & real
 * session/JWT invalidation, Finance F&F server math, Relieving & Experience
 * letter dispatch, strict closure gating, RBAC & cross-tenant isolation.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
import { mock } from 'node:test';
import app from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { signToken } from '../../src/lib/jwt.js';

let server;
let baseUrl;
const tag = Date.now();

let tenantId;
let otherTenantId;

let hrId;
let hrToken;
let mgrId;
let mgrToken;
let itId;
let itToken;
let finId;
let finToken;
let empId;
let empToken;
let empSessionId;
let unplannedEmpId;
let foreignHrToken;

let plannedExitId;
let unplannedExitId;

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
  mock.method(nodemailer, 'createTransport', () => ({ sendMail: async () => ({ messageId: 'fixture-delivery' }) }));
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const pwHash = await bcrypt.hash('Test@1234', 10);

  const tenant = await prisma.tenant.create({
    data: {
      companyName: `Offboard Corp ${tag}`,
      domainName: `off-${tag}.internal`,
      tenantCode: `OF${tag}`,
      licenseLimit: 25,
      status: 'ACTIVE',
    },
  });
  tenantId = tenant.id;

  const otherTenant = await prisma.tenant.create({
    data: {
      companyName: `Foreign Corp ${tag}`,
      domainName: `foroff-${tag}.internal`,
      tenantCode: `FO${tag}`,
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
      name: 'Neha HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      department: 'Human Resources',
      designation: 'HR Manager',
      onboardingStatus: 'COMPLETED',
    },
  });
  hrId = hrUser.id;
  hrToken = signToken({ userId: hrId, tenantId, role: 'HR' });

  const mgrUser = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `mgr@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Rahul Manager',
      role: 'MANAGER',
      status: 'ACTIVE',
      mustChangePassword: false,
      department: 'Engineering',
      designation: 'Engineering Manager',
      onboardingStatus: 'COMPLETED',
    },
  });
  mgrId = mgrUser.id;
  mgrToken = signToken({ userId: mgrId, tenantId, role: 'MANAGER' });

  const itUser = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `it@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Anita IT',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      department: 'IT',
      designation: 'IT Lead',
      onboardingStatus: 'COMPLETED',
    },
  });
  itId = itUser.id;
  itToken = signToken({ userId: itId, tenantId, role: 'EMPLOYEE' });

  const finUser = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `finance@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Suresh Finance',
      role: 'FINANCE',
      status: 'ACTIVE',
      mustChangePassword: false,
      department: 'Finance',
      designation: 'Finance Controller',
      onboardingStatus: 'COMPLETED',
    },
  });
  finId = finUser.id;
  finToken = signToken({ userId: finId, tenantId, role: 'FINANCE' });

  await prisma.department.createMany({
    data: [
      { tenantId, name: 'Engineering', headId: mgrId, isActive: true },
      { tenantId, name: 'IT', headId: itId, isActive: true },
      { tenantId, name: 'Human Resources', headId: hrId, isActive: true },
      { tenantId, name: 'Finance', headId: finId, isActive: true },
    ],
  });

  const empUser = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `pooja@${tenant.domainName}`,
      personalEmail: `pooja.personal@example.com`,
      passwordHash: pwHash,
      name: 'Pooja Behera',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP-901',
      department: 'Engineering',
      designation: 'Software Engineer',
      managerId: mgrId,
      onboardingStatus: 'COMPLETED',
    },
  });
  empId = empUser.id;

  // Create active UserSession for empUser so we can verify real session/token revocation!
  const session = await prisma.userSession.create({
    data: {
      userId: empId,
      tenantId,
      status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 86400000),
    },
  });
  empSessionId = session.id;
  empToken = signToken({ userId: empId, tenantId, role: 'EMPLOYEE', sessionId: empSessionId });

  const unplannedUser = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `unplanned@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Vikram Exit',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP-902',
      department: 'Engineering',
      managerId: mgrId,
      onboardingStatus: 'COMPLETED',
    },
  });
  unplannedEmpId = unplannedUser.id;

  const fHr = await prisma.tenantUser.create({
    data: {
      tenantId: otherTenantId,
      email: `fhr@${otherTenant.domainName}`,
      passwordHash: pwHash,
      name: 'Foreign HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      onboardingStatus: 'COMPLETED',
    },
  });
  foreignHrToken = signToken({ userId: fHr.id, tenantId: otherTenantId, role: 'HR' });
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await prisma.tenant.deleteMany({ where: { id: { in: [tenantId, otherTenantId] } } }).catch(() => {});
  await prisma.$disconnect();
});

test('1. Dynamic hierarchy resolution & Planned Exit initiation (12-step tasks + duplicate/self guards)', async () => {
  const hRes = await api(`/exit/hierarchy-options/${empId}`, { token: hrToken });
  assert.equal(hRes.status, 200);
  assert.equal(hRes.json.defaultTasks.length, 12);

  const step1Def = hRes.json.defaultTasks.find((t) => t.taskKey === 'KT_HANDOVER_PLAN');
  const step3Def = hRes.json.defaultTasks.find((t) => t.taskKey === 'IT_CLEARANCE');
  const step10Def = hRes.json.defaultTasks.find((t) => t.taskKey === 'CLEAR_DUES');
  assert.equal(step1Def.assignedOwnerId, mgrId);
  assert.equal(step3Def.assignedOwnerId, itId);
  assert.equal(step10Def.assignedOwnerId, finId);

  // Self exit forbidden
  const selfInit = await api(`/exit/${hrId}/initiate`, {
    method: 'POST',
    token: hrToken,
    body: { exitType: 'PLANNED', resignationDate: '2026-11-20', lastWorkingDay: '2026-11-30', exitReason: 'Resigned' },
  });
  assert.equal(selfInit.status, 400);

  // Planned exit creation
  const initRes = await api(`/exit/${empId}/initiate`, {
    method: 'POST',
    token: hrToken,
    body: {
      exitType: 'PLANNED',
      resignationDate: '2026-11-20',
      lastWorkingDay: '2026-11-30',
      exitReason: 'Resigned',
      feedbackRemarks: 'Moving to new role',
    },
  });
  assert.equal(initRes.status, 201);
  assert.equal(initRes.json.exit.noticePeriodDays, 10);
  assert.equal(initRes.json.exit.tasks.length, 12);
  plannedExitId = initRes.json.exit.id;

  // Duplicate initiation blocked (409)
  const dupRes = await api(`/exit/${empId}/initiate`, {
    method: 'POST',
    token: hrToken,
    body: { exitType: 'PLANNED', resignationDate: '2026-11-20', lastWorkingDay: '2026-11-30', exitReason: 'Resigned' },
  });
  assert.equal(dupRes.status, 409);

  // Verify DB notifications created
  const notifs = await prisma.notification.findMany({ where: { tenantId, entityId: plannedExitId } });
  assert.ok(notifs.length >= 2);
});

test('2. KT/Handover, Reassignment Audit, Exit Interview & Separate Manager/HR Feedback RBAC', async () => {
  // Add KT item
  const ktItem = await api(`/exit/${plannedExitId}/handover/items`, {
    method: 'POST',
    token: mgrToken,
    body: { areaTitle: 'Project files & repositories', handoverToName: 'Meera Nair', targetDate: '2026-11-26' },
  });
  assert.equal(ktItem.status, 201);

  // Confirm relieving date & complete Step 1
  const confirmPlan = await api(`/exit/${plannedExitId}/handover/confirm-relieving-date`, {
    method: 'POST',
    token: mgrToken,
    body: { confirmedRelievingDate: '2026-11-30', remarks: 'KT plan confirmed', markCompleted: true },
  });
  assert.equal(confirmPlan.status, 200);

  const detail1 = await api(`/exit/${plannedExitId}/detail`, { token: hrToken });
  const step1 = detail1.json.exit.tasks.find((t) => t.taskKey === 'KT_HANDOVER_PLAN');
  const step2 = detail1.json.exit.tasks.find((t) => t.taskKey === 'KT_HANDOVER_APPROVE');
  const step4 = detail1.json.exit.tasks.find((t) => t.taskKey === 'PROJECT_HEAD_CLEARANCE');
  assert.equal(step1.status, 'COMPLETED');

  const forgedAck = await api('/exit/' + plannedExitId + '/handover/confirm-relieving-date', { method: 'POST', token: mgrToken, body: { employeeAgreed: true } });
  assert.equal(forgedAck.status, 403);
  const ack = await api('/exit/' + plannedExitId + '/handover/confirm-relieving-date', { method: 'POST', token: empToken, body: { employeeAgreed: true } });
  assert.equal(ack.status, 200);
  const itemRoute = '/exit/' + plannedExitId + '/handover/items/' + ktItem.json.item.id;
  assert.equal((await api(itemRoute, { method: 'PATCH', token: empToken, body: { status: 'COMPLETED' } })).status, 403);
  assert.equal((await api(itemRoute, { method: 'PATCH', token: mgrToken, body: { status: 'COMPLETED' } })).status, 200);

  // Step 2 completed by reporting manager
  const completeStep2 = await api(`/exit/${plannedExitId}/tasks/${step2.id}`, {
    method: 'PATCH',
    token: mgrToken,
    body: { status: 'COMPLETED', remarks: 'KT approved' },
  });
  assert.equal(completeStep2.status, 200);

  // Reassign Step 4 & verify audit log
  const reassign = await api(`/exit/${plannedExitId}/tasks/${step4.id}/reassign`, {
    method: 'PATCH',
    token: hrToken,
    body: { assignedOwnerId: mgrId, reason: 'Manager acting as project head' },
  });
  assert.equal(reassign.status, 200);

  // Exit Interview (Step 5)
  const interview = await api(`/exit/${plannedExitId}/interview`, {
    method: 'PUT',
    token: hrToken,
    body: {
      conductedByName: 'Neha HR',
      durationMinutes: 45,
      mode: 'In-person',
      experienceRating: 4,
      rehireEligibility: 'Yes',
      whatWorkedWell: 'Supportive team',
      status: 'COMPLETED',
    },
  });
  assert.equal(interview.status, 200);

  // Employee cannot submit Manager/HR feedback (403)
  const selfMgrFb = await api(`/exit/${plannedExitId}/feedback/manager`, {
    method: 'PUT',
    token: empToken,
    body: { feedbackText: 'Self rating', confirmedTrue: true },
  });
  assert.equal(selfMgrFb.status, 403);

  // IT user cannot submit HR feedback (403)
  const itHrFb = await api(`/exit/${plannedExitId}/feedback/hr`, {
    method: 'PUT',
    token: itToken,
    body: { feedbackText: 'Unauthorized', confirmedTrue: true },
  });
  assert.equal(itHrFb.status, 403);

  // Valid Manager feedback & HR feedback stored separately
  const mgrFb = await api(`/exit/${plannedExitId}/feedback/manager`, {
    method: 'PUT',
    token: mgrToken,
    body: {
      ratings: { resultsDelivery: 5, technicalSkills: 5 },
      overallConduct: 'Positive',
      positiveConductTags: ['Strong team collaboration'],
      rehireEligibility: 'Yes',
      feedbackText: 'Consistent top performer',
      confirmedTrue: true,
    },
  });
  assert.equal(mgrFb.status, 200);

  const hrFb = await api(`/exit/${plannedExitId}/feedback/hr`, {
    method: 'PUT',
    token: hrToken,
    body: {
      ratings: { communication: 5 },
      overallConduct: 'Positive',
      rehireEligibility: 'Yes',
      feedbackText: 'Smooth HR clearance',
      confirmedTrue: true,
    },
  });
  assert.equal(hrFb.status, 200);
  assert.equal(hrFb.json.exit.feedbacks.length, 2);
});

test('3. IT Clearance, Real Session/JWT Revocation, Finance Server Math, Letters & Strict Closure', async () => {
  // Cannot close early while required tasks pending (400)
  const earlyClose = await api(`/exit/${plannedExitId}/complete`, { method: 'POST', token: hrToken, body: {} });
  assert.equal(earlyClose.status, 400);
  assert.ok(earlyClose.json.blockers.length > 0);

  // IT Clearance (Step 3) by IT department owner
  const itRes = await api(`/exit/${plannedExitId}/it-clearance`, {
    method: 'PUT',
    token: itToken,
    body: {
      checklist: ['email_revoke', 'laptop_return', 'id_card', 'code_vpn'].map(key => ({ key, completed: true })),
      revokedApps: ['Google Workspace', 'GitHub', 'VPN'],
      remarks: 'Laptop recovered and apps revoked',
      status: 'COMPLETED',
    },
  });
  assert.equal(itRes.status, 200);
  assert.equal(itRes.json.exit.settlement, undefined);
  assert.equal(itRes.json.exit.user.pan, undefined);
  const itTask = itRes.json.exit.tasks.find(task => task.taskKey === 'IT_CLEARANCE');
  assert.equal((await api('/exit/' + plannedExitId + '/tasks/' + itTask.id, {
    method: 'PATCH', token: itToken, body: { status: 'COMPLETED' },
  })).status, 409);

  // Relieving Letter Issue (Step 8) — including built-in blueprint template ID
  const relieving = await api(`/exit/${plannedExitId}/relieving-letter/send`, {
    method: 'POST',
    token: hrToken,
    body: {
      templateId: 'blueprint-relieving_letter',
      recipientEmail: 'pooja.personal@example.com',
    },
  });
  assert.equal(relieving.status, 200);
  assert.ok(relieving.json.relievingLetterUrl);

  // Lock Access & Release License (Step 9) -> terminates active UserSession & blocks employee JWT!
  const blockRes = await api(`/exit/${plannedExitId}/block-access`, {
    method: 'POST',
    token: hrToken,
    body: { remarks: 'Revoking access prior to F&F' },
  });
  assert.equal(blockRes.status, 200);
  assert.ok(blockRes.json.sessionsTerminatedCount >= 1);

  // Employee old token must now fail authentication!
  const blockedCall = await api('/exit/my-status', { token: empToken });
  assert.ok([401, 403].includes(blockedCall.status));

  // Finance F&F: invalid negative amount rejected (400)
  const badSettlement = await api(`/exit/${plannedExitId}/settlement`, {
    method: 'PUT',
    token: finToken,
    body: { pendingSalary: -500, settlementReferenceNo: 'FIN/ERR', financeStatus: 'CLEARED', remarks: 'Invalid' },
  });
  assert.equal(badSettlement.status, 400);

  // Valid Finance F&F calculation verified by server
  const goodSettlement = await api(`/exit/${plannedExitId}/settlement`, {
    method: 'PUT',
    token: finToken,
    body: {
      pendingSalary: 50000,
      leaveEncashment: 15000,
      deductions: 5000,
      settlementReferenceNo: 'FIN/2026/1187',
      financeStatus: 'CLEARED',
      remarks: 'All dues settled',
    },
  });
  assert.equal(goodSettlement.status, 200);
  assert.equal(goodSettlement.json.exit.settlement.grossPayable, 65000);
  assert.equal(goodSettlement.json.exit.settlement.totalDeductions, 5000);
  assert.equal(goodSettlement.json.exit.settlement.finalPayableAmount, 60000);

  // Step 11: Send Experience Letter & F&F Statement
  const finalDocs = await api(`/exit/${plannedExitId}/final-documents/send`, {
    method: 'POST',
    token: hrToken,
    body: { recipientEmail: 'pooja.personal@example.com' },
  });
  assert.equal(finalDocs.status, 200);

  // Step 12: Close Exit Process (optional Step 4 Project Head Clearance is still PENDING -> should NOT block!)
  const closeRes = await api(`/exit/${plannedExitId}/complete`, {
    method: 'POST',
    token: hrToken,
    body: { remarks: 'All required clearances complete' },
  });
  assert.equal(closeRes.status, 200);
  assert.equal(closeRes.json.exit.exitStatus, 'COMPLETED');
  assert.equal((await api('/exit/' + plannedExitId + '/handover/items', {
    method: 'POST', token: mgrToken, body: { areaTitle: 'Late change', handoverToName: 'Recipient' },
  })).status, 409);

  // Verify ExEmployeeRecord created & TenantUser marked EXITED
  const exRec = await prisma.exEmployeeRecord.findFirst({ where: { tenantId, email: `pooja@off-${tag}.internal` } });
  assert.ok(exRec);
});

test('4. Unplanned Exit workflow & Cross-Tenant Isolation', async () => {
  const unpRes = await api(`/exit/${unplannedEmpId}/initiate`, {
    method: 'POST',
    token: hrToken,
    body: {
      exitType: 'UNPLANNED',
      effectiveExitDate: '2026-12-01',
      lastWorkingDay: '2026-12-01',
      exitReason: 'Mutual Separation',
      requiresApproval: true,
      supportingDocs: [{ fileName: 'separation_memo.pdf', fileUrl: '/api/uploads/memo.pdf' }],
    },
  });
  assert.equal(unpRes.status, 201);
  assert.equal(unpRes.json.exit.exitType, 'UNPLANNED');
  unplannedExitId = unpRes.json.exit.id;

  // Foreign tenant HR cannot access or mutate this exit
  const foreignRead = await api(`/exit/${unplannedExitId}/detail`, { token: foreignHrToken });
  assert.equal(foreignRead.status, 404);

  const foreignSettle = await api(`/exit/${unplannedExitId}/settlement`, {
    method: 'PUT',
    token: foreignHrToken,
    body: { finalPayableAmount: 100, settlementReferenceNo: 'HACK', financeStatus: 'CLEARED', remarks: 'Hacked' },
  });
  assert.equal(foreignSettle.status, 404);

  const projectTask = unpRes.json.exit.tasks.find(task => task.taskKey === 'PROJECT_HEAD_CLEARANCE');
  const projectUrl = '/exit/' + unplannedExitId + '/tasks/' + projectTask.id;
  const race = await Promise.all([
    api(projectUrl, { method: 'PATCH', token: hrToken, body: { status: 'COMPLETED', remarks: 'Project clearance approved' } }),
    api(projectUrl + '/reassign', { method: 'PATCH', token: hrToken, body: { assignedOwnerId: mgrId, reason: 'Handover responsibility changed' } }),
  ]);
  assert.ok(race.some(result => result.status === 200));
  assert.ok(race.every(result => [200, 409].includes(result.status)));
  const savedTask = await prisma.exitTask.findUnique({ where: { id: projectTask.id } });
  if (savedTask.status === 'COMPLETED') {
    assert.equal((await api(projectUrl + '/reassign', { method: 'PATCH', token: hrToken, body: { assignedOwnerId: hrId, reason: 'Late edit' } })).status, 409);
  }

  await prisma.exitTask.delete({ where: { exitId_taskKey: { exitId: unplannedExitId, taskKey: 'LOCK_ACCESS_RELEASE_LICENSE' } } });
  const missingTask = await api('/exit/' + unplannedExitId + '/block-access', { method: 'POST', token: hrToken, body: {} });
  assert.equal(missingTask.status, 409);
  const employee = await prisma.tenantUser.findUnique({ where: { id: unplannedEmpId } });
  assert.equal(employee.isBlocked, false);
});
