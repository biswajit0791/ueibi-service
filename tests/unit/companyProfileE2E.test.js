/**
 * End-to-End Test: Company Profile Module (/api/company/profile)
 * Tests:
 * 1. GET /api/company/profile loads existing Tenant + CompanyRegistration onboarding data & subdomain
 * 2. Missing fields return null (never dummy data)
 * 3. PATCH /api/company/profile validates PAN/GSTIN/email (400) and persists updates for HR/Admin (200)
 * 4. RBAC: EMPLOYEE can read (canEdit=false) but PATCH returns 403
 * 5. Tenant isolation: Tenant B never sees Tenant A's company profile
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
      companyName: `Karyam Tech ${tag}`,
      companyType: 'Private Limited',
      domainName: `ktech-${tag}.internal`,
      subdomain: `ktech${tag}`,
      tenantCode: `KT${tag}`,
      fullName: 'Neha Singh',
      designation: 'Head - Administration',
      email: `cmd-${tag}@ktech.internal`,
      passwordHash: pwHash,
      gstin: '29AAHCK1234F1Z5',
      gstAddress: '#402, Whitefield',
      city: 'Bengaluru',
      acceptedTermsAt: new Date(),
    },
  });
  regAId = regA.id;

  const tenantA = await prisma.tenant.create({
    data: {
      companyName: `Karyam Tech ${tag}`,
      domainName: `ktech-${tag}.internal`,
      subdomain: `ktech${tag}`,
      tenantCode: `KT${tag}`,
      registrationId: regAId,
      gstAddress: '#402, Whitefield',
      city: 'Bengaluru',
      logoUrl: '/api/uploads/test-logo.png',
      licenseLimit: 50,
      status: 'ACTIVE',
    },
  });
  tenantAId = tenantA.id;

  const hr = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `hr-${tag}@ktech.internal`,
      passwordHash: pwHash,
      name: 'HR Admin',
      role: 'HR',
      status: 'ACTIVE',
    },
  });

  const emp = await prisma.tenantUser.create({
    data: {
      tenantId: tenantAId,
      email: `emp-${tag}@ktech.internal`,
      passwordHash: pwHash,
      name: 'Regular Employee',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
    },
  });

  const tenantB = await prisma.tenant.create({
    data: {
      companyName: `Other Org ${tag}`,
      domainName: `other-${tag}.internal`,
      tenantCode: `OT${tag}`,
      licenseLimit: 10,
      status: 'ACTIVE',
    },
  });
  tenantBId = tenantB.id;

  const adminB = await prisma.tenantUser.create({
    data: {
      tenantId: tenantBId,
      email: `admin-${tag}@other.internal`,
      passwordHash: pwHash,
      name: 'Other Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
    },
  });

  hrToken = signToken({ userId: hr.id, tenantId: tenantAId, role: 'HR' });
  empToken = signToken({ userId: emp.id, tenantId: tenantAId, role: 'EMPLOYEE' });
  tenantBToken = signToken({ userId: adminB.id, tenantId: tenantBId, role: 'ADMIN' });
});

after(async () => {
  const tIds = [tenantAId, tenantBId].filter(Boolean);
  if (tIds.length > 0) {
    await prisma.permissionAuditLog.deleteMany({ where: { tenantId: { in: tIds } } });
    await prisma.tenantUser.deleteMany({ where: { tenantId: { in: tIds } } });
    await prisma.tenantSettings.deleteMany({ where: { tenantId: { in: tIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tIds } } });
  }
  if (regAId) {
    await prisma.companyRegistration.deleteMany({ where: { id: regAId } });
  }
  await prisma.$disconnect();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('1. GET /api/company/profile loads onboarding + tenant fields and keeps missing fields null', async () => {
  const { status, json } = await api('/company/profile', { token: hrToken });
  assert.equal(status, 200);
  const p = json.profile;
  assert.equal(p.companyName, `Karyam Tech ${tag}`);
  assert.equal(p.companyType, 'Private Limited');
  assert.equal(p.gstin, '29AAHCK1234F1Z5');
  assert.equal(p.registeredAddress, '#402, Whitefield');
  assert.equal(p.registeredCity, 'Bengaluru');
  assert.equal(p.subdomain, `ktech${tag}`);
  assert.equal(p.authorizedPersonName, 'Neha Singh');
  assert.equal(p.authorizedPersonDesignation, 'Head - Administration');
  assert.equal(p.logoUrl, '/api/uploads/test-logo.png');
  assert.equal(p.cin, null);
  assert.equal(p.pan, null);
  assert.equal(p.canEdit, true);
});

test('2. PATCH /api/company/profile validates PAN/GSTIN and persists updates for authorized HR', async () => {
  const badRes = await api('/company/profile', {
    method: 'PATCH',
    token: hrToken,
    body: { pan: 'INVALID' },
  });
  assert.equal(badRes.status, 400);

  const okRes = await api('/company/profile', {
    method: 'PATCH',
    token: hrToken,
    body: {
      industry: 'IT Services & Consulting',
      cin: 'U72900KA2018PTC110987',
      pan: 'AAHCK1234F',
      establishmentDate: '2018-04-10',
      registeredState: 'Karnataka',
      registeredPostalCode: '560066',
      registeredCountry: 'India',
      corporateAddress: '12/4, MG Road',
      corporateCity: 'Bengaluru',
      corporateState: 'Karnataka',
      corporatePostalCode: '560038',
      corporateCountry: 'India',
      officialEmail: 'info@karyamtech.com',
      officialPhone: '+91 80 4567 8900',
      supportEmail: 'support@karyamtech.com',
      website: 'www.karyamtech.com',
    },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.profile.industry, 'IT Services & Consulting');
  assert.equal(okRes.json.profile.pan, 'AAHCK1234F');
  assert.equal(okRes.json.profile.corporateCity, 'Bengaluru');
  assert.equal(okRes.json.profile.officialPhone, '+91 80 4567 8900');

  const audit = await prisma.permissionAuditLog.findFirst({
    where: { tenantId: tenantAId, action: 'COMPANY_PROFILE_UPDATED' },
  });
  assert.ok(audit, 'Should log COMPANY_PROFILE_UPDATED audit entry');
});

test('3. RBAC & Tenant Isolation: EMPLOYEE cannot PATCH (403) and Tenant B only sees own profile', async () => {
  const empRead = await api('/company/profile', { token: empToken });
  assert.equal(empRead.status, 200);
  assert.equal(empRead.json.profile.canEdit, false);

  const empPatch = await api('/company/profile', {
    method: 'PATCH',
    token: empToken,
    body: { industry: 'Hacked' },
  });
  assert.equal(empPatch.status, 403);

  const tenantBRead = await api('/company/profile', { token: tenantBToken });
  assert.equal(tenantBRead.status, 200);
  assert.equal(tenantBRead.json.profile.companyName, `Other Org ${tag}`);
  assert.equal(tenantBRead.json.profile.cin, null);
});
