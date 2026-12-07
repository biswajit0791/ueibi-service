import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { sendMail } from '../lib/mailer.js';
import { emitToTenant } from '../lib/socket.js';
import { generateRawToken, hashToken } from '../lib/tokens.js';
import { renderInvitationEmail } from '../lib/emailTemplates.js';
import {
  updateExEmployeeSchema,
  updateNonJoinerSchema,
  inviteEmployeeSchema,
  bulkInviteEmployeesSchema,
  onboardEmployeeSchema,
  updateEmployeeSchema,
  createExEmployeeSchema,
  createNonJoinerSchema,
  exitEmployeeSchema,
  bulkExEmployeeSchema,
  bulkNonJoinerSchema,
  employeeIdOnlyParamSchema,
  listEmployeesQuerySchema,
  addLicenseSchema,
  validateFieldSchema,
  releaseLicenseSchema,
  sendWelcomeEmailsSchema,
} from '../validations/employee.schema.js';
import { env } from '../config/env.js';
import {
  ensureEmployeeOnboardingTx,
  notifyOnboardingParticipants,
  findDepartmentRecipients,
} from '../services/onboarding.service.js';
import { canCreateRole, getAllowedRoles } from '../lib/roleHierarchy.js';
import { validatePasswordStrength } from '../lib/passwordPolicy.js';
import { defaultTemplateVersion } from './invoiceTemplate.controller.js';
import {
  validateSingleField,
  validateTenantEmail,
  validateEmployeeName,
  validateEmployeePhone,
  validateEmployeeDesignation,
  validateEmployeeType,
  validateEmployeeId,
  validateDepartment,
  validateReportingManager,
  validateRoleAssignment,
} from '../lib/employeeValidation.js';
import {
  getLicenseStats,
  getTenantReleasePolicy,
  releaseEmployeeLicense,
  releaseMultipleEmployeeLicenses,
  listTenantLicenseReleases,
  assertLicenseAvailable,
  assertBulkLicenseAvailable,
  listEligibleManagers,
  notifyLicensingActivity,
  checkAndNotifyLowLicenseCapacity,
  calculateLicenseRetractionQuote,
  retractUnusedLicenses,
  getTenantWalletSummary,
  getLicenseTerm,
} from '../services/license.service.js';
import {
  calculateProRataLicensePrice,
  calculateDailyProRataLicensePrice,
  withInvoiceNumber,
  addMonths,
  round2,
} from '../services/billing.service.js';
import { generateReferenceCheckProfile } from '../services/pdf.service.js';

let _empRazorpay = null;
function onlinePaymentConfigured() {
  return Boolean(env.razorpayKeyId && env.razorpayKeySecret);
}
function getRazorpayClient() {
  if (_empRazorpay) return _empRazorpay;
  if (!onlinePaymentConfigured()) {
    throw Object.assign(
      new Error('Online payment gateway is not configured on this server. Use Cheque or Bank Transfer instead.'),
      { statusCode: 503, code: 'ONLINE_PAYMENT_UNAVAILABLE' }
    );
  }
  _empRazorpay = new Razorpay({ key_id: env.razorpayKeyId, key_secret: env.razorpayKeySecret });
  return _empRazorpay;
}

// ── Shared select for privileged (SUPER_ADMIN / ADMIN / HR) employee queries ──
// Includes every onboarding field so the HR edit modal and read-only view
// can display the full employee profile without a second round-trip.
const PRIVILEGED_EMPLOYEE_SELECT = {
  id: true,
  employeeId: true,
  empType: true,
  email: true,
  name: true,
  role: true,
  status: true,
  department: true,
  designation: true,
  band: true,
  managerId: true,
  manager: {
    select: {
      id: true,
      name: true,
      email: true,
      employeeId: true,
      designation: true,
    },
  },
  joinDate: true,
  confirmationDate: true,
  officeLocation: true,
  createdAt: true,
  lastLoginAt: true,
  mustChangePassword: true,
  inviteSentAt: true,
  inviteResentCount: true,
  activatedAt: true,
  verificationStatus: true,
  isVerified: true,
  verifiedAt: true,
  verifiedBy: true,
  ueibiNotes: true,
  ueibiSubmittedAt: true,
  ueibiSubmittedBy: true,
  annualEvaluation: true,
  phone: true,
  pan: true,
  aadhaar: true,
  dob: true,
  gender: true,
  bloodGroup: true,
  personalEmail: true,
  emergencyContact: true,
  uan: true,
  esic: true,
  docs: true,
  // Address
  presentAddressLine1: true,
  presentAddressLine2: true,
  presentCity: true,
  presentState: true,
  presentPincode: true,
  permanentAddressLine1: true,
  permanentAddressLine2: true,
  permanentCity: true,
  permanentState: true,
  permanentPincode: true,
  sameAsPresentAddress: true,
  // Professional & Skills
  linkedinUrl: true,
  profilePhoto: true,
  primarySkills: true,
  secondarySkills: true,
  // Relations
  bankDetails: {
    select: {
      bankName: true,
      accountNumber: true,
      ifscCode: true,
      branchName: true,
    },
  },
  workHistory: {
    select: {
      id: true,
      companyName: true,
      designation: true,
      startDate: true,
      endDate: true,
      reasonForExit: true,
    },
  },
  educations: {
    select: {
      id: true,
      qualification: true,
      institutionName: true,
      boardUniversity: true,
      passingYear: true,
      percentageCgpa: true,
    },
  },
};

/**
 * Augments employee database record with verification status and fallback fields
 * expected by the frontend without requiring nonexistent columns in Prisma.
 */
function formatEmployeeResponse(emp) {
  if (!emp) return emp;
  const isVerified = Boolean(emp.isVerified || emp.status === 'ACTIVE');
  const invitationStatus =
    emp.status === 'EXITED'
      ? 'EXITED'
      : emp.status === 'ACTIVE' && !emp.mustChangePassword
        ? 'ACTIVATED'
        : emp.inviteSentAt || emp.status === 'INVITED'
          ? 'INVITED'
          : 'PENDING';
  return {
    ...emp,
    reportingManager: emp.manager || null,
    reportingManagerName: emp.manager?.name || null,
    isVerified,
    verificationStatus: emp.verificationStatus || (isVerified ? 'VERIFIED' : emp.status === 'INVITED' ? 'UNVERIFIED' : 'PENDING_UEIBI'),
    verifiedAt: emp.verifiedAt || null,
    verifiedBy: emp.verifiedBy || null,
    ueibiNotes: emp.ueibiNotes || '',
    ueibiSubmittedAt: emp.ueibiSubmittedAt || null,
    ueibiSubmittedBy: emp.ueibiSubmittedBy || null,
    annualEvaluation: emp.annualEvaluation || null,
    inviteSentAt: emp.inviteSentAt || null,
    inviteResentCount: emp.inviteResentCount ?? 0,
    activatedAt: emp.activatedAt || null,
    lastLoginAt: emp.lastLoginAt || null,
    invitationStatus,
  };
}

/**
 * Issues a one-time password setup token (PasswordResetToken model) for employee invitation.
 */
async function issueInvitePasswordToken(tx, userId) {
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const expiresMinutes = Number(process.env.INVITE_TOKEN_EXPIRES_MINUTES) || 72 * 60;
  const expiresAt = new Date(Date.now() + expiresMinutes * 60 * 1000);
  const tokenId = `prt_${crypto.randomBytes(12).toString('hex')}`;

  await tx.$executeRawUnsafe(
    `UPDATE "password_reset_tokens"
     SET "usedAt" = CURRENT_TIMESTAMP
     WHERE "userId" = $1 AND "usedAt" IS NULL`,
    userId
  );

  await tx.$executeRawUnsafe(
    `INSERT INTO "password_reset_tokens" ("id", "userId", "tokenHash", "expiresAt", "usedAt", "createdAt")
     VALUES ($1, $2, $3, $4, NULL, CURRENT_TIMESTAMP)`,
    tokenId,
    userId,
    tokenHash,
    expiresAt
  );

  const setupUrl = `${env.frontendOrigin}/reset-password?token=${rawToken}`;
  return { rawToken, setupUrl, expiresHours: Math.round(expiresMinutes / 60) };
}

export function normalizeEmploymentType(val) {
  if (!val) return 'PERMANENT';
  const clean = String(val).trim().toUpperCase().replace(/[\s\-_]+/g, '_');
  if (['PERMANENT', 'FULL_TIME', 'FULLTIME', 'REGULAR'].includes(clean)) return 'PERMANENT';
  if (['CONTRACT', 'CONTRACTOR', 'CONSULTANT'].includes(clean)) return 'CONTRACT';
  if (['PROBATION', 'TRAINEE'].includes(clean)) return 'PROBATION';
  if (['INTERN', 'INTERNSHIP'].includes(clean)) return 'INTERN';
  if (['PART_TIME', 'PARTTIME', 'HALF_TIME'].includes(clean)) return 'PART_TIME';
  return 'PERMANENT';
}

export async function validateEmployeeField(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const creatorRole = req.user?.role || 'EMPLOYEE';
    const parsed = validateFieldSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        valid: false,
        error: parsed.error.issues[0]?.message || 'Invalid validation request',
      });
    }

    const result = await validateSingleField(tenantId, creatorRole, parsed.data);
    if (!result.valid) {
      return res.status(200).json({
        valid: false,
        error: result.error,
      });
    }

    return res.status(200).json({
      valid: true,
      normalizedValue: result.value !== undefined ? result.value : parsed.data.value,
    });
  } catch (err) {
    next(err);
  }
}

export async function inviteEmployee(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const creatorRole = req.user.role;

    const parsed = inviteEmployeeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { email, employeeId, empType, firstName, lastName, name, role, designation, department, band, managerId, joinDate, phone, pan, dob, feedbackRemarks } = parsed.data;

    // 1. Strict Tenant Email Domain Validation & Email Uniqueness
    const emailResult = await validateTenantEmail(email, tenantId);
    if (!emailResult.valid) {
      return res.status(400).json({ error: emailResult.error });
    }
    const cleanEmail = emailResult.value;

    // 2. Name validation
    if (firstName) {
      const fnRes = validateEmployeeName(firstName, 'First Name');
      if (!fnRes.valid) return res.status(400).json({ error: fnRes.error });
    }
    if (lastName) {
      const lnRes = validateEmployeeName(lastName, 'Last Name');
      if (!lnRes.valid) return res.status(400).json({ error: lnRes.error });
    }
    const resolvedName = (firstName || lastName)
      ? `${firstName || ''} ${lastName || ''}`.trim()
      : (name || '').trim();

    const nameRes = validateEmployeeName(resolvedName, 'Employee Name');
    if (!nameRes.valid) {
      return res.status(400).json({ error: nameRes.error });
    }

    // 3. Designation validation (Required, 2-100 chars)
    const desRes = validateEmployeeDesignation(designation);
    if (!desRes.valid) {
      return res.status(400).json({ error: desRes.error });
    }
    const cleanDesignation = desRes.value;

    // 4. Department validation (Required, must exist and be active in tenant)
    const deptRes = await validateDepartment(department, tenantId);
    if (!deptRes.valid) {
      return res.status(400).json({ error: deptRes.error });
    }
    const cleanDepartment = deptRes.departmentName;

    // 5. Employee Type validation (Required)
    const empTypeRes = validateEmployeeType(empType || 'PERMANENT');
    if (!empTypeRes.valid) {
      return res.status(400).json({ error: empTypeRes.error });
    }
    const cleanEmpType = empTypeRes.value;

    // 6. Employee ID validation (if provided, alphanumeric + tenant unique)
    let cleanEmployeeId = null;
    if (employeeId && String(employeeId).trim()) {
      const empIdRes = await validateEmployeeId(employeeId, tenantId);
      if (!empIdRes.valid) {
        return res.status(400).json({ error: empIdRes.error });
      }
      cleanEmployeeId = empIdRes.value;
    }

    // 7. Phone validation (if provided, reject letters)
    let cleanPhone = null;
    if (phone && String(phone).trim()) {
      const phoneRes = validateEmployeePhone(phone);
      if (!phoneRes.valid) {
        return res.status(400).json({ error: phoneRes.error });
      }
      cleanPhone = phoneRes.value;
    }

    // 8. Role-creation authorization
    const targetRole = (role || 'EMPLOYEE').toUpperCase();
    const roleRes = validateRoleAssignment(creatorRole, targetRole);
    if (!roleRes.valid) {
      return res.status(403).json({
        error: roleRes.error,
        allowedRoles: getAllowedRoles(creatorRole),
      });
    }

    // 9. Reporting Manager validation
    let resolvedManagerId = null;
    if (managerId && String(managerId).trim()) {
      const mgrRes = await validateReportingManager(managerId, tenantId);
      if (!mgrRes.valid) {
        return res.status(400).json({ error: mgrRes.error });
      }
      resolvedManagerId = mgrRes.value;
    }

    const initialPlaceholder = 'INVITED_NO_PASS_' + crypto.randomBytes(16).toString('hex');
    const passwordHash = await bcrypt.hash(initialPlaceholder, 10);

    const parsedJoinDate = joinDate ? (() => {
      const d = new Date(joinDate);
      return isNaN(d.getTime()) ? new Date() : d;
    })() : new Date();

    const parsedDob = dob ? (() => {
      const trimmed = String(dob).trim();
      if (/^\d{4}$/.test(trimmed)) return new Date(`${trimmed}-01-01T00:00:00.000Z`);
      const d = new Date(trimmed);
      return isNaN(d.getTime()) ? null : d;
    })() : null;

    const existing = await prisma.tenantUser.findUnique({
      where: { email: cleanEmail },
    });

    if (existing) {
      if (existing.tenantId === tenantId && !existing.isDeleted && existing.status === 'INVITED') {
        const { setupUrl, expiresHours } = await prisma.$transaction(async (tx) => {
          await tx.tenantUser.update({
            where: { id: existing.id },
            data: {
              name: resolvedName,
              role: targetRole,
              employeeId: cleanEmployeeId || existing.employeeId,
              empType: cleanEmpType,
              designation: cleanDesignation,
              department: cleanDepartment,
              band: band || existing.band,
              managerId: resolvedManagerId || existing.managerId,
              phone: cleanPhone || existing.phone,
              pan: pan ? pan.trim().toUpperCase() : existing.pan,
              dob: parsedDob || existing.dob,
              inviteSentAt: new Date(),
              inviteResentCount: { increment: 1 },
            },
          });
          return issueInvitePasswordToken(tx, existing.id);
        });

        const tenant = await prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { companyName: true },
        });
        const companyName = tenant?.companyName || 'your organization';

        const { html, text } = renderInvitationEmail({
          setupUrl,
          expiresHours,
          name: resolvedName,
          companyName,
          email: cleanEmail,
        });

        await sendMail({
          to: cleanEmail,
          subject: `Invitation to join ${companyName} - Set Your Password`,
          text,
          html,
          event: 'EMPLOYEE_INVITED',
        }).catch((err) => console.warn('[EMPLOYEE] Failed to resend invite email:', err.message));

        const licenseStats = await getLicenseStats(tenantId);
        return res.status(200).json({
          message: 'Invitation re-sent successfully',
          user: {
            id: existing.id,
            email: existing.email,
            name: resolvedName,
            role: targetRole,
            status: 'INVITED',
          },
          licenseStats,
        });
      }

      return res.status(409).json({ error: 'A user with this email address already exists' });
    }

    // Atomic transaction: capacity check + create
    const { user, tenant, onboardingId, setupUrl, expiresHours } = await prisma.$transaction(async (tx) => {
      await assertLicenseAvailable(tx, tenantId);

      const t = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { id: true, companyName: true },
      });

      const u = await tx.tenantUser.create({
        data: {
          tenantId,
          email: cleanEmail,
          passwordHash,
          name: resolvedName,
          role: targetRole,
          status: 'INVITED',
          mustChangePassword: true,
          employeeId: cleanEmployeeId,
          empType: cleanEmpType,
          designation: cleanDesignation,
          department: cleanDepartment,
          band: band || undefined,
          managerId: resolvedManagerId,
          joinDate: parsedJoinDate,
          phone: cleanPhone,
          pan: pan ? pan.trim().toUpperCase() : null,
          dob: parsedDob,
          remarks: feedbackRemarks || null,
          inviteSentAt: new Date(),
          onboardingStatus: 'PENDING',
          onboardingStartedAt: new Date(),
        },
      });

      const onboarding = await ensureEmployeeOnboardingTx(tx, {
        tenantId,
        employeeId: u.id,
        joiningDate: parsedJoinDate,
        actor: req.user,
      });

      const tokenData = await issueInvitePasswordToken(tx, u.id);
      return { user: u, tenant: t, onboardingId: onboarding?.id, ...tokenData };
    });

    const companyName = tenant?.companyName || 'your organization';
    const { html, text } = renderInvitationEmail({
      setupUrl,
      expiresHours,
      name: resolvedName,
      companyName,
      email,
    });

    await sendMail({
      to: email,
      subject: `Welcome to ${companyName} - Set Your Password`,
      text,
      html,
      event: 'EMPLOYEE_INVITED',
    }).catch((err) => console.warn('[EMPLOYEE] Failed to send invite email:', err.message));

    const licenseStats = await getLicenseStats(tenantId);
    emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
      licenseStats,
      message: `${user.name} invited (${licenseStats.activeEmployees}/${licenseStats.totalCapacity} licenses assigned).`,
    });
    checkAndNotifyLowLicenseCapacity(tenantId).catch((err) =>
      console.warn('[LICENSE] Low capacity check failed:', err.message)
    );
    findDepartmentRecipients(tenantId, ['HR', 'IT', 'ADMIN'])
      .then((recipients) =>
        notifyOnboardingParticipants({
          tenantId,
          senderId: req.user.id,
          recipientIds: [...recipients, user.id],
          type: 'ONBOARDING_STARTED',
          title: 'New Employee Onboarding Initiated',
          body: `${user.name} (${user.department || 'General'}) has entered the onboarding pipeline.`,
          entityId: onboardingId || user.id,
        })
      )
      .catch(() => {});

    res.status(201).json({
      message: 'Employee invited and added to Onboarding successfully',
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        status: user.status,
        onboardingStatus: user.onboardingStatus || 'PENDING',
        employeeId: user.employeeId,
        empType: user.empType,
      },
      onboardingId,
      licenseStats,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: err.code || undefined,
        details: err.details || undefined,
      });
    }
    next(err);
  }
}

export async function bulkInviteEmployees(req, res, next) {
  try {
    const parsed = bulkInviteEmployeesSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }

    const tenantId = req.tenantId;
    const creatorRole = req.user.role;
    const items = parsed.data.employees;

    // Fetch tenant to get official domainName
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, companyName: true, domainName: true },
    });
    if (!tenant || !tenant.domainName) {
      return res.status(400).json({
        error: 'Tenant domain is not configured or verified. Please contact administrator.',
      });
    }

    // Comprehensive per-row validation
    const rowErrors = [];
    const seenEmails = new Set();
    const seenEmployeeIds = new Set();

    for (let i = 0; i < items.length; i++) {
      const emp = items[i];
      const rowNum = i + 1;
      const errors = [];

      // 1. Email check
      const em = (emp.email || '').trim().toLowerCase();
      if (!em) {
        errors.push('Email is required');
      } else if (seenEmails.has(em)) {
        errors.push(`Duplicate email "${em}" within this import file`);
      } else {
        seenEmails.add(em);
        const emailRes = await validateTenantEmail(em, tenantId);
        if (!emailRes.valid) {
          errors.push(emailRes.error);
        }
      }

      // 2. Name check
      const fullName = (emp.firstName || emp.lastName)
        ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim()
        : (emp.name || '').trim();
      if (!fullName) {
        errors.push('Employee name is required');
      } else {
        const nameRes = validateEmployeeName(fullName, 'Name');
        if (!nameRes.valid) errors.push(nameRes.error);
      }

      // 3. Designation check
      if (emp.designation && String(emp.designation).trim()) {
        const desRes = validateEmployeeDesignation(emp.designation);
        if (!desRes.valid) errors.push(desRes.error);
      } else {
        errors.push('Designation is required');
      }

      // 4. Department check
      if (emp.department && String(emp.department).trim()) {
        const deptRes = await validateDepartment(emp.department, tenantId);
        if (!deptRes.valid) errors.push(deptRes.error);
      } else {
        errors.push('Department is required');
      }

      // 5. Employee ID check
      if (emp.employeeId && String(emp.employeeId).trim()) {
        const empId = String(emp.employeeId).trim();
        if (seenEmployeeIds.has(empId.toLowerCase())) {
          errors.push(`Duplicate employeeId "${empId}" within this import file`);
        } else {
          seenEmployeeIds.add(empId.toLowerCase());
          const empIdRes = await validateEmployeeId(empId, tenantId);
          if (!empIdRes.valid) errors.push(empIdRes.error);
        }
      }

      // 6. Role check
      const targetRole = (emp.role || 'EMPLOYEE').toUpperCase();
      const roleRes = validateRoleAssignment(creatorRole, targetRole);
      if (!roleRes.valid) {
        errors.push(roleRes.error);
      }

      // 7. Phone check
      if (emp.phone && String(emp.phone).trim()) {
        const phoneRes = validateEmployeePhone(emp.phone);
        if (!phoneRes.valid) errors.push(phoneRes.error);
      }

      if (errors.length > 0) {
        rowErrors.push({
          row: rowNum,
          email: em || 'N/A',
          name: fullName || 'N/A',
          errors,
        });
      }
    }

    if (rowErrors.length > 0) {
      return res.status(400).json({
        error: `Validation failed for ${rowErrors.length} row(s) in the import file.`,
        totalRows: items.length,
        failedCount: rowErrors.length,
        rowErrors,
      });
    }

    const createdUsers = await prisma.$transaction(async (tx) => {
      await assertBulkLicenseAvailable(tx, tenantId, items.length);

      const companyName = tenant?.companyName || 'your organization';
      // Resolve reporting managers by name, email, or id across the organization
      const existingTenantUsers = await tx.tenantUser.findMany({
        where: { tenantId, isDeleted: false },
        select: { id: true, name: true, email: true, employeeId: true },
      });

      const managerByName = new Map();
      const managerByEmail = new Map();
      const managerById = new Map();

      const registerUserForLookup = (u) => {
        if (!u || !u.id) return;
        managerById.set(String(u.id).toLowerCase(), u.id);
        if (u.name) {
          const lower = u.name.trim().toLowerCase();
          managerByName.set(lower, u.id);
          managerByName.set(lower.replace(/\s+/g, ' '), u.id);
        }
        if (u.email) {
          managerByEmail.set(u.email.trim().toLowerCase(), u.id);
        }
        if (u.employeeId) {
          managerById.set(String(u.employeeId).trim().toLowerCase(), u.id);
        }
      };

      existingTenantUsers.forEach(registerUserForLookup);

      const results = [];
      for (const emp of items) {
        // Excel bulk import ALWAYS explicitly assigns default EMPLOYEE role.
        // Role cannot be overridden or accepted from Excel input.
        const targetRole = 'EMPLOYEE';

        const resolvedName = (emp.firstName || emp.lastName)
          ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim()
          : (emp.name || '').trim();

        const initialPlaceholder = 'INVITED_NO_PASS_' + crypto.randomBytes(16).toString('hex');
        const passwordHash = await bcrypt.hash(initialPlaceholder, 10);

        const parsedJoinDate = emp.joinDate ? new Date(emp.joinDate) : new Date();

        // Resolve reporting manager: from name, find out the id.
        // If name not found, keep reporting manager empty (null) in db so it can be edited later.
        const rawManager = String(emp.managerId || emp.reportingManager || emp.manager || '').trim();
        let resolvedManagerId = null;

        if (rawManager) {
          const lower = rawManager.toLowerCase();
          const lowerSingleSpaced = lower.replace(/\s+/g, ' ');
          if (managerById.has(lower)) {
            resolvedManagerId = managerById.get(lower);
          } else if (managerByName.has(lower)) {
            resolvedManagerId = managerByName.get(lower);
          } else if (managerByName.has(lowerSingleSpaced)) {
            resolvedManagerId = managerByName.get(lowerSingleSpaced);
          } else if (managerByEmail.has(lower)) {
            resolvedManagerId = managerByEmail.get(lower);
          }
          // If name is not found, resolvedManagerId stays null
        }

        const u = await tx.tenantUser.create({
          data: {
            tenantId,
            email: emp.email.trim().toLowerCase(),
            passwordHash,
            name: resolvedName || emp.email.split('@')[0],
            role: targetRole,
            status: 'INVITED',
            mustChangePassword: true,
            employeeId: emp.employeeId ? String(emp.employeeId).trim() : null,
            empType: normalizeEmploymentType(emp.empType),
            designation: emp.designation ? emp.designation.trim() : 'Member',
            department: emp.department ? emp.department.trim() : 'General',
            managerId: resolvedManagerId,
            joinDate: isNaN(parsedJoinDate.getTime()) ? new Date() : parsedJoinDate,
            phone: emp.phone ? emp.phone.trim() : null,
            inviteSentAt: new Date(),
            onboardingStatus: 'PENDING',
            onboardingStartedAt: new Date(),
          },
        });

        await ensureEmployeeOnboardingTx(tx, {
          tenantId,
          employeeId: u.id,
          joiningDate: u.joinDate,
          actor: req.user,
        });

        // Register newly created user so subsequent employees in the same upload batch
        // can reference a manager defined earlier in the file.
        registerUserForLookup(u);

        const tokenData = await issueInvitePasswordToken(tx, u.id);
        results.push({ user: u, companyName, ...tokenData });
      }

      return results;
    });

    for (const item of createdUsers) {
      const { html, text } = renderInvitationEmail({
        setupUrl: item.setupUrl,
        expiresHours: item.expiresHours,
        name: item.user.name,
        companyName: item.companyName,
        email: item.user.email,
      });

      sendMail({
        to: item.user.email,
        subject: `Welcome to ${item.companyName} - Set Your Password`,
        text,
        html,
        event: 'EMPLOYEE_INVITED',
      }).catch((err) => console.warn(`[BULK_INVITE] Failed email to ${item.user.email}:`, err.message));
    }

    const licenseStats = await getLicenseStats(tenantId);
    emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
      licenseStats,
      message: `${createdUsers.length} employee(s) onboarded (${licenseStats.activeEmployees}/${licenseStats.totalCapacity} licenses assigned).`,
    });
    checkAndNotifyLowLicenseCapacity(tenantId).catch((err) =>
      console.warn('[LICENSE] Low capacity check failed:', err.message)
    );

    return res.status(201).json({
      message: `Successfully onboarded ${createdUsers.length} employee(s)`,
      count: createdUsers.length,
      licenseStats,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: err.code || undefined,
        details: err.details || undefined,
      });
    }
    next(err);
  }
}

export async function getEligibleManagers(req, res, next) {
  try {
    const managers = await listEligibleManagers(req.tenantId);
    return res.status(200).json({ managers });
  } catch (err) {
    next(err);
  }
}

export async function resendInvite(req, res, next) {
  try {
    const paramParsed = employeeIdOnlyParamSchema.safeParse(req.params || {});
    if (!paramParsed.success) {
      return res.status(400).json({ error: 'Invalid employee ID', details: paramParsed.error.issues });
    }
    const { id } = paramParsed.data;
    const tenantId = req.tenantId;

    const user = await prisma.tenantUser.findFirst({
      where: { id, tenantId, isDeleted: false },
    });

    if (!user) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    if (user.status === 'EXITED') {
      return res.status(400).json({ error: 'Cannot send welcome email to an exited employee.' });
    }
    if (user.status !== 'INVITED' && !user.mustChangePassword) {
      return res.status(400).json({ error: 'Invitation can only be sent to employees who have not completed activation yet.' });
    }

    const { setupUrl, expiresHours, updatedUser } = await prisma.$transaction(async (tx) => {
      const tokenData = await issueInvitePasswordToken(tx, user.id);
      const u = await tx.tenantUser.update({
        where: { id: user.id },
        data: {
          inviteSentAt: new Date(),
          inviteResentCount: { increment: user.inviteSentAt ? 1 : 0 },
        },
        select: { id: true, inviteSentAt: true, inviteResentCount: true },
      });
      return { ...tokenData, updatedUser: u };
    });

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { companyName: true },
    });
    const companyName = tenant?.companyName || 'your organization';

    const { html, text } = renderInvitationEmail({
      setupUrl,
      expiresHours,
      name: user.name,
      companyName,
      email: user.email,
    });

    await sendMail({
      to: user.email,
      subject: `Welcome to ${companyName} - Set Your Password`,
      text,
      html,
      event: 'EMPLOYEE_INVITED',
    });

    return res.status(200).json({
      message: 'Welcome activation email sent successfully',
      inviteSentAt: updatedUser.inviteSentAt,
      inviteResentCount: updatedUser.inviteResentCount,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/send-welcome-emails
 * Sends or safely re-sends single-use time-limited activation links to selected employees.
 */
export async function sendWelcomeEmails(req, res, next) {
  try {
    const parsed = sendWelcomeEmailsSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues?.[0]?.message || 'Validation failed', details: parsed.error.issues });
    }

    const { employeeIds, allowResend } = parsed.data;
    const tenantId = req.tenantId;
    const uniqueIds = Array.from(new Set(employeeIds));

    const [tenant, users] = await Promise.all([
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { companyName: true } }),
      prisma.tenantUser.findMany({
        where: { id: { in: uniqueIds }, tenantId, isDeleted: false },
        select: {
          id: true,
          name: true,
          email: true,
          status: true,
          mustChangePassword: true,
          inviteSentAt: true,
          inviteResentCount: true,
        },
      }),
    ]);

    const companyName = tenant?.companyName || 'your organization';
    const userMap = new Map(users.map((u) => [u.id, u]));

    const sent = [];
    const skipped = [];
    const failed = [];
    const nowMs = Date.now();

    for (const id of uniqueIds) {
      const user = userMap.get(id);
      if (!user) {
        skipped.push({ id, reason: 'Employee not found in this organization' });
        continue;
      }
      if (user.status === 'EXITED') {
        skipped.push({ id: user.id, name: user.name, email: user.email, reason: 'Employee has exited' });
        continue;
      }
      if (user.status === 'ACTIVE' && !user.mustChangePassword) {
        skipped.push({ id: user.id, name: user.name, email: user.email, reason: 'Account already activated' });
        continue;
      }
      if (!allowResend && user.inviteSentAt) {
        skipped.push({ id: user.id, name: user.name, email: user.email, reason: 'Invitation already sent' });
        continue;
      }
      if (user.inviteSentAt && (nowMs - new Date(user.inviteSentAt).getTime()) < 30 * 1000) {
        skipped.push({ id: user.id, name: user.name, email: user.email, reason: 'Recently sent (wait 30s before resending)' });
        continue;
      }

      try {
        const { setupUrl, expiresHours, updated } = await prisma.$transaction(async (tx) => {
          const tokenData = await issueInvitePasswordToken(tx, user.id);
          const u = await tx.tenantUser.update({
            where: { id: user.id },
            data: {
              inviteSentAt: new Date(),
              inviteResentCount: { increment: user.inviteSentAt ? 1 : 0 },
            },
            select: { inviteSentAt: true, inviteResentCount: true },
          });
          return { ...tokenData, updated: u };
        });

        const { html, text } = renderInvitationEmail({
          setupUrl,
          expiresHours,
          name: user.name,
          companyName,
          email: user.email,
        });

        await sendMail({
          to: user.email,
          subject: `Welcome to ${companyName} - Set Your Password`,
          text,
          html,
          event: user.inviteSentAt ? 'EMPLOYEE_INVITE_RESENT' : 'EMPLOYEE_INVITED',
        });

        sent.push({
          id: user.id,
          name: user.name,
          email: user.email,
          inviteSentAt: updated.inviteSentAt,
          inviteResentCount: updated.inviteResentCount,
        });
      } catch (sendErr) {
        failed.push({
          id: user.id,
          name: user.name,
          email: user.email,
          error: sendErr.message || 'Email delivery failed',
        });
      }
    }

    return res.status(200).json({
      message: sent.length > 0
        ? `Sent welcome email to ${sent.length} employee(s).${skipped.length ? ` (${skipped.length} skipped)` : ''}`
        : 'No eligible unactivated employees selected for welcome email delivery.',
      sentCount: sent.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      sent,
      skipped,
      failed,
    });
  } catch (err) {
    next(err);
  }
}

export async function onboardEmployee(req, res, next) {
  try {
    const parsed = onboardEmployeeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      const issueMessages = parsed.error.issues.map((iss) => {
        const field = iss.path && iss.path.length > 0 ? iss.path.join('.') : 'field';
        return `${field}: ${iss.message}`;
      });
      return res.status(400).json({
        error: `Validation failed: ${issueMessages.join(', ')}`,
        details: parsed.error.issues,
      });
    }
    const {
      newPassword,
      phone,
      alternatePhone,
      pan,
      aadhaar,
      dob,
      joinDate,
      gender,
      maritalStatus,
      bloodGroup,
      nationality,
      personalEmail,
      emergencyContact,
      emergencyContactRelation,
      emergencyContactName,
      emergencyContactPhone,
      uan,
      esic,
      presentAddressLine1,
      presentAddressLine2,
      presentCity,
      presentState,
      presentPincode,
      permanentAddressLine1,
      permanentAddressLine2,
      permanentCity,
      permanentState,
      permanentPincode,
      sameAsPresentAddress,
      linkedinUrl,
      primarySkills,
      secondarySkills,
      profilePhoto,
      educationHistory,
      nominees,
      bankDetails,
      workHistory,
      docs,
    } = parsed.data;

    const userId = req.user.id;

    const user = await prisma.tenantUser.findUnique({
      where: { id: userId },
    });

    if (!user || user.isDeleted) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.status === 'EXITED') {
      return res.status(403).json({ error: 'Exited employees cannot modify onboarding profile' });
    }

    const callerRole = String(req.user.role || '').toUpperCase();
    const bodyKeys = Object.keys(req.body || {});
    const isPhotoOrPasswordOnly = bodyKeys.every((k) => ['profilePhoto', 'newPassword'].includes(k));
    if (
      (user.profileApproved || user.pageApprovals?.personal_info?.approved) &&
      callerRole !== 'SUPER_ADMIN' &&
      !isPhotoOrPasswordOnly
    ) {
      return res.status(403).json({
        error: `Profile has already been approved by HR (${user.profileApprovedByName || 'HR'}). No further changes are allowed.`,
        code: 'PROFILE_HR_LOCKED',
      });
    }

    // A first-time invited user must set a new secure password.
    // For already-active employees (e.g. uploaded via Excel or updating profile), new password is optional.
    const isFirstTimeSetup = user.status === 'INVITED' || user.mustChangePassword;
    if (isFirstTimeSetup && (!newPassword || !newPassword.trim())) {
      return res.status(400).json({ error: 'New password is required to complete onboarding' });
    }

    let newHash = undefined;
    if (newPassword && newPassword.trim()) {
      const pwCheck = validatePasswordStrength(newPassword.trim());
      if (!pwCheck.ok) {
        return res.status(400).json({ error: pwCheck.message });
      }
      newHash = await bcrypt.hash(newPassword.trim(), 10);
    }

    const updated = await prisma.$transaction(async (tx) => {
      // 1. Update user profile details
      const u = await tx.tenantUser.update({
        where: { id: userId },
        data: {
          passwordHash: newHash || undefined,
          phone: phone || undefined,
          alternatePhone: alternatePhone || undefined,
          pan: pan ? pan.toUpperCase() : undefined,
          aadhaar: aadhaar || undefined,
          dob: dob ? new Date(dob) : undefined,
          joinDate: user.joinDate ? undefined : (joinDate ? new Date(joinDate) : undefined),
          gender: gender || undefined,
          maritalStatus: maritalStatus || undefined,
          bloodGroup: bloodGroup || undefined,
          nationality: nationality || undefined,
          personalEmail: personalEmail || undefined,
          emergencyContact: emergencyContact || undefined,
          emergencyContactRelation: emergencyContactRelation || undefined,
          emergencyContactName: emergencyContactName || undefined,
          emergencyContactPhone: emergencyContactPhone || undefined,
          uan: uan || undefined,
          esic: esic || undefined,
          presentAddressLine1: presentAddressLine1 || undefined,
          presentAddressLine2: presentAddressLine2 || undefined,
          presentCity: presentCity || undefined,
          presentState: presentState || undefined,
          presentPincode: presentPincode || undefined,
          permanentAddressLine1: permanentAddressLine1 || undefined,
          permanentAddressLine2: permanentAddressLine2 || undefined,
          permanentCity: permanentCity || undefined,
          permanentState: permanentState || undefined,
          permanentPincode: permanentPincode || undefined,
          sameAsPresentAddress: typeof sameAsPresentAddress === 'boolean' ? sameAsPresentAddress : undefined,
          linkedinUrl: linkedinUrl || undefined,
          primarySkills: Array.isArray(primarySkills) ? primarySkills : undefined,
          secondarySkills: Array.isArray(secondarySkills) ? secondarySkills : undefined,
          profilePhoto: profilePhoto || undefined,
          profileSnaps: profilePhoto ? [profilePhoto] : undefined,
          docs: docs || undefined,
          status: 'ACTIVE',
          mustChangePassword: false,
        },
      });

      // 2. Upsert bank details if provided. Branch is optional on the forms but
      // a non-null column, so a first save without one stores '' instead of
      // failing the whole transaction.
      if (bankDetails) {
        await tx.bankDetails.upsert({
          where: { userId },
          update: {
            bankName: bankDetails.bankName,
            accountNumber: bankDetails.accountNumber,
            ifscCode: bankDetails.ifscCode,
            branchName: bankDetails.branchName ?? undefined,
          },
          create: {
            userId,
            bankName: bankDetails.bankName,
            accountNumber: bankDetails.accountNumber,
            ifscCode: bankDetails.ifscCode,
            branchName: bankDetails.branchName || '',
          },
        });
      }

      // 3. Create education history entries if provided
      if (educationHistory && Array.isArray(educationHistory) && educationHistory.length > 0) {
        await tx.employeeEducation.deleteMany({ where: { userId } });
        await Promise.all(
          educationHistory.map((edu) => {
            return tx.employeeEducation.create({
              data: {
                userId,
                qualification: edu.qualification,
                institutionName: edu.institutionName,
                // Non-null columns: blank optional fields are stored as ''.
                boardUniversity: edu.boardUniversity || '',
                passingYear: edu.passingYear || '',
                percentageCgpa: edu.percentageCgpa || null,
              },
            });
          })
        );
      }

      // 4. Create/append work history entries if provided
      // Compliance rule: Existing submitted work history cannot be changed or deleted; only new records can be added
      if (workHistory && Array.isArray(workHistory) && workHistory.length > 0) {
        const existingHistories = await tx.workHistory.findMany({ where: { userId } });

        for (const history of workHistory) {
          const start = new Date(history.startDate);
          const end = (history.isCurrent || !history.endDate) ? null : new Date(history.endDate);

          // Check if this experience record already exists on file
          const alreadyExists = existingHistories.some(
            (eh) => eh.companyName.toLowerCase().trim() === history.companyName.toLowerCase().trim() &&
                    new Date(eh.startDate).getTime() === start.getTime()
          );

          if (!alreadyExists) {
            await tx.workHistory.create({
              data: {
                userId,
                companyName: history.companyName.trim(),
                designation: history.designation.trim(),
                startDate: start,
                endDate: end,
                reasonForExit: history.reasonForExit ? history.reasonForExit.trim() : null,
                remarks: history.remarks ? history.remarks.trim() : null,
              },
            });
          }
        }
      }

      // 5. Create nominees if supplied during onboarding
      if (Array.isArray(nominees) && nominees.length > 0) {
        for (const nom of nominees) {
          if (!nom?.name || !nom?.relationship) continue;
          await tx.employeeNominee.create({
            data: {
              tenantId: user.tenantId,
              userId,
              name: String(nom.name).trim(),
              relationship: String(nom.relationship).trim(),
              dob: nom.dob ? new Date(nom.dob) : null,
              contactNumber: nom.contactNumber ? String(nom.contactNumber).trim() : null,
              address: nom.address ? String(nom.address).trim() : null,
            },
          });
        }
      }

      return u;
    });

    // Fetch full updated user with relations for socket payload
    const fullUser = await prisma.tenantUser.findUnique({
      where: { id: updated.id },
      include: { bankDetails: true, workHistory: true, educations: true },
    });

    // Emit live status update to all HR/admins in this tenant
    emitToTenant(user.tenantId, 'employee_status_updated', {
      id: fullUser.id,
      status: fullUser.status,
      phone: fullUser.phone,
      pan: fullUser.pan,
      aadhaar: fullUser.aadhaar,
      dob: fullUser.dob,
      joinDate: fullUser.joinDate,
      gender: fullUser.gender,
      docs: fullUser.docs,
      bankDetails: fullUser.bankDetails,
      workHistory: fullUser.workHistory,
      educations: fullUser.educations,
    });

    res.json({
      message: 'Onboarding completed successfully',
      user: {
        id: updated.id,
        email: updated.email,
        name: updated.name,
        status: updated.status,
        mustChangePassword: updated.mustChangePassword,
        phone: updated.phone,
        pan: updated.pan,
        aadhaar: updated.aadhaar,
        dob: updated.dob,
        gender: updated.gender,
        bloodGroup: updated.bloodGroup,
        personalEmail: updated.personalEmail,
        emergencyContact: updated.emergencyContact,
        uan: updated.uan,
        esic: updated.esic,
        presentAddressLine1: updated.presentAddressLine1,
        presentAddressLine2: updated.presentAddressLine2,
        presentCity: updated.presentCity,
        presentState: updated.presentState,
        presentPincode: updated.presentPincode,
        permanentAddressLine1: updated.permanentAddressLine1,
        permanentAddressLine2: updated.permanentAddressLine2,
        permanentCity: updated.permanentCity,
        permanentState: updated.permanentState,
        permanentPincode: updated.permanentPincode,
        sameAsPresentAddress: updated.sameAsPresentAddress,
        linkedinUrl: updated.linkedinUrl,
        primarySkills: updated.primarySkills,
        secondarySkills: updated.secondarySkills,
        profilePhoto: updated.profilePhoto,
        profileSnaps: updated.profileSnaps,
        bankDetails: fullUser.bankDetails,
        workHistory: fullUser.workHistory,
        educations: fullUser.educations,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function listEmployees(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsedQuery = listEmployeesQuerySchema.safeParse(req.query || {});
    if (!parsedQuery.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsedQuery.error.issues });
    }
    const {
      search,
      role,
      status,
      department,
      empType,
      verificationStatus,
      onboardingStatus,
      sortBy = 'createdAt',
      sortDir = 'desc',
      page,
      limit,
    } = parsedQuery.data;

    const where = { tenantId, isDeleted: false };

    if (onboardingStatus && onboardingStatus !== 'ALL') {
      where.onboardingStatus = onboardingStatus;
    } else if (!onboardingStatus) {
      // Newly created employees remain in Onboarding until completed and verified
      where.onboardingStatus = 'COMPLETED';
    }

    if (role) {
      where.role = role;
    }
    if (status) {
      where.status = status;
    }
    if (department) {
      where.department = { equals: department, mode: 'insensitive' };
    }
    if (empType) {
      where.empType = empType;
    }
    if (verificationStatus && verificationStatus !== 'ALL') {
      if (verificationStatus === 'PENDING_SETUP') {
        where.status = 'INVITED';
      } else if (verificationStatus === 'VERIFIED') {
        where.OR = [
          { isVerified: true },
          { verificationStatus: 'VERIFIED' },
          { status: 'ACTIVE' },
        ];
      } else {
        where.verificationStatus = verificationStatus;
      }
    }
    if (search) {
      const searchCond = [
        { name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { employeeId: { contains: search, mode: 'insensitive' } },
      ];
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: searchCond }];
        delete where.OR;
      } else {
        where.OR = searchCond;
      }
    }

    const isPrivileged = ['SUPER_ADMIN', 'ADMIN', 'HR'].includes(req.user.role);

    const select = isPrivileged
      ? PRIVILEGED_EMPLOYEE_SELECT
      : {
          id: true,
          employeeId: true,
          empType: true,
          email: true,
          name: true,
          role: true,
          status: true,
          department: true,
          designation: true,
          band: true,
          managerId: true,
          manager: {
            select: { id: true, name: true, email: true, employeeId: true, designation: true },
          },
          joinDate: true,
          createdAt: true,
          lastLoginAt: true,
          mustChangePassword: true,
          inviteSentAt: true,
          inviteResentCount: true,
          activatedAt: true,
          verificationStatus: true,
          isVerified: true,
        };

    const allowedSortFields = new Set(['name', 'employeeId', 'designation', 'department', 'joinDate', 'empType', 'status', 'createdAt']);
    const safeSortBy = allowedSortFields.has(sortBy) ? sortBy : 'createdAt';
    const safeSortDir = sortDir === 'asc' ? 'asc' : 'desc';

    const queryOpts = {
      where,
      orderBy: { [safeSortBy]: safeSortDir },
      select,
    };
    if (page && limit) {
      queryOpts.skip = (page - 1) * limit;
      queryOpts.take = limit;
    }

    const [items, total] = await Promise.all([
      prisma.tenantUser.findMany(queryOpts),
      prisma.tenantUser.count({ where }),
    ]);

    res.json({
      items: items.map(formatEmployeeResponse),
      total,
      page: page || 1,
      limit: limit || items.length,
    });
  } catch (err) {
    next(err);
  }
}

export async function exportEmployeesCsv(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { search, status, department } = req.query || {};
    const where = { tenantId, isDeleted: false };
    if (status && ['INVITED', 'ACTIVE', 'EXITED'].includes(status)) where.status = status;
    if (department) where.department = { equals: String(department), mode: 'insensitive' };
    if (search) {
      where.OR = [
        { name: { contains: String(search), mode: 'insensitive' } },
        { email: { contains: String(search), mode: 'insensitive' } },
        { employeeId: { contains: String(search), mode: 'insensitive' } },
      ];
    }

    const rows = await prisma.tenantUser.findMany({
      where,
      orderBy: { name: 'asc' },
      select: {
        employeeId: true,
        name: true,
        email: true,
        designation: true,
        department: true,
        empType: true,
        status: true,
        joinDate: true,
        phone: true,
        inviteSentAt: true,
        activatedAt: true,
        manager: { select: { name: true } },
      },
    });

    const escapeCsv = (val) => {
      const s = val == null ? '' : String(val);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const headers = ['Employee ID', 'Name', 'Email', 'Designation', 'Department', 'Reporting Manager', 'Joining Date', 'Employment Type', 'Status', 'Phone', 'Invite Sent At', 'Activated At'];
    const lines = [headers.join(',')];
    for (const r of rows) {
      lines.push([
        r.employeeId || '',
        r.name || '',
        r.email || '',
        r.designation || '',
        r.department || '',
        r.manager?.name || '',
        r.joinDate ? new Date(r.joinDate).toISOString().split('T')[0] : '',
        r.empType || '',
        r.status || '',
        r.phone || '',
        r.inviteSentAt ? new Date(r.inviteSentAt).toISOString() : '',
        r.activatedAt ? new Date(r.activatedAt).toISOString() : '',
      ].map(escapeCsv).join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="employees-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(lines.join('\r\n'));
  } catch (err) {
    next(err);
  }
}

export async function getEmployee(req, res, next) {
  try {
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const isPrivileged = ['SUPER_ADMIN', 'ADMIN', 'HR'].includes(req.user.role);

    const select = isPrivileged
      ? PRIVILEGED_EMPLOYEE_SELECT
      : {
          id: true,
          employeeId: true,
          empType: true,
          email: true,
          name: true,
          role: true,
          status: true,
          department: true,
          designation: true,
          band: true,
          managerId: true,
          joinDate: true,
          createdAt: true,
        };

    const employee = await prisma.tenantUser.findFirst({
      where: { id, tenantId: req.tenantId, isDeleted: false },
      select,
    });

    if (!employee) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    res.json({ employee: formatEmployeeResponse(employee) });
  } catch (err) {
    next(err);
  }
}

// ── License Statistics Endpoint ──────────────────────────────────────────────

/**
 * GET /api/employees/stats
 * Returns real-time license capacity and employee category counts for the
 * authenticated user's tenant. Used to drive the dashboard metric cards.
 */
export async function getEmployeeStats(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const stats = await getLicenseStats(tenantId);
    res.json(stats);
  } catch (err) {
    next(err);
  }
}

const REQUEST_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  designation: true,
};

async function generateLicenseRequestCode(tx, tenantId, now = new Date()) {
  const year = now.getFullYear();
  const prefix = `LR-${year}-`;
  const existing = await tx.licenseRequest.findMany({
    where: { tenantId, requestCode: { startsWith: prefix } },
    select: { requestCode: true },
  });
  const maxSeq = existing.reduce((max, row) => {
    const n = parseInt(String(row.requestCode || '').slice(prefix.length), 10);
    return Number.isFinite(n) && n > max ? n : max;
  }, 0);
  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
}

function appendTimeline(prev, entry) {
  const base = Array.isArray(prev) ? prev : [];
  return [...base, entry];
}

/**
 * GET /api/employees/license-requests
 * Returns all license requests (pending and past) for the tenant along with license capacity stats.
 */
export async function listLicenseRequests(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const [requests, stats, term] = await Promise.all([
      prisma.licenseRequest.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        include: {
          requestedBy: { select: REQUEST_USER_SELECT },
          approvedBy: { select: REQUEST_USER_SELECT },
          returnedBy: { select: REQUEST_USER_SELECT },
          rejectedBy: { select: REQUEST_USER_SELECT },
          paidBy: { select: REQUEST_USER_SELECT },
        },
      }),
      getLicenseStats(tenantId),
      getLicenseTerm(tenantId),
    ]);

    const now = new Date();
    const curYear = now.getFullYear();
    const curMonth = now.getMonth();
    const isThisMonth = (d) => {
      if (!d) return false;
      const dt = new Date(d);
      return dt.getFullYear() === curYear && dt.getMonth() === curMonth;
    };

    const enriched = requests.map((r, idx) => {
      const yr = new Date(r.createdAt).getFullYear();
      const requestCode = r.requestCode || `LR-${yr}-${String(requests.length - idx).padStart(3, '0')}`;
      return {
        ...r,
        requestCode,
        unitPrice: Number(r.unitPrice || 0),
        taxRate: Number(r.taxRate || 0),
        taxAmount: Number(r.taxAmount || 0),
        totalAmount: Number(r.totalAmount || 0),
        walletApplied: Number(r.walletApplied || 0),
      };
    });

    const pendingList = enriched.filter((r) => r.status === 'PENDING_FINANCE_APPROVAL');
    const approvedThisMonthCount = enriched.filter(
      (r) => (r.approvedAt && isThisMonth(r.approvedAt)) || (r.status === 'APPROVED' && isThisMonth(r.updatedAt))
    ).length;
    const paidThisMonth = enriched.filter((r) => r.status === 'PAID' && isThisMonth(r.paidAt || r.updatedAt));
    const paidThisMonthAmount = round2(
      paidThisMonth.reduce((acc, r) => acc + Math.max(0, Number(r.totalAmount || 0) - Number(r.walletApplied || 0)), 0)
    );
    const pendingApprovalAmount = round2(
      pendingList.reduce((acc, r) => {
        const gross = Number(r.totalAmount || 0);
        const estWallet = r.useWalletCredit ? Math.min(Number(stats.creditBalance || 0), gross) : 0;
        return acc + Math.max(0, gross - estWallet);
      }, 0)
    );

    res.json({
      requests: enriched,
      summary: {
        pendingApprovalCount: pendingList.length,
        pendingApprovalAmount,
        approvedThisMonthCount,
        paidThisMonthCount: paidThisMonth.length,
        paidThisMonthAmount,
        walletBalance: Number(stats.creditBalance || 0),
      },
      licenseStats: stats,
      subscriptionTerm: {
        startsAt: term.startsAt,
        endsAt: term.endsAt,
        paidEndsAt: term.paidEndsAt,
        paidDurationMonths: term.paidDurationMonths,
        freeDurationMonths: term.freeDurationMonths,
        totalDurationMonths: term.totalDurationMonths,
        remainingMonths: term.remainingMonths,
        remainingTotalMonths: term.remainingTotalMonths,
        remainingDays: term.remainingDays,
        annualUnitPrice: term.annualUnitPrice,
        dailyUnitRate: term.dailyUnitRate,
        gstRate: term.gstRate,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/request-license
 * Allows HR to submit a license purchase request to Finance with backend-authoritative daily pro-rata breakdown.
 * Does NOT deduct wallet balance upon request submission — wallet deduction occurs only during payment.
 */
export async function requestTenantLicenses(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const seats = parseInt(req.body.seats, 10);
    const reason = String(req.body.reason || 'HR employee capacity expansion').trim();
    const applyGst = req.body.applyGst !== false && req.body.applyGst !== 'false';
    const useWalletCredit = req.body.useWalletCredit !== false && req.body.useWalletCredit !== 'false';

    if (!seats || isNaN(seats) || seats < 1 || seats > 10000) {
      return res.status(400).json({ error: 'Please specify a valid number of license seats (1–10,000).' });
    }

    const now = new Date();
    const [term, tenantRow] = await Promise.all([
      getLicenseTerm(tenantId, { now }),
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { creditBalance: true } }),
    ]);

    if (term.subscription?.endsAt && new Date(term.subscription.endsAt) <= now) {
      return res.status(400).json({ error: 'Current subscription has expired. Please renew the subscription before requesting additional licenses.' });
    }

    const pricing = calculateDailyProRataLicensePrice({
      annualUnitPrice: term.annualUnitPrice,
      remainingDays: term.remainingDays,
      seats,
      taxRate: applyGst ? term.gstRate : 0,
    });

    const expiryLabel = term.endsAt ? new Date(term.endsAt).toISOString().split('T')[0] : 'Term End';
    const availableWallet = Number(tenantRow?.creditBalance || 0);
    const estimatedWalletDeduction = useWalletCredit ? round2(Math.min(availableWallet, pricing.totalAmount)) : 0;
    const estimatedNetPayable = round2(Math.max(0, pricing.totalAmount - estimatedWalletDeduction));

    const licenseReq = await prisma.$transaction(async (tx) => {
      const requestCode = await generateLicenseRequestCode(tx, tenantId, now);
      return tx.licenseRequest.create({
        data: {
          tenantId,
          requestCode,
          requestedById: req.user.id,
          seats,
          unitPrice: pricing.proRataUnitPrice,
          taxRate: pricing.taxRate,
          taxAmount: pricing.taxAmount,
          totalAmount: pricing.totalAmount,
          applyGst,
          useWalletCredit,
          walletApplied: 0,
          currency: 'INR',
          reason,
          status: 'PENDING_FINANCE_APPROVAL',
          timeline: [
            {
              action: 'REQUESTED',
              actorId: req.user.id,
              actorName: req.user.name,
              actorRole: req.user.role,
              note: reason,
              seats,
              timestamp: now.toISOString(),
            },
          ],
        },
        include: {
          requestedBy: { select: REQUEST_USER_SELECT },
        },
      });
    });

    // Notify Finance & CEO about the pending license request
    await notifyLicensingActivity({
      tenantId,
      actor: req.user,
      action: 'REQUESTED',
      seats,
      totalAmount: estimatedNetPayable,
      reason,
      requestId: licenseReq.id,
    });

    emitToTenant(tenantId, 'LICENSE_REQUEST_CREATED', {
      request: licenseReq,
      message: `HR submitted ${licenseReq.requestCode} for ${seats} additional licenses (₹${estimatedNetPayable.toLocaleString('en-IN')}).`,
    });

    res.json({
      message: `License request ${licenseReq.requestCode} for ${seats} seat(s) submitted to Finance successfully.`,
      request: {
        ...licenseReq,
        unitPrice: Number(licenseReq.unitPrice),
        taxRate: Number(licenseReq.taxRate),
        taxAmount: Number(licenseReq.taxAmount),
        totalAmount: Number(licenseReq.totalAmount),
        walletApplied: 0,
      },
      pricing: {
        ...pricing,
        estimatedWalletDeduction,
        estimatedNetPayable,
        availableWallet,
      },
      subscriptionTerm: {
        startsAt: term.startsAt,
        endsAt: term.endsAt,
        freeDurationMonths: term.freeDurationMonths,
        remainingDays: term.remainingDays,
        remainingMonths: term.remainingMonths,
        remainingTotalMonths: term.remainingTotalMonths,
        annualUnitPrice: term.annualUnitPrice,
        dailyUnitRate: term.dailyUnitRate,
        gstRate: term.gstRate,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/license-order
 * Creates an authoritative Razorpay order for tenant license purchase (request or direct),
 * strictly computed from backend daily pro-rata rules.
 */
export async function createTenantLicenseOrder(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { requestId, seats: rawSeats, useWalletCredit = false, applyGst = true } = req.body || {};
    const now = new Date();
    const [term, policy, tenantRow] = await Promise.all([
      getLicenseTerm(tenantId, { now }),
      getTenantReleasePolicy(tenantId),
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { creditBalance: true } }),
    ]);

    if (term.subscription?.endsAt && new Date(term.subscription.endsAt) <= now) {
      return res.status(400).json({ error: 'Current subscription has expired. Please renew before adding additional licenses.' });
    }

    let seats = 0;
    let reqApplyGst = applyGst;
    let reqUseWallet = useWalletCredit;

    if (requestId) {
      const targetRequest = await prisma.licenseRequest.findUnique({
        where: { id: requestId },
      });
      if (!targetRequest || targetRequest.tenantId !== tenantId) {
        return res.status(404).json({ error: 'License request not found.' });
      }
      if (targetRequest.status === 'PAID') {
        return res.status(409).json({ error: 'This license request has already been paid.' });
      }
      if (['REJECTED', 'CANCELLED', 'RETURNED'].includes(targetRequest.status)) {
        return res.status(400).json({ error: `Cannot process payment for a ${targetRequest.status.toLowerCase()} license request.` });
      }
      seats = targetRequest.seats;
      if (req.body.applyGst === undefined) reqApplyGst = targetRequest.applyGst;
      if (req.body.useWalletCredit === undefined) reqUseWallet = targetRequest.useWalletCredit;
    } else {
      seats = parseInt(rawSeats, 10);
      if (!seats || isNaN(seats) || seats < 1 || seats > 10000) {
        return res.status(400).json({ error: 'Please specify a valid seat count (1–10,000).' });
      }
    }

    // Backend-authoritative calculation (never trust frontend amounts)
    const effectiveApplyGst = reqApplyGst !== false && reqApplyGst !== 'false';
    const pricing = calculateDailyProRataLicensePrice({
      annualUnitPrice: term.annualUnitPrice,
      remainingDays: term.remainingDays,
      seats,
      taxRate: effectiveApplyGst ? term.gstRate : 0,
    });
    const totalAmount = pricing.totalAmount;

    const availableCredit = Number(tenantRow?.creditBalance || 0);
    const creditToRedeem = (reqUseWallet && policy.allowWalletRenewalRedemption)
      ? round2(Math.min(availableCredit, totalAmount))
      : 0;
    const netPayable = round2(totalAmount - creditToRedeem);

    if (netPayable <= 0) {
      return res.json({
        onlinePaymentAvailable: false,
        fullyCoveredByWallet: true,
        totalAmount,
        creditToRedeem,
        netPayable: 0,
        availableCredit,
        pricing,
      });
    }

    if (!onlinePaymentConfigured()) {
      return res.json({
        onlinePaymentAvailable: false,
        totalAmount,
        creditToRedeem,
        netPayable,
        availableCredit,
        pricing,
      });
    }

    const rzp = getRazorpayClient();
    const amountPaise = Math.max(100, Math.round(netPayable * 100));
    const order = await rzp.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: `lic_${tenantId.slice(-8)}_${Date.now()}`,
      notes: {
        type: 'TENANT_LICENSE_PURCHASE',
        tenantId,
        userId: req.user.id,
        requestId: requestId || '',
        seats: String(seats),
        creditToRedeem: String(creditToRedeem),
        applyGst: String(effectiveApplyGst),
      },
    });

    return res.json({
      onlinePaymentAvailable: true,
      mode: env.razorpayKeyId.startsWith('rzp_test_') ? 'test' : 'live',
      keyId: env.razorpayKeyId,
      orderId: order.id,
      amountPaise: order.amount,
      currency: order.currency,
      totalAmount,
      creditToRedeem,
      netPayable,
      availableCredit,
      pricing,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/pay-license
 */
export async function payAndAddLicenses(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const {
      requestId,
      paymentMethod = 'UPI',
      paymentRef,
      notes,
      useWalletCredit = false,
      applyGst = true,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body || {};

    // Verify Razorpay signature before touching database if Razorpay fields are present
    const hasRazorpayProof = Boolean(razorpay_order_id || razorpay_payment_id || razorpay_signature);
    let verifiedOrder = null;
    if (hasRazorpayProof) {
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ error: 'Incomplete Razorpay payment verification payload.' });
      }
      if (!onlinePaymentConfigured()) {
        return res.status(503).json({ error: 'Razorpay is not configured on this server.' });
      }
      const expectedSig = crypto
        .createHmac('sha256', env.razorpayKeySecret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');
      if (expectedSig !== razorpay_signature) {
        return res.status(400).json({ error: 'Invalid payment signature. License allocation aborted.' });
      }
      const rzp = getRazorpayClient();
      const order = await rzp.orders.fetch(razorpay_order_id);
      if (!order || order.notes?.tenantId !== tenantId) {
        return res.status(403).json({ error: 'Payment order does not belong to this organization.' });
      }
      if (order.status !== 'paid' && Number(order.amount_paid || 0) < Number(order.amount || 0)) {
        const paymentObj = await rzp.payments.fetch(razorpay_payment_id);
        if (!paymentObj || paymentObj.order_id !== razorpay_order_id || !['captured', 'authorized'].includes(paymentObj.status)) {
          return res.status(400).json({ error: 'Payment has not completed capture in Razorpay.' });
        }
      }
      verifiedOrder = order;
    }

    const effectiveRef = (razorpay_payment_id || paymentRef || '').trim() || `TXN-${Date.now().toString(36).toUpperCase()}`;

    // Idempotency guard: prevent duplicate license grants for the same payment reference
    if (razorpay_payment_id || paymentRef) {
      const existingPaid = await prisma.licenseRequest.findFirst({
        where: { tenantId, status: 'PAID', paymentRef: effectiveRef },
      });
      if (existingPaid) {
        const stats = await getLicenseStats(tenantId);
        return res.json({
          alreadyProcessed: true,
          message: `Payment reference ${effectiveRef} was already processed.`,
          newCapacity: stats.totalCapacity,
          addedSeats: existingPaid.seats,
          licenseStats: stats,
          paymentRef: effectiveRef,
          totalPaid: Number(existingPaid.totalAmount),
        });
      }
    }

    const now = new Date();
    const txOutcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT "id" FROM "tenants" WHERE "id" = $1 FOR UPDATE', tenantId);
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          companyName: true,
          licenseLimit: true,
          creditBalance: true,
          planEndsAt: true,
          createdAt: true,
          city: true,
          bdmName: true,
          gstAddress: true,
          registration: { select: { gstin: true, gstAddress: true } },
          subscriptions: {
            where: { state: 'ACTIVE' },
            orderBy: { startsAt: 'desc' },
            take: 1,
          },
        },
      });

      if (!tenant) {
        throw Object.assign(new Error('Tenant not found.'), { statusCode: 404 });
      }

      const term = await getLicenseTerm(tenantId, { client: tx, now });
      if (term.subscription?.endsAt && new Date(term.subscription.endsAt) <= now) {
        throw Object.assign(new Error('Current subscription has expired. Please renew the subscription before purchasing additional seats.'), { statusCode: 400 });
      }
      const effectiveEndsAt = term.endsAt;
      const { remainingDays, remainingMonths, annualUnitPrice, gstRate, freeDurationMonths } = term;

      let additionalSeats = 0;
      let targetRequest = null;

      if (requestId) {
        targetRequest = await tx.licenseRequest.findUnique({
          where: { id: requestId },
        });
        if (!targetRequest || targetRequest.tenantId !== tenantId) {
          throw Object.assign(new Error('License request not found.'), { statusCode: 404 });
        }
        if (targetRequest.status === 'PAID') {
          throw Object.assign(new Error('This license request has already been paid and processed.'), { statusCode: 409 });
        }
        if (['REJECTED', 'CANCELLED', 'RETURNED'].includes(targetRequest.status)) {
          throw Object.assign(new Error(`Cannot process payment for a ${targetRequest.status.toLowerCase()} license request.`), { statusCode: 400 });
        }

        additionalSeats = targetRequest.seats;
      } else {
        const seats = parseInt(req.body.seats || req.body.additionalSeats, 10);
        if (!seats || isNaN(seats) || seats < 1 || seats > 10000) {
          throw Object.assign(new Error('Please specify a valid number of license seats (1–10,000).'), { statusCode: 400 });
        }
        additionalSeats = seats;
      }

      // Source of truth: authoritative backend daily pro-rata calculation
      const reqDefaultGst = targetRequest ? targetRequest.applyGst : true;
      const effectiveApplyGst = verifiedOrder?.notes?.applyGst !== undefined
        ? verifiedOrder.notes.applyGst !== 'false'
        : (req.body.applyGst !== undefined ? (applyGst !== false && applyGst !== 'false') : reqDefaultGst);
      const pricing = calculateDailyProRataLicensePrice({
        annualUnitPrice,
        remainingDays,
        seats: additionalSeats,
        taxRate: effectiveApplyGst ? gstRate : 0,
      });
      const expiryIso = effectiveEndsAt ? new Date(effectiveEndsAt).toISOString().split('T')[0] : 'Term End';
      const promoNote = freeDurationMonths > 0 ? `, incl. +${freeDurationMonths} promo mo` : '';
      const proRataNote = ` [Pro-rata: ${remainingDays} days until ${expiryIso}${promoNote} @ ₹${pricing.dailyUnitRate.toFixed(2)}/day]`;

      const policy = await getTenantReleasePolicy(tenantId, { client: tx });
      const subtotal = pricing.subtotal;
      const gst = pricing.taxAmount;
      const grossTotal = pricing.totalAmount;
      const effectiveUseWallet = req.body.useWalletCredit !== undefined ? Boolean(useWalletCredit) : Boolean(targetRequest?.useWalletCredit);
      const availableCredit = Number(tenant.creditBalance || 0);
      const creditToRedeem = (effectiveUseWallet && policy.allowWalletRenewalRedemption)
        ? round2(Math.min(availableCredit, grossTotal))
        : 0;
      const netPayable = round2(grossTotal - creditToRedeem);
      const newCreditBalance = round2(availableCredit - creditToRedeem);

      if (verifiedOrder && netPayable > 0 && Number(verifiedOrder.amount || 0) < Math.round(netPayable * 100) - 100) {
        throw Object.assign(new Error('Paid Razorpay order amount does not match net payable amount.'), { statusCode: 400 });
      }

      if (requestId) {
        targetRequest = await tx.licenseRequest.update({
          where: { id: requestId },
          data: {
            unitPrice: pricing.proRataUnitPrice,
            taxRate: pricing.taxRate,
            taxAmount: pricing.taxAmount,
            totalAmount: pricing.totalAmount,
            applyGst: effectiveApplyGst,
            useWalletCredit: Boolean(creditToRedeem > 0),
            walletApplied: creditToRedeem,
            status: 'PAID',
            approvedById: targetRequest.approvedById || req.user.id,
            approvedAt: targetRequest.approvedAt || now,
            paidById: req.user.id,
            paidAt: now,
            paymentMethod: hasRazorpayProof ? 'ONLINE' : (paymentMethod || 'ONLINE'),
            paymentRef: effectiveRef,
            timeline: appendTimeline(targetRequest.timeline, {
              action: 'PAID',
              actorId: req.user.id,
              actorName: req.user.name,
              actorRole: req.user.role,
              paymentMethod: hasRazorpayProof ? 'ONLINE' : (paymentMethod || 'ONLINE'),
              paymentRef: effectiveRef,
              walletApplied: creditToRedeem,
              totalPaid: netPayable,
              timestamp: now.toISOString(),
            }),
          },
        });
      } else {
        const requestCode = await generateLicenseRequestCode(tx, tenantId, now);
        targetRequest = await tx.licenseRequest.create({
          data: {
            tenantId,
            requestCode,
            requestedById: req.user.id,
            approvedById: req.user.id,
            approvedAt: now,
            paidById: req.user.id,
            paidAt: now,
            seats: additionalSeats,
            unitPrice: pricing.proRataUnitPrice,
            taxRate: pricing.taxRate,
            taxAmount: pricing.taxAmount,
            totalAmount: pricing.totalAmount,
            applyGst: effectiveApplyGst,
            useWalletCredit: Boolean(creditToRedeem > 0),
            walletApplied: creditToRedeem,
            currency: 'INR',
            reason: `${req.body.reason || 'Direct license purchase'}${proRataNote}`,
            status: 'PAID',
            paymentMethod: hasRazorpayProof ? 'ONLINE' : (paymentMethod || 'ONLINE'),
            paymentRef: effectiveRef,
            timeline: [
              {
                action: 'PAID',
                actorId: req.user.id,
                actorName: req.user.name,
                actorRole: req.user.role,
                paymentMethod: hasRazorpayProof ? 'ONLINE' : (paymentMethod || 'ONLINE'),
                paymentRef: effectiveRef,
                walletApplied: creditToRedeem,
                totalPaid: netPayable,
                timestamp: now.toISOString(),
              },
            ],
          },
        });
      }

      const newLimit = (tenant.licenseLimit || 0) + additionalSeats;

      await tx.tenant.update({
        where: { id: tenantId },
        data: {
          licenseLimit: newLimit,
          // Preserve existing subscription expiry (never reset to a fresh annual cycle)
          planEndsAt: tenant.planEndsAt || effectiveEndsAt,
          creditBalance: newCreditBalance,
        },
      });

      const activeSub = tenant.subscriptions?.[0];
      let subId = activeSub?.id || null;
      if (activeSub) {
        // Inherit existing start/end dates & promo terms cleanly — only update total seatCount
        await tx.subscription.update({
          where: { id: activeSub.id },
          data: {
            seatCount: newLimit,
          },
        });
      } else {
        const createdSub = await tx.subscription.create({
          data: {
            tenantId,
            packageName: `${newLimit} Licenses (Subscription Term)`,
            seatCount: newLimit,
            state: 'ACTIVE',
            startsAt: term.startsAt,
            endsAt: effectiveEndsAt,
            paidEndsAt: term.paidEndsAt,
            paidDurationMonths: term.paidDurationMonths,
            freeDurationMonths: term.freeDurationMonths,
            totalDurationMonths: term.totalDurationMonths,
          },
        });
        subId = createdSub.id;
      }

      const validMethod = ['UPI', 'CHEQUE', 'BANK_TRANSFER'].includes(paymentMethod)
        ? paymentMethod
        : 'ONLINE';

      const activeTpl = await defaultTemplateVersion(tx);
      const inv = await withInvoiceNumber(
        (invoiceNumber) => tx.invoice.create({
          data: {
            invoiceNumber,
            tenantId,
            subscriptionId: subId,
            templateVersionId: activeTpl?.id || null,
            state: 'PAID',
            billToName: tenant.companyName || 'Corporate Client',
            billToGstin: tenant.registration?.gstin || null,
            billToAddress: tenant.gstAddress || tenant.registration?.gstAddress || null,
            billToEmail: req.user.email,
            city: tenant.city || null,
            bdmName: tenant.bdmName || null,
            issuedAt: now,
            dueAt: now,
            paymentDate: now,
            currency: 'INR',
            quantity: additionalSeats,
            unitPrice: pricing.proRataUnitPrice,
            subtotalAmount: subtotal,
            creditRedeemed: creditToRedeem,
            gstRate: pricing.taxRate,
            gstAmount: gst,
            totalAmount: netPayable,
            amountPaid: netPayable,
            notes: `Employee license expansion (+${additionalSeats} seats, ${remainingDays} remaining days until ${expiryIso}${promoNote}). ${creditToRedeem > 0 ? `Wallet credit redeemed: ₹${creditToRedeem.toFixed(2)}. ` : ''}Payment Ref: ${effectiveRef}`,
            ...(netPayable > 0
              ? {
                  payments: {
                    create: {
                      amount: netPayable,
                      method: validMethod,
                      reference: effectiveRef,
                      recordedById: req.user.id,
                      receivedAt: now,
                      tenantId,
                    },
                  },
                }
              : {}),
          },
        }),
        { client: tx, at: now }
      );

      if (creditToRedeem > 0) {
        await tx.walletTransaction.create({
          data: {
            tenantId,
            type: 'LICENSE_PURCHASE_REDEMPTION',
            amount: -creditToRedeem,
            balanceAfter: newCreditBalance,
            description: `Wallet credit redeemed against Add-on License Invoice ${inv.invoiceNumber}`,
            referenceId: inv.id,
            createdById: req.user.id,
          },
        });
      }

      await tx.platformAuditLog.create({
        data: {
          actorId: req.user.id,
          action: 'LICENSE_PURCHASED',
          targetType: 'Tenant',
          targetId: tenantId,
          tenantId,
          beforeValue: { licenseLimit: tenant.licenseLimit, creditBalance: availableCredit },
          afterValue: { licenseLimit: newLimit, addedSeats: additionalSeats, invoiceNumber: inv.invoiceNumber, creditRedeemed: creditToRedeem, netPayable, creditBalance: newCreditBalance, paymentRef: effectiveRef },
          reason: notes || targetRequest?.reason || 'License purchase',
        },
      });

      return {
        additionalSeats,
        grossTotal,
        creditRedeemed: creditToRedeem,
        totalPaid: netPayable,
        newWalletBalance: newCreditBalance,
        newLimit,
        targetRequest,
        generatedInvoiceNumber: inv.invoiceNumber,
      };
    });

    const stats = await getLicenseStats(tenantId);

    await notifyLicensingActivity({
      tenantId,
      actor: req.user,
      action: 'PURCHASED',
      seats: txOutcome.additionalSeats,
      totalAmount: txOutcome.totalPaid,
      paymentMethod: hasRazorpayProof ? 'ONLINE' : paymentMethod,
      paymentRef: effectiveRef,
      reason: notes || txOutcome.targetRequest?.reason,
      requestId: txOutcome.targetRequest?.id,
      newCapacity: txOutcome.newLimit,
    });

    emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
      licenseStats: stats,
      message: `Tenant license capacity increased by ${txOutcome.additionalSeats} seat(s).`,
    });

    if (txOutcome.creditRedeemed > 0) {
      emitToTenant(tenantId, 'WALLET_BALANCE_UPDATED', {
        creditBalance: txOutcome.newWalletBalance,
      });
    }

    res.json({
      message: `Payment confirmed! Successfully added ${txOutcome.additionalSeats} employee license seat(s).${txOutcome.creditRedeemed > 0 ? ` ₹${txOutcome.creditRedeemed.toLocaleString('en-IN')} wallet credit applied.` : ''} New capacity is ${txOutcome.newLimit}.`,
      newCapacity: txOutcome.newLimit,
      addedSeats: txOutcome.additionalSeats,
      licenseStats: stats,
      paymentRef: effectiveRef,
      invoiceNumber: txOutcome.generatedInvoiceNumber,
      grossTotal: txOutcome.grossTotal,
      creditRedeemed: txOutcome.creditRedeemed,
      netPayable: txOutcome.totalPaid,
      totalPaid: txOutcome.totalPaid,
      newWalletBalance: txOutcome.newWalletBalance,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    next(err);
  }
}

/**
 * POST /api/employees/approve-license-request
 * Allows Finance / Leadership to formally approve an HR license request prior to payment settlement.
 * Does NOT allocate seats yet — seat activation happens only once payment is verified.
 */
export async function approveLicenseRequest(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { requestId, approvalNote } = req.body || {};

    if (!requestId) {
      return res.status(400).json({ error: 'requestId is required.' });
    }

    const targetRequest = await prisma.licenseRequest.findUnique({
      where: { id: requestId },
      include: { requestedBy: { select: { id: true, name: true, email: true, role: true } } },
    });

    if (!targetRequest || targetRequest.tenantId !== tenantId) {
      return res.status(404).json({ error: 'License request not found.' });
    }
    if (targetRequest.status === 'PAID') {
      return res.status(409).json({ error: 'This license request has already been paid and activated.' });
    }
    if (['REJECTED', 'CANCELLED', 'RETURNED'].includes(targetRequest.status)) {
      return res.status(400).json({ error: `Cannot approve a ${targetRequest.status.toLowerCase()} request.` });
    }

    const now = new Date();
    const term = await getLicenseTerm(tenantId, { now });
    const pricing = calculateDailyProRataLicensePrice({
      annualUnitPrice: term.annualUnitPrice,
      remainingDays: term.remainingDays,
      seats: targetRequest.seats,
      taxRate: targetRequest.applyGst ? term.gstRate : 0,
    });

    const updated = await prisma.$transaction(async (tx) => {
      const reqRow = await tx.licenseRequest.update({
        where: { id: requestId },
        data: {
          status: 'APPROVED',
          approvedById: req.user.id,
          approvedAt: now,
          approvalNote: approvalNote || null,
          unitPrice: pricing.proRataUnitPrice,
          taxRate: pricing.taxRate,
          taxAmount: pricing.taxAmount,
          totalAmount: pricing.totalAmount,
          timeline: appendTimeline(targetRequest.timeline, {
            action: 'APPROVED',
            actorId: req.user.id,
            actorName: req.user.name,
            actorRole: req.user.role,
            note: approvalNote || 'Approved by Finance',
            timestamp: now.toISOString(),
          }),
        },
        include: {
          requestedBy: { select: REQUEST_USER_SELECT },
          approvedBy: { select: REQUEST_USER_SELECT },
        },
      });

      await tx.platformAuditLog.create({
        data: {
          actorId: req.user.id,
          action: 'LICENSE_REQUEST_APPROVED',
          targetType: 'LicenseRequest',
          targetId: requestId,
          tenantId,
          beforeValue: { status: targetRequest.status, totalAmount: Number(targetRequest.totalAmount) },
          afterValue: { status: 'APPROVED', seats: targetRequest.seats, remainingDays: term.remainingDays, totalAmount: pricing.totalAmount },
          reason: approvalNote || 'Approved by Finance (awaiting payment)',
        },
      });

      return reqRow;
    });

    await notifyLicensingActivity({
      tenantId,
      actor: req.user,
      action: 'APPROVED',
      seats: targetRequest.seats,
      totalAmount: pricing.totalAmount,
      reason: approvalNote || targetRequest.reason,
      requestId: targetRequest.id,
    });

    emitToTenant(tenantId, 'LICENSE_REQUEST_UPDATED', {
      request: updated,
      message: `License request for ${targetRequest.seats} seats approved by Finance. Awaiting payment verification to activate.`,
    });

    res.json({
      message: `Approved license request for ${targetRequest.seats} seat(s). Proceed to payment to activate seats.`,
      request: updated,
      pricing,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/reject-license-request
 * Allows Finance / Leadership to decline an HR license request.
 */
export async function rejectLicenseRequest(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { requestId, rejectionReason } = req.body || {};
    const cleanReason = String(rejectionReason || '').trim();

    if (!requestId) {
      return res.status(400).json({ error: 'requestId is required.' });
    }
    if (!cleanReason || cleanReason.length < 3) {
      return res.status(400).json({ error: 'A rejection reason (minimum 3 characters) is required.' });
    }

    const targetRequest = await prisma.licenseRequest.findUnique({
      where: { id: requestId },
      include: { requestedBy: true },
    });

    if (!targetRequest || targetRequest.tenantId !== tenantId) {
      return res.status(404).json({ error: 'License request not found.' });
    }

    if (targetRequest.status === 'PAID') {
      return res.status(400).json({ error: 'Cannot reject an already paid license request.' });
    }
    if (targetRequest.status === 'REJECTED') {
      return res.status(409).json({ error: 'This license request has already been declined.' });
    }

    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      const reqRow = await tx.licenseRequest.update({
        where: { id: requestId },
        data: {
          status: 'REJECTED',
          rejectedById: req.user.id,
          rejectedAt: now,
          rejectionReason: cleanReason,
          timeline: appendTimeline(targetRequest.timeline, {
            action: 'REJECTED',
            actorId: req.user.id,
            actorName: req.user.name,
            actorRole: req.user.role,
            note: cleanReason,
            timestamp: now.toISOString(),
          }),
        },
        include: {
          requestedBy: { select: REQUEST_USER_SELECT },
          rejectedBy: { select: REQUEST_USER_SELECT },
        },
      });

      await tx.platformAuditLog.create({
        data: {
          actorId: req.user.id,
          action: 'LICENSE_REQUEST_REJECTED',
          targetType: 'LicenseRequest',
          targetId: requestId,
          tenantId,
          beforeValue: { status: targetRequest.status },
          afterValue: { status: 'REJECTED', seats: targetRequest.seats },
          reason: cleanReason,
        },
      });

      return reqRow;
    });

    await notifyLicensingActivity({
      tenantId,
      actor: req.user,
      action: 'REJECTED',
      seats: targetRequest.seats,
      reason: cleanReason,
      requestId: targetRequest.id,
    });

    emitToTenant(tenantId, 'LICENSE_REQUEST_UPDATED', {
      request: updated,
      message: `License request ${updated.requestCode || requestId} was declined.`,
    });

    res.json({
      message: 'License request declined.',
      request: updated,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/return-license-request
 * Allows Finance / Leadership to return an HR license request to HR for revision/correction.
 */
export async function returnLicenseRequest(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { requestId, returnReason } = req.body || {};
    const cleanReason = String(returnReason || '').trim();

    if (!requestId) {
      return res.status(400).json({ error: 'requestId is required.' });
    }
    if (!cleanReason || cleanReason.length < 3) {
      return res.status(400).json({ error: 'A return reason / correction note (minimum 3 characters) is required.' });
    }

    const targetRequest = await prisma.licenseRequest.findUnique({
      where: { id: requestId },
      include: { requestedBy: { select: REQUEST_USER_SELECT } },
    });

    if (!targetRequest || targetRequest.tenantId !== tenantId) {
      return res.status(404).json({ error: 'License request not found.' });
    }
    if (['PAID', 'REJECTED', 'CANCELLED'].includes(targetRequest.status)) {
      return res.status(400).json({ error: `Cannot return a ${targetRequest.status.toLowerCase()} license request.` });
    }

    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      const reqRow = await tx.licenseRequest.update({
        where: { id: requestId },
        data: {
          status: 'RETURNED',
          returnedById: req.user.id,
          returnedAt: now,
          returnReason: cleanReason,
          timeline: appendTimeline(targetRequest.timeline, {
            action: 'RETURNED',
            actorId: req.user.id,
            actorName: req.user.name,
            actorRole: req.user.role,
            note: cleanReason,
            timestamp: now.toISOString(),
          }),
        },
        include: {
          requestedBy: { select: REQUEST_USER_SELECT },
          returnedBy: { select: REQUEST_USER_SELECT },
        },
      });

      await tx.platformAuditLog.create({
        data: {
          actorId: req.user.id,
          action: 'LICENSE_REQUEST_RETURNED',
          targetType: 'LicenseRequest',
          targetId: requestId,
          tenantId,
          beforeValue: { status: targetRequest.status },
          afterValue: { status: 'RETURNED', seats: targetRequest.seats },
          reason: cleanReason,
        },
      });

      return reqRow;
    });

    await notifyLicensingActivity({
      tenantId,
      actor: req.user,
      action: 'RETURNED',
      seats: targetRequest.seats,
      reason: cleanReason,
      requestId: targetRequest.id,
    });

    emitToTenant(tenantId, 'LICENSE_REQUEST_UPDATED', {
      request: updated,
      message: `License request ${updated.requestCode || requestId} was returned to HR for correction.`,
    });

    res.json({
      message: 'License request returned to HR for revision.',
      request: updated,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/resubmit-license-request
 * Allows HR to revise and resubmit a RETURNED license request back to Finance.
 */
export async function resubmitLicenseRequest(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { requestId, seats: rawSeats, reason, applyGst = true, useWalletCredit = true } = req.body || {};

    if (!requestId) {
      return res.status(400).json({ error: 'requestId is required.' });
    }
    const seats = parseInt(rawSeats, 10);
    if (!seats || isNaN(seats) || seats < 1 || seats > 10000) {
      return res.status(400).json({ error: 'Please specify a valid number of license seats (1–10,000).' });
    }

    const targetRequest = await prisma.licenseRequest.findUnique({
      where: { id: requestId },
      include: { requestedBy: { select: REQUEST_USER_SELECT } },
    });

    if (!targetRequest || targetRequest.tenantId !== tenantId) {
      return res.status(404).json({ error: 'License request not found.' });
    }
    if (targetRequest.status !== 'RETURNED') {
      return res.status(400).json({ error: 'Only returned requests can be revised and resubmitted.' });
    }

    const now = new Date();
    const [term, tenantRow] = await Promise.all([
      getLicenseTerm(tenantId, { now }),
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { creditBalance: true } }),
    ]);

    const effectiveApplyGst = applyGst !== false && applyGst !== 'false';
    const pricing = calculateDailyProRataLicensePrice({
      annualUnitPrice: term.annualUnitPrice,
      remainingDays: term.remainingDays,
      seats,
      taxRate: effectiveApplyGst ? term.gstRate : 0,
    });
    const cleanReason = String(reason || targetRequest.reason || 'Revised HR capacity request').trim();

    const updated = await prisma.$transaction(async (tx) => {
      const reqRow = await tx.licenseRequest.update({
        where: { id: requestId },
        data: {
          seats,
          reason: cleanReason,
          applyGst: effectiveApplyGst,
          useWalletCredit: Boolean(useWalletCredit),
          unitPrice: pricing.proRataUnitPrice,
          taxRate: pricing.taxRate,
          taxAmount: pricing.taxAmount,
          totalAmount: pricing.totalAmount,
          status: 'PENDING_FINANCE_APPROVAL',
          returnedById: null,
          returnedAt: null,
          returnReason: null,
          timeline: appendTimeline(targetRequest.timeline, {
            action: 'RESUBMITTED',
            actorId: req.user.id,
            actorName: req.user.name,
            actorRole: req.user.role,
            note: cleanReason,
            seats,
            timestamp: now.toISOString(),
          }),
        },
        include: {
          requestedBy: { select: REQUEST_USER_SELECT },
        },
      });

      await tx.platformAuditLog.create({
        data: {
          actorId: req.user.id,
          action: 'LICENSE_REQUEST_RESUBMITTED',
          targetType: 'LicenseRequest',
          targetId: requestId,
          tenantId,
          beforeValue: { status: targetRequest.status, seats: targetRequest.seats },
          afterValue: { status: 'PENDING_FINANCE_APPROVAL', seats, totalAmount: pricing.totalAmount },
          reason: cleanReason,
        },
      });

      return reqRow;
    });

    const availableWallet = Number(tenantRow?.creditBalance || 0);
    const estimatedWalletDeduction = useWalletCredit ? round2(Math.min(availableWallet, pricing.totalAmount)) : 0;
    const estimatedNetPayable = round2(Math.max(0, pricing.totalAmount - estimatedWalletDeduction));

    await notifyLicensingActivity({
      tenantId,
      actor: req.user,
      action: 'REQUESTED',
      seats,
      totalAmount: estimatedNetPayable,
      reason: `Revised & resubmitted: ${cleanReason}`,
      requestId: updated.id,
    });

    emitToTenant(tenantId, 'LICENSE_REQUEST_CREATED', {
      request: updated,
      message: `HR revised and resubmitted ${updated.requestCode || requestId} (${seats} seats).`,
    });

    res.json({
      message: `Request ${updated.requestCode || ''} updated and resubmitted to Finance.`,
      request: updated,
      pricing: {
        ...pricing,
        estimatedWalletDeduction,
        estimatedNetPayable,
        availableWallet,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Backward compatibility alias for POST /api/employees/add-license
 */
export const addTenantLicenses = payAndAddLicenses;


export async function listExEmployees(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const records = await prisma.exEmployeeRecord.findMany({
      where: { tenantId, isDeleted: false },
      orderBy: { createdAt: 'desc' },
    });

    const items = records.map(r => ({
      id: r.id,
      name: `${r.firstName} ${r.lastName}`,
      email: r.email,
      phone: r.phone,
      pan: r.pan,
      dob: r.dob,
      designation: r.designation,
      department: r.department,
      createdDate: r.createdAt.toISOString().split('T')[0],
      submittedBy: r.submittedBy,
      serviceStart: r.serviceStart.toISOString().split('T')[0],
      serviceEnd: r.serviceEnd.toISOString().split('T')[0],
      exitReason: r.exitReason,
      conductValue: r.conductValue,
      rating: Math.round(((r.techRating + r.attitudeRating) / 2) * 10) / 10,
      techRating: r.techRating,
      attitudeRating: r.attitudeRating,
      status: r.status,
      feedback: r.feedback,
      docs: r.docs || [],
    }));

    res.json({ items });
  } catch (err) {
    next(err);
  }
}

export async function addExEmployee(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsed = createExEmployeeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const {
      firstName,
      lastName,
      email,
      phone,
      pan,
      dob,
      designation,
      department,
      serviceStart,
      serviceEnd,
      exitReason,
      techRating,
      attitudeRating,
      conductValue,
      feedback,
      docs,
    } = parsed.data;

    // ── Auto-deactivate matching TenantUser to free the license slot ──────────
    // If the ex-employee being registered is also still active as a TenantUser
    // in this tenant (matched by email or PAN), automatically transition them
    // to EXITED + isDeleted=true so the license slot is released immediately.
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedPan = pan.trim().toUpperCase();

    const matchingTenantUser = await prisma.tenantUser.findFirst({
      where: {
        tenantId,
        isDeleted: false,
        status: { in: ['ACTIVE', 'INVITED'] },
        OR: [
          { email: normalizedEmail },
          ...(normalizedPan ? [{ pan: normalizedPan }] : []),
        ],
      },
      select: { id: true, managerId: true },
    });

    const record = await prisma.$transaction(async (tx) => {
      // 1. Soft-deactivate the TenantUser if found (frees the license slot)
      if (matchingTenantUser) {
        await tx.tenantUser.update({
          where: { id: matchingTenantUser.id },
          data: { isDeleted: true, status: 'EXITED' },
        });
        // Re-assign any direct reports to the departing user's own manager
        await tx.tenantUser.updateMany({
          where: { managerId: matchingTenantUser.id, tenantId },
          data: { managerId: matchingTenantUser.managerId ?? null },
        });
      }

      // 2. Create the ExEmployeeRecord
      return tx.exEmployeeRecord.create({
        data: {
          tenantId,
          firstName,
          lastName,
          email: normalizedEmail,
          phone,
          pan: normalizedPan,
          dob: dob ? String(dob) : null,
          designation,
          department,
          serviceStart: new Date(serviceStart),
          serviceEnd: new Date(serviceEnd),
          exitReason: exitReason || 'Resigned',
          techRating: techRating ?? 8,
          attitudeRating: attitudeRating ?? 8,
          conductValue: conductValue || 'Good',
          feedback: feedback || '',
          submittedBy: req.user.name || 'Direct',
          status: 'Submitted',
          docs: docs || undefined,
        },
      });
    });

    const item = {
      id: record.id,
      name: `${record.firstName} ${record.lastName}`,
      email: record.email,
      phone: record.phone,
      pan: record.pan,
      dob: record.dob,
      designation: record.designation,
      department: record.department,
      createdDate: record.createdAt.toISOString().split('T')[0],
      submittedBy: record.submittedBy,
      serviceStart: record.serviceStart.toISOString().split('T')[0],
      serviceEnd: record.serviceEnd.toISOString().split('T')[0],
      exitReason: record.exitReason,
      conductValue: record.conductValue,
      rating: Math.round(((record.techRating + record.attitudeRating) / 2) * 10) / 10,
      techRating: record.techRating,
      attitudeRating: record.attitudeRating,
      status: record.status,
      feedback: record.feedback,
      docs: record.docs || [],
    };

    res.status(201).json({ item });
  } catch (err) {
    next(err);
  }
}

export async function bulkAddExEmployees(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsed = bulkExEmployeeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { items } = parsed.data;

    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const panRe = /^[A-Z]{5}[0-9]{4}[A-Z]$/i;
    const skipped = [];
    const validRows = [];

    items.forEach((item, index) => {
      const nameParts = (item.name || '').trim().split(/\s+/);
      const firstName = nameParts[0] || '';
      const lastName = nameParts.slice(1).join(' ') || '';
      const email = (item.email || '').trim().toLowerCase();
      const pan = (item.pan || '').trim().toUpperCase();

      if (!firstName || !email || !emailRe.test(email) || !panRe.test(pan)) {
        skipped.push({ row: index + 1, reason: 'Missing or invalid name / email / PAN' });
        return;
      }

      const tr = parseInt(item.techRating ?? item.technical_rating, 10);
      const ar = parseInt(item.attitudeRating ?? item.professional_rating, 10);

      validRows.push({
        tenantId,
        firstName,
        lastName: lastName || firstName,
        email,
        pan,
        phone: item.phone || 'N/A',
        dob: item.dob ? String(item.dob) : null,
        designation: item.designation || item.employee_designation || 'Staff',
        department: item.department || 'General',
        serviceStart: new Date(item.serviceStart || item.service_start || new Date()),
        serviceEnd: new Date(item.serviceEnd || item.service_end || new Date()),
        exitReason: item.exitReason || 'Resigned',
        techRating: Number.isFinite(tr) && tr >= 1 && tr <= 10 ? tr : 8,
        attitudeRating: Number.isFinite(ar) && ar >= 1 && ar <= 10 ? ar : 8,
        conductValue: item.conductValue || item.conduct_value || 'Good',
        feedback: item.feedback || '',
        submittedBy: req.user.name || 'Direct',
        status: 'Published',
      });
    });

    if (validRows.length === 0) {
      return res.status(400).json({ error: 'No valid rows to import', skipped });
    }

    const createdItems = await prisma.$transaction(
      validRows.map((data) => prisma.exEmployeeRecord.create({ data }))
    );

    const formatted = createdItems.map(r => ({
      id: r.id,
      name: `${r.firstName} ${r.lastName}`,
      email: r.email,
      phone: r.phone,
      pan: r.pan,
      dob: r.dob,
      designation: r.designation,
      department: r.department,
      createdDate: r.createdAt.toISOString().split('T')[0],
      submittedBy: r.submittedBy,
      serviceStart: r.serviceStart.toISOString().split('T')[0],
      serviceEnd: r.serviceEnd.toISOString().split('T')[0],
      exitReason: r.exitReason,
      conductValue: r.conductValue,
      rating: Math.round(((r.techRating + r.attitudeRating) / 2) * 10) / 10,
      techRating: r.techRating,
      attitudeRating: r.attitudeRating,
      status: r.status,
      feedback: r.feedback,
    }));

    res.status(201).json({ items: formatted, skipped });
  } catch (err) {
    next(err);
  }
}

export async function listNonJoiners(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const records = await prisma.nonJoinerRecord.findMany({
      where: { tenantId, isDeleted: false },
      orderBy: { createdAt: 'desc' },
    });

    const items = records.map(r => ({
      id: r.id,
      name: `${r.firstName} ${r.lastName}`,
      email: r.email,
      phone: r.phone,
      pan: r.pan,
      dob: r.dob,
      designation: r.designation,
      department: r.department,
      createdDate: r.createdAt.toISOString().split('T')[0],
      submittedBy: r.submittedBy,
      offerReleaseDate: r.offerReleaseDate.toISOString().split('T')[0],
      dateOfJoining: r.dateOfJoining.toISOString().split('T')[0],
      salary: r.salary,
      offerAccepted: r.offerAccepted,
      status: r.status,
      feedback: r.feedback,
      docs: r.docs || [],
    }));

    res.json({ items });
  } catch (err) {
    next(err);
  }
}

export async function addNonJoiner(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsed = createNonJoinerSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const {
      firstName,
      lastName,
      email,
      phone,
      pan,
      dob,
      designation,
      department,
      offerReleaseDate,
      dateOfJoining,
      salary,
      offerAccepted,
      feedback,
      docs,
    } = parsed.data;

    const record = await prisma.nonJoinerRecord.create({
      data: {
        tenantId,
        firstName,
        lastName,
        email: email.trim().toLowerCase(),
        phone,
        pan: pan.trim().toUpperCase(),
        dob: dob ? String(dob) : null,
        designation,
        department,
        offerReleaseDate: new Date(offerReleaseDate),
        dateOfJoining: new Date(dateOfJoining),
        salary: salary != null ? String(salary) : '0',
        offerAccepted: offerAccepted || 'Yes',
        feedback: feedback || '',
        submittedBy: req.user.name || 'Direct',
        status: 'Submitted',
        docs: docs || undefined,
      },
    });

    const item = {
      id: record.id,
      name: `${record.firstName} ${record.lastName}`,
      email: record.email,
      phone: record.phone,
      pan: record.pan,
      dob: record.dob,
      designation: record.designation,
      department: record.department,
      createdDate: record.createdAt.toISOString().split('T')[0],
      submittedBy: record.submittedBy,
      offerReleaseDate: record.offerReleaseDate.toISOString().split('T')[0],
      dateOfJoining: record.dateOfJoining.toISOString().split('T')[0],
      salary: record.salary,
      offerAccepted: record.offerAccepted,
      status: record.status,
      feedback: record.feedback,
      docs: record.docs || [],
    };

    res.status(201).json({ item });
  } catch (err) {
    next(err);
  }
}

export async function bulkAddNonJoiners(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsed = bulkNonJoinerSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { items } = parsed.data;

    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const panRe = /^[A-Z]{5}[0-9]{4}[A-Z]$/i;
    const skipped = [];
    const validRows = [];

    items.forEach((item, index) => {
      const nameParts = (item.name || '').trim().split(/\s+/);
      const firstName = nameParts[0] || '';
      const lastName = nameParts.slice(1).join(' ') || '';
      const email = (item.email || '').trim().toLowerCase();
      const pan = (item.pan || '').trim().toUpperCase();

      if (!firstName || !email || !emailRe.test(email) || !panRe.test(pan)) {
        skipped.push({ row: index + 1, reason: 'Missing or invalid name / email / PAN' });
        return;
      }

      validRows.push({
        tenantId,
        firstName,
        lastName: lastName || firstName,
        email,
        pan,
        phone: item.phone || 'N/A',
        dob: item.dob ? String(item.dob) : null,
        designation: item.designation || 'Staff',
        department: item.department || 'General',
        offerReleaseDate: new Date(item.offerReleaseDate || item.offer_release_date || new Date()),
        dateOfJoining: new Date(item.dateOfJoining || item.date_of_joining || new Date()),
        salary: String(item.salary || '0'),
        offerAccepted: item.offerAccepted || 'Yes',
        feedback: item.feedback || '',
        submittedBy: req.user.name || 'Direct',
        status: 'Published',
      });
    });

    if (validRows.length === 0) {
      return res.status(400).json({ error: 'No valid rows to import', skipped });
    }

    const createdItems = await prisma.$transaction(
      validRows.map((data) => prisma.nonJoinerRecord.create({ data }))
    );

    const formatted = createdItems.map(r => ({
      id: r.id,
      name: `${r.firstName} ${r.lastName}`,
      email: r.email,
      phone: r.phone,
      pan: r.pan,
      dob: r.dob,
      designation: r.designation,
      department: r.department,
      createdDate: r.createdAt.toISOString().split('T')[0],
      submittedBy: r.submittedBy,
      offerReleaseDate: r.offerReleaseDate.toISOString().split('T')[0],
      dateOfJoining: r.dateOfJoining.toISOString().split('T')[0],
      salary: r.salary,
      offerAccepted: r.offerAccepted,
      status: r.status,
      feedback: r.feedback,
    }));

    res.status(201).json({ items: formatted, skipped });
  } catch (err) {
    next(err);
  }
}

// ── Update Controllers ──

export async function updateEmployee(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;

    // updateEmployeeSchema is a strict allow-list — unknown keys (passwordHash,
    // status, role, isDeleted, tenantId, mustChangePassword, …) are dropped.
    const parsed = updateEmployeeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const updates = { ...parsed.data };

    const existing = await prisma.tenantUser.findFirst({
      where: { id, tenantId },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    // ── Handover check for Department Switch ────────────────────────────────
    if (updates.department !== undefined && updates.department !== '' && updates.department !== existing.department) {
      const overrideHandover = req.body?.overrideHandover === true || req.body?.skipHandover === true;
      const isLeadership = ['SUPER_ADMIN', 'ADMIN', 'HR', 'CMD'].includes(req.user?.role);

      const pendingHandoverGoals = await prisma.goal.findMany({
        where: {
          tenantId,
          status: { not: 'COMPLETED' },
          OR: [
            { employeeId: id },
            { assignments: { some: { employeeId: id } } },
          ],
          AND: [
            {
              OR: [
                { isHandoverGoal: true },
                { category: { contains: 'Handover', mode: 'insensitive' } },
                { category: { contains: 'Exit', mode: 'insensitive' } },
              ],
            },
          ],
        },
        select: { id: true, title: true, progress: true, dueDate: true, category: true, status: true },
      });

      if (pendingHandoverGoals.length > 0 && !overrideHandover) {
        return res.status(409).json({
          error: `Employee has ${pendingHandoverGoals.length} pending handover goal(s) that must be completed before switching departments.`,
          code: 'PENDING_DEPARTMENT_HANDOVER',
          canOverride: isLeadership,
          pendingGoals: pendingHandoverGoals.map((g) => ({
            id: g.id,
            title: g.title,
            progress: g.progress,
            dueDate: g.dueDate ? g.dueDate.toISOString().split('T')[0] : null,
            category: g.category,
            status: g.status,
          })),
        });
      }

      if (pendingHandoverGoals.length > 0 && overrideHandover && !isLeadership) {
        return res.status(403).json({
          error: 'Only Leadership (SUPER_ADMIN, ADMIN, HR, CMD) is authorized to bypass pending handover goals.',
        });
      }

      if (pendingHandoverGoals.length > 0 && overrideHandover && isLeadership) {
        await prisma.goal.updateMany({
          where: { id: { in: pendingHandoverGoals.map((g) => g.id) } },
          data: { handoverOverridden: true, handoverOverriddenBy: req.user.id },
        });
      }
    }

    // If email is being modified, ensure tenant domain and uniqueness
    if (updates.email !== undefined && updates.email !== '' && updates.email !== existing.email) {
      const emailRes = await validateTenantEmail(updates.email, tenantId, { excludeUserId: id });
      if (!emailRes.valid) {
        return res.status(400).json({ error: emailRes.error });
      }
      updates.email = emailRes.value;
    }

    // Name validation
    if (updates.name !== undefined && updates.name !== '') {
      const nameRes = validateEmployeeName(updates.name, 'Name');
      if (!nameRes.valid) {
        return res.status(400).json({ error: nameRes.error });
      }
      updates.name = nameRes.value;
    }

    // Designation validation
    if (updates.designation !== undefined && updates.designation !== '') {
      const desRes = validateEmployeeDesignation(updates.designation);
      if (!desRes.valid) {
        return res.status(400).json({ error: desRes.error });
      }
      updates.designation = desRes.value;
    }

    // Department validation
    if (updates.department !== undefined && updates.department !== '') {
      const deptRes = await validateDepartment(updates.department, tenantId);
      if (!deptRes.valid) {
        return res.status(400).json({ error: deptRes.error });
      }
      updates.department = deptRes.departmentName;
    }

    // Employee ID validation (tenant scoped uniqueness)
    if (updates.employeeId !== undefined && updates.employeeId !== null && updates.employeeId !== '') {
      const empIdRes = await validateEmployeeId(updates.employeeId, tenantId, { excludeUserId: id });
      if (!empIdRes.valid) {
        return res.status(400).json({ error: empIdRes.error });
      }
      updates.employeeId = empIdRes.value;
    }

    // Phone validation
    if (updates.phone !== undefined && updates.phone !== null && updates.phone !== '') {
      const phoneRes = validateEmployeePhone(updates.phone);
      if (!phoneRes.valid) {
        return res.status(400).json({ error: phoneRes.error });
      }
      updates.phone = phoneRes.value;
    }

    // Validate a re-assigned reporting manager stays within the tenant & avoids circular loops
    if (updates.managerId !== undefined) {
      if (updates.managerId === null || updates.managerId === '') {
        updates.managerId = null;
      } else {
        const mgrRes = await validateReportingManager(updates.managerId, tenantId, { employeeId: id });
        if (!mgrRes.valid) {
          return res.status(400).json({ error: mgrRes.error });
        }
        updates.managerId = mgrRes.value;
      }
    }

    if (updates.joinDate) updates.joinDate = new Date(updates.joinDate);
    else if (updates.joinDate === null || updates.joinDate === '') delete updates.joinDate;
    if (updates.confirmationDate) updates.confirmationDate = new Date(updates.confirmationDate);
    else if (updates.confirmationDate === null || updates.confirmationDate === '') delete updates.confirmationDate;
    if (updates.dob) {
      // If it's a full date (YYYY-MM-DD), use directly; if year-only (YYYY), append -01-01
      updates.dob = String(updates.dob).length === 4 ? new Date(`${updates.dob}-01-01`) : new Date(updates.dob);
      if (isNaN(updates.dob.getTime())) delete updates.dob; // Drop if still invalid
    } else {
      delete updates.dob; // Don't send null/empty to Prisma
    }

    // ── Statutory PII & Verification Compliance Guardrails ──────────────────
    // 1. PAN compliance: prevent overwriting real PAN with masked string, and lock verified PAN
    if (updates.pan !== undefined) {
      if (!updates.pan || updates.pan === '') {
        if (existing.isVerified) {
          return res.status(400).json({ error: 'Cannot remove PAN from a verified employee profile.' });
        }
        updates.pan = null;
      } else {
        const cleanPan = updates.pan.trim().toUpperCase();
        // If client sent masked PAN (starts with XXXXXX or has *), do not overwrite DB with masked placeholder
        if (cleanPan.startsWith('XXXXXX') || cleanPan.includes('*') || cleanPan.includes('•')) {
          delete updates.pan; // retain existing.pan
        } else if (cleanPan !== (existing.pan || '')) {
          // If PAN is actually being modified on an already verified profile:
          if (existing.isVerified) {
            if (req.user?.role !== 'SUPER_ADMIN') {
              return res.status(403).json({
                error: 'Cannot modify PAN on a verified employee profile. Identity document is locked. Only SUPER_ADMIN may reset verification status.',
                code: 'VERIFIED_PAN_LOCKED',
              });
            }
            // SUPER_ADMIN override: allow updating PAN
          }
          updates.pan = cleanPan;
        } else {
          updates.pan = cleanPan;
        }
      }
    }

    // 2. Aadhaar compliance (UIDAI Section 29): prevent overwriting real Aadhaar with masked string
    if (updates.aadhaar !== undefined) {
      if (!updates.aadhaar || updates.aadhaar === '') {
        updates.aadhaar = null;
      } else {
        const cleanAadhaar = updates.aadhaar.trim();
        if (cleanAadhaar.startsWith('X') || cleanAadhaar.includes('*') || cleanAadhaar.includes('•')) {
          delete updates.aadhaar; // retain existing.aadhaar
        } else {
          updates.aadhaar = cleanAadhaar;
        }
      }
    }

    // Clean up empty optional strings so Prisma gets null instead of ''
    for (const k of ['band', 'aadhaar', 'officeLocation', 'uan', 'esic', 'gender', 'bloodGroup', 'phone', 'personalEmail', 'emergencyContact', 'employeeId']) {
      if (updates[k] === '') updates[k] = null;
    }

    // ── Nested relation writes (bank, work history, education) ──────────────
    // These are handled separately via their own Prisma models, not as
    // columns on TenantUser, so we extract them before the main update.
    const bankDetailsPayload = updates.bankDetails;
    delete updates.bankDetails;
    const workHistoryPayload = updates.workHistory;
    delete updates.workHistory;
    const educationHistoryPayload = updates.educationHistory;
    delete updates.educationHistory;

    const updated = await prisma.$transaction(async (tx) => {
      // 1. Update the main TenantUser record
      const user = await tx.tenantUser.update({
        where: { id },
        data: updates,
        select: PRIVILEGED_EMPLOYEE_SELECT,
      });

      // 2. Bank details — upsert (create if missing, update if exists)
      if (bankDetailsPayload && typeof bankDetailsPayload === 'object') {
        const hasBankData = bankDetailsPayload.bankName || bankDetailsPayload.accountNumber || bankDetailsPayload.ifscCode || bankDetailsPayload.branchName;
        if (hasBankData) {
          await tx.bankDetails.upsert({
            where: { userId: id },
            create: {
              userId: id,
              bankName: bankDetailsPayload.bankName || '',
              accountNumber: bankDetailsPayload.accountNumber || '',
              ifscCode: bankDetailsPayload.ifscCode || '',
              branchName: bankDetailsPayload.branchName || '',
            },
            update: {
              ...(bankDetailsPayload.bankName !== undefined && { bankName: bankDetailsPayload.bankName }),
              ...(bankDetailsPayload.accountNumber !== undefined && { accountNumber: bankDetailsPayload.accountNumber }),
              ...(bankDetailsPayload.ifscCode !== undefined && { ifscCode: bankDetailsPayload.ifscCode }),
              ...(bankDetailsPayload.branchName !== undefined && { branchName: bankDetailsPayload.branchName }),
            },
          });
        }
      }

      // 3. Work history — delete-and-recreate (replaces all entries)
      if (Array.isArray(workHistoryPayload)) {
        await tx.workHistory.deleteMany({ where: { userId: id } });
        if (workHistoryPayload.length > 0) {
          await tx.workHistory.createMany({
            data: workHistoryPayload.map((wh) => ({
              userId: id,
              companyName: wh.companyName,
              designation: wh.designation,
              startDate: new Date(wh.startDate),
              endDate: wh.endDate ? new Date(wh.endDate) : null,
              reasonForExit: wh.reasonForExit || null,
              remarks: wh.remarks || null,
            })),
          });
        }
      }

      // 4. Education history — delete-and-recreate (replaces all entries)
      if (Array.isArray(educationHistoryPayload)) {
        await tx.employeeEducation.deleteMany({ where: { userId: id } });
        if (educationHistoryPayload.length > 0) {
          await tx.employeeEducation.createMany({
            data: educationHistoryPayload.map((edu) => ({
              userId: id,
              qualification: edu.qualification,
              institutionName: edu.institutionName,
              boardUniversity: edu.boardUniversity || '',
              passingYear: edu.passingYear || '',
              percentageCgpa: edu.percentageCgpa || null,
            })),
          });
        }
      }

      // Re-fetch with full relations after nested writes
      return tx.tenantUser.findUnique({
        where: { id },
        select: PRIVILEGED_EMPLOYEE_SELECT,
      });
    });

    // Notify connected clients of the update (useful if status/name changed)
    emitToTenant(tenantId, 'employee_status_updated', {
      id: updated.id,
      status: updated.status,
    });

    res.json({ message: 'Employee updated successfully', user: formatEmployeeResponse(updated) });
  } catch (err) {
    next(err);
  }
}

export async function updateExEmployee(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;

    const parsed = updateExEmployeeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const updates = parsed.data;

    const existing = await prisma.exEmployeeRecord.findFirst({
      where: { id, tenantId },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Ex-Employee record not found' });
    }

    delete updates.id;
    delete updates.tenantId;
    delete updates.createdAt;
    delete updates.updatedAt;
    delete updates.status;
    delete updates.type;
    delete updates.submittedBy;
    delete updates.createdDate;
    delete updates.name;
    delete updates.rating;

    if (updates.serviceStart) updates.serviceStart = new Date(updates.serviceStart);
    if (updates.serviceEnd) updates.serviceEnd = new Date(updates.serviceEnd);

    const updated = await prisma.exEmployeeRecord.update({
      where: { id },
      data: updates,
    });

    // Match the format required by the frontend table
    const formatted = {
      id: updated.id,
      name: `${updated.firstName} ${updated.lastName}`,
      email: updated.email,
      phone: updated.phone,
      pan: updated.pan,
      dob: updated.dob,
      designation: updated.designation,
      department: updated.department,
      createdDate: updated.createdAt.toISOString().split('T')[0],
      submittedBy: updated.submittedBy,
      serviceStart: updated.serviceStart.toISOString().split('T')[0],
      serviceEnd: updated.serviceEnd.toISOString().split('T')[0],
      exitReason: updated.exitReason,
      conductValue: updated.conductValue,
      rating: Math.round(((updated.techRating + updated.attitudeRating) / 2) * 10) / 10,
      techRating: updated.techRating,
      attitudeRating: updated.attitudeRating,
      status: updated.status,
      feedback: updated.feedback,
      docs: updated.docs || [],
    };

    res.json({ message: 'Ex-Employee updated successfully', record: formatted });
  } catch (err) {
    next(err);
  }
}

export async function updateNonJoiner(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;

    const parsed = updateNonJoinerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const updates = parsed.data;

    const existing = await prisma.nonJoinerRecord.findFirst({
      where: { id, tenantId },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Non-Joiner record not found' });
    }

    delete updates.id;
    delete updates.tenantId;
    delete updates.createdAt;
    delete updates.updatedAt;
    delete updates.status;
    delete updates.type;
    delete updates.submittedBy;
    delete updates.createdDate;
    delete updates.name;

    if (updates.offerReleaseDate) updates.offerReleaseDate = new Date(updates.offerReleaseDate);
    if (updates.dateOfJoining) updates.dateOfJoining = new Date(updates.dateOfJoining);

    const updated = await prisma.nonJoinerRecord.update({
      where: { id },
      data: updates,
    });

    // Match the format required by the frontend table
    const formatted = {
      id: updated.id,
      name: `${updated.firstName} ${updated.lastName}`,
      email: updated.email,
      designation: updated.designation,
      department: updated.department,
      createdDate: updated.createdAt.toISOString().split('T')[0],
      submittedBy: updated.submittedBy,
      offerReleaseDate: updated.offerReleaseDate.toISOString().split('T')[0],
      dateOfJoining: updated.dateOfJoining.toISOString().split('T')[0],
      salary: updated.salary,
      offerAccepted: updated.offerAccepted,
      status: updated.status,
      feedback: updated.feedback,
      docs: updated.docs || [],
    };

    res.json({ message: 'Non-Joiner updated successfully', record: formatted });
  } catch (err) {
    next(err);
  }
}

// ── Employee Exit / Offboarding Workflow ────────────────────────────────────

/**
 * POST /api/employees/:id/exit
 * Dedicated employee offboarding endpoint. In a single atomic transaction:
 *  1. Validates the employee belongs to this tenant and is currently active.
 *  2. Transitions TenantUser to { isDeleted: true, status: 'EXITED' }.
 *  3. Re-assigns any direct reports to the departing manager's own manager.
 *  4. Creates a corresponding ExEmployeeRecord so the offboarding history
 *     is preserved in the Ex-Employees tab.
 *  5. Immediately frees the license slot (no DB round-trip needed).
 */
export async function exitEmployee(req, res, next) {
  try {
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const tenantId = req.tenantId;

    const parsed = exitEmployeeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const {
      serviceStart,
      serviceEnd,
      exitReason,
      techRating,
      attitudeRating,
      conductValue,
      feedback,
      docs,
    } = parsed.data;

    // Guard: requester cannot exit themselves
    if (id === req.user.id) {
      return res.status(400).json({ error: 'You cannot exit your own account' });
    }

    const tenantUser = await prisma.tenantUser.findFirst({
      where: { id, tenantId, isDeleted: false },
      select: { id: true, name: true, email: true, pan: true, designation: true, department: true, managerId: true, status: true },
    });

    if (!tenantUser) {
      return res.status(404).json({ error: 'Active employee not found' });
    }

    if (tenantUser.status === 'EXITED') {
      return res.status(409).json({ error: 'This employee has already been exited' });
    }

    // ── Handover / Exit Tasks Guardrail Check ────────────────────────────────
    const overrideHandover = req.body?.overrideHandover === true || req.body?.skipHandover === true;
    const isLeadership = ['SUPER_ADMIN', 'ADMIN', 'HR', 'CMD'].includes(req.user?.role);

    const pendingHandoverGoals = await prisma.goal.findMany({
      where: {
        tenantId,
        status: { not: 'COMPLETED' },
        OR: [
          { employeeId: id },
          { assignments: { some: { employeeId: id } } },
        ],
        AND: [
          {
            OR: [
              { isHandoverGoal: true },
              { category: { contains: 'Handover', mode: 'insensitive' } },
              { category: { contains: 'Exit', mode: 'insensitive' } },
            ],
          },
        ],
      },
      select: { id: true, title: true, progress: true, dueDate: true, category: true, status: true },
    });

    if (pendingHandoverGoals.length > 0 && !overrideHandover) {
      return res.status(409).json({
        error: `Employee has ${pendingHandoverGoals.length} pending handover goal(s) that must be completed before offboarding.`,
        code: 'PENDING_HANDOVER_GOALS',
        canOverride: isLeadership,
        pendingGoals: pendingHandoverGoals.map((g) => ({
          id: g.id,
          title: g.title,
          progress: g.progress,
          dueDate: g.dueDate ? g.dueDate.toISOString().split('T')[0] : null,
          category: g.category,
          status: g.status,
        })),
      });
    }

    if (pendingHandoverGoals.length > 0 && overrideHandover && !isLeadership) {
      return res.status(403).json({
        error: 'Only Leadership (SUPER_ADMIN, ADMIN, HR, CMD) is authorized to bypass pending handover goals.',
      });
    }

    const nameParts = (tenantUser.name || '').trim().split(/\s+/);
    const firstName = nameParts[0] || 'Unknown';
    const lastName = nameParts.slice(1).join(' ') || firstName;

    // Atomic transaction: deactivate + re-assign subordinates + create exit record
    const exitRecord = await prisma.$transaction(async (tx) => {
      // Mark handover goals as overridden if leadership chose to bypass
      if (pendingHandoverGoals.length > 0 && overrideHandover && isLeadership) {
        await tx.goal.updateMany({
          where: { id: { in: pendingHandoverGoals.map((g) => g.id) } },
          data: { handoverOverridden: true, handoverOverriddenBy: req.user.id },
        });
      }
      // 1. Soft-delete the TenantUser
      await tx.tenantUser.update({
        where: { id },
        data: { isDeleted: true, status: 'EXITED' },
      });

      // 2. Re-route direct reports to the exiting manager's manager
      await tx.tenantUser.updateMany({
        where: { managerId: id, tenantId },
        data: { managerId: tenantUser.managerId ?? null },
      });

      // 3. Create the historical ExEmployeeRecord
      return tx.exEmployeeRecord.create({
        data: {
          tenantId,
          firstName,
          lastName,
          email: tenantUser.email,
          phone: 'N/A',
          pan: tenantUser.pan || 'N/A',
          designation: tenantUser.designation || 'Member',
          department: tenantUser.department || 'General',
          serviceStart: new Date(serviceStart),
          serviceEnd: new Date(serviceEnd),
          exitReason: exitReason || 'Resigned',
          techRating: techRating ?? 8,
          attitudeRating: attitudeRating ?? 8,
          conductValue: conductValue || 'Good',
          feedback: feedback || '',
          submittedBy: req.user.name || 'Direct',
          status: 'Published',
          docs: docs || undefined,
        },
      });
    });

    // Notify connected HR/Admin clients
    emitToTenant(tenantId, 'employee_status_updated', { id, status: 'EXITED' });

    // Return updated license stats so the frontend can refresh metrics instantly
    const licenseStats = await getLicenseStats(tenantId);
    emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
      licenseStats,
      message: `${tenantUser.name} offboarded (${licenseStats.activeEmployees}/${licenseStats.totalCapacity} licenses assigned).`,
    });

    res.json({
      message: `${tenantUser.name} has been offboarded successfully`,
      exitRecord: {
        id: exitRecord.id,
        name: `${firstName} ${lastName}`,
        email: exitRecord.email,
        serviceStart: exitRecord.serviceStart.toISOString().split('T')[0],
        serviceEnd: exitRecord.serviceEnd.toISOString().split('T')[0],
        exitReason: exitRecord.exitReason,
        conductValue: exitRecord.conductValue,
        techRating: exitRecord.techRating,
        attitudeRating: exitRecord.attitudeRating,
        status: exitRecord.status,
      },
      licenseStats,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/:id/reactivate
 * Re-activates a previously deactivated (EXITED + isDeleted:true) employee
 * if license capacity is available. The account is restored to INVITED status
 * so the employee is prompted to reset their password on next login.
 */
export async function reactivateEmployee(req, res, next) {
  try {
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const tenantId = req.tenantId;

    const tenantUser = await prisma.tenantUser.findFirst({
      where: { id, tenantId },
      select: { id: true, name: true, email: true, status: true, isDeleted: true },
    });

    if (!tenantUser) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    if (!tenantUser.isDeleted && tenantUser.status !== 'EXITED') {
      return res.status(409).json({ error: 'Employee is already active and does not need reactivation' });
    }

    // Atomic: check capacity THEN reactivate
    await prisma.$transaction(async (tx) => {
      await assertLicenseAvailable(tx, tenantId);
      await tx.tenantUser.update({
        where: { id },
        data: { isDeleted: false, status: 'INVITED', mustChangePassword: true },
      });
    });

    const licenseStats = await getLicenseStats(tenantId);
    emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
      licenseStats,
      message: `${tenantUser.name} reactivated (${licenseStats.activeEmployees}/${licenseStats.totalCapacity} licenses assigned).`,
    });
    checkAndNotifyLowLicenseCapacity(tenantId).catch((err) =>
      console.warn('[LICENSE] Low capacity check failed:', err.message)
    );

    res.json({
      message: `${tenantUser.name} has been reactivated. They will be prompted to change their password on next login.`,
      licenseStats,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: err.code || undefined,
        details: err.details || undefined,
      });
    }
    next(err);
  }
}

export async function deleteEmployee(req, res, next) {
  try {
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const tenantId = req.tenantId;

    const userRecord = await prisma.tenantUser.findFirst({
      where: { id, tenantId },
    });

    if (!userRecord) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    if (id === req.user.id) {
      return res.status(400).json({ error: 'You cannot delete your own account' });
    }

    await prisma.$transaction([
      // Soft-delete + mark exited so any live JWT session is rejected on next request.
      prisma.tenantUser.update({
        where: { id },
        data: { isDeleted: true, status: 'EXITED' },
      }),
      // Detach direct reports so the reporting chain doesn't dangle on a deleted node.
      prisma.tenantUser.updateMany({
        where: { managerId: id, tenantId },
        data: { managerId: userRecord.managerId ?? null },
      }),
    ]);

    const licenseStats = await getLicenseStats(tenantId);
    emitToTenant(tenantId, 'employee_status_updated', { id, status: 'EXITED' });
    emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
      licenseStats,
      message: `Employee deactivated (${licenseStats.activeEmployees}/${licenseStats.totalCapacity} licenses assigned).`,
    });
    res.json({ success: true, message: 'Employee deactivated successfully', licenseStats });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/ex/:id/restore
 * Restores an ex-employee back to active status.
 *
 * Handles two cases:
 *  1. TenantUser exists (EXITED / isDeleted) → reactivate it, send password-reset invite
 *  2. No TenantUser (manually added to registry) → create a new INVITED TenantUser, send invite
 */
export async function restoreExEmployee(req, res, next) {
  try {
    console.log('[RESTORE] ▶ Restore endpoint hit');
    console.log('[RESTORE] req.params:', req.params);
    console.log('[RESTORE] req.user:', req.user?.id, req.user?.role);
    console.log('[RESTORE] req.tenantId:', req.tenantId);

    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      console.log('[RESTORE] ✗ Param validation failed:', parsedParams.error.issues);
      return res.status(400).json({ error: 'Invalid record ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const tenantId = req.tenantId;
    console.log('[RESTORE] Parsed ID:', id, '| tenantId:', tenantId);

    // 1. Find the ex-employee registry record strictly within this tenant
    let exRecord = await prisma.exEmployeeRecord.findFirst({
      where: { id, tenantId, isDeleted: false },
      select: { id: true, email: true, firstName: true, lastName: true, designation: true, department: true },
    });

    if (!exRecord) {
      console.log('[RESTORE] ExEmployeeRecord not found, checking TenantUser by ID or email...');
      const tu = await prisma.tenantUser.findFirst({
        where: {
          OR: [{ id }, { email: { equals: id, mode: 'insensitive' } }],
          tenantId,
        },
        select: { id: true, name: true, email: true, designation: true, department: true },
      });
      if (tu) {
        console.log('[RESTORE] Fallback found TenantUser:', tu);
        const nameParts = (tu.name || '').trim().split(/\s+/);
        exRecord = {
          id: tu.id,
          email: tu.email,
          firstName: nameParts[0] || 'Unknown',
          lastName: nameParts.slice(1).join(' ') || nameParts[0] || 'Unknown',
          designation: tu.designation || 'Member',
          department: tu.department || 'General',
          isTenantUserFallback: true,
        };
      }
    }

    console.log('[RESTORE] Resolved ExRecord lookup result:', exRecord);

    if (!exRecord) {
      console.log('[RESTORE] ✗ Ex-Employee record not found for id:', id, 'tenantId:', tenantId);
      return res.status(404).json({ error: 'Ex-Employee record not found' });
    }

    const normalizedEmail = exRecord.email.trim().toLowerCase();
    const restoredName = `${exRecord.firstName} ${exRecord.lastName}`.trim();
    console.log('[RESTORE] Searching TenantUser for email:', normalizedEmail, '| tenantId:', tenantId);

    // 2. Try to find an existing TenantUser (including deleted/exited ones)
    const existingUser = await prisma.tenantUser.findFirst({
      where: {
        email: { equals: normalizedEmail, mode: 'insensitive' },
        tenantId,
      },
      select: { id: true, name: true, email: true, status: true, isDeleted: true },
    });
    console.log('[RESTORE] TenantUser lookup result:', existingUser);

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { companyName: true },
    });
    const companyName = tenant?.companyName || 'your organization';

    let restoredUserId;
    let setupUrl;
    let expiresHours;

    if (existingUser) {
      // ── Case 1: TenantUser exists — reactivate ───────────────────────────
      console.log('[RESTORE] Case 1: Existing TenantUser found — status:', existingUser.status, '| isDeleted:', existingUser.isDeleted);
      if (!existingUser.isDeleted && existingUser.status !== 'EXITED') {
        console.log('[RESTORE] ✗ Already active, rejecting');
        return res.status(409).json({ error: 'This employee is already active and does not need restoration' });
      }

      const result = await prisma.$transaction(async (tx) => {
        console.log('[RESTORE] Checking license availability...');
        await assertLicenseAvailable(tx, tenantId);
        console.log('[RESTORE] License OK, updating TenantUser...');
        await tx.tenantUser.update({
          where: { id: existingUser.id },
          data: { isDeleted: false, status: 'INVITED', mustChangePassword: true },
        });
        console.log('[RESTORE] TenantUser updated, issuing invite token...');
        return issueInvitePasswordToken(tx, existingUser.id);
      });

      restoredUserId = existingUser.id;
      setupUrl = result.setupUrl;
      expiresHours = result.expiresHours;
      console.log('[RESTORE] Case 1 complete. Setup URL generated:', !!setupUrl);
    } else {
      // ── Case 2: No TenantUser — create a fresh one ────────────────────────
      console.log('[RESTORE] Case 2: No TenantUser found — creating new INVITED user for:', normalizedEmail);
      const initialPlaceholder = 'INVITED_NO_PASS_' + crypto.randomBytes(16).toString('hex');
      const passwordHash = await bcrypt.hash(initialPlaceholder, 10);

      const result = await prisma.$transaction(async (tx) => {
        await assertLicenseAvailable(tx, tenantId);

        const u = await tx.tenantUser.create({
          data: {
            tenantId,
            email: normalizedEmail,
            passwordHash,
            name: restoredName,
            role: 'EMPLOYEE',
            status: 'INVITED',
            mustChangePassword: true,
            designation: exRecord.designation || 'Member',
            department: exRecord.department || 'General',
          },
        });

        const tokenData = await issueInvitePasswordToken(tx, u.id);
        console.log('[RESTORE] Case 2 TenantUser created:', u.id, '| invite token issued:', !!tokenData.setupUrl);
        return { userId: u.id, ...tokenData };
      });

      restoredUserId = result.userId;
      setupUrl = result.setupUrl;
      expiresHours = result.expiresHours;
    }

    // Soft-delete the ExEmployeeRecord so it leaves the Ex-Employees tab
    if (!exRecord.isTenantUserFallback) {
      await prisma.exEmployeeRecord.update({
        where: { id: exRecord.id },
        data: { isDeleted: true },
      }).catch((err) => console.warn('[RESTORE] Non-critical: Failed to soft-delete ExEmployeeRecord:', err.message));
    }

    // 3. Send password-setup invitation email
    console.log('[RESTORE] Sending restore email to:', normalizedEmail);
    const { html, text } = renderInvitationEmail({
      setupUrl,
      expiresHours,
      name: restoredName,
      companyName,
      email: normalizedEmail,
    });

    await sendMail({
      to: normalizedEmail,
      subject: `Your account has been restored — Set Your Password | ${companyName}`,
      text,
      html,
      event: 'EMPLOYEE_INVITED',
    }).catch((err) => console.warn('[RESTORE] Failed to send restore email:', err.message));

    const licenseStats = await getLicenseStats(tenantId);
    emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
      licenseStats,
      message: `${restoredName} restored (${licenseStats.activeEmployees}/${licenseStats.totalCapacity} licenses assigned).`,
    });
    checkAndNotifyLowLicenseCapacity(tenantId).catch((err) =>
      console.warn('[LICENSE] Low capacity check failed:', err.message)
    );
    console.log('[RESTORE] ✓ Restore complete for:', restoredName, '| userId:', restoredUserId);

    // 4. Real-time update
    emitToTenant(tenantId, 'employee_status_updated', { id: restoredUserId, status: 'INVITED' });

    res.json({
      message: `${restoredName} has been restored successfully. A password setup link has been sent to ${normalizedEmail}.`,
      restoredUserId,
      licenseStats,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: err.code || undefined,
        details: err.details || undefined,
      });
    }
    next(err);
  }
}


export async function deleteExEmployee(req, res, next) {
  try {
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const tenantId = req.tenantId;

    const record = await prisma.exEmployeeRecord.findFirst({
      where: { id, tenantId },
    });

    if (!record) {
      return res.status(404).json({ error: 'Ex-Employee record not found' });
    }

    await prisma.exEmployeeRecord.update({
      where: { id },
      data: { isDeleted: true },
    });

    res.json({ success: true, message: 'Ex-Employee record soft-deleted successfully' });
  } catch (err) {
    next(err);
  }
}

export async function deleteNonJoiner(req, res, next) {
  try {
    const parsedParams = employeeIdOnlyParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid employee ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const tenantId = req.tenantId;

    const record = await prisma.nonJoinerRecord.findFirst({
      where: { id, tenantId },
    });

    if (!record) {
      return res.status(404).json({ error: 'Non-Joiner record not found' });
    }

    await prisma.nonJoinerRecord.update({
      where: { id },
      data: { isDeleted: true },
    });

    res.json({ success: true, message: 'Non-Joiner record soft-deleted successfully' });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/employees/:id/handover-status
 * Returns real-time status of an employee's pending handover / exit tasks.
 */
export async function getEmployeeHandoverStatus(req, res, next) {
  try {
    const { id } = req.params;
    const tenantId = req.tenantId;

    const pendingHandoverGoals = await prisma.goal.findMany({
      where: {
        tenantId,
        status: { not: 'COMPLETED' },
        OR: [
          { employeeId: id },
          { assignments: { some: { employeeId: id } } },
        ],
        AND: [
          {
            OR: [
              { isHandoverGoal: true },
              { category: { contains: 'Handover', mode: 'insensitive' } },
              { category: { contains: 'Exit', mode: 'insensitive' } },
            ],
          },
        ],
      },
      select: {
        id: true,
        title: true,
        progress: true,
        dueDate: true,
        category: true,
        status: true,
        handoverType: true,
        targetDepartment: true,
      },
    });

    const isLeadership = ['SUPER_ADMIN', 'ADMIN', 'HR', 'CMD'].includes(req.user?.role);

    res.json({
      employeeId: id,
      pendingCount: pendingHandoverGoals.length,
      hasPendingHandover: pendingHandoverGoals.length > 0,
      canOverride: isLeadership,
      pendingGoals: pendingHandoverGoals.map((g) => ({
        id: g.id,
        title: g.title,
        progress: g.progress,
        dueDate: g.dueDate ? g.dueDate.toISOString().split('T')[0] : null,
        category: g.category,
        status: g.status,
        handoverType: g.handoverType,
        targetDepartment: g.targetDepartment,
      })),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH / POST /employees/:id/verify
 * HR marks an employee profile as verified.
 * Transitions verificationStatus to 'VERIFIED', sets isVerified to true,
 * stamps verifiedAt and verifiedBy.
 */
export async function verifyEmployee(req, res, next) {
  try {
    const { id } = req.params;
    const employee = await prisma.tenantUser.findFirst({
      where: { id, tenantId: req.tenantId, isDeleted: false },
    });
    if (!employee) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    if (employee.status === 'EXITED') {
      return res.status(400).json({ error: 'Cannot verify an employee who has already exited the company' });
    }

    const verified = await prisma.tenantUser.update({
      where: { id },
      data: {
        status: 'ACTIVE',
        isVerified: true,
        verificationStatus: 'VERIFIED',
        verifiedAt: new Date(),
        verifiedBy: req.user.id,
      },
    });

    // Notify via Socket.io
    try {
      emitToTenant(req.tenantId, 'employee_status_updated', {
        id: verified.id,
        status: verified.status,
        verificationStatus: 'VERIFIED',
        isVerified: true,
        // Mask first 6 characters of PAN in broadcast to avoid PII network leakage
        pan: verified.pan && verified.pan.length === 10 ? `XXXXXX${verified.pan.slice(6)}` : verified.pan,
        name: verified.name,
      });
    } catch (e) {
      console.warn('Socket emit error in verifyEmployee:', e.message);
    }

    res.json({
      message: 'Employee record verified successfully',
      employee: verified,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/employees/ex/:id/refcheck-pdf
 * Generates an official Reference Check & Verified Profile Dossier PDF for an ex-employee.
 */
export async function generateExEmployeeRefCheckPdf(req, res, next) {
  try {
    const { id } = req.params;
    const tenantId = req.tenantId;

    const [exRecord, tenant] = await Promise.all([
      prisma.exEmployeeRecord.findFirst({
        where: { id, tenantId, isDeleted: false },
      }),
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { companyName: true },
      }),
    ]);

    if (!exRecord) {
      return res.status(404).json({ error: 'Ex-employee record not found' });
    }

    // Find any attached work history from TenantUser matching email
    const originalUser = await prisma.tenantUser.findFirst({
      where: { email: exRecord.email, tenantId },
      include: { workHistory: true },
    });

    const pdfData = {
      companyName: tenant?.companyName || 'UEIBI Organization',
      employeeName: `${exRecord.firstName} ${exRecord.lastName}`,
      employeeId: originalUser?.employeeId || exRecord.id,
      designation: exRecord.designation,
      department: exRecord.department,
      joinDate: exRecord.serviceStart,
      lastWorkingDay: exRecord.serviceEnd,
      exitReason: exRecord.exitReason || 'Relieved',
      pan: exRecord.pan || originalUser?.pan || null,
      conductValue: exRecord.conductValue || 'Good',
      techRating: exRecord.techRating || 8,
      attitudeRating: exRecord.attitudeRating || 8,
      feedback: exRecord.feedback || '',
      workHistory: originalUser?.workHistory || [],
      authorizedSignatory: req.user.name || 'HR Department',
    };

    const pdfUrl = await generateReferenceCheckProfile(pdfData);

    res.json({
      message: 'Reference check & verified profile dossier generated successfully',
      pdfUrl,
    });
  } catch (err) {
    next(err);
  }
}


/**
 * GET /api/employees/license-retraction-quote
 * Returns real-time quota, max retractable seats, pro-rata rate, and wallet credit estimate.
 */
export async function getRetractionQuote(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const quote = await calculateLicenseRetractionQuote(tenantId);
    res.json(quote);
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/retract-licenses
 * Allows Finance / Leadership to retract unused licenses and convert their prorated
 * value into wallet credit balance redeemable against upcoming renewal.
 */
export async function retractLicenses(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { seats, reason, idempotencyKey } = req.body;
    const result = await retractUnusedLicenses({
      tenantId,
      seatsToRetract: seats,
      actor: req.user,
      reason,
      idempotencyKey,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/release-license
 * Releases either an active/invited employee's license (making it available for reassignment or converting to wallet)
 * or purchased unused capacity into wallet credit, enforcing annual release limits and full audit logging.
 */
export async function releaseLicenseHandler(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const parsed = releaseLicenseSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues?.[0]?.message || 'Validation failed', details: parsed.error.issues });
    }

    const { mode, employeeId, employeeIds, seats, reason, idempotencyKey } = parsed.data;
    if (mode === 'CAPACITY_WALLET_CREDIT') {
      const result = await retractUnusedLicenses({
        tenantId,
        seatsToRetract: seats || 1,
        actor: req.user,
        reason,
        idempotencyKey,
      });
      return res.json(result);
    }

    const targetEmployeeIds = Array.isArray(employeeIds) && employeeIds.length > 0
      ? employeeIds
      : (employeeId ? [employeeId] : []);

    const result = targetEmployeeIds.length === 1 && !employeeIds?.length
      ? await releaseEmployeeLicense({
          tenantId,
          employeeId: targetEmployeeIds[0],
          mode,
          reason,
          actor: req.user,
          idempotencyKey,
        })
      : await releaseMultipleEmployeeLicenses({
          tenantId,
          employeeIds: targetEmployeeIds,
          mode,
          reason,
          actor: req.user,
          idempotencyKey,
        });
    return res.json(result);
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/employees/released-licenses
 * Lists complete license release history along with annual release stats & dynamic policy.
 */
export async function listReleasedLicensesHandler(req, res, next) {
  try {
    const { year, type, search } = req.query || {};
    const data = await listTenantLicenseReleases(req.tenantId, {
      year,
      releaseType: type,
      search,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/employees/wallet
 * Returns company wallet credit balance, ledger transaction history, and live stats.
 */
export async function getWalletSummary(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const wallet = await getTenantWalletSummary(tenantId);
    res.json(wallet);
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/renew-order
 * Calculates annual renewal total (after wallet credit deduction) and creates Razorpay order if payable > 0.
 */
export async function createTenantRenewalOrder(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { useWalletCredit = true } = req.body || {};
    const now = new Date();

    const [policy, tenant, activeCount] = await Promise.all([
      getTenantReleasePolicy(tenantId),
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { licenseLimit: true, creditBalance: true, planEndsAt: true },
      }),
      prisma.tenantUser.count({
        where: { tenantId, isDeleted: false, status: { in: ['ACTIVE', 'INVITED'] } },
      }),
    ]);

    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found.' });
    }

    const seatCount = Math.max(tenant.licenseLimit || 10, activeCount);
    const { annualUnitPrice } = await getLicenseTerm(tenantId, { now });
    const subtotal = round2(seatCount * annualUnitPrice);
    const gstRate = 0.18;
    const gstAmount = round2(subtotal * gstRate);
    const grossTotal = round2(subtotal + gstAmount);

    const availableCredit = Number(tenant.creditBalance || 0);
    const creditToRedeem = (useWalletCredit && policy.allowWalletRenewalRedemption)
      ? round2(Math.min(availableCredit, grossTotal))
      : 0;
    const netPayable = round2(grossTotal - creditToRedeem);

    if (netPayable <= 0) {
      return res.json({
        onlinePaymentAvailable: false,
        fullyCoveredByWallet: true,
        seatCount,
        annualUnitPrice,
        subtotal,
        gstAmount,
        grossTotal,
        creditToRedeem,
        netPayable: 0,
        availableCredit,
      });
    }

    if (!onlinePaymentConfigured()) {
      return res.json({
        onlinePaymentAvailable: false,
        seatCount,
        annualUnitPrice,
        subtotal,
        gstAmount,
        grossTotal,
        creditToRedeem,
        netPayable,
        availableCredit,
      });
    }

    const rzp = getRazorpayClient();
    const amountPaise = Math.max(100, Math.round(netPayable * 100));
    const order = await rzp.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: `ren_${tenantId.slice(-8)}_${Date.now()}`,
      notes: {
        type: 'TENANT_SUBSCRIPTION_RENEWAL',
        tenantId,
        userId: req.user.id,
        seatCount: String(seatCount),
        creditToRedeem: String(creditToRedeem),
      },
    });

    return res.json({
      onlinePaymentAvailable: true,
      mode: env.razorpayKeyId.startsWith('rzp_test_') ? 'test' : 'live',
      keyId: env.razorpayKeyId,
      orderId: order.id,
      amountPaise: order.amount,
      currency: order.currency,
      seatCount,
      annualUnitPrice,
      subtotal,
      gstAmount,
      grossTotal,
      creditToRedeem,
      netPayable,
      availableCredit,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/employees/renew-subscription
 * Allows Finance / Leadership to process annual renewal, automatically applying available
 * wallet credit balance towards the renewal bill and verifying Razorpay proof when provided.
 */
export async function renewTenantSubscription(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const {
      paymentMethod = 'ONLINE',
      paymentRef,
      notes,
      useWalletCredit = true,
      isPaid,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body || {};
    const now = new Date();

    const hasRazorpayProof = Boolean(razorpay_order_id || razorpay_payment_id || razorpay_signature);
    let verifiedOrder = null;
    if (hasRazorpayProof) {
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ error: 'Incomplete Razorpay payment verification payload.' });
      }
      if (!onlinePaymentConfigured()) {
        return res.status(503).json({ error: 'Razorpay is not configured on this server.' });
      }
      const expectedSig = crypto
        .createHmac('sha256', env.razorpayKeySecret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');
      if (expectedSig !== razorpay_signature) {
        return res.status(400).json({ error: 'Invalid payment signature. Renewal aborted.' });
      }
      const rzp = getRazorpayClient();
      const order = await rzp.orders.fetch(razorpay_order_id);
      if (!order || order.notes?.tenantId !== tenantId) {
        return res.status(403).json({ error: 'Payment order does not belong to this organization.' });
      }
      if (order.status !== 'paid' && Number(order.amount_paid || 0) < Number(order.amount || 0)) {
        const paymentObj = await rzp.payments.fetch(razorpay_payment_id);
        if (!paymentObj || paymentObj.order_id !== razorpay_order_id || !['captured', 'authorized'].includes(paymentObj.status)) {
          return res.status(400).json({ error: 'Payment has not completed capture in Razorpay.' });
        }
      }
      verifiedOrder = order;
    }

    const effectiveRef = (razorpay_payment_id || paymentRef || '').trim();
    if (effectiveRef) {
      const existingPayment = await prisma.payment.findFirst({
        where: { tenantId, reference: effectiveRef },
        include: { invoice: true },
      });
      if (existingPayment) {
        const stats = await getLicenseStats(tenantId);
        return res.json({
          success: true,
          alreadyProcessed: true,
          message: `Renewal payment ${effectiveRef} was already processed (Invoice ${existingPayment.invoice?.invoiceNumber || ''}).`,
          invoiceNumber: existingPayment.invoice?.invoiceNumber || null,
          licenseStats: stats,
        });
      }
    }

    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT "id" FROM "tenants" WHERE "id" = $1 FOR UPDATE', tenantId);

      const [policy, tenant, activeCount] = await Promise.all([
        getTenantReleasePolicy(tenantId, { client: tx }),
        tx.tenant.findUnique({
          where: { id: tenantId },
          include: {
            registration: { select: { gstin: true, gstAddress: true, email: true } },
            subscriptions: {
              where: { state: 'ACTIVE' },
              orderBy: { startsAt: 'desc' },
              take: 1,
            },
          },
        }),
        tx.tenantUser.count({
          where: { tenantId, isDeleted: false, status: { in: ['ACTIVE', 'INVITED'] } },
        }),
      ]);

      if (!tenant) {
        throw Object.assign(new Error('Tenant not found.'), { statusCode: 404 });
      }

      const activeSub = tenant.subscriptions?.[0] || null;
      const seatCount = Math.max(tenant.licenseLimit || 10, activeCount);
      const { annualUnitPrice } = await getLicenseTerm(tenantId, { client: tx, now });
      const subtotal = round2(seatCount * annualUnitPrice);
      const gstRate = 0.18;
      const gstAmount = round2(subtotal * gstRate);
      const grossTotal = round2(subtotal + gstAmount);

      const availableCredit = Number(tenant.creditBalance || 0);
      const creditToRedeem = (useWalletCredit && policy.allowWalletRenewalRedemption)
        ? round2(Math.min(availableCredit, grossTotal))
        : 0;
      const netPayable = round2(grossTotal - creditToRedeem);
      const newCreditBalance = round2(availableCredit - creditToRedeem);

      if (verifiedOrder && netPayable > 0 && Number(verifiedOrder.amount || 0) < Math.round(netPayable * 100) - 100) {
        throw Object.assign(new Error('Paid Razorpay order amount does not match net renewal payable amount.'), { statusCode: 400 });
      }

      const currentEnd = activeSub?.endsAt || tenant.planEndsAt;
      const startsAt = (currentEnd && new Date(currentEnd) > now) ? new Date(currentEnd) : now;
      const endsAt = addMonths(startsAt, 12);

      // 1. Update tenant credit balance and planEndsAt
      await tx.tenant.update({
        where: { id: tenantId },
        data: {
          licenseLimit: seatCount,
          planEndsAt: endsAt,
          creditBalance: newCreditBalance,
        },
      });

      // 2. Mark old subscription EXPIRED and create new term
      if (activeSub) {
        await tx.subscription.update({
          where: { id: activeSub.id },
          data: { state: 'EXPIRED' },
        });
      }

      const renewedSub = await tx.subscription.create({
        data: {
          tenantId,
          packageName: `${seatCount} Licenses (Annual Renewal)`,
          seatCount,
          state: 'ACTIVE',
          startsAt,
          endsAt,
          renewedFromId: activeSub?.id || null,
        },
      });

      // 3. Generate invoice with unique financial-year invoice number
      const isFullyCovered = netPayable === 0;
      const markPaid = Boolean(isPaid || hasRazorpayProof || (paymentRef && String(paymentRef).trim().length > 0));
      const activeTpl = await defaultTemplateVersion(tx);

      const invRecord = await withInvoiceNumber(
        (invoiceNumber) => tx.invoice.create({
          data: {
            invoiceNumber,
            tenantId,
            subscriptionId: renewedSub.id,
            templateVersionId: activeTpl?.id || null,
            state: (isFullyCovered || markPaid) ? 'PAID' : 'ISSUED',
            billToName: tenant.companyName || 'Corporate Client',
            billToGstin: tenant.registration?.gstin || null,
            billToAddress: tenant.gstAddress || tenant.registration?.gstAddress || null,
            billToEmail: req.user.email,
            city: tenant.city || null,
            bdmName: tenant.bdmName || null,
            issuedAt: now,
            dueAt: now,
            paymentDate: (isFullyCovered || markPaid) ? now : null,
            currency: 'INR',
            quantity: seatCount,
            unitPrice: annualUnitPrice,
            subtotalAmount: subtotal,
            discountAmount: 0,
            creditRedeemed: creditToRedeem,
            gstRate,
            gstAmount,
            totalAmount: netPayable,
            amountPaid: (netPayable > 0 && markPaid) ? netPayable : 0,
            notes: `Annual Subscription Renewal (${seatCount} seats). ${creditToRedeem > 0 ? `Wallet credit redeemed: ₹${creditToRedeem.toFixed(2)}. ` : ''}${notes || ''}`,
          },
        }),
        { client: tx, at: now }
      );

      // 4. Record wallet transaction if credit was redeemed
      if (creditToRedeem > 0) {
        await tx.walletTransaction.create({
          data: {
            tenantId,
            type: 'RENEWAL_REDEMPTION',
            amount: -creditToRedeem,
            balanceAfter: newCreditBalance,
            description: `Wallet credit redeemed against Annual Renewal Invoice ${invRecord.invoiceNumber}`,
            referenceId: invRecord.id,
            createdById: req.user.id,
          },
        });
      }

      // 5. If net payable > 0 and marked/verified paid, record payment
      const finalPaymentRef = effectiveRef || `RENEW-${Date.now().toString(36).toUpperCase()}`;
      if (netPayable > 0 && markPaid) {
        await tx.payment.create({
          data: {
            invoiceId: invRecord.id,
            tenantId,
            amount: netPayable,
            method: hasRazorpayProof
              ? 'ONLINE'
              : (['UPI', 'CHEQUE', 'BANK_TRANSFER'].includes(paymentMethod) ? paymentMethod : 'ONLINE'),
            reference: finalPaymentRef,
            recordedById: req.user.id,
            receivedAt: now,
          },
        });
      }

      return {
        generatedInvoiceNumber: invRecord.invoiceNumber,
        seatCount,
        grossTotal,
        creditToRedeem,
        netPayable,
        newCreditBalance,
        endsAt,
      };
    });

    const stats = await getLicenseStats(tenantId);

    emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
      licenseStats: stats,
      message: `Annual subscription renewed for ${outcome.seatCount} seats until ${outcome.endsAt.toISOString().split('T')[0]}.`,
    });

    if (outcome.creditToRedeem > 0) {
      emitToTenant(tenantId, 'WALLET_BALANCE_UPDATED', {
        creditBalance: outcome.newCreditBalance,
      });
    }

    res.json({
      success: true,
      message: `Annual subscription successfully renewed for ${outcome.seatCount} seats until ${outcome.endsAt.toISOString().split('T')[0]}. ${outcome.creditToRedeem > 0 ? `₹${outcome.creditToRedeem.toLocaleString('en-IN')} wallet credit redeemed. ` : ''}Invoice ${outcome.generatedInvoiceNumber} generated.`,
      invoiceNumber: outcome.generatedInvoiceNumber,
      seatCount: outcome.seatCount,
      grossTotal: outcome.grossTotal,
      creditRedeemed: outcome.creditToRedeem,
      netPayable: outcome.netPayable,
      newWalletBalance: outcome.newCreditBalance,
      renewalDate: outcome.endsAt,
      licenseStats: stats,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    next(err);
  }
}
