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
let tenantAId;
let tenantBId;

let saId;
let cmdId;
let adminId;
let hrId;
let peerHrId;
let managerId;
let empId;
let otherTenantUserId;

let saToken;
let cmdToken;
let adminToken;
let hrToken;
let peerHrToken;
let mgrToken;
let empToken;
let otherTenantToken;

function signToken(payload) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: '1h' });
}

async function api(path, { method = 'GET', token = empToken, body } = {}) {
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
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const tag = Date.now();
  const pwHash = await bcrypt.hash('Password@123', 10);

  const [tenantA, tenantB] = await Promise.all([
    prisma.tenant.create({
      data: {
        companyName: `Hierarchy Workflow Tenant A ${tag}`,
        domainName: `hwf-a-${tag}.internal`,
        tenantCode: `HWFA${tag}`,
        licenseLimit: 25,
        status: 'ACTIVE',
      },
    }),
    prisma.tenant.create({
      data: {
        companyName: `Hierarchy Workflow Tenant B ${tag}`,
        domainName: `hwf-b-${tag}.internal`,
        tenantCode: `HWFB${tag}`,
        licenseLimit: 10,
        status: 'ACTIVE',
      },
    }),
  ]);
  tenantAId = tenantA.id;
  tenantBId = tenantB.id;

  const sa = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `sa@${tenantA.domainName}`,
      passwordHash: pwHash,
      name: 'Super Authority',
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      mustChangePassword: false,
      onboardingStatus: 'COMPLETED',
    },
  });
  saId = sa.id;

  const cmd = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `cmd@${tenantA.domainName}`,
      passwordHash: pwHash,
      name: 'Chief Director CMD',
      role: 'CMD',
      status: 'ACTIVE',
      mustChangePassword: false,
      managerId: saId,
      onboardingStatus: 'COMPLETED',
    },
  });
  cmdId = cmd.id;

  const admin = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `admin@${tenantA.domainName}`,
      passwordHash: pwHash,
      name: 'Tenant Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
      mustChangePassword: false,
      managerId: cmdId,
      onboardingStatus: 'COMPLETED',
    },
  });
  adminId = admin.id;

  const hr = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `hr@${tenantA.domainName}`,
      passwordHash: pwHash,
      name: 'Primary HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      managerId: adminId,
      department: 'Human Resources',
      onboardingStatus: 'COMPLETED',
    },
  });
  hrId = hr.id;

  const peerHr = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `peer-hr@${tenantA.domainName}`,
      passwordHash: pwHash,
      name: 'Peer HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      managerId: adminId,
      department: 'Human Resources',
      onboardingStatus: 'COMPLETED',
    },
  });
  peerHrId = peerHr.id;

  const mgr = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `mgr@${tenantA.domainName}`,
      passwordHash: pwHash,
      name: 'Engineering Manager',
      role: 'MANAGER',
      status: 'ACTIVE',
      mustChangePassword: false,
      managerId: adminId,
      department: 'Engineering',
      onboardingStatus: 'COMPLETED',
    },
  });
  managerId = mgr.id;

  const emp = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `emp@${tenantA.domainName}`,
      passwordHash: pwHash,
      name: 'Riya Sharma',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      managerId: managerId,
      department: 'Engineering',
      designation: 'Software Engineer',
      employeeId: 'E-101',
      onboardingStatus: 'COMPLETED',
    },
  });
  empId = emp.id;

  const otherUser = await prisma.tenantUser.create({
    data: {
      tenantId: tenantBId,
      email: `hr@${tenantB.domainName}`,
      passwordHash: pwHash,
      name: 'Tenant B HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      onboardingStatus: 'COMPLETED',
    },
  });
  otherTenantUserId = otherUser.id;

  saToken = signToken({ userId: saId, tenantId: tenantAId, role: 'SUPER_ADMIN' });
  cmdToken = signToken({ userId: cmdId, tenantId: tenantAId, role: 'CMD' });
  adminToken = signToken({ userId: adminId, tenantId: tenantAId, role: 'ADMIN' });
  hrToken = signToken({ userId: hrId, tenantId: tenantAId, role: 'HR' });
  peerHrToken = signToken({ userId: peerHrId, tenantId: tenantAId, role: 'HR' });
  mgrToken = signToken({ userId: managerId, tenantId: tenantAId, role: 'MANAGER' });
  empToken = signToken({ userId: empId, tenantId: tenantAId, role: 'EMPLOYEE' });
  otherTenantToken = signToken({ userId: otherTenantUserId, tenantId: tenantBId, role: 'HR' });
});

test.after(async () => {
  try {
    for (const tid of [tenantAId, tenantBId].filter(Boolean)) {
      await prisma.notification.deleteMany({ where: { tenantId: tid } });
      await prisma.tenantSettings.deleteMany({ where: { tenantId: tid } });
      await prisma.tenantUser.deleteMany({ where: { tenantId: tid } });
      await prisma.tenant.delete({ where: { id: tid } });
    }
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await prisma.$disconnect();
  }
});

test('Scenarios 1-7: One-time submission, bypass blocks, HR approval, public visibility & permanent employee lock', async () => {
  // Scenario 1: Employee submits Basic Information for the first time
  const submitBasic = await api(`/profile/${empId}/sections/basic_info/submit`, {
    method: 'POST',
    token: empToken,
    body: {
      values: {
        dob: '1996-05-14',
        gender: 'Female',
        maritalStatus: 'Single',
        bloodGroup: 'B+',
        nationality: 'Indian',
      },
    },
  });
  assert.equal(submitBasic.status, 201);
  assert.equal(submitBasic.json.request.status, 'PENDING');
  assert.equal(submitBasic.json.request.submissionType, 'INITIAL_SUBMISSION');
  const basicReqId = submitBasic.json.request.id;

  // Scenario 2 & 3: Employee attempts to edit/resubmit same section via change-requests, /self, /onboard, or /hub/me
  const retryChangeReq = await api(`/profile/${empId}/change-requests`, {
    method: 'POST',
    token: empToken,
    body: { section: 'basic_info', action: 'UPDATE', values: { nationality: 'USA' } },
  });
  assert.equal(retryChangeReq.status, 403);
  assert.equal(retryChangeReq.json.code, 'SECTION_PENDING_LOCKED');

  const retrySelf = await api('/profile/me/self', {
    method: 'PATCH',
    token: empToken,
    body: { gender: 'Other', bloodGroup: 'O+' },
  });
  assert.equal(retrySelf.status, 403);
  assert.equal(retrySelf.json.code, 'SECTION_PENDING_LOCKED');

  const retryOnboard = await api('/employees/onboard', {
    method: 'PATCH',
    token: empToken,
    body: { bloodGroup: 'O+', nationality: 'UK' },
  });
  assert.equal(retryOnboard.status, 403);
  assert.equal(retryOnboard.json.code, 'SECTION_PENDING_LOCKED');

  // Official DB data MUST remain blank while pending! (Manager viewer does not see pending change request values)
  const mgrViewWhilePending = await api(`/profile/${empId}`, { token: mgrToken });
  assert.equal(mgrViewWhilePending.status, 200);
  assert.equal(mgrViewWhilePending.json.user.bloodGroup, '');
  assert.equal(mgrViewWhilePending.json.changeRequests.length, 0);

  // Scenario 4: HR receives the approval request & notification
  const hrInbox = await api('/profile/change-requests?status=PENDING', { token: hrToken });
  assert.equal(hrInbox.status, 200);
  const foundReq = hrInbox.json.requests.find((r) => r.id === basicReqId);
  assert.ok(foundReq);
  assert.equal(foundReq.canReview, true);

  const hrNotifs = await prisma.notification.findMany({
    where: { tenantId: tenantAId, recipientId: hrId, entityId: basicReqId },
  });
  assert.ok(hrNotifs.length >= 1);

  // Scenario 5 & 6: HR approves -> official DB updated & visible across directory/dossier
  const approveBasic = await api(`/profile/change-requests/${basicReqId}/approve`, {
    method: 'POST',
    token: hrToken,
    body: { remarks: 'Verified with government ID' },
  });
  assert.equal(approveBasic.status, 200);
  assert.equal(approveBasic.json.request.status, 'APPROVED');

  const empListRes = await api(`/employees/${empId}`, { token: hrToken });
  assert.equal(empListRes.status, 200);
  assert.equal(empListRes.json.employee.bloodGroup, 'B+');

  const afterApproveDossier = await api(`/profile/${empId}`, { token: empToken });
  assert.equal(afterApproveDossier.json.user.bloodGroup, 'B+');
  assert.equal(afterApproveDossier.json.approval.sectionStatuses.basic_info.status, 'APPROVED');
  assert.equal(afterApproveDossier.json.approval.sectionStatuses.basic_info.canEmployeeEdit, false);
  assert.equal(afterApproveDossier.json.approval.sectionStatuses.basic_info.approvedByName, 'Primary HR');

  // Scenario 7: Employee attempts to modify already-approved section -> blocked permanently
  const editApprovedSelf = await api('/profile/me/self', {
    method: 'PATCH',
    token: empToken,
    body: { nationality: 'Singaporean' },
  });
  assert.equal(editApprovedSelf.status, 403);
  assert.equal(editApprovedSelf.json.code, 'SECTION_LOCKED_AFTER_SUBMISSION');
});

test('Scenarios 8-12: HR modifies approved info -> employee sees old value while pending -> dynamic Role Hierarchy higher-authority approval & self-approval blocks', async () => {
  // Scenario 8: HR modifies already-approved Contact Details / Basic Information for employee
  const hrModBasic = await api(`/profile/${empId}/change-requests`, {
    method: 'POST',
    token: hrToken,
    body: {
      section: 'basic_info',
      action: 'UPDATE',
      values: { maritalStatus: 'Married', bloodGroup: 'AB+' },
      remarks: 'Updated per employee marriage certificate submitted offline',
    },
  });
  assert.equal(hrModBasic.status, 201);
  assert.equal(hrModBasic.json.request.status, 'PENDING');
  assert.equal(hrModBasic.json.request.submissionType, 'HR_MODIFICATION');
  assert.equal(hrModBasic.json.request.assignedApproverId, adminId);
  const hrModReqId = hrModBasic.json.request.id;

  // Scenario 9: Employee & directory continue seeing previous approved information ('Single', 'B+') while pending!
  const empDuringPending = await api(`/profile/${empId}`, { token: empToken });
  assert.equal(empDuringPending.status, 200);
  assert.equal(empDuringPending.json.user.maritalStatus, 'Single');
  assert.equal(empDuringPending.json.user.bloodGroup, 'B+');

  // Scenario 11: HR who submitted modification CANNOT approve their own changes; Peer HR also CANNOT approve!
  const hrSelfModApprove = await api(`/profile/change-requests/${hrModReqId}/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(hrSelfModApprove.status, 403);
  assert.equal(hrSelfModApprove.json.code, 'SELF_APPROVAL_FORBIDDEN');

  const peerHrModApprove = await api(`/profile/change-requests/${hrModReqId}/approve`, {
    method: 'POST',
    token: peerHrToken,
  });
  assert.equal(peerHrModApprove.status, 403);
  assert.equal(peerHrModApprove.json.code, 'HIGHER_APPROVER_REQUIRED');

  // Manager without approval authority cannot approve HR's modification either
  const mgrApproveBlocked = await api(`/profile/change-requests/${hrModReqId}/approve`, {
    method: 'POST',
    token: mgrToken,
  });
  assert.equal(mgrApproveBlocked.status, 403);

  // Scenario 10: Higher authority (ADMIN, or CMD) approves HR's modification -> official DB updates
  const adminApproveMod = await api(`/profile/change-requests/${hrModReqId}/approve`, {
    method: 'POST',
    token: adminToken,
  });
  assert.equal(adminApproveMod.status, 200);
  assert.equal(adminApproveMod.json.request.status, 'APPROVED');

  const empAfterModApprove = await api(`/profile/${empId}`, { token: empToken });
  assert.equal(empAfterModApprove.json.user.maritalStatus, 'Married');
  assert.equal(empAfterModApprove.json.user.bloodGroup, 'AB+');

  // Scenario 12: Manager submits own Basic Info -> Manager cannot self-approve -> HR/Higher Authority approves;
  // Admin submits own Basic Info -> Peer HR cannot approve -> CMD approves -> SUPER_ADMIN cannot self-approve own profile
  const mgrSubmit = await api(`/profile/${managerId}/sections/basic_info/submit`, {
    method: 'POST',
    token: mgrToken,
    body: { values: { gender: 'Female', bloodGroup: 'O-' } },
  });
  assert.equal(mgrSubmit.status, 201);
  const mgrReqId = mgrSubmit.json.request.id;

  const mgrSelfApprove = await api(`/profile/change-requests/${mgrReqId}/approve`, {
    method: 'POST',
    token: mgrToken,
  });
  assert.equal(mgrSelfApprove.status, 403);
  assert.equal(mgrSelfApprove.json.code, 'SELF_APPROVAL_FORBIDDEN');

  const hrApproveMgr = await api(`/profile/change-requests/${mgrReqId}/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(hrApproveMgr.status, 200);

  // Admin submits own -> HR (80 < 90) cannot approve ADMIN -> CMD (95 > 90) CAN approve ADMIN!
  const adminSubmit = await api(`/profile/${adminId}/sections/basic_info/submit`, {
    method: 'POST',
    token: adminToken,
    body: { values: { gender: 'Male', nationality: 'Indian' } },
  });
  assert.equal(adminSubmit.status, 201);
  assert.equal(adminSubmit.json.request.assignedApproverId, cmdId);
  const adminReqId = adminSubmit.json.request.id;

  const hrApproveAdminBlocked = await api(`/profile/change-requests/${adminReqId}/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(hrApproveAdminBlocked.status, 403);
  assert.equal(hrApproveAdminBlocked.json.code, 'HIGHER_APPROVER_REQUIRED');

  const cmdApproveAdmin = await api(`/profile/change-requests/${adminReqId}/approve`, {
    method: 'POST',
    token: cmdToken,
  });
  assert.equal(cmdApproveAdmin.status, 200);

  // Even SUPER_ADMIN cannot self-approve their own profile
  const saSelfPage = await api(`/profile/${saId}/hr-approve-page`, {
    method: 'POST',
    token: saToken,
    body: { page: 'all' },
  });
  assert.equal(saSelfPage.status, 403);
  assert.equal(saSelfPage.json.code, 'SELF_APPROVAL_FORBIDDEN');
});

test('Scenario 13: Cross-tenant isolation prevents different tenants from accessing or approving submissions', async () => {
  const crossReadDossier = await api(`/profile/${empId}`, { token: otherTenantToken });
  assert.equal(crossReadDossier.status, 404);

  const crossList = await api('/profile/change-requests', { token: otherTenantToken });
  assert.equal(crossList.status, 200);
  assert.equal(crossList.json.requests.some((r) => r.employeeId === empId), false);

  const crossAudit = await api(`/profile/${empId}/audit-logs`, { token: otherTenantToken });
  assert.equal(crossAudit.status, 404);
});

test('Scenario 14: Rejected requests follow controlled correction workflow', async () => {
  // Employee submits Identification IDs for the first time
  const submitIds = await api(`/profile/${empId}/sections/identification_ids/submit`, {
    method: 'POST',
    token: empToken,
    body: { values: { pan: 'ABCDE1234F', uan: '100112345678' } },
  });
  assert.equal(submitIds.status, 201);
  const rejTargetId = submitIds.json.request.id;

  // Reject without reason fails (400)
  const rejNoReason = await api(`/profile/change-requests/${rejTargetId}/reject`, {
    method: 'POST',
    token: hrToken,
    body: { rejectionReason: '' },
  });
  assert.equal(rejNoReason.status, 400);

  // Reject with clear reason preserves empty official PAN & enables 1 controlled correction
  const rejOk = await api(`/profile/change-requests/${rejTargetId}/reject`, {
    method: 'POST',
    token: hrToken,
    body: { rejectionReason: 'PAN does not match official records' },
  });
  assert.equal(rejOk.status, 200);

  const dossierAfterReject = await api(`/profile/${empId}`, { token: empToken });
  assert.equal(dossierAfterReject.json.user.pan, '');
  assert.equal(dossierAfterReject.json.approval.sectionStatuses.identification_ids.status, 'REJECTED');
  assert.equal(dossierAfterReject.json.approval.sectionStatuses.identification_ids.resubmissionAllowed, true);

  // Employee submits 1 controlled correction
  const resubIds = await api(`/profile/${empId}/sections/identification_ids/submit`, {
    method: 'POST',
    token: empToken,
    body: {
      parentRequestId: rejTargetId,
      values: { pan: 'VWXYZ5678K', uan: '100112345678' },
    },
  });
  assert.equal(resubIds.status, 201);
  assert.equal(resubIds.json.request.submissionType, 'RESUBMISSION');
  assert.equal(resubIds.json.request.parentRequestId, rejTargetId);

  // Attempting another submission while correction is pending is blocked (403)
  const extraSub = await api(`/profile/${empId}/sections/identification_ids/submit`, {
    method: 'POST',
    token: empToken,
    body: { values: { pan: 'AAAAA1111A' } },
  });
  assert.equal(extraSub.status, 403);

  // HR approves correction -> official PAN becomes VWXYZ5678K & resubmissionAllowed stays false
  const approveCor = await api(`/profile/change-requests/${resubIds.json.request.id}/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(approveCor.status, 200);

  const finalAudit = await api(`/profile/${empId}/audit-logs`, { token: hrToken });
  assert.equal(finalAudit.status, 200);
  assert.ok(finalAudit.json.logs.some((l) => l.action === 'RESUBMITTED' && l.sectionKey === 'identification_ids'));
});

test('Scenario 15: Concurrent submissions & concurrent approvals are protected against race conditions and lost updates', async () => {
  // 1) Two concurrent initial submissions for addresses by the same employee -> at most ONE succeeds!
  const [sub1, sub2] = await Promise.all([
    api(`/profile/${empId}/sections/addresses/submit`, {
      method: 'POST',
      token: empToken,
      body: { values: { presentAddressLine1: 'Addr A', presentCity: 'Bengaluru', presentState: 'KA', presentPincode: '560001' } },
    }),
    api(`/profile/${empId}/sections/addresses/submit`, {
      method: 'POST',
      token: empToken,
      body: { values: { presentAddressLine1: 'Addr B', presentCity: 'Pune', presentState: 'MH', presentPincode: '411001' } },
    }),
  ]);
  const subStatuses = [sub1.status, sub2.status].sort((a, b) => a - b);
  assert.equal(subStatuses[0], 201);
  assert.ok([403, 409].includes(subStatuses[1]), `Expected 403 or 409 on concurrent submission, got ${subStatuses[1]}`);

  const addrReqId = sub1.status === 201 ? sub1.json.request.id : sub2.json.request.id;

  // 2) Two concurrent approvals of the SAME request -> exactly ONE 200 and ONE 409 Conflict!
  const [app1, app2] = await Promise.all([
    api(`/profile/change-requests/${addrReqId}/approve`, { method: 'POST', token: hrToken }),
    api(`/profile/change-requests/${addrReqId}/approve`, { method: 'POST', token: adminToken }),
  ]);
  const appStatuses = [app1.status, app2.status].sort((a, b) => a - b);
  assert.deepEqual(appStatuses, [200, 409]);

  // 3) Concurrent approval of two DIFFERENT sections preserves BOTH stamps without pageApprovals lost-update race
  const [ecSub, bankSub] = await Promise.all([
    api(`/profile/${empId}/sections/emergency_contact/submit`, {
      method: 'POST',
      token: empToken,
      body: { values: { emergencyContactName: 'Sunil Sharma', emergencyContactRelation: 'Father', emergencyContactPhone: '9876543210' } },
    }),
    api(`/profile/${empId}/sections/bank_details/submit`, {
      method: 'POST',
      token: empToken,
      body: { values: { bankName: 'ICICI Bank', accountNumber: '123456789012', ifscCode: 'ICIC0001234', branchName: 'MG Road' } },
    }),
  ]);
  assert.equal(ecSub.status, 201);
  assert.equal(bankSub.status, 201);

  const [ecApp, bankApp] = await Promise.all([
    api(`/profile/change-requests/${ecSub.json.request.id}/approve`, { method: 'POST', token: hrToken }),
    api(`/profile/change-requests/${bankSub.json.request.id}/approve`, { method: 'POST', token: adminToken }),
  ]);
  assert.equal(ecApp.status, 200);
  assert.equal(bankApp.status, 200);

  const afterMultiDossier = await api(`/profile/${empId}`, { token: empToken });
  assert.equal(afterMultiDossier.json.approval.sectionStatuses.emergency_contact.status, 'APPROVED');
  assert.equal(afterMultiDossier.json.approval.sectionStatuses.bank_details.status, 'APPROVED');
});
