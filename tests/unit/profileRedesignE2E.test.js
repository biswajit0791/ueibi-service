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
let superAdminId;
let hrId;
let managerId;
let employeeId;
let saToken;
let hrToken;
let mgrToken;
let empToken;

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
  const tenant = await prisma.tenant.create({
    data: {
      companyName: `Profile Redesign Tenant ${tag}`,
      domainName: `prof-${tag}.internal`,
      tenantCode: `PR${tag}`,
      licenseLimit: 10,
      status: 'ACTIVE',
    },
  });
  tenantId = tenant.id;

  const sa = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `cmd@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Vikram CMD',
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP000',
      designation: 'CMD',
      department: 'Leadership',
    },
  });
  superAdminId = sa.id;

  const hr = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `hr@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Rashmi HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP001',
      designation: 'HR Manager',
      department: 'Human Resources',
    },
  });
  hrId = hr.id;

  const mgr = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `manager@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Meera Mayur',
      role: 'MANAGER',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP002',
      designation: 'Engineering Manager',
      department: 'Technology',
    },
  });
  managerId = mgr.id;

  const emp = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `ariyan@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Ariyan Sharma',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP003',
      designation: 'Software Engineer',
      department: 'Technology',
      officeLocation: 'Bengaluru, India',
      empType: 'PERMANENT',
      managerId,
      joinDate: new Date('2021-03-15T00:00:00.000Z'),
    },
  });
  employeeId = emp.id;

  saToken = signToken({ userId: superAdminId, tenantId, role: 'SUPER_ADMIN' });
  hrToken = signToken({ userId: hrId, tenantId, role: 'HR' });
  mgrToken = signToken({ userId: managerId, tenantId, role: 'MANAGER' });
  empToken = signToken({ userId: employeeId, tenantId, role: 'EMPLOYEE' });
});

test.after(async () => {
  try {
    if (tenantId) {
      await prisma.permissionAuditLog.deleteMany({ where: { tenantId } });
      await prisma.notification.deleteMany({ where: { tenantId } });
      await prisma.incident.deleteMany({ where: { tenantId } });
      await prisma.employeeAppreciation.deleteMany({ where: { tenantId } });
      await prisma.employeeSkill.deleteMany({ where: { tenantId } });
      await prisma.employeeCertification.deleteMany({ where: { tenantId } });
      await prisma.employeeNominee.deleteMany({ where: { tenantId } });
      await prisma.tenantSettings.deleteMany({ where: { tenantId } });
      await prisma.tenantUser.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await prisma.$disconnect();
  }
});

test('1. Employee cannot alter HR-managed top-row fields, but can update photo & self-service Personal Info', async () => {
  const blockedHrField = await api('/profile/me/self', {
    method: 'PATCH',
    token: empToken,
    body: { designation: 'CEO' },
  });
  assert.equal(blockedHrField.status, 403);
  assert.equal(blockedHrField.json.code, 'HR_MANAGED_FIELD_FORBIDDEN');

  // Photo upload update succeeds
  const photoUpdate = await api('/profile/me/self', {
    method: 'PATCH',
    token: empToken,
    body: { profilePhoto: '/uploads/test-avatar.png' },
  });
  assert.equal(photoUpdate.status, 200);

  // Full self-service personal info + bank + statutory IDs
  const selfUpdate = await api('/profile/me/self', {
    method: 'PATCH',
    token: empToken,
    body: {
      dob: '1993-08-20',
      gender: 'Male',
      maritalStatus: 'Married',
      bloodGroup: 'O+',
      nationality: 'Indian',
      emergencyContactRelation: 'Spouse',
      emergencyContactName: 'Priya Sharma',
      emergencyContactPhone: '9876512345',
      personalEmail: 'ariyan.personal@gmail.com',
      phone: '9876543210',
      alternatePhone: '9988765432',
      presentAddressLine1: '#402, Prestige Lakeside, Whitefield',
      presentCity: 'Bengaluru',
      presentState: 'Karnataka',
      presentPincode: '560066',
      sameAsPresentAddress: true,
      pan: 'ABCDE1234F',
      aadhaar: '123456789012',
      uan: '100112346789',
      pfNumber: 'KA/BG/120000/000',
      esic: '534512340123',
      bankDetails: {
        bankName: 'HDFC Bank',
        accountNumber: '987654321012',
        ifscCode: 'HDFC0001228',
        branchName: 'Whitefield, Bengaluru',
      },
    },
  });
  assert.equal(selfUpdate.status, 200);

  // Add nominee, education, certification & work history
  const nom = await api(`/profile/${employeeId}/nominees`, {
    method: 'POST',
    token: empToken,
    body: { name: 'Priya Sharma', relationship: 'Spouse', dob: '1995-05-10', contactNumber: '9876512345', address: 'Bengaluru' },
  });
  assert.equal(nom.status, 201);

  const edu = await api(`/profile/${employeeId}/educations`, {
    method: 'POST',
    token: empToken,
    body: { qualification: 'Graduation', institutionName: 'RV College of Engineering', specialization: 'Computer Science', passingYear: '2015', percentageCgpa: '8.9 CGPA' },
  });
  assert.equal(edu.status, 201);
  assert.equal(edu.json.request?.status || edu.json.education?.approvalStatus, 'PENDING');

  const cert = await api(`/profile/${employeeId}/certifications`, {
    method: 'POST',
    token: empToken,
    body: { name: 'AWS Solutions Architect', issuingOrganization: 'Amazon Web Services', issueDate: '2024-01-15', credentialId: 'AWS-SAA-9988' },
  });
  assert.equal(cert.status, 201);
  assert.equal(cert.json.request?.status || cert.json.certification?.approvalStatus, 'PENDING');

  const work = await api(`/profile/${employeeId}/work-history`, {
    method: 'POST',
    token: empToken,
    body: { companyName: 'Infosys', designation: 'Systems Engineer', reportingManager: 'Kiran', empType: 'PERMANENT', startDate: '2018-06-01', endDate: '2021-02-28' },
  });
  assert.equal(work.status, 201);

  // Official PII & self-service details remain staged (NOT on live TenantUser) until HR approves!
  const beforeApproveSelf = await api('/profile/me', { token: empToken });
  assert.equal(beforeApproveSelf.status, 200);
  assert.equal(beforeApproveSelf.json.approval.sectionStatuses.basic_info.status, 'PENDING_APPROVAL');
  assert.equal(beforeApproveSelf.json.approval.sectionStatuses.nominee_details.status, 'PENDING_APPROVAL');
  assert.equal(beforeApproveSelf.json.approval.sectionStatuses.education.status, 'PENDING_APPROVAL');
  assert.equal(beforeApproveSelf.json.approval.sectionStatuses.certification.status, 'PENDING_APPROVAL');
  assert.equal(beforeApproveSelf.json.approval.sectionStatuses.employment.status, 'PENDING_APPROVAL');

  // HR approves submitted Personal Info & Education sections -> official values & masked PII now live
  const approveInitRes = await api(`/profile/${employeeId}/hr-approve-page`, {
    method: 'POST',
    token: hrToken,
    body: { page: 'personal_info' },
  });
  assert.equal(approveInitRes.status, 200);

  // Verify self sees unmasked + masked helper; reporting manager receives server-masked PII only
  const selfDossier = await api('/profile/me', { token: empToken });
  assert.equal(selfDossier.status, 200);
  assert.equal(selfDossier.json.user.pan, 'ABCDE1234F');
  assert.equal(selfDossier.json.user.panMasked, 'ABCDE****F');
  assert.equal(selfDossier.json.nominees.length, 1);

  const mgrDossier = await api(`/profile/${employeeId}`, { token: mgrToken });
  assert.equal(mgrDossier.status, 200);
  assert.equal(mgrDossier.json.user.pan, 'ABCDE****F');
  assert.equal(mgrDossier.json.user.bankDetails.accountNumber, '********1012');
});

test('2. Company Progress flows: summary, manager recommendation, skill, appreciation & escalation', async () => {
  const reqRec = await api(`/profile/${employeeId}/request-recommendation`, {
    method: 'POST',
    token: empToken,
  });
  assert.equal(reqRec.status, 200);

  const subRec = await api(`/profile/${employeeId}/submit-recommendation`, {
    method: 'POST',
    token: mgrToken,
    body: { recommendation: 'Consistently delivers architecture milestones ahead of schedule.' },
  });
  assert.equal(subRec.status, 200);

  const skill = await api(`/profile/${employeeId}/skills`, {
    method: 'POST',
    token: empToken,
    body: { name: 'React & Node.js', category: 'PRIMARY', skillType: 'EXPERTISE', level: 'Expert' },
  });
  assert.equal(skill.status, 201);

  const appRes = await api(`/profile/${employeeId}/appreciations`, {
    method: 'POST',
    token: mgrToken,
    body: { financialYear: 'FY 2026-2027', details: 'Led Q4 zero-downtime release.' },
  });
  assert.equal(appRes.status, 201);
  assert.equal(appRes.json.appreciation.approvalStatus, 'APPROVED');

  const esc = await api(`/profile/${employeeId}/escalations`, {
    method: 'POST',
    token: hrToken,
    body: { financialYear: 'FY 2026-2027', title: 'Timesheet Reminder', severity: 'LOW', details: 'Late submission by 2 days.' },
  });
  assert.equal(esc.status, 201);
});

test('3. Access Tab RBAC: blocks self-escalation & Super-Admin exclusives from HR; backend enforces overrides', async () => {
  // Employee tries to grant themselves employee_records -> 403
  const selfEsc = await api(`/profile/${employeeId}/module-access`, {
    method: 'PATCH',
    token: empToken,
    body: { modules: { employee_records: true } },
  });
  assert.equal(selfEsc.status, 403);
  assert.equal(selfEsc.json.code, 'SELF_PRIVILEGE_ESCALATION_BLOCKED');

  // HR tries to toggle Super Admin exclusive module (payment_management / company_settings) -> 403
  const hrSuperExclusive = await api(`/profile/${employeeId}/module-access`, {
    method: 'PATCH',
    token: hrToken,
    body: { modules: { payment_management: true } },
  });
  assert.equal(hrSuperExclusive.status, 403);
  assert.equal(hrSuperExclusive.json.code, 'SUPER_ADMIN_EXCLUSIVE_MODULE');

  // Super Admin disables 'goals' module for employee -> backend visibility & /api/goals both enforce 403
  const saDisableGoals = await api(`/profile/${employeeId}/module-access`, {
    method: 'PATCH',
    token: saToken,
    body: { modules: { goals: false } },
  });
  assert.equal(saDisableGoals.status, 200);

  const visCheck = await api('/hierarchy/visibility', { token: empToken });
  assert.equal(visCheck.status, 200);
  assert.equal(visCheck.json.mySidebarVisibility.goals, false);

  const goalsBlocked = await api('/goals', { token: empToken });
  assert.equal(goalsBlocked.status, 403);
  assert.equal(goalsBlocked.json.code, 'MODULE_VISIBILITY_RESTRICTED');
});

test('4. Education & Certification: one-time employee submission, HR approval & permanent lock; authorized HR modification routed to higher authority', async () => {
  // Fresh employee for Test 4 who has not yet submitted education/certification
  const pwHash = await bcrypt.hash('Password@123', 10);
  const eduEmp = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `edu-emp-${Date.now()}@prof.internal`,
      passwordHash: pwHash,
      name: 'Edu Test Employee',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
    },
  });
  const eduEmpId = eduEmp.id;
  const eduEmpToken = signToken({ userId: eduEmpId, tenantId, role: 'EMPLOYEE' });

  // Employee submits education with resultType + supporting doc & No Expiry certification (once)
  const empAddEdu = await api(`/profile/${eduEmpId}/educations`, {
    method: 'POST',
    token: eduEmpToken,
    body: {
      qualification: 'Class XII (CBSE)',
      institutionName: 'Kendriya Vidyalaya',
      specialization: 'Science (PCM)',
      passingYear: '2011',
      resultType: 'Percentage',
      percentageCgpa: '88',
      documentUrl: '/uploads/marksheet.pdf',
      documentName: 'marksheet.pdf',
    },
  });
  assert.equal(empAddEdu.status, 201);
  const eduReqId = empAddEdu.json.request.id;

  const empAddCert = await api(`/profile/${eduEmpId}/certifications`, {
    method: 'POST',
    token: eduEmpToken,
    body: {
      name: 'Professional Scrum Master I (PSM I)',
      issuingOrganization: 'Scrum.org',
      issueDate: '2021-08-20',
      noExpiry: true,
      credentialId: 'PSM1-99321',
      documentUrl: '/uploads/psm1.pdf',
      documentName: 'psm1.pdf',
    },
  });
  assert.equal(empAddCert.status, 201);
  const certReqId = empAddCert.json.request.id;

  // Duplicate employee submission while pending is blocked (one-time submission rule)
  const duplicateSubmit = await api(`/profile/${eduEmpId}/educations`, {
    method: 'POST',
    token: eduEmpToken,
    body: { qualification: 'MBA', institutionName: 'IIM' },
  });
  assert.equal(duplicateSubmit.status, 403);

  // HR approves both requests
  const hrApproveEdu = await api(`/profile/change-requests/${eduReqId}/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(hrApproveEdu.status, 200);

  const hrApproveCert = await api(`/profile/change-requests/${certReqId}/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(hrApproveCert.status, 200);

  const afterEduDossier = await api(`/profile/${eduEmpId}`, { token: eduEmpToken });
  assert.equal(afterEduDossier.json.educations.length, 1);
  assert.equal(afterEduDossier.json.certifications.length, 1);
  const approvedEduId = afterEduDossier.json.educations[0].id;
  const approvedCertId = afterEduDossier.json.certifications[0].id;

  // Once approved, employee CANNOT edit or delete approved records
  const editLockedEdu = await api(`/profile/${eduEmpId}/educations/${approvedEduId}`, {
    method: 'PATCH',
    token: eduEmpToken,
    body: { percentageCgpa: '95' },
  });
  assert.equal(editLockedEdu.status, 403);
  assert.equal(editLockedEdu.json.code, 'SECTION_LOCKED_AFTER_SUBMISSION');

  const delLockedEdu = await api(`/profile/${eduEmpId}/educations/${approvedEduId}`, {
    method: 'DELETE',
    token: eduEmpToken,
  });
  assert.equal(delLockedEdu.status, 403);

  const editLockedCert = await api(`/profile/${eduEmpId}/certifications/${approvedCertId}`, {
    method: 'PATCH',
    token: eduEmpToken,
    body: { credentialId: 'TAMPERED' },
  });
  assert.equal(editLockedCert.status, 403);

  // HR cannot re-reject an already-approved record directly
  const reRejectLocked = await api(`/profile/${eduEmpId}/educations/${approvedEduId}/approve`, {
    method: 'PATCH',
    token: hrToken,
    body: { status: 'REJECTED', rejectionReason: 'Not allowed' },
  });
  assert.equal(reRejectLocked.status, 409);
  assert.equal(reRejectLocked.json.code, 'RECORD_APPROVED_LOCKED');

  // Authorized HR CAN submit an HR modification for education, which requires higher-authority approval
  const hrModifyEdu = await api(`/profile/${eduEmpId}/educations`, {
    method: 'POST',
    token: hrToken,
    body: { qualification: 'M.Tech', institutionName: 'IISc' },
  });
  assert.equal(hrModifyEdu.status, 201);
  assert.equal(hrModifyEdu.json.request.submissionType, 'HR_MODIFICATION');
});

test('5. Employment Tab & Ex-HR OTP Guest Reference Workflow (submit -> HR approve -> send link -> OTP verify -> submit -> locked)', async () => {
  // Fresh employee submits previous employment once -> HR approves -> Ex-HR OTP verification completes & locks
  const pwHash = await bcrypt.hash('Password@123', 10);
  const workEmp = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `work-emp-${Date.now()}@prof.internal`,
      passwordHash: pwHash,
      name: 'Work Test Employee',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
    },
  });
  const workEmpId = workEmp.id;
  const workEmpToken = signToken({ userId: workEmpId, tenantId, role: 'EMPLOYEE' });

  const addWorkRes = await api(`/profile/${workEmpId}/work-history`, {
    method: 'POST',
    token: workEmpToken,
    body: {
      companyName: 'XYZ Technologies Pvt. Ltd.',
      companyWebsite: 'www.xyztechnologies.com',
      companyAddress: 'Bengaluru',
      designation: 'Software Engineer',
      department: 'Technology',
      empType: 'PERMANENT',
      reportingManager: 'Rohit Mehta',
      startDate: '2019-04-01',
      endDate: '2021-02-28',
      reasonForExit: 'Resigned',
      description: 'Core full-stack feature development.',
      exHrName: 'Priya Menon',
      exHrDesignation: 'HR Manager',
      exHrEmail: 'priya.menon@xyztechnologies.internal',
    },
  });
  assert.equal(addWorkRes.status, 201);
  const whReqId = addWorkRes.json.request.id;

  // HR approves initial employment submission -> creates official WorkHistory row
  const approveWorkReq = await api(`/profile/change-requests/${whReqId}/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(approveWorkReq.status, 200);

  const workDossier = await api(`/profile/${workEmpId}`, { token: workEmpToken });
  const whId = workDossier.json.employment.workHistory[0].id;

  // Send OTP-verified verification link to Ex-HR
  const sendLinkRes = await api(`/profile/${workEmpId}/work-history/${whId}/send-link`, {
    method: 'POST',
    token: workEmpToken,
    body: {},
  });
  assert.equal(sendLinkRes.status, 200);
  const verificationUrl = sendLinkRes.json.verificationUrl;
  const linkToken = verificationUrl.split('/').pop();
  assert.ok(linkToken && linkToken.length >= 20);

  // Public GET shows requiresOtp: true and auto-filled exHrEmail
  const guestGetRes = await fetch(`${baseUrl}/api/public/ex-employer-review/${linkToken}`);
  const guestGetJson = await guestGetRes.json();
  assert.equal(guestGetRes.status, 200);
  assert.equal(guestGetJson.requiresOtp, true);
  assert.equal(guestGetJson.exHrEmail, 'priya.menon@xyztechnologies.internal');

  // Guest CANNOT submit form before OTP verification
  const blockedSubmit = await fetch(`${baseUrl}/api/public/ex-employer-review/${linkToken}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ overallConduct: 'Positive', confirmedOfficialCapacity: true }),
  });
  assert.equal(blockedSubmit.status, 401);

  // Trigger OTP dispatch, then verify OTP via cryptographic SHA-256 challenge
  const otpDispatch = await fetch(`${baseUrl}/api/public/ex-employer-review/${linkToken}/send-otp`, {
    method: 'POST',
  });
  assert.equal(otpDispatch.status, 200);

  // Wrong OTP returns 400
  const badOtp = await fetch(`${baseUrl}/api/public/ex-employer-review/${linkToken}/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otp: '000000' }),
  });
  assert.equal(badOtp.status, 400);

  // Set deterministic test OTP hash to complete cryptographic verification cleanly
  const { default: nodeCrypto } = await import('node:crypto');
  const testOtp = '654321';
  await prisma.workHistory.update({
    where: { id: whId },
    data: {
      otpHash: nodeCrypto.createHash('sha256').update(testOtp).digest('hex'),
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
      otpAttempts: 0,
    },
  });

  const okOtp = await fetch(`${baseUrl}/api/public/ex-employer-review/${linkToken}/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otp: testOtp }),
  });
  const okOtpJson = await okOtp.json();
  assert.equal(okOtp.status, 200);
  assert.ok(okOtpJson.guestSessionToken);

  // Guest submits complete Karyam Employment Reference form
  const guestSubmit = await fetch(`${baseUrl}/api/public/ex-employer-review/${linkToken}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-guest-session': okOtpJson.guestSessionToken,
    },
    body: JSON.stringify({
      referenceRatings: {
        resultsDelivery: 5,
        technicalRoleSkills: 5,
        qualityOfWork: 4,
        ownershipAccountability: 5,
        collaborationTeamwork: 5,
        communication: 4,
        problemSolvingInitiative: 5,
        learningAdaptability: 5,
      },
      overallConduct: 'Positive',
      positiveConductTags: ['Performer', 'Client Appreciation'],
      negativeConductTags: [],
      handoverCompleted: 'Yes',
      rehireEligibility: 'Yes',
      hrFeedback: 'Excellent engineering ownership.',
      confirmedOfficialCapacity: true,
    }),
  });
  const guestSubmitJson = await guestSubmit.json();
  assert.equal(guestSubmit.status, 200);
  assert.equal(guestSubmitJson.verifiedStatus || guestSubmitJson.workHistory?.verifiedStatus, 'VERIFIED');

  // Completed token cannot be reused (returns 410)
  const reuseBlocked = await fetch(`${baseUrl}/api/public/ex-employer-review/${linkToken}`);
  assert.equal(reuseBlocked.status, 410);

  // Employee cannot delete or modify approved/verified work history record
  const delVerified = await api(`/profile/${workEmpId}/work-history/${whId}`, {
    method: 'DELETE',
    token: workEmpToken,
  });
  assert.equal(delVerified.status, 403);

  // Full HR Approve Page locks Personal Info, Current Employment, and self-service edits on employeeId
  const approveRes = await api(`/profile/${employeeId}/hr-approve-page`, {
    method: 'POST',
    token: hrToken,
    body: { page: 'all' },
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.json.approval.profileApproved, true);

  // HR modification of top-row header creates HR_MODIFICATION pending higher authority approval (official untouched)
  const hrHeaderMod = await api(`/profile/${employeeId}/hr-header`, {
    method: 'PATCH',
    token: hrToken,
    body: { band: 'L9' },
  });
  assert.equal(hrHeaderMod.status, 200);
  assert.equal(hrHeaderMod.json.pendingApproval, true);

  // Employee cannot edit or onboard-overwrite any approved section
  const lockedSelfEdit = await api('/profile/me/self', {
    method: 'PATCH',
    token: empToken,
    body: { nationality: 'Singaporean' },
  });
  assert.equal(lockedSelfEdit.status, 403);
  assert.equal(lockedSelfEdit.json.code, 'SECTION_LOCKED_AFTER_SUBMISSION');

  const lockedOnboard = await api('/employees/onboard', {
    method: 'PATCH',
    token: empToken,
    body: { nationality: 'Singaporean', personalEmail: 'changed@example.com' },
  });
  assert.equal(lockedOnboard.status, 403);
  assert.equal(lockedOnboard.json.code, 'SECTION_LOCKED_AFTER_SUBMISSION');
});

test('6. HR Approval & Hierarchy Edit Workflow: employee blocked after approval; HR modification routed to higher authority', async () => {
  const beforeProfile = await api(`/profile/${employeeId}`, { token: empToken });
  assert.equal(beforeProfile.status, 200);
  const originalPersonalEmail = beforeProfile.json.user.personalEmail || '';

  // 1) Employee CANNOT resubmit or edit an already-approved Contact Details section
  const blockedEmpReq = await api(`/profile/${employeeId}/change-requests`, {
    method: 'POST',
    token: empToken,
    body: {
      section: 'contact_details',
      action: 'UPDATE',
      values: { personalEmail: 'new.personal@example.com' },
    },
  });
  assert.equal(blockedEmpReq.status, 403);
  assert.equal(blockedEmpReq.json.code, 'SECTION_LOCKED_AFTER_SUBMISSION');

  // 2) Authorized HR modifies Contact Details for employee -> staged as PENDING HR_MODIFICATION
  const submitReq = await api(`/profile/${employeeId}/change-requests`, {
    method: 'POST',
    token: hrToken,
    body: {
      section: 'contact_details',
      action: 'UPDATE',
      values: { personalEmail: 'hr.updated@gmail.com', phone: '9876500112' },
    },
  });
  assert.equal(submitReq.status, 201);
  assert.equal(submitReq.json.request.status, 'PENDING');
  assert.equal(submitReq.json.request.submissionType, 'HR_MODIFICATION');
  const reqId1 = submitReq.json.request.id;

  // Official approved profile data MUST remain unchanged while HR modification is pending
  const duringPending = await api(`/profile/${employeeId}`, { token: empToken });
  assert.equal(duringPending.status, 200);
  assert.equal(duringPending.json.user.personalEmail || '', originalPersonalEmail);

  // HR CANNOT approve their own HR modification (blocked by Role Hierarchy / self-approval guard)
  const hrSelfApprove = await api(`/profile/change-requests/${reqId1}/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(hrSelfApprove.status, 403);

  // Higher authority (Super Admin / Admin / CMD) rejects with empty reason -> 400
  const badReject = await api(`/profile/change-requests/${reqId1}/reject`, {
    method: 'POST',
    token: saToken,
    body: { rejectionReason: '' },
  });
  assert.equal(badReject.status, 400);

  // Higher authority rejects with reason -> official values still unchanged
  const goodReject = await api(`/profile/change-requests/${reqId1}/reject`, {
    method: 'POST',
    token: saToken,
    body: { rejectionReason: 'Please verify personal domain email' },
  });
  assert.equal(goodReject.status, 200);
  assert.equal(goodReject.json.request.status, 'REJECTED');

  const afterReject = await api(`/profile/${employeeId}`, { token: empToken });
  assert.equal(afterReject.json.user.personalEmail || '', originalPersonalEmail);

  // 3) HR resubmits corrected contact_details update -> higher authority approves -> official DB updated
  const resubmitReq = await api(`/profile/${employeeId}/change-requests`, {
    method: 'POST',
    token: hrToken,
    body: {
      section: 'contact_details',
      action: 'UPDATE',
      values: { personalEmail: 'verified.new@gmail.com' },
    },
  });
  assert.equal(resubmitReq.status, 201);
  const reqId2 = resubmitReq.json.request.id;

  const approveReq2 = await api(`/profile/change-requests/${reqId2}/approve`, {
    method: 'POST',
    token: saToken,
  });
  assert.equal(approveReq2.status, 200);
  assert.equal(approveReq2.json.request.status, 'APPROVED');

  const afterApprove = await api(`/profile/${employeeId}`, { token: empToken });
  assert.equal(afterApprove.json.user.personalEmail, 'verified.new@gmail.com');
});


test('7. Audit fixes: self-approval blocked, peer HR->HR blocked, independent sectionStatuses & onboarding fields persisted', async () => {
  // 1) HR CANNOT self-approve their own profile page or section
  const hrSelfPage = await api(`/profile/${hrId}/hr-approve-page`, {
    method: 'POST',
    token: hrToken,
    body: { page: 'all' },
  });
  assert.equal(hrSelfPage.status, 403);

  // HR sees NOT_SUBMITTED (never fake "Approved by HR (self)") on fresh HR profile
  const hrSelfDossier = await api(`/profile/${hrId}`, { token: hrToken });
  assert.equal(hrSelfDossier.status, 200);
  assert.equal(hrSelfDossier.json.viewer.canApprovePage, false);
  assert.equal(hrSelfDossier.json.approval.profileApproved, false);
  assert.equal(hrSelfDossier.json.approval.overallStatus, 'NOT_SUBMITTED');
  assert.equal(hrSelfDossier.json.approval.sectionStatuses.basic_info.status, 'NOT_SUBMITTED');
  assert.equal(hrSelfDossier.json.approval.sectionStatuses.bank_details.status, 'NOT_SUBMITTED');

  // 2) HR submits Basic Info -> peer HR cannot approve another HR, SUPER_ADMIN can
  const hrSubmit = await api(`/profile/${hrId}/change-requests`, {
    method: 'POST',
    token: hrToken,
    body: {
      section: 'basic_info',
      action: 'UPDATE',
      values: { gender: 'Female', maritalStatus: 'Married', bloodGroup: 'O+', nationality: 'Indian' },
    },
  });
  assert.equal(hrSubmit.status, 201);

  const peerHr = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `peerhr-${Date.now()}@prof.internal`,
      passwordHash: 'hash',
      name: 'Peer HR',
      role: 'HR',
      status: 'ACTIVE',
      mustChangePassword: false,
    },
  });
  const peerHrToken = signToken({ userId: peerHr.id, tenantId, role: 'HR' });

  const peerApproveBlocked = await api(`/profile/${hrId}/sections/basic_info/approve`, {
    method: 'POST',
    token: peerHrToken,
  });
  assert.equal(peerApproveBlocked.status, 403);
  assert.equal(peerApproveBlocked.json.code, 'HIGHER_APPROVER_REQUIRED');

  // Super Admin approves ONLY basic_info -> bank_details/addresses stay NOT_SUBMITTED independently!
  const saApproveSection = await api(`/profile/${hrId}/sections/basic_info/approve`, {
    method: 'POST',
    token: saToken,
  });
  assert.equal(saApproveSection.status, 200);

  const afterHrApprove = await api(`/profile/${hrId}`, { token: hrToken });
  assert.equal(afterHrApprove.status, 200);
  assert.equal(afterHrApprove.json.user.gender, 'Female');
  assert.equal(afterHrApprove.json.user.maritalStatus, 'Married');
  assert.equal(afterHrApprove.json.user.bloodGroup, 'O+');
  assert.equal(afterHrApprove.json.user.nationality, 'Indian');
  assert.equal(afterHrApprove.json.approval.sectionStatuses.basic_info.status, 'APPROVED');
  assert.equal(afterHrApprove.json.approval.sectionStatuses.basic_info.approvedByName, 'Vikram CMD');
  assert.equal(afterHrApprove.json.approval.sectionStatuses.bank_details.status, 'NOT_SUBMITTED');
  assert.equal(afterHrApprove.json.approval.sectionStatuses.addresses.status, 'NOT_SUBMITTED');

  // 3) Onboarding endpoint (/employees/onboard) saves maritalStatus, nationality, alternatePhone & emergency details cleanly
  const pwHash = await bcrypt.hash('Password@123', 10);
  const newJoiner = await prisma.tenantUser.create({
    data: {
      tenantId,
      email: `onb-joiner-${Date.now()}@prof.internal`,
      passwordHash: pwHash,
      name: 'Pravas Test',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      onboardingStatus: 'IN_PROGRESS',
    },
  });
  const joinerToken = signToken({ userId: newJoiner.id, tenantId, role: 'EMPLOYEE' });
  const onboardSave = await api('/employees/onboard', {
    method: 'PATCH',
    token: joinerToken,
    body: {
      gender: 'Male',
      maritalStatus: 'Married',
      bloodGroup: 'O+',
      nationality: 'Indian',
      personalEmail: 'pravas@example.com',
      alternatePhone: '9090295887',
      emergencyContactRelation: 'Father',
      emergencyContactName: 'Pradeep Mohanty',
      emergencyContactPhone: '7077834365',
    },
  });
  assert.equal(onboardSave.status, 200);

  const hrInspectJoiner = await api(`/profile/${newJoiner.id}`, { token: hrToken });
  assert.equal(hrInspectJoiner.status, 200);
  // Staged pending submission MUST NOT overwrite official TenantUser columns before HR approves!
  assert.equal(hrInspectJoiner.json.user.maritalStatus, '');
  assert.equal(hrInspectJoiner.json.approval.sectionStatuses.basic_info.status, 'PENDING_APPROVAL');
  assert.equal(hrInspectJoiner.json.approval.sectionStatuses.basic_info.pendingRequest.newValues.maritalStatus, 'Married');
  assert.equal(hrInspectJoiner.json.approval.sectionStatuses.basic_info.pendingRequest.newValues.nationality, 'Indian');
  assert.equal(hrInspectJoiner.json.approval.sectionStatuses.contact_details.pendingRequest.newValues.alternatePhone, '9090295887');
  assert.equal(hrInspectJoiner.json.approval.sectionStatuses.emergency_contact.pendingRequest.newValues.emergencyContactRelation, 'Father');
  assert.equal(hrInspectJoiner.json.approval.sectionStatuses.bank_details.status, 'NOT_SUBMITTED');

  // Approving basic_info promotes staged values into official TenantUser columns
  const approveJoinerBasic = await api(`/profile/${newJoiner.id}/sections/basic_info/approve`, {
    method: 'POST',
    token: hrToken,
  });
  assert.equal(approveJoinerBasic.status, 200);
  const afterJoinerApprove = await api(`/profile/${newJoiner.id}`, { token: hrToken });
  assert.equal(afterJoinerApprove.json.user.maritalStatus, 'Married');
  assert.equal(afterJoinerApprove.json.user.nationality, 'Indian');
});
