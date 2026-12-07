import { prisma } from '../lib/prisma.js';
import { emitToTenant } from '../lib/socket.js';
import { checkUserPermission } from '../services/permission.service.js';
import { canActorReviewTargetUser } from '../services/profileApproval.service.js';

export const SECTION_LABELS = {
  basic_info: 'Basic Information',
  contact_details: 'Contact Details',
  emergency_contact: 'Emergency Contact',
  addresses: 'Addresses',
  identification_ids: 'Identification & Official IDs',
  bank_details: 'Bank Details',
  nominee_details: 'Nominee Details',
  education: 'Education',
  certification: 'Certification',
  employment: 'Previous Employment',
};

const SECTION_TO_PAGE_KEY = {
  basic_info: 'personal_info',
  contact_details: 'personal_info',
  emergency_contact: 'personal_info',
  addresses: 'personal_info',
  identification_ids: 'personal_info',
  bank_details: 'personal_info',
  nominee_details: 'personal_info',
  education: 'education_certification',
  certification: 'education_certification',
  employment: 'employment',
};

const HR_TOP_ROW_FORBIDDEN = new Set([
  'name',
  'employeeId',
  'designation',
  'department',
  'email',
  'officeLocation',
  'joinDate',
  'managerId',
  'empType',
  'band',
  'confirmationDate',
  'probationPeriodMonths',
  'role',
  'status',
]);

const HR_REVIEW_ROLES = ['SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'];
const ELEVATED_BYPASS_SCOPE = ['SUPER_ADMIN', 'ADMIN'];

function isMaskedPlaceholder(val) {
  if (!val) return false;
  const s = String(val).trim();
  return s.includes('*') || /^X{4,}/i.test(s) || /^•{4,}/.test(s);
}

function isoDate(v) {
  if (!v) return '';
  return new Date(v).toISOString().slice(0, 10);
}

function computeCertStatus(noExpiry, expiryDate) {
  if (noExpiry || !expiryDate) return 'NO_EXPIRY';
  const todayStr = new Date().toISOString().slice(0, 10);
  return new Date(expiryDate).toISOString().slice(0, 10) < todayStr ? 'EXPIRED' : 'VALID';
}

async function assertCanReviewEmployee(req, employee) {
  const res = await canActorReviewTargetUser(req, employee);
  if (!res.allowed) {
    const err = new Error(res.error);
    err.statusCode = res.statusCode || 403;
    if (res.code) err.code = res.code;
    throw err;
  }
}

async function notifyTenantHrUsers(tenantId, senderId, employee, sectionLabel, requestId) {
  const hrUsers = await prisma.tenantUser.findMany({
    where: {
      tenantId,
      isDeleted: false,
      status: { not: 'EXITED' },
      role: { in: ['SUPER_ADMIN', 'ADMIN', 'HR'] },
      id: { not: employee.id },
    },
    select: { id: true },
  });
  if (hrUsers.length === 0) return;

  await prisma.notification.createMany({
    data: hrUsers.map((hr) => ({
      tenantId,
      recipientId: hr.id,
      senderId,
      type: 'PROFILE_CHANGE_REQUESTED',
      title: `Profile Change Pending HR Approval`,
      body: `${employee.name} submitted updates to ${sectionLabel} for HR review.`,
      entityType: 'PROFILE',
      entityId: requestId,
    })),
  });
}

function validateAndSanitizeChangePayload(section, action, rawValues, targetUser, existingChild) {
  const raw = rawValues && typeof rawValues === 'object' ? rawValues : {};
  const forbidden = Object.keys(raw).find((k) => HR_TOP_ROW_FORBIDDEN.has(k));
  if (forbidden && !['education', 'employment'].includes(section)) {
    throw Object.assign(new Error(`Field '${forbidden}' is managed directly by HR.`), { statusCode: 403 });
  }

  if (section === 'basic_info') {
    const keys = ['dob', 'gender', 'maritalStatus', 'bloodGroup', 'nationality'];
    const oldValues = {};
    const newValues = {};
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(raw, k)) {
        const cur = k === 'dob' ? isoDate(targetUser.dob) : (targetUser[k] || '');
        const nxt = raw[k] ? String(raw[k]).trim() : '';
        if (k === 'dob' && nxt && nxt > new Date().toISOString().slice(0, 10)) {
          throw Object.assign(new Error('Date of birth cannot be in the future.'), { statusCode: 400 });
        }
        if (nxt !== cur) {
          oldValues[k] = cur;
          newValues[k] = nxt;
        }
      }
    }
    return { oldValues, newValues };
  }

  if (section === 'contact_details') {
    const keys = ['personalEmail', 'phone', 'alternatePhone'];
    const oldValues = {};
    const newValues = {};
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(raw, k)) {
        const cur = targetUser[k] || '';
        const nxt = k === 'personalEmail' ? String(raw[k] || '').trim().toLowerCase() : String(raw[k] || '').trim();
        if (k === 'personalEmail' && nxt && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nxt)) {
          throw Object.assign(new Error('Enter a valid personal email address.'), { statusCode: 400 });
        }
        if ((k === 'phone' || k === 'alternatePhone') && nxt) {
          const digits = nxt.replace(/\D/g, '');
          if (digits.length < 7 || digits.length > 15) {
            throw Object.assign(new Error(`${k} must contain 7 to 15 digits.`), { statusCode: 400 });
          }
        }
        if (nxt !== cur) {
          oldValues[k] = cur;
          newValues[k] = nxt;
        }
      }
    }
    return { oldValues, newValues };
  }

  if (section === 'emergency_contact') {
    const keys = ['emergencyContactRelation', 'emergencyContactName', 'emergencyContactPhone'];
    const oldValues = {};
    const newValues = {};
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(raw, k)) {
        const cur = targetUser[k] || '';
        const nxt = String(raw[k] || '').trim();
        if (nxt !== cur) {
          oldValues[k] = cur;
          newValues[k] = nxt;
        }
      }
    }
    return { oldValues, newValues };
  }

  if (section === 'addresses') {
    const keys = [
      'presentAddressLine1', 'presentAddressLine2', 'presentCity', 'presentState', 'presentPincode',
      'sameAsPresentAddress',
      'permanentAddressLine1', 'permanentAddressLine2', 'permanentCity', 'permanentState', 'permanentPincode',
    ];
    const normalized = { ...raw };
    if (normalized.sameAsPresentAddress) {
      normalized.permanentAddressLine1 = normalized.presentAddressLine1 ?? '';
      normalized.permanentAddressLine2 = normalized.presentAddressLine2 ?? '';
      normalized.permanentCity = normalized.presentCity ?? '';
      normalized.permanentState = normalized.presentState ?? '';
      normalized.permanentPincode = normalized.presentPincode ?? '';
    }
    const oldValues = {};
    const newValues = {};
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(normalized, k)) {
        const cur = k === 'sameAsPresentAddress' ? Boolean(targetUser[k]) : (targetUser[k] || '');
        const nxt = k === 'sameAsPresentAddress' ? Boolean(normalized[k]) : String(normalized[k] || '').trim();
        if ((k === 'presentPincode' || k === 'permanentPincode') && nxt && !/^\d{6}$/.test(nxt)) {
          throw Object.assign(new Error(`${k} must be 6 digits.`), { statusCode: 400 });
        }
        if (nxt !== cur) {
          oldValues[k] = cur;
          newValues[k] = nxt;
        }
      }
    }
    return { oldValues, newValues };
  }

  if (section === 'identification_ids') {
    const keys = ['pan', 'aadhaar', 'uan', 'pfNumber', 'esic'];
    const oldValues = {};
    const newValues = {};
    for (const k of keys) {
      if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
      const val = String(raw[k] || '').trim();
      if (!val || isMaskedPlaceholder(val)) continue; // Ignore blank / untouched masked values
      const normalized = k === 'pan' ? val.toUpperCase() : k === 'aadhaar' ? val.replace(/[\s-]/g, '') : val;
      if (k === 'pan' && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(normalized)) {
        throw Object.assign(new Error('PAN must follow format ABCDE1234F.'), { statusCode: 400 });
      }
      if (k === 'aadhaar' && (!/^\d{12}$/.test(normalized) || /^(\d)\1{11}$/.test(normalized))) {
        throw Object.assign(new Error('Aadhaar must be a valid 12-digit number.'), { statusCode: 400 });
      }
      if (k === 'uan' && !/^\d{12}$/.test(normalized)) {
        throw Object.assign(new Error('UAN must be 12 digits.'), { statusCode: 400 });
      }
      const cur = targetUser[k] || '';
      if (normalized !== cur) {
        oldValues[k] = cur;
        newValues[k] = normalized;
      }
    }
    return { oldValues, newValues };
  }

  if (section === 'bank_details') {
    const curBank = targetUser.bankDetails || {};
    const bankName = String(raw.bankName || curBank.bankName || '').trim();
    const rawAcct = String(raw.accountNumber || '').trim();
    const rawIfsc = String(raw.ifscCode || '').trim().toUpperCase();
    const branchName = Object.prototype.hasOwnProperty.call(raw, 'branchName')
      ? String(raw.branchName || '').trim()
      : (curBank.branchName || '');

    const accountNumber = (!rawAcct || isMaskedPlaceholder(rawAcct)) ? (curBank.accountNumber || '') : rawAcct;
    const ifscCode = (!rawIfsc || isMaskedPlaceholder(rawIfsc)) ? (curBank.ifscCode || '') : rawIfsc;

    if (!bankName || !accountNumber || !ifscCode) {
      throw Object.assign(new Error('Bank name, account number, and IFSC code are required.'), { statusCode: 400 });
    }
    if (!/^\d{9,18}$/.test(accountNumber)) {
      throw Object.assign(new Error('Account number must be 9 to 18 digits.'), { statusCode: 400 });
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscCode)) {
      throw Object.assign(new Error('IFSC code must look like SBIN0001234.'), { statusCode: 400 });
    }

    const oldValues = {};
    const newValues = {};
    const candidates = { bankName, accountNumber, ifscCode, branchName };
    for (const [k, nxt] of Object.entries(candidates)) {
      const cur = curBank[k] || '';
      if (nxt !== cur) {
        oldValues[k] = cur;
        newValues[k] = nxt;
      }
    }
    return { oldValues, newValues };
  }

  if (section === 'nominee_details') {
    if (action === 'DELETE') {
      if (!existingChild) throw Object.assign(new Error('Nominee record not found.'), { statusCode: 404 });
      return {
        oldValues: {
          name: existingChild.name,
          relationship: existingChild.relationship,
          dob: isoDate(existingChild.dob),
          contactNumber: existingChild.contactNumber || '',
          address: existingChild.address || '',
        },
        newValues: { _deleted: true },
      };
    }
    const next = {
      name: String(raw.name || '').trim(),
      relationship: String(raw.relationship || '').trim(),
      dob: raw.dob ? String(raw.dob).trim() : '',
      contactNumber: String(raw.contactNumber || '').trim(),
      address: String(raw.address || '').trim(),
    };
    if (!next.name || !next.relationship) {
      throw Object.assign(new Error('Nominee name and relationship are required.'), { statusCode: 400 });
    }
    const oldValues = existingChild
      ? {
          name: existingChild.name,
          relationship: existingChild.relationship,
          dob: isoDate(existingChild.dob),
          contactNumber: existingChild.contactNumber || '',
          address: existingChild.address || '',
        }
      : {};
    return { oldValues, newValues: next };
  }

  if (section === 'education') {
    if (action === 'DELETE') {
      if (!existingChild) throw Object.assign(new Error('Education record not found.'), { statusCode: 404 });
      return {
        oldValues: {
          qualification: existingChild.qualification,
          institutionName: existingChild.institutionName,
          specialization: existingChild.specialization || '',
          passingYear: existingChild.passingYear || '',
          resultType: existingChild.resultType || 'CGPA',
          percentageCgpa: existingChild.percentageCgpa || '',
        },
        newValues: { _deleted: true },
      };
    }
    const next = {
      qualification: String(raw.qualification || '').trim(),
      institutionName: String(raw.institutionName || '').trim(),
      specialization: String(raw.specialization || '').trim(),
      passingYear: String(raw.passingYear || '').trim(),
      resultType: ['Percentage', 'CGPA', 'Grade'].includes(raw.resultType) ? raw.resultType : 'CGPA',
      percentageCgpa: String(raw.percentageCgpa || '').trim(),
      documentUrl: String(raw.documentUrl || '').trim(),
      documentName: String(raw.documentName || '').trim(),
    };
    if (!next.qualification || !next.institutionName) {
      throw Object.assign(new Error('Qualification and institution are required.'), { statusCode: 400 });
    }
    const oldValues = existingChild
      ? {
          qualification: existingChild.qualification,
          institutionName: existingChild.institutionName,
          specialization: existingChild.specialization || '',
          passingYear: existingChild.passingYear || '',
          resultType: existingChild.resultType || 'CGPA',
          percentageCgpa: existingChild.percentageCgpa || '',
          documentUrl: existingChild.documentUrl || '',
          documentName: existingChild.documentName || '',
        }
      : {};
    return { oldValues, newValues: next };
  }

  if (section === 'certification') {
    if (action === 'DELETE') {
      if (!existingChild) throw Object.assign(new Error('Certification not found.'), { statusCode: 404 });
      return {
        oldValues: {
          name: existingChild.name,
          issuingOrganization: existingChild.issuingOrganization,
          issueDate: isoDate(existingChild.issueDate),
          expiryDate: isoDate(existingChild.expiryDate),
          noExpiry: Boolean(existingChild.noExpiry),
          credentialId: existingChild.credentialId || '',
        },
        newValues: { _deleted: true },
      };
    }
    const hasNoExpiry = Boolean(raw.noExpiry) || !raw.expiryDate;
    const next = {
      name: String(raw.name || '').trim(),
      issuingOrganization: String(raw.issuingOrganization || '').trim(),
      issueDate: raw.issueDate ? String(raw.issueDate).trim() : '',
      expiryDate: hasNoExpiry ? '' : String(raw.expiryDate || '').trim(),
      noExpiry: hasNoExpiry,
      credentialId: String(raw.credentialId || '').trim(),
      documentUrl: String(raw.documentUrl || '').trim(),
      documentName: String(raw.documentName || '').trim(),
    };
    if (!next.name || !next.issuingOrganization) {
      throw Object.assign(new Error('Certification name and issuing organization are required.'), { statusCode: 400 });
    }
    const oldValues = existingChild
      ? {
          name: existingChild.name,
          issuingOrganization: existingChild.issuingOrganization,
          issueDate: isoDate(existingChild.issueDate),
          expiryDate: isoDate(existingChild.expiryDate),
          noExpiry: Boolean(existingChild.noExpiry),
          credentialId: existingChild.credentialId || '',
          documentUrl: existingChild.documentUrl || '',
          documentName: existingChild.documentName || '',
        }
      : {};
    return { oldValues, newValues: next };
  }

  if (section === 'employment') {
    if (action === 'DELETE') {
      if (!existingChild) throw Object.assign(new Error('Employment record not found.'), { statusCode: 404 });
      return {
        oldValues: {
          companyName: existingChild.companyName,
          designation: existingChild.designation,
          reportingManager: existingChild.reportingManager || '',
          startDate: isoDate(existingChild.startDate),
          endDate: isoDate(existingChild.endDate),
        },
        newValues: { _deleted: true },
      };
    }
    const next = {
      companyName: String(raw.companyName || '').trim(),
      companyWebsite: String(raw.companyWebsite || '').trim(),
      companyAddress: String(raw.companyAddress || '').trim(),
      designation: String(raw.designation || '').trim(),
      department: String(raw.department || '').trim(),
      empType: String(raw.empType || 'PERMANENT').trim(),
      reportingManager: String(raw.reportingManager || '').trim(),
      startDate: raw.startDate ? String(raw.startDate).trim() : '',
      endDate: raw.endDate ? String(raw.endDate).trim() : '',
      reasonForExit: String(raw.reasonForExit || '').trim(),
      description: String(raw.description || '').trim(),
      exHrName: String(raw.exHrName || '').trim(),
      exHrDesignation: String(raw.exHrDesignation || '').trim(),
      exHrEmail: raw.exHrEmail ? String(raw.exHrEmail).trim().toLowerCase() : '',
      exHrPhone: String(raw.exHrPhone || '').trim(),
      experienceLetterUrl: String(raw.experienceLetterUrl || '').trim(),
      experienceLetterName: String(raw.experienceLetterName || '').trim(),
      employmentReportUrl: String(raw.employmentReportUrl || '').trim(),
      employmentReportName: String(raw.employmentReportName || '').trim(),
    };
    if (!next.companyName || !next.designation || !next.startDate) {
      throw Object.assign(new Error('Company name, designation, and start date are required.'), { statusCode: 400 });
    }
    if (next.endDate && new Date(next.endDate) < new Date(next.startDate)) {
      throw Object.assign(new Error('End date cannot be earlier than start date.'), { statusCode: 400 });
    }
    const oldValues = existingChild
      ? {
          companyName: existingChild.companyName,
          companyWebsite: existingChild.companyWebsite || '',
          companyAddress: existingChild.companyAddress || '',
          designation: existingChild.designation,
          department: existingChild.department || '',
          empType: existingChild.empType || 'PERMANENT',
          reportingManager: existingChild.reportingManager || '',
          startDate: isoDate(existingChild.startDate),
          endDate: isoDate(existingChild.endDate),
          reasonForExit: existingChild.reasonForExit || '',
          description: existingChild.description || '',
          exHrName: existingChild.exHrName || '',
          exHrDesignation: existingChild.exHrDesignation || '',
          exHrEmail: existingChild.exHrEmail || '',
          exHrPhone: existingChild.exHrPhone || '',
          experienceLetterUrl: existingChild.experienceLetterUrl || '',
          employmentReportUrl: existingChild.employmentReportUrl || '',
        }
      : {};
    return { oldValues, newValues: next };
  }

  throw Object.assign(new Error(`Unsupported profile section '${section}'.`), { statusCode: 400 });
}

async function loadExistingChild(section, entityId, userId, tenantId) {
  if (!entityId) return null;
  if (section === 'nominee_details') {
    return prisma.employeeNominee.findFirst({ where: { id: entityId, userId, tenantId } });
  }
  if (section === 'education') {
    return prisma.employeeEducation.findFirst({ where: { id: entityId, userId } });
  }
  if (section === 'certification') {
    return prisma.employeeCertification.findFirst({ where: { id: entityId, userId, tenantId } });
  }
  if (section === 'employment') {
    return prisma.workHistory.findFirst({ where: { id: entityId, userId } });
  }
  return null;
}

/**
 * POST /api/profile/:id/change-requests
 * Employee submits changes for ANY profile section -> saves as PENDING ProfileChangeRequest
 * without overwriting the official approved data.
 */
export async function submitProfileChangeRequest(req, res, next) {
  try {
    const rawTargetId = req.params.id;
    const targetId = !rawTargetId || rawTargetId === 'me' ? req.user.id : rawTargetId;
    if (targetId !== req.user.id) {
      return res.status(403).json({ error: 'Only the employee may submit profile change requests for their profile.' });
    }

    const { section, action = 'UPDATE', entityId = null, values = {} } = req.body || {};
    if (!SECTION_LABELS[section]) {
      return res.status(400).json({ error: 'Valid profile section is required.' });
    }
    const normalizedAction = ['CREATE', 'UPDATE', 'DELETE'].includes(action) ? action : 'UPDATE';

    const targetUser = await prisma.tenantUser.findFirst({
      where: { id: targetId, tenantId: req.tenantId, isDeleted: false },
      include: { bankDetails: true },
    });
    if (!targetUser) return res.status(404).json({ error: 'Employee not found' });

    const existingChild = await loadExistingChild(section, entityId, targetUser.id, req.tenantId);
    if ((normalizedAction === 'UPDATE' || normalizedAction === 'DELETE') && entityId && !existingChild) {
      return res.status(404).json({ error: 'Referenced record not found.' });
    }

    const { oldValues, newValues } = validateAndSanitizeChangePayload(
      section,
      normalizedAction,
      values,
      targetUser,
      existingChild
    );

    if (Object.keys(newValues).length === 0) {
      return res.status(400).json({ error: 'No changes detected compared to current approved information.' });
    }

    const existingPending = await prisma.profileChangeRequest.findFirst({
      where: {
        tenantId: req.tenantId,
        employeeId: targetUser.id,
        section,
        entityId: entityId || null,
        status: 'PENDING',
      },
    });

    const request = existingPending
      ? await prisma.profileChangeRequest.update({
          where: { id: existingPending.id },
          data: {
            action: normalizedAction,
            oldValues,
            newValues,
            submittedById: req.user.id,
            submittedByName: targetUser.name,
            submittedAt: new Date(),
          },
        })
      : await prisma.profileChangeRequest.create({
          data: {
            tenantId: req.tenantId,
            employeeId: targetUser.id,
            section,
            sectionLabel: SECTION_LABELS[section],
            entityId: entityId || null,
            action: normalizedAction,
            oldValues,
            newValues,
            status: 'PENDING',
            submittedById: req.user.id,
            submittedByName: targetUser.name,
          },
        });

    try {
      await notifyTenantHrUsers(req.tenantId, req.user.id, targetUser, SECTION_LABELS[section], request.id);
      emitToTenant(req.tenantId, 'profile_change_request_updated', {
        id: request.id,
        employeeId: targetUser.id,
        section,
        status: 'PENDING',
      });
    } catch {
      // Non-fatal notification failure
    }

    res.status(201).json({
      message: `${SECTION_LABELS[section]} changes submitted for HR approval. Existing approved information remains active until HR approves.`,
      request,
    });
  } catch (err) {
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    next(err);
  }
}

/**
 * GET /api/profile/change-requests
 * HR Approval Dashboard list (filtered cleanly by status, search, employee, and HR scope).
 */
export async function listProfileChangeRequests(req, res, next) {
  try {
    const actorRole = String(req.user?.role || '').toUpperCase();
    const isHrOrAdmin = HR_REVIEW_ROLES.includes(actorRole);
    const { status = 'ALL', employeeId, search = '' } = req.query || {};

    const where = { tenantId: req.tenantId };
    if (!isHrOrAdmin) {
      where.employeeId = req.user.id;
    } else if (employeeId) {
      where.employeeId = String(employeeId);
    }
    if (status && status !== 'ALL' && ['PENDING', 'APPROVED', 'REJECTED'].includes(String(status).toUpperCase())) {
      where.status = String(status).toUpperCase();
    }

    const rows = await prisma.profileChangeRequest.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            email: true,
            employeeId: true,
            department: true,
            designation: true,
            profilePhoto: true,
            profileSnaps: true,
            managerId: true,
          },
        },
      },
      orderBy: [{ status: 'asc' }, { submittedAt: 'desc' }],
    });

    // Enforce assigned-employee scope for restricted HRs
    let scoped = rows;
    if (isHrOrAdmin && !ELEVATED_BYPASS_SCOPE.includes(actorRole)) {
      const checked = await Promise.all(
        rows.map(async (r) => {
          const perm = await checkUserPermission(req.tenantId, req.user.id, 'employee.records.edit', {
            targetUserId: r.employeeId,
            targetDepartment: r.employee?.department || undefined,
          });
          return perm.allowed ? r : null;
        })
      );
      scoped = checked.filter(Boolean);
    }

    const q = String(search || '').trim().toLowerCase();
    const filtered = q
      ? scoped.filter(
          (r) =>
            r.employee?.name?.toLowerCase().includes(q) ||
            r.employee?.employeeId?.toLowerCase().includes(q) ||
            r.sectionLabel?.toLowerCase().includes(q)
        )
      : scoped;

    const annotated = await Promise.all(
      filtered.map(async (r) => {
        const perm = await canActorReviewTargetUser(req, { ...r.employee, tenantId: req.tenantId });
        return { ...r, canReview: Boolean(perm.allowed) };
      })
    );

    const counts = {
      pending: scoped.filter((r) => r.status === 'PENDING').length,
      approved: scoped.filter((r) => r.status === 'APPROVED').length,
      rejected: scoped.filter((r) => r.status === 'REJECTED').length,
      total: scoped.length,
    };

    res.json({ requests: annotated, counts });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/profile/change-requests/:requestId/approve
 * Atomically applies pending changes to official DB inside prisma.$transaction and stamps approver + timestamp.
 */
export async function approveProfileChangeRequest(req, res, next) {
  try {
    const requestRow = await prisma.profileChangeRequest.findFirst({
      where: { id: req.params.requestId, tenantId: req.tenantId },
      include: {
        employee: {
          include: { bankDetails: true },
        },
      },
    });
    if (!requestRow) return res.status(404).json({ error: 'Profile change request not found.' });
    if (requestRow.status !== 'PENDING') {
      return res.status(409).json({ error: `Request has already been ${requestRow.status.toLowerCase()}.` });
    }

    await assertCanReviewEmployee(req, requestRow.employee);

    const approverName = req.user.name || req.user.email || 'HR';
    const now = new Date();
    const newValues = requestRow.newValues && typeof requestRow.newValues === 'object' ? requestRow.newValues : {};
    const empId = requestRow.employeeId;
    const section = requestRow.section;

    const updatedRequest = await prisma.$transaction(async (tx) => {
      // 1. Apply changes to official profile tables
      if (['basic_info', 'contact_details', 'emergency_contact', 'addresses', 'identification_ids'].includes(section)) {
        const data = {};
        for (const [k, v] of Object.entries(newValues)) {
          if (k === 'dob') {
            data.dob = v ? new Date(v) : null;
          } else if (k === 'sameAsPresentAddress') {
            data.sameAsPresentAddress = Boolean(v);
          } else {
            data[k] = v === '' ? null : v;
          }
        }
        if (section === 'emergency_contact') {
          const n = data.emergencyContactName ?? requestRow.employee.emergencyContactName ?? '';
          const r = data.emergencyContactRelation ?? requestRow.employee.emergencyContactRelation ?? '';
          const p = data.emergencyContactPhone ?? requestRow.employee.emergencyContactPhone ?? '';
          data.emergencyContact = [n, r ? `(${r})` : '', p].filter(Boolean).join(' ').trim() || null;
        }
        await tx.tenantUser.update({ where: { id: empId }, data });
      } else if (section === 'bank_details') {
        const cur = requestRow.employee.bankDetails || {};
        const bankName = newValues.bankName ?? cur.bankName;
        const accountNumber = newValues.accountNumber ?? cur.accountNumber;
        const ifscCode = newValues.ifscCode ?? cur.ifscCode;
        const branchName = newValues.branchName ?? cur.branchName ?? '';
        await tx.bankDetails.upsert({
          where: { userId: empId },
          update: { bankName, accountNumber, ifscCode, branchName },
          create: { userId: empId, bankName, accountNumber, ifscCode, branchName },
        });
      } else if (section === 'nominee_details') {
        if (requestRow.action === 'DELETE' && requestRow.entityId) {
          await tx.employeeNominee.deleteMany({ where: { id: requestRow.entityId, userId: empId, tenantId: req.tenantId } });
        } else if (requestRow.action === 'UPDATE' && requestRow.entityId) {
          await tx.employeeNominee.updateMany({
            where: { id: requestRow.entityId, userId: empId, tenantId: req.tenantId },
            data: {
              name: newValues.name,
              relationship: newValues.relationship,
              dob: newValues.dob ? new Date(newValues.dob) : null,
              contactNumber: newValues.contactNumber || null,
              address: newValues.address || null,
            },
          });
        } else {
          await tx.employeeNominee.create({
            data: {
              tenantId: req.tenantId,
              userId: empId,
              name: newValues.name,
              relationship: newValues.relationship,
              dob: newValues.dob ? new Date(newValues.dob) : null,
              contactNumber: newValues.contactNumber || null,
              address: newValues.address || null,
            },
          });
        }
      } else if (section === 'education') {
        if (requestRow.action === 'DELETE' && requestRow.entityId) {
          await tx.employeeEducation.deleteMany({ where: { id: requestRow.entityId, userId: empId } });
        } else if (requestRow.action === 'UPDATE' && requestRow.entityId) {
          await tx.employeeEducation.updateMany({
            where: { id: requestRow.entityId, userId: empId },
            data: {
              qualification: newValues.qualification,
              institutionName: newValues.institutionName,
              specialization: newValues.specialization || null,
              boardUniversity: newValues.specialization || '',
              passingYear: newValues.passingYear || '',
              resultType: newValues.resultType || 'CGPA',
              percentageCgpa: newValues.percentageCgpa || null,
              documentUrl: newValues.documentUrl || null,
              documentName: newValues.documentName || null,
              approvalStatus: 'APPROVED',
              approvedById: req.user.id,
              approvedByName: approverName,
              approvedAt: now,
            },
          });
        } else {
          await tx.employeeEducation.create({
            data: {
              userId: empId,
              qualification: newValues.qualification,
              institutionName: newValues.institutionName,
              specialization: newValues.specialization || null,
              boardUniversity: newValues.specialization || '',
              passingYear: newValues.passingYear || '',
              resultType: newValues.resultType || 'CGPA',
              percentageCgpa: newValues.percentageCgpa || null,
              documentUrl: newValues.documentUrl || null,
              documentName: newValues.documentName || null,
              approvalStatus: 'APPROVED',
              approvedById: req.user.id,
              approvedByName: approverName,
              approvedAt: now,
            },
          });
        }
      } else if (section === 'certification') {
        const nextStatus = computeCertStatus(newValues.noExpiry, newValues.expiryDate);
        if (requestRow.action === 'DELETE' && requestRow.entityId) {
          await tx.employeeCertification.deleteMany({ where: { id: requestRow.entityId, userId: empId, tenantId: req.tenantId } });
        } else if (requestRow.action === 'UPDATE' && requestRow.entityId) {
          await tx.employeeCertification.updateMany({
            where: { id: requestRow.entityId, userId: empId, tenantId: req.tenantId },
            data: {
              name: newValues.name,
              issuingOrganization: newValues.issuingOrganization,
              issueDate: newValues.issueDate ? new Date(newValues.issueDate) : null,
              expiryDate: newValues.noExpiry ? null : (newValues.expiryDate ? new Date(newValues.expiryDate) : null),
              noExpiry: Boolean(newValues.noExpiry),
              credentialId: newValues.credentialId || null,
              documentUrl: newValues.documentUrl || null,
              documentName: newValues.documentName || null,
              status: nextStatus,
              approvalStatus: 'APPROVED',
              approvedById: req.user.id,
              approvedByName: approverName,
              approvedAt: now,
            },
          });
        } else {
          await tx.employeeCertification.create({
            data: {
              tenantId: req.tenantId,
              userId: empId,
              name: newValues.name,
              issuingOrganization: newValues.issuingOrganization,
              issueDate: newValues.issueDate ? new Date(newValues.issueDate) : null,
              expiryDate: newValues.noExpiry ? null : (newValues.expiryDate ? new Date(newValues.expiryDate) : null),
              noExpiry: Boolean(newValues.noExpiry),
              credentialId: newValues.credentialId || null,
              documentUrl: newValues.documentUrl || null,
              documentName: newValues.documentName || null,
              status: nextStatus,
              approvalStatus: 'APPROVED',
              approvedById: req.user.id,
              approvedByName: approverName,
              approvedAt: now,
            },
          });
        }
      } else if (section === 'employment') {
        if (requestRow.action === 'DELETE' && requestRow.entityId) {
          await tx.workHistory.deleteMany({ where: { id: requestRow.entityId, userId: empId } });
        } else if (requestRow.action === 'UPDATE' && requestRow.entityId) {
          await tx.workHistory.updateMany({
            where: { id: requestRow.entityId, userId: empId },
            data: {
              companyName: newValues.companyName,
              companyWebsite: newValues.companyWebsite || null,
              companyAddress: newValues.companyAddress || null,
              designation: newValues.designation,
              department: newValues.department || null,
              empType: newValues.empType || 'PERMANENT',
              reportingManager: newValues.reportingManager || null,
              startDate: new Date(newValues.startDate),
              endDate: newValues.endDate ? new Date(newValues.endDate) : null,
              reasonForExit: newValues.reasonForExit || null,
              description: newValues.description || null,
              exHrName: newValues.exHrName || null,
              exHrDesignation: newValues.exHrDesignation || null,
              exHrEmail: newValues.exHrEmail || null,
              exHrPhone: newValues.exHrPhone || null,
              experienceLetterUrl: newValues.experienceLetterUrl || null,
              experienceLetterName: newValues.experienceLetterName || null,
              employmentReportUrl: newValues.employmentReportUrl || null,
              employmentReportName: newValues.employmentReportName || null,
            },
          });
        } else {
          await tx.workHistory.create({
            data: {
              userId: empId,
              companyName: newValues.companyName,
              companyWebsite: newValues.companyWebsite || null,
              companyAddress: newValues.companyAddress || null,
              designation: newValues.designation,
              department: newValues.department || null,
              empType: newValues.empType || 'PERMANENT',
              reportingManager: newValues.reportingManager || null,
              startDate: new Date(newValues.startDate),
              endDate: newValues.endDate ? new Date(newValues.endDate) : null,
              reasonForExit: newValues.reasonForExit || null,
              description: newValues.description || null,
              exHrName: newValues.exHrName || null,
              exHrDesignation: newValues.exHrDesignation || null,
              exHrEmail: newValues.exHrEmail || null,
              exHrPhone: newValues.exHrPhone || null,
              experienceLetterUrl: newValues.experienceLetterUrl || null,
              experienceLetterName: newValues.experienceLetterName || null,
              employmentReportUrl: newValues.employmentReportUrl || null,
              employmentReportName: newValues.employmentReportName || null,
              verifiedStatus: 'PENDING',
            },
          });
        }
      }

      // 2. Record section-specific HR approval metadata ONLY for the approved section (never blind-approve empty sections)
      const existingApprovals =
        requestRow.employee.pageApprovals && typeof requestRow.employee.pageApprovals === 'object'
          ? { ...requestRow.employee.pageApprovals }
          : {};
      const existingSections =
        existingApprovals.sections && typeof existingApprovals.sections === 'object'
          ? { ...existingApprovals.sections }
          : {};
      existingSections[section] = {
        approved: true,
        approvedById: req.user.id,
        approvedByName: approverName,
        approvedByRole: req.user.role || 'HR',
        approvedAt: now.toISOString(),
      };
      existingApprovals.sections = existingSections;

      await tx.tenantUser.update({
        where: { id: empId },
        data: {
          pageApprovals: existingApprovals,
          profileApprovedById: req.user.id,
          profileApprovedByName: approverName,
          profileApprovedAt: now,
        },
      });

      const approvedReq = await tx.profileChangeRequest.update({
        where: { id: requestRow.id },
        data: {
          status: 'APPROVED',
          reviewedById: req.user.id,
          reviewedByName: approverName,
          reviewedByRole: req.user.role || 'HR',
          reviewedAt: now,
        },
      });

      await tx.notification.create({
        data: {
          tenantId: req.tenantId,
          recipientId: empId,
          senderId: req.user.id,
          type: 'PROFILE_CHANGE_APPROVED',
          title: `${requestRow.sectionLabel} Approved`,
          body: `HR (${approverName}) approved your ${requestRow.sectionLabel} changes.`,
          entityType: 'PROFILE',
          entityId: approvedReq.id,
        },
      });

      return approvedReq;
    });

    try {
      emitToTenant(req.tenantId, 'employee_status_updated', { id: empId, changeRequestId: updatedRequest.id, status: 'APPROVED' });
      emitToTenant(req.tenantId, 'profile_change_request_updated', { id: updatedRequest.id, employeeId: empId, status: 'APPROVED' });
    } catch {
      // Ignore socket failure
    }

    res.json({
      message: `${requestRow.sectionLabel} changes approved and applied to official profile.`,
      request: updatedRequest,
    });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

/**
 * POST /api/profile/change-requests/:requestId/reject
 * Discards pending change without mutating official profile data.
 */
export async function rejectProfileChangeRequest(req, res, next) {
  try {
    const rejectionReason = String(req.body?.rejectionReason || req.body?.reason || '').trim();
    if (!rejectionReason) {
      return res.status(400).json({ error: 'Rejection remarks are required.' });
    }

    const requestRow = await prisma.profileChangeRequest.findFirst({
      where: { id: req.params.requestId, tenantId: req.tenantId },
      include: { employee: true },
    });
    if (!requestRow) return res.status(404).json({ error: 'Profile change request not found.' });
    if (requestRow.status !== 'PENDING') {
      return res.status(409).json({ error: `Request has already been ${requestRow.status.toLowerCase()}.` });
    }

    await assertCanReviewEmployee(req, requestRow.employee);

    const reviewerName = req.user.name || req.user.email || 'HR';
    const now = new Date();

    const updated = await prisma.$transaction(async (tx) => {
      const rej = await tx.profileChangeRequest.update({
        where: { id: requestRow.id },
        data: {
          status: 'REJECTED',
          rejectionReason,
          reviewedById: req.user.id,
          reviewedByName: reviewerName,
          reviewedByRole: req.user.role || 'HR',
          reviewedAt: now,
        },
      });

      await tx.notification.create({
        data: {
          tenantId: req.tenantId,
          recipientId: requestRow.employeeId,
          senderId: req.user.id,
          type: 'PROFILE_CHANGE_REJECTED',
          title: `${requestRow.sectionLabel} Change Rejected`,
          body: `HR (${reviewerName}) rejected your ${requestRow.sectionLabel} update: "${rejectionReason}". You may submit a new correction.`,
          entityType: 'PROFILE',
          entityId: rej.id,
        },
      });

      return rej;
    });

    try {
      emitToTenant(req.tenantId, 'profile_change_request_updated', {
        id: updated.id,
        employeeId: requestRow.employeeId,
        status: 'REJECTED',
      });
    } catch {
      // Ignore socket failure
    }

    res.json({
      message: `${requestRow.sectionLabel} change request rejected. Official approved profile remains unchanged.`,
      request: updated,
    });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}


/**
 * POST /api/profile/:id/sections/:sectionKey/approve
 * Approves a pending section (either applying its pending change request OR stamping initial onboarding submission).
 */
export async function approveProfileSection(req, res, next) {
  try {
    const { id: targetId, sectionKey } = req.params;
    const employee = await prisma.tenantUser.findFirst({
      where: { id: targetId, tenantId: req.tenantId, isDeleted: false },
      include: { bankDetails: true },
    });
    if (!employee) return res.status(404).json({ error: 'Employee not found.' });

    const perm = await canActorReviewTargetUser(req, employee);
    if (!perm.allowed) {
      return res.status(perm.statusCode || 403).json({ error: perm.error, code: perm.code });
    }

    // If there is an active PENDING change request for this section, delegate to approveProfileChangeRequest
    const pendingReq = await prisma.profileChangeRequest.findFirst({
      where: { tenantId: req.tenantId, employeeId: targetId, section: sectionKey, status: 'PENDING' },
      orderBy: { submittedAt: 'desc' },
    });
    if (pendingReq) {
      req.params.requestId = pendingReq.id;
      return approveProfileChangeRequest(req, res, next);
    }

    const approverName = req.user.name || req.user.email || 'HR';
    const approverRole = req.user.role || 'HR';
    const now = new Date();
    const existingApprovals =
      employee.pageApprovals && typeof employee.pageApprovals === 'object'
        ? { ...employee.pageApprovals }
        : {};
    const existingSections =
      existingApprovals.sections && typeof existingApprovals.sections === 'object'
        ? { ...existingApprovals.sections }
        : {};

    existingSections[sectionKey] = {
      approved: true,
      approvedById: req.user.id,
      approvedByName: approverName,
      approvedByRole: approverRole,
      approvedAt: now.toISOString(),
    };
    existingApprovals.sections = existingSections;

    await prisma.$transaction(async (tx) => {
      await tx.tenantUser.update({
        where: { id: employee.id },
        data: {
          pageApprovals: existingApprovals,
          profileApprovedById: req.user.id,
          profileApprovedByName: approverName,
          profileApprovedAt: now,
        },
      });

      await tx.notification.create({
        data: {
          tenantId: req.tenantId,
          recipientId: employee.id,
          senderId: req.user.id,
          type: 'PROFILE_SECTION_APPROVED',
          title: `${SECTION_LABELS[sectionKey] || sectionKey} Approved`,
          body: `${approverName} (${approverRole}) approved your ${SECTION_LABELS[sectionKey] || sectionKey} section.`,
          entityType: 'PROFILE',
          entityId: employee.id,
        },
      });
    });

    res.json({ message: `${SECTION_LABELS[sectionKey] || sectionKey} approved.` });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/profile/:id/sections/:sectionKey/reject
 * Rejects a pending section submission with mandatory rejection remarks.
 */
export async function rejectProfileSection(req, res, next) {
  try {
    const { id: targetId, sectionKey } = req.params;
    const rejectionReason = String(req.body?.rejectionReason || req.body?.reason || '').trim();
    if (!rejectionReason) {
      return res.status(400).json({ error: 'Rejection remarks are required.' });
    }

    const employee = await prisma.tenantUser.findFirst({
      where: { id: targetId, tenantId: req.tenantId, isDeleted: false },
    });
    if (!employee) return res.status(404).json({ error: 'Employee not found.' });

    const perm = await canActorReviewTargetUser(req, employee);
    if (!perm.allowed) {
      return res.status(perm.statusCode || 403).json({ error: perm.error, code: perm.code });
    }

    const pendingReq = await prisma.profileChangeRequest.findFirst({
      where: { tenantId: req.tenantId, employeeId: targetId, section: sectionKey, status: 'PENDING' },
      orderBy: { submittedAt: 'desc' },
    });
    if (pendingReq) {
      req.params.requestId = pendingReq.id;
      return rejectProfileChangeRequest(req, res, next);
    }

    const reviewerName = req.user.name || req.user.email || 'HR';
    const created = await prisma.$transaction(async (tx) => {
      const rec = await tx.profileChangeRequest.create({
        data: {
          tenantId: req.tenantId,
          employeeId: employee.id,
          section: sectionKey,
          sectionLabel: SECTION_LABELS[sectionKey] || sectionKey,
          action: 'UPDATE',
          oldValues: {},
          newValues: {},
          status: 'REJECTED',
          submittedById: employee.id,
          submittedByName: employee.name,
          reviewedById: req.user.id,
          reviewedByName: reviewerName,
          reviewedByRole: req.user.role || 'HR',
          reviewedAt: new Date(),
          rejectionReason,
        },
      });
      await tx.notification.create({
        data: {
          tenantId: req.tenantId,
          recipientId: employee.id,
          senderId: req.user.id,
          type: 'PROFILE_CHANGE_REJECTED',
          title: `${SECTION_LABELS[sectionKey] || sectionKey} Rejected`,
          body: `${reviewerName} requested updates to ${SECTION_LABELS[sectionKey] || sectionKey}: "${rejectionReason}".`,
          entityType: 'PROFILE',
          entityId: rec.id,
        },
      });
      return rec;
    });

    res.json({ message: 'Section submission rejected with remarks.', request: created });
  } catch (err) {
    next(err);
  }
}
