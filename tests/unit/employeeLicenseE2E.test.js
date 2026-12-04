import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../../src/lib/prisma.js';
import { signToken } from '../../src/lib/jwt.js';
import { getFinanceDashboardData } from '../../src/controllers/dashboard.controller.js';
import app from '../../src/app.js';

let server;
let baseUrl;
let testTenantId;
let testAdminId;
let testEmp1Id;
let testEmp2Id;
let otherTenantId;
let otherExId;
let adminToken;
let empToken;

async function api(path, { method = 'GET', body, token = adminToken } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json, headers: res.headers };
}

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}/api`;
      resolve();
    });
  });

  const tag = Date.now();
  const pwHash = await bcrypt.hash('SecretPass123!', 10);

  const tenant = await prisma.tenant.create({
    data: {
      companyName: `E2E License Org ${tag}`,
      domainName: `e2elic-${tag}.internal`,
      tenantCode: `E2ELIC${tag}`,
      licenseLimit: 5,
      creditBalance: 0,
      status: 'ACTIVE',
      planEndsAt: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
    },
  });
  testTenantId = tenant.id;

  await prisma.tenantSettings.create({
    data: {
      tenantId: testTenantId,
      annualReleaseLimit: 3,
      allowEmployeeLicenseRelease: true,
      allowPurchasedLicenseRelease: true,
      walletCreditRule: 'PRO_RATA_REMAINING_MONTHS',
      walletCreditPercentage: 100,
      allowWalletRenewalRedemption: true,
    },
  });

  await prisma.subscription.create({
    data: {
      tenantId: testTenantId,
      packageName: '5 Licenses (Annual)',
      seatCount: 5,
      state: 'ACTIVE',
      startsAt: new Date(Date.now() - 180 * 24 * 60 * 60 * 1000),
      endsAt: new Date(Date.now() + 185 * 24 * 60 * 60 * 1000),
    },
  });

  const admin = await prisma.tenantUser.create({
    data: {
      tenantId: testTenantId,
      email: `admin@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Alice Admin',
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP001',
      department: 'Engineering',
      designation: 'CTO',
    },
  });
  testAdminId = admin.id;

  const emp1 = await prisma.tenantUser.create({
    data: {
      tenantId: testTenantId,
      email: `bob@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Bob Engineer',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP002',
      department: 'Engineering',
      designation: 'Software Engineer',
      managerId: testAdminId,
    },
  });
  testEmp1Id = emp1.id;

  const emp2 = await prisma.tenantUser.create({
    data: {
      tenantId: testTenantId,
      email: `carol@${tenant.domainName}`,
      passwordHash: pwHash,
      name: 'Carol Designer',
      role: 'EMPLOYEE',
      status: 'INVITED',
      mustChangePassword: true,
      employeeId: 'EMP003',
      department: 'Design',
      designation: 'Product Designer',
      managerId: testAdminId,
    },
  });
  testEmp2Id = emp2.id;

  // Ephemeral second tenant + ex-employee to assert strict cross-tenant isolation
  const otherTenant = await prisma.tenant.create({
    data: {
      companyName: `Other Tenant ${tag}`,
      domainName: `other-${tag}.internal`,
      tenantCode: `OTHER${tag}`,
      licenseLimit: 5,
      status: 'ACTIVE',
    },
  });
  otherTenantId = otherTenant.id;
  const otherEx = await prisma.exEmployeeRecord.create({
    data: {
      tenantId: otherTenantId,
      firstName: 'Private',
      lastName: 'User',
      email: `private@other-${tag}.internal`,
      phone: '9999999999',
      pan: 'ABCDE1234F',
      designation: 'Analyst',
      department: 'Finance',
      serviceStart: new Date('2024-01-01T00:00:00.000Z'),
      serviceEnd: new Date('2025-01-01T00:00:00.000Z'),
      exitReason: 'Resigned',
      techRating: 8,
      attitudeRating: 8,
      conductValue: 'Good',
      feedback: 'Isolation verification test',
      submittedBy: 'HR',
    },
  });
  otherExId = otherEx.id;

  adminToken = signToken({ userId: testAdminId, tenantId: testTenantId, role: 'SUPER_ADMIN' });
  empToken = signToken({ userId: testEmp1Id, tenantId: testTenantId, role: 'EMPLOYEE' });
});

test.after(async () => {
  try {
    if (testTenantId) {
      await prisma.payment.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.invoice.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.walletTransaction.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.licenseRelease.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.licenseRequest.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.subscription.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.platformAuditLog.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.notification.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.passwordResetToken.deleteMany({ where: { userId: { in: [testAdminId, testEmp1Id, testEmp2Id].filter(Boolean) } } });
      await prisma.tenantSettings.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.tenantUser.deleteMany({ where: { tenantId: testTenantId } });
      await prisma.tenant.delete({ where: { id: testTenantId } });
    }
    if (otherTenantId) {
      await prisma.exEmployeeRecord.deleteMany({ where: { tenantId: otherTenantId } });
      await prisma.tenant.delete({ where: { id: otherTenantId } });
    }
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await prisma.$disconnect();
  }
});

test('1. License stats & dynamic release policy load from backend without hardcoded values', async () => {
  const patchRes = await api('/company/settings', {
    method: 'PATCH',
    body: { annualReleaseLimit: 2, walletCreditPercentage: 80, walletCreditRule: 'PERCENTAGE_OF_REMAINING' },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.settings.annualReleaseLimit, 2);
  assert.equal(patchRes.json.settings.walletCreditPercentage, 80);

  const statsRes = await api('/employees/stats');
  assert.equal(statsRes.status, 200);
  assert.equal(statsRes.json.totalCapacity, 5);
  assert.equal(statsRes.json.activeEmployees, 3);
  assert.equal(statsRes.json.availableLicenses, 2);
  assert.equal(statsRes.json.releasesUsed, 0);
  assert.equal(statsRes.json.annualReleaseLimit, null);
  assert.equal(statsRes.json.licenseReleasePolicy.walletCreditPercentage, 80);
});

test('2. RBAC & Employee list exposes manager + metadata and export CSV works', async () => {
  const empDenied = await api('/employees/release-license', {
    method: 'POST',
    token: empToken,
    body: { mode: 'EMPLOYEE_REASSIGNMENT', employeeId: testEmp2Id, reason: 'Unauthorized test' },
  });
  assert.equal(empDenied.status, 403);

  const listRes = await api('/employees?page=1&limit=10');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.total, 3);
  const carol = listRes.json.items.find((u) => u.id === testEmp2Id);
  assert.equal(carol.reportingManagerName, 'Alice Admin');

  const csvRes = await fetch(`${baseUrl}/employees/export`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.match(csvText, /Reporting Manager/);
  assert.match(csvText, /Alice Admin/);
});

test('3. Cross-tenant restore protection rejects ExEmployeeRecord from another tenant', async () => {
  const res = await api(`/employees/ex/${otherExId}/restore`, { method: 'POST' });
  assert.equal(res.status, 404);
});

test('4. Employee license release frees slot, prevents duplicate & honors idempotency', async () => {
  const idemKey = `e2e_emp_${Date.now()}`;
  const first = await api('/employees/release-license', {
    method: 'POST',
    body: {
      mode: 'EMPLOYEE_REASSIGNMENT',
      employeeId: testEmp1Id,
      reason: 'Contractor engagement ended',
      idempotencyKey: idemKey,
    },
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.licenseStats.activeEmployees, 2);
  assert.equal(first.json.licenseStats.availableLicenses, 3);
  assert.equal(first.json.licenseStats.releasesUsed, 1);

  // Replay identical idempotency key
  const replay = await api('/employees/release-license', {
    method: 'POST',
    body: {
      mode: 'EMPLOYEE_REASSIGNMENT',
      employeeId: testEmp1Id,
      reason: 'Contractor engagement ended',
      idempotencyKey: idemKey,
    },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.idempotent, true);
  assert.equal(replay.json.licenseStats.releasesUsed, 1);

  // New idempotency key on already-released employee must fail with 409 DUPLICATE_LICENSE_RELEASE
  const dup = await api('/employees/release-license', {
    method: 'POST',
    body: {
      mode: 'EMPLOYEE_REASSIGNMENT',
      employeeId: testEmp1Id,
      reason: 'Duplicate attempt',
      idempotencyKey: `${idemKey}_2`,
    },
  });
  assert.equal(dup.status, 409);

  // Released Licenses tab history lists the audit record
  const hist = await api('/employees/released-licenses');
  assert.equal(hist.status, 200);
  assert.equal(hist.json.items.length, 1);
  assert.equal(hist.json.items[0].employeeName, 'Bob Engineer');
  assert.equal(hist.json.items[0].status, 'AVAILABLE_FOR_REASSIGNMENT');
});

test('5. Purchased license release credits wallet atomically without annual cap and guards unused capacity', async () => {
  const res2 = await api('/employees/release-license', {
    method: 'POST',
    body: {
      mode: 'CAPACITY_WALLET_CREDIT',
      seats: 1,
      reason: 'Scale down 1 purchased seat to Wallet',
      idempotencyKey: `e2e_cap_${Date.now()}`,
    },
  });
  assert.equal(res2.status, 200);
  assert.equal(res2.json.newCapacity, 4);
  assert.ok(res2.json.walletBalance > 0);
  assert.equal(res2.json.licenseStats.releasesUsed, 2);

  // Exceeding available unused capacity (trying 10 when only 2 unused remain) must fail cleanly
  const limitBlocked = await api('/employees/release-license', {
    method: 'POST',
    body: {
      mode: 'CAPACITY_WALLET_CREDIT',
      seats: 10,
      reason: 'Should exceed unused capacity',
      idempotencyKey: `e2e_limit_${Date.now()}`,
    },
  });
  assert.equal(limitBlocked.status, 400);
  assert.match(limitBlocked.json.error, /unused license\(s\) available/i);
});

test('6. Add license idempotency & atomic renewal wallet credit redemption', async () => {
  const ref = `UTR-E2E-${Date.now()}`;
  const add1 = await api('/employees/pay-license', {
    method: 'POST',
    body: { seats: 2, paymentMethod: 'BANK_TRANSFER', paymentRef: ref, reason: 'E2E seat expansion' },
  });
  assert.equal(add1.status, 200);
  assert.equal(add1.json.newCapacity, 6);
  assert.ok(add1.json.invoiceNumber);

  // Duplicate callback with same paymentRef does NOT double-credit seats
  const addDup = await api('/employees/pay-license', {
    method: 'POST',
    body: { seats: 2, paymentMethod: 'BANK_TRANSFER', paymentRef: ref, reason: 'Replay' },
  });
  assert.equal(addDup.status, 200);
  assert.equal(addDup.json.alreadyProcessed, true);
  assert.equal(addDup.json.newCapacity, 6);

  // Annual renewal redeems Wallet balance atomically
  const renew = await api('/employees/renew-subscription', {
    method: 'POST',
    body: { paymentMethod: 'ONLINE', isPaid: true, notes: 'E2E renewal with wallet credit' },
  });
  assert.equal(renew.status, 200);
  assert.ok(renew.json.creditRedeemed > 0);
  assert.equal(renew.json.newWalletBalance, 0);
});

test('7. Welcome emails, single-use token validation, activation, and HR verification', async () => {
  const sendRes = await api('/employees/send-welcome-emails', {
    method: 'POST',
    body: { employeeIds: [testEmp2Id, testAdminId], allowResend: true },
  });
  assert.equal(sendRes.status, 200);
  assert.equal(sendRes.json.sentCount, 1);
  assert.equal(sendRes.json.skippedCount, 1);

  const carolAfterSend = await prisma.tenantUser.findUnique({ where: { id: testEmp2Id } });
  assert.ok(carolAfterSend.inviteSentAt);

  // Issue a deterministic known raw token for E2E verification + single-use activation test
  const rawToken = crypto.randomBytes(24).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  await prisma.$executeRawUnsafe(
    `UPDATE "password_reset_tokens" SET "usedAt" = CURRENT_TIMESTAMP WHERE "userId" = $1 AND "usedAt" IS NULL`,
    testEmp2Id
  );
  await prisma.$executeRawUnsafe(
    `INSERT INTO "password_reset_tokens" ("id", "userId", "tokenHash", "expiresAt", "usedAt", "createdAt")
     VALUES ($1, $2, $3, $4, NULL, CURRENT_TIMESTAMP)`,
    `prt_e2e_${Date.now()}`,
    testEmp2Id,
    tokenHash,
    new Date(Date.now() + 3600 * 1000)
  );

  const verifyTok = await api(`/auth/verify-reset-token?token=${rawToken}`, { token: null });
  assert.equal(verifyTok.status, 200);
  assert.equal(verifyTok.json.valid, true);
  assert.equal(verifyTok.json.mode, 'ACTIVATE');

  const activateRes = await api('/auth/reset-password', {
    method: 'POST',
    token: null,
    body: { token: rawToken, newPassword: 'NewSecurePassword99!' },
  });
  assert.equal(activateRes.status, 200);
  assert.equal(activateRes.json.activated, true);

  // Replay single-use token must fail with USED
  const replayTok = await api('/auth/reset-password', {
    method: 'POST',
    token: null,
    body: { token: rawToken, newPassword: 'NewSecurePassword99!' },
  });
  assert.equal(replayTok.status, 400);
  assert.equal(replayTok.json.reason, 'USED');

  // Verify HR Verification persists isVerified, verificationStatus, verifiedAt in DB
  const hrVerify = await api(`/employees/${testEmp2Id}/verify`, { method: 'POST' });
  assert.equal(hrVerify.status, 200);
  assert.equal(hrVerify.json.employee.isVerified, true);
  assert.equal(hrVerify.json.employee.verificationStatus, 'VERIFIED');
  assert.ok(hrVerify.json.employee.verifiedAt);
});

test('8. Multi-employee batch release, wallet transaction ledger, and add-on wallet redemption', async () => {
  // Raise annual release limit so batch release of 2 employees is permitted
  const raiseLimit = await api('/company/settings', {
    method: 'PATCH',
    body: { annualReleaseLimit: 10, walletCreditRule: 'PRO_RATA_REMAINING_MONTHS', walletCreditPercentage: 100 },
  });
  assert.equal(raiseLimit.status, 200);

  // Create a 3rd test employee to batch-release alongside Carol (testEmp2Id)
  const batchEmp = await prisma.tenantUser.create({
    data: {
      tenantId: testTenantId,
      email: `dave-batch-${Date.now()}@e2e.internal`,
      passwordHash: await bcrypt.hash('SecretPass123!', 10),
      name: 'Dave QA',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      mustChangePassword: false,
      employeeId: 'EMP004',
      department: 'QA',
      designation: 'QA Engineer',
    },
  });

  const batchRelease = await api('/employees/release-license', {
    method: 'POST',
    body: {
      mode: 'EMPLOYEE_AND_WALLET',
      employeeIds: [testEmp2Id, batchEmp.id],
      reason: 'E2E batch license release',
      idempotencyKey: `e2e_batch_${Date.now()}`,
    },
  });
  assert.equal(batchRelease.status, 200);
  assert.equal(batchRelease.json.success, true);
  assert.equal(batchRelease.json.releases.length, 2);
  assert.ok(batchRelease.json.walletCredit > 0);
  const creditedWallet = Number(batchRelease.json.walletBalance);
  assert.ok(creditedWallet > 0);

  // Refund tab endpoint returns originalAmount, proRataAdjustment, and walletTransactions
  const histAfter = await api('/employees/released-licenses');
  assert.equal(histAfter.status, 200);
  assert.ok(histAfter.json.items.some((r) => typeof r.originalAmount === 'number' && typeof r.proRataAdjustment === 'number'));
  assert.ok(Array.isArray(histAfter.json.walletTransactions) && histAfter.json.walletTransactions.length >= 1);

  // 100% wallet-covered add-on order (1 seat <= credit from 2 released seats)
  const fullWalletOrder = await api('/employees/license-order', {
    method: 'POST',
    body: { seats: 1, useWalletCredit: true },
  });
  assert.equal(fullWalletOrder.status, 200);
  assert.equal(fullWalletOrder.json.fullyCoveredByWallet, true);
  assert.equal(fullWalletOrder.json.netPayable, 0);

  const fullWalletPay = await api('/employees/pay-license', {
    method: 'POST',
    body: {
      seats: 1,
      useWalletCredit: true,
      paymentMethod: 'ONLINE',
      paymentRef: `WALLET-FULL-${Date.now()}`,
      reason: 'E2E 100% wallet-covered seat purchase',
    },
  });
  assert.equal(fullWalletPay.status, 200);
  assert.equal(fullWalletPay.json.netPayable, 0);
  assert.ok(fullWalletPay.json.creditRedeemed > 0);
  assert.ok(fullWalletPay.json.newWalletBalance < creditedWallet);
  const walletAfterFull = fullWalletPay.json.newWalletBalance;

  // Preview add-on order with partial wallet redemption applied
  const orderPreview = await api('/employees/license-order', {
    method: 'POST',
    body: { seats: 5, useWalletCredit: true },
  });
  assert.equal(orderPreview.status, 200);
  assert.ok(orderPreview.json.creditToRedeem > 0);
  assert.ok(orderPreview.json.netPayable < orderPreview.json.totalAmount);

  // Execute add-on license purchase redeeming remaining wallet balance
  const addRef = `ADD-WALLET-${Date.now()}`;
  const purchaseRes = await api('/employees/pay-license', {
    method: 'POST',
    body: {
      seats: 5,
      useWalletCredit: true,
      paymentMethod: 'BANK_TRANSFER',
      paymentRef: addRef,
      reason: 'E2E purchase with wallet credit',
    },
  });
  assert.equal(purchaseRes.status, 200);
  assert.ok(purchaseRes.json.creditRedeemed > 0);
  assert.ok(purchaseRes.json.newWalletBalance < walletAfterFull);

  const ledgerTx = await prisma.walletTransaction.findMany({
    where: { tenantId: testTenantId, type: 'LICENSE_PURCHASE_REDEMPTION' },
  });
  assert.equal(ledgerTx.length, 2);
  assert.ok(ledgerTx.every((t) => Number(t.amount) < 0));
});

test('9. Renewal order quote endpoint and renewal paymentRef idempotency guard', async () => {
  const quote = await api('/employees/renew-order', {
    method: 'POST',
    body: { useWalletCredit: true },
  });
  assert.equal(quote.status, 200);
  assert.ok(quote.json.seatCount >= 5);
  assert.ok(quote.json.grossTotal > 0);
  assert.equal(typeof quote.json.netPayable, 'number');

  const renewRef = `REN-IDEM-${Date.now()}`;
  const firstRenew = await api('/employees/renew-subscription', {
    method: 'POST',
    body: {
      paymentMethod: 'BANK_TRANSFER',
      paymentRef: renewRef,
      useWalletCredit: true,
      isPaid: true,
      notes: 'Idempotent renewal test',
    },
  });
  assert.equal(firstRenew.status, 200);
  assert.equal(firstRenew.json.success, true);

  const replayRenew = await api('/employees/renew-subscription', {
    method: 'POST',
    body: {
      paymentMethod: 'BANK_TRANSFER',
      paymentRef: renewRef,
      useWalletCredit: true,
      isPaid: true,
    },
  });
  assert.equal(replayRenew.status, 200);
  assert.equal(replayRenew.json.alreadyProcessed, true);
});

test('10. HR pro-rata license request -> Finance approve (without activating) -> Finance pay preserves expiry', async () => {
  const subBefore = await prisma.subscription.findFirst({
    where: { tenantId: testTenantId, state: 'ACTIVE' },
    orderBy: { startsAt: 'desc' },
  });
  const tenantBefore = await prisma.tenant.findUnique({ where: { id: testTenantId } });

  // HR submits request for 3 seats (frontend tamper amount 1 MUST be ignored by backend; wallet balance must NOT change yet)
  const reqRes = await api('/employees/request-license', {
    method: 'POST',
    body: {
      seats: 3,
      reason: 'Q1 Engineering hiring',
      applyGst: true,
      useWalletCredit: true,
      totalAmount: 1,
      subtotal: 1,
    },
  });
  assert.equal(reqRes.status, 200);
  const reqId = reqRes.json.request.id;
  assert.match(reqRes.json.request.requestCode, /^LR-\d{4}-\d{3}$/);
  assert.equal(reqRes.json.request.status, 'PENDING_FINANCE_APPROVAL');
  assert.ok(Number(reqRes.json.request.totalAmount) > 100);
  assert.ok(reqRes.json.pricing.remainingDays > 0);
  assert.equal(Number(reqRes.json.request.walletApplied), 0);

  // Finance returns request to HR for revision
  const retRes = await api('/employees/return-license-request', {
    method: 'POST',
    body: { requestId: reqId, returnReason: 'Please confirm Q1 headcount breakdown' },
  });
  assert.equal(retRes.status, 200);
  assert.equal(retRes.json.request.status, 'RETURNED');

  // Cannot pay a RETURNED request
  const payReturnedBlocked = await api('/employees/pay-license', {
    method: 'POST',
    body: { requestId: reqId, paymentMethod: 'BANK_TRANSFER', paymentRef: `RET-${Date.now()}` },
  });
  assert.equal(payReturnedBlocked.status, 400);

  // HR revises and resubmits
  const resubRes = await api('/employees/resubmit-license-request', {
    method: 'POST',
    body: { requestId: reqId, seats: 3, reason: 'Q1 Engineering: 2 backend + 1 QA', applyGst: true, useWalletCredit: true },
  });
  assert.equal(resubRes.status, 200);
  assert.equal(resubRes.json.request.status, 'PENDING_FINANCE_APPROVAL');

  // Reject with empty reason must fail
  const blankReject = await api('/employees/reject-license-request', {
    method: 'POST',
    body: { requestId: reqId, rejectionReason: '' },
  });
  assert.equal(blankReject.status, 400);

  // Finance approves request: status becomes APPROVED, audit log written, seats NOT incremented yet
  const approveRes = await api('/employees/approve-license-request', {
    method: 'POST',
    body: { requestId: reqId, approvalNote: 'Budget cleared' },
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.json.request.status, 'APPROVED');

  const tenantMid = await prisma.tenant.findUnique({ where: { id: testTenantId } });
  assert.equal(tenantMid.licenseLimit, tenantBefore.licenseLimit);
  assert.equal(Number(tenantMid.creditBalance), Number(tenantBefore.creditBalance));

  // Finance settles payment for approved request: seats activate & subscription expiry stays unchanged
  const payRef = `E2E-REQ-PAY-${Date.now()}`;
  const payRes = await api('/employees/pay-license', {
    method: 'POST',
    body: { requestId: reqId, paymentMethod: 'BANK_TRANSFER', paymentRef: payRef },
  });
  assert.equal(payRes.status, 200);
  assert.equal(payRes.json.addedSeats, 3);
  assert.equal(payRes.json.newCapacity, tenantBefore.licenseLimit + 3);

  const subAfter = await prisma.subscription.findUnique({ where: { id: subBefore.id } });
  assert.equal(subAfter.endsAt.toISOString(), subBefore.endsAt.toISOString());
  assert.equal(subAfter.seatCount, tenantBefore.licenseLimit + 3);

  // Duplicate payment on PAID request with different ref must fail with 409
  const dupReqPay = await api('/employees/pay-license', {
    method: 'POST',
    body: { requestId: reqId, paymentMethod: 'BANK_TRANSFER', paymentRef: `${payRef}-DUP` },
  });
  assert.equal(dupReqPay.status, 409);

  // Post-payment rejection or duplicate approval must be blocked cleanly
  const rejectPaid = await api('/employees/reject-license-request', {
    method: 'POST',
    body: { requestId: reqId, rejectionReason: 'Too late' },
  });
  assert.equal(rejectPaid.status, 400);
});

test('11. Tenant license consumption counts unique CMD, Finance, HR & employee users (15 total -> 1 -> 3 -> 12 avail)', async () => {
  const tag = Date.now();
  const pwHash = await bcrypt.hash('SecretPass123!', 10);
  let isoTenant = null;

  try {
    isoTenant = await prisma.tenant.create({
      data: {
        companyName: `Seat Count Org ${tag}`,
        domainName: `seats-${tag}.internal`,
        tenantCode: `SEATS${tag}`,
        licenseLimit: 15,
        status: 'ACTIVE',
        planEndsAt: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
      },
    });

    const cmd = await prisma.tenantUser.create({
      data: {
        tenantId: isoTenant.id,
        email: `cmd@${isoTenant.domainName}`,
        passwordHash: pwHash,
        name: 'CMD Leader',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
        mustChangePassword: false,
      },
    });
    const cmdToken = signToken({ userId: cmd.id, tenantId: isoTenant.id, role: 'SUPER_ADMIN' });

    // Only CMD exists: Assigned = 1, Available = 14
    const s1 = await api('/employees/stats', { token: cmdToken });
    assert.equal(s1.status, 200);
    assert.equal(s1.json.totalCapacity, 15);
    assert.equal(s1.json.activeEmployees, 1);
    assert.equal(s1.json.assignedLicenses, 1);
    assert.equal(s1.json.availableLicenses, 14);

    // Finance dashboard controller also matches canonical stats (Assigned = 1, Available = 14)
    let finDash1 = null;
    await getFinanceDashboardData({ tenantId: isoTenant.id }, { json: (p) => { finDash1 = p; } }, (err) => { throw err; });
    assert.equal(finDash1.licenseLimit, 15);
    assert.equal(finDash1.activeSeats, 1);
    assert.equal(finDash1.seatsRemaining, 14);

    // Create Finance (INVITED) and HR (ACTIVE) -> Assigned = 3, Available = 12
    const fin = await prisma.tenantUser.create({
      data: {
        tenantId: isoTenant.id,
        email: `fin@${isoTenant.domainName}`,
        passwordHash: pwHash,
        name: 'Finance Head',
        role: 'FINANCE',
        status: 'INVITED',
        mustChangePassword: true,
      },
    });
    const hr = await prisma.tenantUser.create({
      data: {
        tenantId: isoTenant.id,
        email: `hr@${isoTenant.domainName}`,
        passwordHash: pwHash,
        name: 'HR Head',
        role: 'HR',
        status: 'ACTIVE',
        mustChangePassword: false,
      },
    });

    const s3 = await api('/employees/stats', { token: cmdToken });
    assert.equal(s3.json.activeEmployees, 3);
    assert.equal(s3.json.assignedLicenses, 3);
    assert.equal(s3.json.availableLicenses, 12);

    let finDash3 = null;
    await getFinanceDashboardData({ tenantId: isoTenant.id }, { json: (p) => { finDash3 = p; } }, (err) => { throw err; });
    assert.equal(finDash3.activeSeats, 3);
    assert.equal(finDash3.seatsRemaining, 12);

    // Updating Finance role/department or adding capabilities keeps unique user count at 3
    await prisma.tenantUser.update({
      where: { id: fin.id },
      data: { department: 'Finance & Ops', designation: 'CFO' },
    });
    const sAfterEdit = await api('/employees/stats', { token: cmdToken });
    assert.equal(sAfterEdit.json.activeEmployees, 3);
    assert.equal(sAfterEdit.json.availableLicenses, 12);

    // Deleting/deactivating HR frees 1 slot immediately -> Assigned = 2, Available = 13
    const delRes = await api(`/employees/${hr.id}`, { method: 'DELETE', token: cmdToken });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.licenseStats.activeEmployees, 2);
    assert.equal(delRes.json.licenseStats.availableLicenses, 13);

    // Verify FINANCE vs HR RBAC on Payment Management visibility and actions
    const finUser = await prisma.tenantUser.create({
      data: {
        tenantId: isoTenant.id,
        email: `fin-rbac-${tag}@${isoTenant.domainName}`,
        passwordHash: pwHash,
        name: 'Finance Officer',
        role: 'FINANCE',
        status: 'ACTIVE',
        mustChangePassword: false,
      },
    });
    const hrUser = await prisma.tenantUser.create({
      data: {
        tenantId: isoTenant.id,
        email: `hr-rbac-${tag}@${isoTenant.domainName}`,
        passwordHash: pwHash,
        name: 'HR Officer',
        role: 'HR',
        status: 'ACTIVE',
        mustChangePassword: false,
      },
    });
    const finToken = signToken({ userId: finUser.id, tenantId: isoTenant.id, role: 'FINANCE' });
    const hrToken = signToken({ userId: hrUser.id, tenantId: isoTenant.id, role: 'HR' });

    const finVis = await api('/hierarchy/visibility', { token: finToken });
    assert.equal(finVis.status, 200);
    assert.equal(finVis.json.mySidebarVisibility.payment_management, true);

    const hrVis = await api('/hierarchy/visibility', { token: hrToken });
    assert.equal(hrVis.status, 200);
    assert.equal(hrVis.json.mySidebarVisibility.payment_management, false);

    // HR creates a purchase request; HR CANNOT approve, return, reject, or pay
    const hrCreate = await api('/employees/request-license', {
      method: 'POST',
      token: hrToken,
      body: { seats: 4, reason: 'RBAC E2E HR request' },
    });
    assert.equal(hrCreate.status, 200);
    const rbacReqId = hrCreate.json.request.id;

    const hrApproveBlocked = await api('/employees/approve-license-request', {
      method: 'POST',
      token: hrToken,
      body: { requestId: rbacReqId },
    });
    assert.equal(hrApproveBlocked.status, 403);

    const hrPayBlocked = await api('/employees/pay-license', {
      method: 'POST',
      token: hrToken,
      body: { requestId: rbacReqId, paymentMethod: 'BANK_TRANSFER', paymentRef: `HR-BLK-${tag}` },
    });
    assert.equal(hrPayBlocked.status, 403);

    // Finance can list all company requests, approve, and complete payment
    const finList = await api('/employees/license-requests', { token: finToken });
    assert.equal(finList.status, 200);
    assert.ok(finList.json.requests.some((r) => r.id === rbacReqId));

    const finApprove = await api('/employees/approve-license-request', {
      method: 'POST',
      token: finToken,
      body: { requestId: rbacReqId },
    });
    assert.equal(finApprove.status, 200);
    assert.equal(finApprove.json.request.status, 'APPROVED');

    const finPay = await api('/employees/pay-license', {
      method: 'POST',
      token: finToken,
      body: { requestId: rbacReqId, paymentMethod: 'BANK_TRANSFER', paymentRef: `FIN-OK-${tag}` },
    });
    assert.equal(finPay.status, 200);
    assert.equal(finPay.json.addedSeats, 4);
  } finally {
    if (isoTenant) {
      await prisma.payment.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.invoice.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.walletTransaction.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.licenseRelease.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.licenseRequest.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.subscription.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.platformAuditLog.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.notification.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.tenantSettings.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.tenantUser.deleteMany({ where: { tenantId: isoTenant.id } });
      await prisma.tenant.delete({ where: { id: isoTenant.id } });
    }
  }
});
