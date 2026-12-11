import { prisma } from '../lib/prisma.js';
import { emitToTenant, emitToUser } from '../lib/socket.js';
import { sendMail } from '../lib/mailer.js';
import {
  SECTION_META,
  SECTION_LABELS,
  SECTION_TO_PAGE_KEY,
  getRoleRank,
  resolveNextApproverForProfileSubmission,
  canActorReviewTargetUser,
  canActorModifyTargetProfile,
  sectionHasOfficialData,
} from './profileApproval.service.js';
import { dispatchEmploymentVerification } from './employmentVerification.service.js';

export const HR_TOP_ROW_FORBIDDEN = new Set([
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

function isMaskedPlaceholder(val) {
  if (!val) return false;
  const s = String(val).trim();
  return s.includes('*') || /^X{4,}/i.test(s) || /^•{4,}/.test(s);
}

function isoDate(v) {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

export function computeCertStatus(noExpiry, expiryDate) {
  if (noExpiry || !expiryDate) return 'NO_EXPIRY';
  const todayStr = new Date().toISOString().slice(0, 10);
  return new Date(expiryDate).toISOString().slice(0, 10) < todayStr ? 'EXPIRED' : 'VALID';
}

export async function loadExistingChildRecord(section, entityId, userId, tenantId, db = prisma) {
  if (!entityId) return null;
  if (section === 'nominee_details') {
    return db.employeeNominee.findFirst({ where: { id: entityId, userId, tenantId } });
  }
  if (section === 'education') {
    return db.employeeEducation.findFirst({ where: { id: entityId, userId } });
  }
  if (section === 'certification') {
    return db.employeeCertification.findFirst({ where: { id: entityId, userId, tenantId } });
  }
  if (section === 'employment') {
    return db.workHistory.findFirst({ where: { id: entityId, userId } });
  }
  return null;
}

function normalizeAttachmentList(rawList, fallbackUrl = '', fallbackName = '') {
  const list = Array.isArray(rawList)
    ? rawList
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const fileUrl = String(item.fileUrl || item.url || item.path || '').trim();
          const fileName = String(item.fileName || item.originalName || item.name || '').trim();
          if (!fileUrl) return null;
          return {
            fileUrl,
            fileName: fileName || fileUrl.split('/').pop() || 'Document',
            size: Number.isFinite(Number(item.size)) ? Number(item.size) : null,
            mimeType: item.mimeType ? String(item.mimeType) : null,
          };
        })
        .filter(Boolean)
    : [];

  if (fallbackUrl && !list.some((f) => f.fileUrl === fallbackUrl)) {
    list.unshift({
      fileUrl: fallbackUrl,
      fileName: fallbackName || fallbackUrl.split('/').pop() || 'Document',
      size: null,
      mimeType: null,
    });
  }
  return list;
}

function sanitizeEducationEntry(raw) {
  const docUrl = String(raw?.documentUrl || '').trim();
  const docName = String(raw?.documentName || '').trim();
  const attachments = normalizeAttachmentList(raw?.attachments, docUrl, docName);
  const next = {
    qualification: String(raw?.qualification || '').trim(),
    institutionName: String(raw?.institutionName || '').trim(),
    specialization: String(raw?.specialization || '').trim(),
    boardUniversity: String(raw?.boardUniversity || raw?.specialization || '').trim(),
    passingYear: String(raw?.passingYear || '').trim(),
    resultType: ['Percentage', 'CGPA', 'Grade'].includes(raw?.resultType) ? raw.resultType : 'CGPA',
    percentageCgpa: String(raw?.percentageCgpa || '').trim(),
    documentUrl: docUrl || attachments[0]?.fileUrl || '',
    documentName: docName || attachments[0]?.fileName || '',
    attachments,
  };
  if (!next.qualification || !next.institutionName) {
    throw Object.assign(new Error('Qualification and institution are required.'), { statusCode: 400 });
  }
  return next;
}

function sanitizeCertificationEntry(raw) {
  const hasNoExpiry = Boolean(raw?.noExpiry) || !raw?.expiryDate;
  const docUrl = String(raw?.documentUrl || '').trim();
  const docName = String(raw?.documentName || '').trim();
  const attachments = normalizeAttachmentList(raw?.attachments, docUrl, docName);
  const rawCat = String(raw?.category || 'CERTIFICATION').trim().toUpperCase();
  const category = ['CERTIFICATION', 'COURSE', 'TRAINING'].includes(rawCat) ? rawCat : 'CERTIFICATION';
  const next = {
    name: String(raw?.name || '').trim(),
    issuingOrganization: String(raw?.issuingOrganization || '').trim(),
    issueDate: raw?.issueDate ? String(raw.issueDate).trim() : '',
    expiryDate: hasNoExpiry ? '' : String(raw?.expiryDate || '').trim(),
    noExpiry: hasNoExpiry,
    credentialId: String(raw?.credentialId || '').trim(),
    category,
    documentUrl: docUrl || attachments[0]?.fileUrl || '',
    documentName: docName || attachments[0]?.fileName || '',
    attachments,
  };
  if (!next.name || !next.issuingOrganization) {
    throw Object.assign(new Error('Certification name and issuing organization are required.'), { statusCode: 400 });
  }
  return next;
}

function sanitizeEmploymentEntry(raw) {
  const expUrl = String(raw?.experienceLetterUrl || '').trim();
  const expName = String(raw?.experienceLetterName || '').trim();
  const attachments = normalizeAttachmentList(raw?.attachments, expUrl, expName);
  const next = {
    companyName: String(raw?.companyName || '').trim(),
    companyWebsite: String(raw?.companyWebsite || '').trim(),
    companyAddress: String(raw?.companyAddress || '').trim(),
    designation: String(raw?.designation || '').trim(),
    department: String(raw?.department || '').trim(),
    empType: String(raw?.empType || 'PERMANENT').trim(),
    reportingManager: String(raw?.reportingManager || '').trim(),
    startDate: raw?.startDate ? String(raw.startDate).trim() : '',
    endDate: raw?.endDate ? String(raw.endDate).trim() : '',
    reasonForExit: String(raw?.reasonForExit || '').trim(),
    description: String(raw?.description || '').trim(),
    exHrName: String(raw?.exHrName || '').trim(),
    exHrDesignation: String(raw?.exHrDesignation || '').trim(),
    // `previousHrEmail` is accepted as the public form name; `exHrEmail` is
    // retained for compatibility with the existing WorkHistory column.
    exHrEmail: String(raw?.exHrEmail || raw?.previousHrEmail || '').trim().toLowerCase(),
    exHrPhone: String(raw?.exHrPhone || '').trim(),
    experienceLetterUrl: expUrl || attachments[0]?.fileUrl || '',
    experienceLetterName: expName || attachments[0]?.fileName || '',
    employmentReportUrl: String(raw?.employmentReportUrl || '').trim(),
    employmentReportName: String(raw?.employmentReportName || '').trim(),
    attachments,
    _sendVerificationLink: Boolean(raw?.sendLinkImmediately || raw?._sendVerificationLink),
  };
  if (!next.companyName || !next.designation || !next.startDate) {
    throw Object.assign(new Error('Company name, designation, and start date are required.'), { statusCode: 400 });
  }
  if (next.endDate && new Date(next.endDate) < new Date(next.startDate)) {
    throw Object.assign(new Error('End date cannot be earlier than start date.'), { statusCode: 400 });
  }
  if (next.exHrEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.exHrEmail)) {
    throw Object.assign(new Error('Please enter a valid Previous HR email address.'), { statusCode: 400 });
  }
  return next;
}

function sanitizeNomineeEntry(raw) {
  const next = {
    name: String(raw?.name || '').trim(),
    relationship: String(raw?.relationship || '').trim(),
    dob: raw?.dob ? String(raw.dob).trim() : '',
    contactNumber: String(raw?.contactNumber || '').trim(),
    address: String(raw?.address || '').trim(),
  };
  if (!next.name || !next.relationship) {
    throw Object.assign(new Error('Nominee name and relationship are required.'), { statusCode: 400 });
  }
  return next;
}

function sanitizeDocumentEntry(raw) {
  const url = String(raw?.url || raw?.documentUrl || '').trim();
  const name = String(raw?.name || raw?.documentName || raw?.title || '').trim();
  const category = String(raw?.category || 'Supporting Document').trim();
  if (!url || !name) {
    throw Object.assign(new Error('Document name and file upload URL are required.'), { statusCode: 400 });
  }
  return {
    id: String(raw?.id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
    category,
    name,
    url,
    uploadedAt: raw?.uploadedAt || new Date().toISOString(),
  };
}

/**
 * Validates and builds clean { oldValues, newValues } diffs for all 13 profile sections.
 */
export function validateAndSanitizeChangePayload(
  section,
  action,
  rawValues,
  targetUser,
  existingChild = null,
  { allowHrManagedFields = false } = {}
) {
  const raw = rawValues && typeof rawValues === 'object' ? rawValues : {};

  const topRowSections = new Set([
    'basic_info',
    'contact_details',
    'emergency_contact',
    'addresses',
    'identification_ids',
    'bank_details',
    'professional_info',
  ]);
  if (!allowHrManagedFields && topRowSections.has(section)) {
    const forbidden = Object.keys(raw).find((k) => HR_TOP_ROW_FORBIDDEN.has(k));
    if (forbidden) {
      throw Object.assign(new Error(`Field '${forbidden}' is managed directly by HR.`), {
        statusCode: 403,
        code: 'HR_MANAGED_FIELD_FORBIDDEN',
      });
    }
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
      if (!val || isMaskedPlaceholder(val)) continue;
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
    for (const [k, nxt] of Object.entries({ bankName, accountNumber, ifscCode, branchName })) {
      const cur = curBank[k] || '';
      if (nxt !== cur) {
        oldValues[k] = cur;
        newValues[k] = nxt;
      }
    }
    return { oldValues, newValues };
  }

  if (section === 'professional_info') {
    const oldValues = {};
    const newValues = {};
    if (Object.prototype.hasOwnProperty.call(raw, 'profileSummary')) {
      const cur = targetUser.profileSummary || '';
      const nxt = String(raw.profileSummary || '').trim();
      if (nxt !== cur) {
        oldValues.profileSummary = cur;
        newValues.profileSummary = nxt;
      }
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'linkedinUrl')) {
      const cur = targetUser.linkedinUrl || '';
      const nxt = String(raw.linkedinUrl || '').trim();
      if (nxt !== cur) {
        oldValues.linkedinUrl = cur;
        newValues.linkedinUrl = nxt;
      }
    }
    if (Array.isArray(raw.primarySkills)) {
      const cur = Array.isArray(targetUser.primarySkills) ? targetUser.primarySkills : [];
      const nxt = raw.primarySkills.map((s) => String(s || '').trim()).filter(Boolean);
      if (JSON.stringify(cur) !== JSON.stringify(nxt)) {
        oldValues.primarySkills = cur;
        newValues.primarySkills = nxt;
      }
    }
    if (Array.isArray(raw.secondarySkills)) {
      const cur = Array.isArray(targetUser.secondarySkills) ? targetUser.secondarySkills : [];
      const nxt = raw.secondarySkills.map((s) => String(s || '').trim()).filter(Boolean);
      if (JSON.stringify(cur) !== JSON.stringify(nxt)) {
        oldValues.secondarySkills = cur;
        newValues.secondarySkills = nxt;
      }
    }
    return { oldValues, newValues };
  }

  if (section === 'current_employment') {
    const keys = [
      'name', 'employeeId', 'designation', 'department', 'band',
      'officeLocation', 'empType', 'status', 'managerId',
      'joinDate', 'confirmationDate', 'probationPeriodMonths',
    ];
    const oldValues = {};
    const newValues = {};
    for (const k of keys) {
      if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
      if (k === 'joinDate' || k === 'confirmationDate') {
        const cur = isoDate(targetUser[k]);
        const nxt = raw[k] ? isoDate(raw[k]) : '';
        if (nxt !== cur) {
          oldValues[k] = cur;
          newValues[k] = nxt;
        }
      } else if (k === 'probationPeriodMonths') {
        const cur = targetUser.probationPeriodMonths ?? '';
        const nxt = raw[k] !== '' && raw[k] !== null && raw[k] !== undefined ? Number(raw[k]) : '';
        if (nxt !== cur) {
          oldValues[k] = cur;
          newValues[k] = nxt;
        }
      } else {
        const cur = targetUser[k] || '';
        const nxt = raw[k] ? String(raw[k]).trim() : '';
        if (k === 'managerId' && nxt === targetUser.id) {
          throw Object.assign(new Error('Employee cannot be their own reporting manager.'), { statusCode: 400 });
        }
        if (nxt !== cur) {
          oldValues[k] = cur;
          newValues[k] = nxt;
        }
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
    if (Array.isArray(raw.entries)) {
      if (raw.entries.length === 0) {
        throw Object.assign(new Error('At least one nominee entry is required.'), { statusCode: 400 });
      }
      return { oldValues: {}, newValues: { entries: raw.entries.map(sanitizeNomineeEntry) } };
    }
    const next = sanitizeNomineeEntry(raw);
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
          boardUniversity: existingChild.boardUniversity || '',
          passingYear: existingChild.passingYear || '',
          resultType: existingChild.resultType || 'CGPA',
          percentageCgpa: existingChild.percentageCgpa || '',
        },
        newValues: { _deleted: true },
      };
    }
    if (Array.isArray(raw.entries)) {
      if (raw.entries.length === 0) {
        throw Object.assign(new Error('At least one education entry is required.'), { statusCode: 400 });
      }
      return { oldValues: {}, newValues: { entries: raw.entries.map(sanitizeEducationEntry) } };
    }
    const next = sanitizeEducationEntry(raw);
    const oldValues = existingChild
      ? {
          qualification: existingChild.qualification,
          institutionName: existingChild.institutionName,
          specialization: existingChild.specialization || '',
          boardUniversity: existingChild.boardUniversity || '',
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
    if (Array.isArray(raw.entries)) {
      if (raw.entries.length === 0) {
        throw Object.assign(new Error('At least one certification entry is required.'), { statusCode: 400 });
      }
      return { oldValues: {}, newValues: { entries: raw.entries.map(sanitizeCertificationEntry) } };
    }
    const next = sanitizeCertificationEntry(raw);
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
    if (Array.isArray(raw.entries)) {
      if (raw.entries.length === 0) {
        throw Object.assign(new Error('At least one employment entry is required.'), { statusCode: 400 });
      }
      return { oldValues: {}, newValues: { entries: raw.entries.map(sanitizeEmploymentEntry) } };
    }
    const next = sanitizeEmploymentEntry(raw);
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
          experienceLetterName: existingChild.experienceLetterName || '',
          employmentReportUrl: existingChild.employmentReportUrl || '',
          employmentReportName: existingChild.employmentReportName || '',
        }
      : {};
    return { oldValues, newValues: next };
  }

  if (section === 'supporting_documents') {
    const existingDocs = Array.isArray(targetUser.docs) ? targetUser.docs : [];
    if (action === 'DELETE' && raw.id) {
      const targetDoc = existingDocs.find((d) => d.id === raw.id || d.url === raw.url || d.name === raw.name);
      if (!targetDoc) throw Object.assign(new Error('Document not found.'), { statusCode: 404 });
      return {
        oldValues: { document: targetDoc },
        newValues: { _deleted: true, deletedId: targetDoc.id || null, deletedName: targetDoc.name || null },
      };
    }
    if (Array.isArray(raw.entries)) {
      if (raw.entries.length === 0) {
        throw Object.assign(new Error('At least one document is required.'), { statusCode: 400 });
      }
      return { oldValues: { count: existingDocs.length }, newValues: { entries: raw.entries.map(sanitizeDocumentEntry) } };
    }
    const nextDoc = sanitizeDocumentEntry(raw);
    return {
      oldValues: { count: existingDocs.length },
      newValues: { entries: [nextDoc] },
    };
  }

  throw Object.assign(new Error(`Unsupported profile section '${section}'.`), { statusCode: 400 });
}

/**
 * Applies validated section payload directly to official DB tables inside an active Prisma transaction.
 * Called ONLY after authorized approval (or Super Admin non-higher-approver HR update).
 */
export async function applyApprovedSectionPayloadTx(tx, {
  tenantId,
  empId,
  employee,
  section,
  action,
  entityId,
  newValues,
  approverId,
  approverName,
  now,
}) {
  if (['basic_info', 'contact_details', 'emergency_contact', 'addresses', 'identification_ids'].includes(section)) {
    const data = {};
    for (const [k, v] of Object.entries(newValues)) {
      if (k === 'dob') data.dob = v ? new Date(v) : null;
      else if (k === 'sameAsPresentAddress') data.sameAsPresentAddress = Boolean(v);
      else data[k] = v === '' ? null : v;
    }
    if (section === 'emergency_contact') {
      const n = data.emergencyContactName ?? employee.emergencyContactName ?? '';
      const r = data.emergencyContactRelation ?? employee.emergencyContactRelation ?? '';
      const p = data.emergencyContactPhone ?? employee.emergencyContactPhone ?? '';
      data.emergencyContact = [n, r ? `(${r})` : '', p].filter(Boolean).join(' ').trim() || null;
    }
    if (Object.keys(data).length > 0) {
      await tx.tenantUser.update({ where: { id: empId }, data });
    }
    return;
  }

  if (section === 'professional_info') {
    const data = {};
    if (Object.prototype.hasOwnProperty.call(newValues, 'profileSummary')) {
      data.profileSummary = newValues.profileSummary || null;
    }
    if (Object.prototype.hasOwnProperty.call(newValues, 'linkedinUrl')) {
      data.linkedinUrl = newValues.linkedinUrl || null;
    }
    if (Array.isArray(newValues.primarySkills)) {
      data.primarySkills = newValues.primarySkills;
    }
    if (Array.isArray(newValues.secondarySkills)) {
      data.secondarySkills = newValues.secondarySkills;
    }
    if (Object.keys(data).length > 0) {
      await tx.tenantUser.update({ where: { id: empId }, data });
    }
    return;
  }

  if (section === 'current_employment') {
    const data = {};
    for (const [k, v] of Object.entries(newValues)) {
      if (k === 'joinDate' || k === 'confirmationDate') {
        data[k] = v ? new Date(v) : null;
      } else if (k === 'probationPeriodMonths') {
        data[k] = v === '' || v === null ? null : Number(v);
      } else {
        data[k] = v === '' ? null : v;
      }
    }
    if (Object.keys(data).length > 0) {
      await tx.tenantUser.update({ where: { id: empId }, data });
    }
    return;
  }

  if (section === 'bank_details') {
    const cur = employee.bankDetails || {};
    await tx.bankDetails.upsert({
      where: { userId: empId },
      update: {
        bankName: newValues.bankName ?? cur.bankName,
        accountNumber: newValues.accountNumber ?? cur.accountNumber,
        ifscCode: newValues.ifscCode ?? cur.ifscCode,
        branchName: newValues.branchName ?? cur.branchName ?? '',
      },
      create: {
        userId: empId,
        bankName: newValues.bankName ?? cur.bankName ?? '',
        accountNumber: newValues.accountNumber ?? cur.accountNumber ?? '',
        ifscCode: newValues.ifscCode ?? cur.ifscCode ?? '',
        branchName: newValues.branchName ?? cur.branchName ?? '',
      },
    });
    return;
  }

  if (section === 'nominee_details') {
    if (action === 'DELETE' && entityId) {
      await tx.employeeNominee.deleteMany({ where: { id: entityId, userId: empId, tenantId } });
      return;
    }
    if (action === 'UPDATE' && entityId) {
      await tx.employeeNominee.updateMany({
        where: { id: entityId, userId: empId, tenantId },
        data: {
          name: newValues.name,
          relationship: newValues.relationship,
          dob: newValues.dob ? new Date(newValues.dob) : null,
          contactNumber: newValues.contactNumber || null,
          address: newValues.address || null,
        },
      });
      return;
    }
    const entries = Array.isArray(newValues.entries) ? newValues.entries : [newValues];
    for (const item of entries) {
      await tx.employeeNominee.create({
        data: {
          tenantId,
          userId: empId,
          name: item.name,
          relationship: item.relationship,
          dob: item.dob ? new Date(item.dob) : null,
          contactNumber: item.contactNumber || null,
          address: item.address || null,
        },
      });
    }
    return;
  }

  if (section === 'education') {
    if (action === 'DELETE' && entityId) {
      await tx.employeeEducation.deleteMany({ where: { id: entityId, userId: empId } });
      return;
    }
    if (action === 'UPDATE' && entityId) {
      await tx.employeeEducation.updateMany({
        where: { id: entityId, userId: empId },
        data: {
          qualification: newValues.qualification,
          institutionName: newValues.institutionName,
          specialization: newValues.specialization || null,
          boardUniversity: newValues.boardUniversity || newValues.specialization || '',
          passingYear: newValues.passingYear || '',
          resultType: newValues.resultType || 'CGPA',
          percentageCgpa: newValues.percentageCgpa || null,
          documentUrl: newValues.documentUrl || null,
          documentName: newValues.documentName || null,
          attachments: Array.isArray(newValues.attachments) ? newValues.attachments : [],
          approvalStatus: 'APPROVED',
          approvedById: approverId,
          approvedByName: approverName,
          approvedAt: now,
        },
      });
      return;
    }
    const entries = Array.isArray(newValues.entries) ? newValues.entries : [newValues];
    for (const item of entries) {
      await tx.employeeEducation.create({
        data: {
          userId: empId,
          qualification: item.qualification,
          institutionName: item.institutionName,
          specialization: item.specialization || null,
          boardUniversity: item.boardUniversity || item.specialization || '',
          passingYear: item.passingYear || '',
          resultType: item.resultType || 'CGPA',
          percentageCgpa: item.percentageCgpa || null,
          documentUrl: item.documentUrl || null,
          documentName: item.documentName || null,
          attachments: Array.isArray(item.attachments) ? item.attachments : [],
          approvalStatus: 'APPROVED',
          approvedById: approverId,
          approvedByName: approverName,
          approvedAt: now,
        },
      });
    }
    return;
  }

  if (section === 'certification') {
    if (action === 'DELETE' && entityId) {
      await tx.employeeCertification.deleteMany({ where: { id: entityId, userId: empId, tenantId } });
      return;
    }
    if (action === 'UPDATE' && entityId) {
      const nextStatus = computeCertStatus(newValues.noExpiry, newValues.expiryDate);
      await tx.employeeCertification.updateMany({
        where: { id: entityId, userId: empId, tenantId },
        data: {
          name: newValues.name,
          issuingOrganization: newValues.issuingOrganization,
          issueDate: newValues.issueDate ? new Date(newValues.issueDate) : null,
          expiryDate: newValues.noExpiry ? null : (newValues.expiryDate ? new Date(newValues.expiryDate) : null),
          noExpiry: Boolean(newValues.noExpiry),
          credentialId: newValues.credentialId || null,
          category: newValues.category || 'CERTIFICATION',
          documentUrl: newValues.documentUrl || null,
          documentName: newValues.documentName || null,
          attachments: Array.isArray(newValues.attachments) ? newValues.attachments : [],
          status: nextStatus,
          approvalStatus: 'APPROVED',
          approvedById: approverId,
          approvedByName: approverName,
          approvedAt: now,
        },
      });
      return;
    }
    const entries = Array.isArray(newValues.entries) ? newValues.entries : [newValues];
    for (const item of entries) {
      const nextStatus = computeCertStatus(item.noExpiry, item.expiryDate);
      await tx.employeeCertification.create({
        data: {
          tenantId,
          userId: empId,
          name: item.name,
          issuingOrganization: item.issuingOrganization,
          issueDate: item.issueDate ? new Date(item.issueDate) : null,
          expiryDate: item.noExpiry ? null : (item.expiryDate ? new Date(item.expiryDate) : null),
          noExpiry: Boolean(item.noExpiry),
          credentialId: item.credentialId || null,
          category: item.category || 'CERTIFICATION',
          documentUrl: item.documentUrl || null,
          documentName: item.documentName || null,
          attachments: Array.isArray(item.attachments) ? item.attachments : [],
          status: nextStatus,
          approvalStatus: 'APPROVED',
          approvedById: approverId,
          approvedByName: approverName,
          approvedAt: now,
        },
      });
    }
    return;
  }

  if (section === 'employment') {
    if (action === 'DELETE' && entityId) {
      await tx.workHistory.deleteMany({ where: { id: entityId, userId: empId } });
      return;
    }
    if (action === 'UPDATE' && entityId) {
      await tx.workHistory.updateMany({
        where: { id: entityId, userId: empId },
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
          attachments: Array.isArray(newValues.attachments) ? newValues.attachments : [],
        },
      });
      return;
    }
    const entries = Array.isArray(newValues.entries) ? newValues.entries : [newValues];
    for (const item of entries) {
      await tx.workHistory.create({
        data: {
          userId: empId,
          companyName: item.companyName,
          companyWebsite: item.companyWebsite || null,
          companyAddress: item.companyAddress || null,
          designation: item.designation,
          department: item.department || null,
          empType: item.empType || 'PERMANENT',
          reportingManager: item.reportingManager || null,
          startDate: new Date(item.startDate),
          endDate: item.endDate ? new Date(item.endDate) : null,
          reasonForExit: item.reasonForExit || null,
          description: item.description || null,
          exHrName: item.exHrName || null,
          exHrDesignation: item.exHrDesignation || null,
          exHrEmail: item.exHrEmail || null,
          exHrPhone: item.exHrPhone || null,
          experienceLetterUrl: item.experienceLetterUrl || null,
          experienceLetterName: item.experienceLetterName || null,
          employmentReportUrl: item.employmentReportUrl || null,
          employmentReportName: item.employmentReportName || null,
          attachments: Array.isArray(item.attachments) ? item.attachments : [],
          verifiedStatus: 'PENDING',
        },
      });
    }
    return;
  }

  if (section === 'supporting_documents') {
    const existingDocs = Array.isArray(employee.docs) ? [...employee.docs] : [];
    let nextDocs = existingDocs;
    if (newValues._deleted) {
      nextDocs = existingDocs.filter(
        (d) => d.id !== newValues.deletedId && d.name !== newValues.deletedName
      );
    } else if (Array.isArray(newValues.entries)) {
      nextDocs = [...existingDocs, ...newValues.entries];
    }
    await tx.tenantUser.update({
      where: { id: empId },
      data: { docs: nextDocs },
    });
  }
}

/**
 * Core submission / HR modification engine.
 * Enforces:
 *   - Employee gets ONE initial submission per section (plus ONE controlled correction per rejection).
 *   - Once submitted or approved, employee CANNOT resubmit or overwrite via ANY endpoint.
 *   - HR modifications create pending requests routed dynamically up the Role Hierarchy and NEVER overwrite
 *     official approved data silently.
 *   - Atomic pendingLockKey uniqueness + ProfileSectionState + ProfileAuditLog + targeted Notifications.
 */
export async function submitSectionOrModificationWorkflow({
  req,
  targetUser,
  section,
  action = 'UPDATE',
  entityId = null,
  values = {},
  parentRequestId = null,
  remarks = '',
}) {
  if (!SECTION_META[section]) {
    throw Object.assign(new Error(`Unsupported profile section '${section}'.`), { statusCode: 400 });
  }

  const tenantId = req.tenantId;
  const actorId = req.user.id;
  // Verify authenticated actor's actual database role (never trust client-supplied role labels)
  const dbActor = await prisma.tenantUser.findFirst({
    where: { id: actorId, tenantId, isDeleted: false },
    select: { id: true, name: true, email: true, role: true, managerId: true, department: true },
  });
  if (!dbActor) {
    throw Object.assign(new Error('Authenticated user record not found.'), { statusCode: 403 });
  }
  const actorName = dbActor.name || dbActor.email || req.user.name || 'User';
  const actorRole = String(dbActor.role || 'EMPLOYEE').toUpperCase();
  const isSelf = actorId === targetUser.id;
  const isSuperAdminSelf = isSelf && actorRole === 'SUPER_ADMIN';
  const normalizedAction = ['CREATE', 'UPDATE', 'DELETE'].includes(action) ? action : 'UPDATE';

  // Authorization check
  if (!isSelf) {
    const modCheck = await canActorModifyTargetProfile(req, targetUser);
    if (!modCheck.allowed) {
      throw Object.assign(new Error(modCheck.error), {
        statusCode: modCheck.statusCode || 403,
        code: modCheck.code,
      });
    }
  }

  // Load persisted section state + latest requests + existing child counts BEFORE payload validation
  // so locked/pending sections always enforce 403 SECTION_PENDING_LOCKED / SECTION_LOCKED_AFTER_SUBMISSION
  const [sectionState, latestSectionReq, nomCount, eduCount, certCount, workCount] = await Promise.all([
    prisma.profileSectionState.findUnique({
      where: { tenantId_employeeId_sectionKey: { tenantId, employeeId: targetUser.id, sectionKey: section } },
    }),
    prisma.profileChangeRequest.findFirst({
      where: { tenantId, employeeId: targetUser.id, section },
      orderBy: { submittedAt: 'desc' },
    }),
    section === 'nominee_details' ? prisma.employeeNominee.count({ where: { userId: targetUser.id, tenantId } }) : Promise.resolve(0),
    section === 'education' ? prisma.employeeEducation.count({ where: { userId: targetUser.id } }) : Promise.resolve(0),
    section === 'certification' ? prisma.employeeCertification.count({ where: { userId: targetUser.id, tenantId } }) : Promise.resolve(0),
    section === 'employment' ? prisma.workHistory.count({ where: { userId: targetUser.id } }) : Promise.resolve(0),
  ]);

  const rawPageApprovals = targetUser.pageApprovals && typeof targetUser.pageApprovals === 'object' ? targetUser.pageApprovals : {};
  const legacySecStamp = rawPageApprovals.sections?.[section];
  const hasOfficial = sectionHasOfficialData(section, targetUser, {
    nominees: nomCount > 0 ? [1] : [],
    educations: eduCount > 0 ? [1] : [],
    certifications: certCount > 0 ? [1] : [],
    workHistory: workCount > 0 ? [1] : [],
  });

  // Determine current effective section state
  const currentStatus = sectionState?.status ||
    (latestSectionReq?.status === 'PENDING' ? 'PENDING_APPROVAL'
      : latestSectionReq?.status === 'REJECTED' ? 'REJECTED'
      : legacySecStamp?.approved ? 'APPROVED'
      : hasOfficial ? 'APPROVED' : 'NOT_SUBMITTED');

  const hasUsedInitial = Boolean(
    sectionState?.hasUsedInitialSubmission ||
    currentStatus === 'PENDING_APPROVAL' ||
    currentStatus === 'APPROVED' ||
    (currentStatus === 'REJECTED') ||
    hasOfficial ||
    Boolean(latestSectionReq)
  );

  // Enforce One-Time Initial Submission + Controlled Rejection Correction for single-record sections,
  // while permitting multiple independent CREATE entries for multi-entry sections
  // (education, certification/courses, previous employment, nominees).
  const MULTI_ENTRY_SECTIONS = new Set(['education', 'certification', 'employment', 'nominee_details']);
  const isMultiEntryCreate = MULTI_ENTRY_SECTIONS.has(section) && normalizedAction === 'CREATE' && !entityId;

  let submissionType = 'INITIAL_SUBMISSION';
  let resolvedParentId = null;

  if (isSelf && !isSuperAdminSelf) {
    if (section === 'current_employment') {
      throw Object.assign(new Error('Current employment details are managed by HR.'), {
        statusCode: 403,
        code: 'HR_MANAGED_FIELD_FORBIDDEN',
      });
    }

    if (!isMultiEntryCreate) {
      if (currentStatus === 'PENDING_APPROVAL') {
        throw Object.assign(
          new Error(`${SECTION_LABELS[section]} is already pending approval. Duplicate submissions are not allowed.`),
          { statusCode: 403, code: 'SECTION_PENDING_LOCKED' }
        );
      }

      if (hasUsedInitial) {
        if (currentStatus === 'REJECTED' && (sectionState ? sectionState.resubmissionAllowed : true)) {
          // Controlled single resubmission after explicit rejection
          submissionType = 'RESUBMISSION';
          resolvedParentId = parentRequestId || sectionState?.latestRequestId || latestSectionReq?.id || null;
        } else if (currentStatus === 'APPROVED' && ['HR', 'ADMIN', 'CMD', 'SUPER_ADMIN'].includes(actorRole)) {
          // HR / Leadership initiating a correction on their own approved profile -> must go through higher authority
          submissionType = 'HR_MODIFICATION';
        } else {
          throw Object.assign(
            new Error(
              `You have already submitted ${SECTION_LABELS[section]}. Future modifications must be initiated by authorized HR.`
            ),
            { statusCode: 403, code: 'SECTION_LOCKED_AFTER_SUBMISSION' }
          );
        }
      }
    }
  } else if (!isSelf && !isSuperAdminSelf) {
    // Authorized HR / Admin initiating modification on employee's profile
    submissionType = 'HR_MODIFICATION';
  } else if (isSuperAdminSelf) {
    submissionType = 'SUPER_ADMIN_DIRECT_SAVE';
  }

  const existingChild = await loadExistingChildRecord(section, entityId, targetUser.id, tenantId);
  if ((normalizedAction === 'UPDATE' || normalizedAction === 'DELETE') && entityId && !existingChild) {
    throw Object.assign(new Error('Referenced profile record not found.'), { statusCode: 404 });
  }

  const { oldValues, newValues } = validateAndSanitizeChangePayload(
    section,
    normalizedAction,
    values,
    targetUser,
    existingChild,
    { allowHrManagedFields: !isSelf || section === 'current_employment' }
  );

  if (Object.keys(newValues).length === 0) {
    throw Object.assign(new Error('No changes detected compared to current official information.'), { statusCode: 400 });
  }

  // Dynamic Role Hierarchy Approver Resolution (bypassed for SUPER_ADMIN self-profile)
  let approverResolution = null;
  let canAutoApplyTopAuthority = false;
  if (!isSuperAdminSelf) {
    approverResolution = await resolveNextApproverForProfileSubmission({
      tenantId,
      targetUser,
      submittedByUser: {
        id: actorId,
        name: actorName,
        role: actorRole,
        managerId: dbActor.managerId,
        department: dbActor.department,
      },
    });

    const actorRank = getRoleRank(actorRole, approverResolution.policy?.customRoleRanks);
    canAutoApplyTopAuthority =
      !isSelf &&
      actorRole === 'SUPER_ADMIN' &&
      !approverResolution.policy?.requirePeerApprovalForSuperAdmin &&
      (!approverResolution.primaryApprover || approverResolution.primaryApprover.rank <= actorRank);

    // If acting user IS HR/Admin modifying an approved/existing section (or self) and higher authority is required, ensure an approver exists
    if (isSelf && !approverResolution.primaryApprover) {
      throw Object.assign(
        new Error('No higher-level authorized approver is available in your Role Hierarchy to review this submission.'),
        { statusCode: 403, code: 'NO_HIGHER_APPROVER_AVAILABLE' }
      );
    }
    if (!isSelf && !canAutoApplyTopAuthority && !approverResolution.primaryApprover) {
      throw Object.assign(
        new Error('No higher-level authorized approver is configured in Role Hierarchy for this HR modification.'),
        { statusCode: 403, code: 'NO_HIGHER_APPROVER_AVAILABLE' }
      );
    }
  }

  const now = new Date();
  const nextVersion = Math.max(sectionState?.version || 0, latestSectionReq?.version || 0) + 1;
  const lockScope = entityId || (isMultiEntryCreate ? `CREATE:${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : '__SECTION__');
  const pendingLockKey = `${tenantId}:${targetUser.id}:${section}:${lockScope}`;

  try {
    const txResult = await prisma.$transaction(async (tx) => {
      // SUPER_ADMIN completing or editing their own profile: save directly without approval request or notification
      if (isSuperAdminSelf) {
        await applyApprovedSectionPayloadTx(tx, {
          tenantId,
          empId: targetUser.id,
          employee: targetUser,
          section,
          action: normalizedAction,
          entityId,
          newValues,
          approverId: actorId,
          approverName: actorName,
          now,
        });

        const freshUser = await tx.tenantUser.findUnique({ where: { id: targetUser.id }, select: { pageApprovals: true } });
        const pageApprovals = freshUser?.pageApprovals && typeof freshUser.pageApprovals === 'object' ? { ...freshUser.pageApprovals } : {};
        const sectionsMap = pageApprovals.sections && typeof pageApprovals.sections === 'object' ? { ...pageApprovals.sections } : {};
        sectionsMap[section] = {
          approved: true,
          approvedById: actorId,
          approvedByName: actorName,
          approvedByRole: actorRole,
          approvedAt: now.toISOString(),
        };
        pageApprovals.sections = sectionsMap;

        await tx.tenantUser.update({
          where: { id: targetUser.id },
          data: {
            pageApprovals,
            profileApprovedById: actorId,
            profileApprovedByName: actorName,
            profileApprovedAt: now,
          },
        });

        await tx.profileSectionState.upsert({
          where: { tenantId_employeeId_sectionKey: { tenantId, employeeId: targetUser.id, sectionKey: section } },
          create: {
            tenantId,
            employeeId: targetUser.id,
            sectionKey: section,
            status: 'APPROVED',
            hasUsedInitialSubmission: true,
            resubmissionAllowed: false,
            submittedById: actorId,
            submittedByRole: actorRole,
            submittedAt: now,
            approvedById: actorId,
            approvedByName: actorName,
            approvedByRole: actorRole,
            approvedAt: now,
            version: nextVersion,
          },
          update: {
            status: 'APPROVED',
            hasUsedInitialSubmission: true,
            resubmissionAllowed: false,
            submittedById: actorId,
            submittedByRole: actorRole,
            submittedAt: now,
            approvedById: actorId,
            approvedByName: actorName,
            approvedByRole: actorRole,
            approvedAt: now,
            version: nextVersion,
          },
        });

        await tx.profileAuditLog.create({
          data: {
            tenantId,
            employeeId: targetUser.id,
            sectionKey: section,
            action: 'SUPER_ADMIN_SELF_SAVED',
            actorId,
            actorName,
            actorRole,
            approverId: actorId,
            approverName: actorName,
            approverRole: actorRole,
            previousData: oldValues,
            newData: newValues,
            remarks: remarks || 'Saved directly by SUPER_ADMIN without approval workflow',
            version: nextVersion,
          },
        });

        return { request: null, autoApplied: true, selfSaved: true, notifyRecipientIds: [] };
      }

      // Auto-apply only for top SUPER_ADMIN modifying ANOTHER employee when no higher rank exists
      if (canAutoApplyTopAuthority) {
        await applyApprovedSectionPayloadTx(tx, {
          tenantId,
          empId: targetUser.id,
          employee: targetUser,
          section,
          action: normalizedAction,
          entityId,
          newValues,
          approverId: actorId,
          approverName: actorName,
          now,
        });

        const freshUser = await tx.tenantUser.findUnique({ where: { id: targetUser.id }, select: { pageApprovals: true } });
        const pageApprovals = freshUser?.pageApprovals && typeof freshUser.pageApprovals === 'object' ? { ...freshUser.pageApprovals } : {};
        const sectionsMap = pageApprovals.sections && typeof pageApprovals.sections === 'object' ? { ...pageApprovals.sections } : {};
        sectionsMap[section] = {
          approved: true,
          approvedById: actorId,
          approvedByName: actorName,
          approvedByRole: actorRole,
          approvedAt: now.toISOString(),
        };
        pageApprovals.sections = sectionsMap;

        await tx.tenantUser.update({
          where: { id: targetUser.id },
          data: {
            pageApprovals,
            profileApprovedById: actorId,
            profileApprovedByName: actorName,
            profileApprovedAt: now,
          },
        });

        const reqRow = await tx.profileChangeRequest.create({
          data: {
            tenantId,
            employeeId: targetUser.id,
            section,
            sectionLabel: SECTION_LABELS[section],
            entityId: entityId || null,
            action: normalizedAction,
            submissionType: 'HR_MODIFICATION',
            oldValues,
            newValues,
            status: 'APPROVED',
            pendingLockKey: null,
            version: nextVersion,
            submittedById: actorId,
            submittedByName: actorName,
            submittedByRole: actorRole,
            submittedAt: now,
            reviewedById: actorId,
            reviewedByName: actorName,
            reviewedByRole: actorRole,
            reviewedAt: now,
            reviewerRemarks: remarks || null,
          },
        });

        await tx.profileSectionState.upsert({
          where: { tenantId_employeeId_sectionKey: { tenantId, employeeId: targetUser.id, sectionKey: section } },
          create: {
            tenantId,
            employeeId: targetUser.id,
            sectionKey: section,
            status: 'APPROVED',
            hasUsedInitialSubmission: true,
            resubmissionAllowed: false,
            latestRequestId: reqRow.id,
            submittedById: actorId,
            submittedByRole: actorRole,
            submittedAt: now,
            approvedById: actorId,
            approvedByName: actorName,
            approvedByRole: actorRole,
            approvedAt: now,
            version: nextVersion,
          },
          update: {
            status: 'APPROVED',
            hasUsedInitialSubmission: true,
            resubmissionAllowed: false,
            latestRequestId: reqRow.id,
            approvedById: actorId,
            approvedByName: actorName,
            approvedByRole: actorRole,
            approvedAt: now,
            version: nextVersion,
          },
        });

        await tx.profileAuditLog.create({
          data: {
            tenantId,
            employeeId: targetUser.id,
            sectionKey: section,
            requestId: reqRow.id,
            action: 'HR_MODIFIED',
            actorId,
            actorName,
            actorRole,
            approverId: actorId,
            approverName: actorName,
            approverRole: actorRole,
            previousData: oldValues,
            newData: newValues,
            remarks: remarks || 'Applied by top governance authority',
            version: nextVersion,
          },
        });

        await tx.notification.create({
          data: {
            tenantId,
            recipientId: targetUser.id,
            senderId: actorId,
            type: 'PROFILE_CHANGE_APPROVED',
            title: `${SECTION_LABELS[section]} Updated by ${actorRole}`,
            body: `${actorName} updated your ${SECTION_LABELS[section]} information.`,
            entityType: 'PROFILE',
            entityId: reqRow.id,
          },
        });

        return { request: reqRow, autoApplied: true, notifyRecipientIds: [targetUser.id] };
      }

      // Standard & HR Modification Pending Approval Path (staged, official data preserved)
      const primary = approverResolution.primaryApprover;
      const delegatedFrom = approverResolution.delegatedFrom;

      const reqRow = await tx.profileChangeRequest.create({
        data: {
          tenantId,
          employeeId: targetUser.id,
          section,
          sectionLabel: SECTION_LABELS[section],
          entityId: entityId || null,
          action: normalizedAction,
          submissionType,
          oldValues,
          newValues,
          status: 'PENDING',
          pendingLockKey,
          version: nextVersion,
          parentRequestId: resolvedParentId,
          submittedById: actorId,
          submittedByName: actorName,
          submittedByRole: actorRole,
          submittedAt: now,
          assignedApproverId: primary?.id || null,
          assignedApproverName: primary?.name || null,
          assignedApproverRole: primary?.role || null,
          delegatedToId: primary?.isDelegated ? primary.id : null,
          delegatedToName: primary?.isDelegated ? primary.name : null,
          reviewerRemarks: remarks || null,
        },
      });

      await tx.profileSectionState.upsert({
        where: { tenantId_employeeId_sectionKey: { tenantId, employeeId: targetUser.id, sectionKey: section } },
        create: {
          tenantId,
          employeeId: targetUser.id,
          sectionKey: section,
          status: 'PENDING_APPROVAL',
          hasUsedInitialSubmission: true,
          resubmissionAllowed: false,
          resubmissionCount: submissionType === 'RESUBMISSION' ? 1 : 0,
          latestRequestId: reqRow.id,
          assignedApproverId: primary?.id || null,
          submittedById: actorId,
          submittedByRole: actorRole,
          submittedAt: now,
          version: nextVersion,
        },
        update: {
          status: 'PENDING_APPROVAL',
          hasUsedInitialSubmission: true,
          resubmissionAllowed: false,
          resubmissionCount: submissionType === 'RESUBMISSION'
            ? { increment: 1 }
            : undefined,
          latestRequestId: reqRow.id,
          assignedApproverId: primary?.id || null,
          submittedById: actorId,
          submittedByRole: actorRole,
          submittedAt: now,
          version: nextVersion,
        },
      });

      const auditAction =
        submissionType === 'RESUBMISSION'
          ? 'RESUBMITTED'
          : submissionType === 'HR_MODIFICATION'
            ? 'HR_MODIFIED'
            : 'SUBMITTED';

      await tx.profileAuditLog.create({
        data: {
          tenantId,
          employeeId: targetUser.id,
          sectionKey: section,
          requestId: reqRow.id,
          action: auditAction,
          actorId,
          actorName,
          actorRole,
          approverId: primary?.id || null,
          approverName: primary?.name || null,
          approverRole: primary?.role || null,
          previousData: oldValues,
          newData: newValues,
          remarks: delegatedFrom
            ? `Routed to ${primary?.name} (${primary?.role}) via ${delegatedFrom.escalated ? 'escalation' : 'delegation'} from ${delegatedFrom.name}`
            : (remarks || null),
          version: nextVersion,
        },
      });

      // Notify assigned higher-level approver(s) (never self/employee if actor != approver)
      const recipientIds = Array.from(
        new Set(
          (approverResolution.candidateApproverIds || [primary?.id])
            .filter((id) => id && id !== actorId && id !== targetUser.id)
        )
      );

      if (recipientIds.length > 0) {
        const title =
          submissionType === 'HR_MODIFICATION'
            ? `HR Profile Modification Pending Approval`
            : `Profile Submission Pending Approval`;
        const body =
          submissionType === 'HR_MODIFICATION'
            ? `${actorName} (${actorRole}) proposed updates to ${targetUser.name}'s ${SECTION_LABELS[section]} for higher-authority review.`
            : `${targetUser.name} submitted ${SECTION_LABELS[section]} for review.`;

        await tx.notification.createMany({
          data: recipientIds.map((rid) => ({
            tenantId,
            recipientId: rid,
            senderId: actorId,
            type: 'PROFILE_CHANGE_REQUESTED',
            title,
            body,
            entityType: 'PROFILE',
            entityId: reqRow.id,
          })),
        });
      }

      return { request: reqRow, autoApplied: false, notifyRecipientIds: recipientIds };
    });

    try {
      emitToTenant(tenantId, 'profile_change_request_updated', {
        id: txResult.request?.id || null,
        employeeId: targetUser.id,
        section,
        status: txResult.request?.status || 'APPROVED',
      });
      if (txResult.request) {
        for (const rid of txResult.notifyRecipientIds) {
          emitToUser(rid, 'notification', { type: 'PROFILE_CHANGE_REQUESTED', entityId: txResult.request.id });
        }
      }
      if (!txResult.autoApplied && txResult.notifyRecipientIds.length > 0) {
        const approvers = await prisma.tenantUser.findMany({
          where: { id: { in: txResult.notifyRecipientIds }, isDeleted: false },
          select: { email: true, name: true },
        });
        const tenantInfo = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { companyName: true } });
        const companyLabel = tenantInfo?.companyName || 'Karyam';
        for (const ap of approvers) {
          if (ap.email) {
            sendMail({
              to: ap.email,
              fromName: `${companyLabel} via Karyam`,
              subject: `Profile Approval Required: ${targetUser.name} — ${SECTION_LABELS[section]}`,
              html: `<p>Hi ${ap.name || 'Approver'},</p><p><strong>${targetUser.name}</strong> has submitted <strong>${SECTION_LABELS[section]}</strong> for HR/Hierarchy review at <strong>${companyLabel}</strong>.</p>`,
              text: `${targetUser.name} submitted ${SECTION_LABELS[section]} for review.`,
              event: 'PROFILE_SUBMISSION_NOTIFICATION',
            }).catch(() => {});
          }
        }
      }
    } catch {
      // Non-fatal socket/email notification failure
    }

    return txResult;
  } catch (err) {
    if (err?.code === 'P2002') {
      throw Object.assign(
        new Error(`A pending approval request already exists for ${SECTION_LABELS[section]}. Concurrent duplicate submissions are blocked.`),
        { statusCode: 409, code: 'DUPLICATE_PENDING_SUBMISSION' }
      );
    }
    throw err;
  }
}

/**
 * Atomic, race-safe approval of a pending ProfileChangeRequest.
 * Uses conditional updateMany inside prisma.$transaction to block concurrent double-approvals,
 * applies official data, updates ProfileSectionState & pageApprovals fresh inside tx, and logs ProfileAuditLog.
 */
export async function approveProfileRequestWorkflow({ req, requestId, remarks = '' }) {
  const approverName = req.user.name || req.user.email || 'HR';
  const approverRole = String(req.user.role || 'HR').toUpperCase();
  const now = new Date();

  const initialRow = await prisma.profileChangeRequest.findFirst({
    where: { id: requestId, tenantId: req.tenantId },
    include: { employee: { include: { bankDetails: true } } },
  });
  if (!initialRow) {
    throw Object.assign(new Error('Profile change request not found.'), { statusCode: 404 });
  }
  if (initialRow.status !== 'PENDING') {
    throw Object.assign(new Error(`Request has already been ${initialRow.status.toLowerCase()}.`), {
      statusCode: 409,
      code: 'ALREADY_REVIEWED',
    });
  }

  const perm = await canActorReviewTargetUser(req, initialRow.employee, initialRow);
  if (!perm.allowed) {
    throw Object.assign(new Error(perm.error), { statusCode: perm.statusCode || 403, code: perm.code });
  }

  const updatedRequest = await prisma.$transaction(async (tx) => {
    // Atomic CAS lock — prevents two concurrent approvals or approve+reject race
    const claimed = await tx.profileChangeRequest.updateMany({
      where: { id: requestId, tenantId: req.tenantId, status: 'PENDING' },
      data: {
        status: 'APPROVED',
        pendingLockKey: null,
        reviewedById: req.user.id,
        reviewedByName: approverName,
        reviewedByRole: approverRole,
        reviewedAt: now,
        reviewerRemarks: remarks ? String(remarks).trim() : initialRow.reviewerRemarks,
      },
    });
    if (claimed.count === 0) {
      throw Object.assign(new Error('Request has already been reviewed concurrently.'), {
        statusCode: 409,
        code: 'CONCURRENT_REVIEW_CONFLICT',
      });
    }

    const requestRow = await tx.profileChangeRequest.findUnique({
      where: { id: requestId },
      include: { employee: { include: { bankDetails: true } } },
    });

    const empId = requestRow.employeeId;
    const section = requestRow.section;
    const newValues = requestRow.newValues && typeof requestRow.newValues === 'object' ? requestRow.newValues : {};

    await applyApprovedSectionPayloadTx(tx, {
      tenantId: req.tenantId,
      empId,
      employee: requestRow.employee,
      section,
      action: requestRow.action,
      entityId: requestRow.entityId,
      newValues,
      approverId: req.user.id,
      approverName,
      now,
    });

    // Re-read fresh pageApprovals INSIDE transaction to eliminate lost-update race
    const freshEmp = await tx.tenantUser.findUnique({
      where: { id: empId },
      select: { pageApprovals: true },
    });
    const existingApprovals =
      freshEmp?.pageApprovals && typeof freshEmp.pageApprovals === 'object'
        ? { ...freshEmp.pageApprovals }
        : {};
    const existingSections =
      existingApprovals.sections && typeof existingApprovals.sections === 'object'
        ? { ...existingApprovals.sections }
        : {};
    existingSections[section] = {
      approved: true,
      approvedById: req.user.id,
      approvedByName: approverName,
      approvedByRole: approverRole,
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

    await tx.profileSectionState.upsert({
      where: { tenantId_employeeId_sectionKey: { tenantId: req.tenantId, employeeId: empId, sectionKey: section } },
      create: {
        tenantId: req.tenantId,
        employeeId: empId,
        sectionKey: section,
        status: 'APPROVED',
        hasUsedInitialSubmission: true,
        resubmissionAllowed: false,
        latestRequestId: requestRow.id,
        approvedById: req.user.id,
        approvedByName: approverName,
        approvedByRole: approverRole,
        approvedAt: now,
        version: requestRow.version || 1,
      },
      update: {
        status: 'APPROVED',
        hasUsedInitialSubmission: true,
        resubmissionAllowed: false,
        latestRequestId: requestRow.id,
        approvedById: req.user.id,
        approvedByName: approverName,
        approvedByRole: approverRole,
        approvedAt: now,
        version: requestRow.version || 1,
      },
    });

    await tx.profileAuditLog.create({
      data: {
        tenantId: req.tenantId,
        employeeId: empId,
        sectionKey: section,
        requestId: requestRow.id,
        action: 'APPROVED',
        actorId: req.user.id,
        actorName: approverName,
        actorRole: approverRole,
        approverId: req.user.id,
        approverName,
        approverRole,
        previousData: requestRow.oldValues,
        newData: newValues,
        remarks: remarks ? String(remarks).trim() : null,
        version: requestRow.version || 1,
      },
    });

    const notifyTargets = new Set([empId]);
    if (requestRow.submittedById && requestRow.submittedById !== empId && requestRow.submittedById !== req.user.id) {
      notifyTargets.add(requestRow.submittedById);
    }

    await tx.notification.createMany({
      data: Array.from(notifyTargets).map((recipientId) => ({
        tenantId: req.tenantId,
        recipientId,
        senderId: req.user.id,
        type: 'PROFILE_CHANGE_APPROVED',
        title: `${requestRow.sectionLabel} Approved`,
        body: `${approverName} (${approverRole}) approved ${recipientId === empId ? 'your' : `${requestRow.employee.name}'s`} ${requestRow.sectionLabel} update.`,
        entityType: 'PROFILE',
        entityId: requestRow.id,
      })),
    });

    return requestRow;
  });

  // A self-submitted employment entry is created only after HR approval. If
  // the employee requested verification at submission time, dispatch the
  // guest link immediately after the record becomes official. Failures remain
  // recoverable through the HR resend action.
  if (updatedRequest.section === 'employment' && updatedRequest.action === 'CREATE') {
    const values = updatedRequest.newValues && typeof updatedRequest.newValues === 'object' ? updatedRequest.newValues : {};
    const requested = Boolean(values._sendVerificationLink || (Array.isArray(values.entries) && values.entries.some((entry) => entry?._sendVerificationLink)));
    if (requested) {
      const targetValues = Array.isArray(values.entries) ? values.entries.find((entry) => entry?._sendVerificationLink) || values.entries[0] : values;
      const workHistory = await prisma.workHistory.findFirst({
        where: { userId: updatedRequest.employeeId, companyName: targetValues?.companyName, exHrEmail: targetValues?.exHrEmail || undefined },
        orderBy: { createdAt: 'desc' },
      });
      if (workHistory) {
        const dispatch = await dispatchEmploymentVerification({
          workHistoryId: workHistory.id,
          tenantId: req.tenantId,
          employeeName: updatedRequest.employee?.name,
          actorName: approverName,
        });
        if (dispatch.status !== 'SENT') console.error(`[employment-verification] automatic dispatch after approval failed request=${updatedRequest.id}: ${dispatch.error}`);
      }
    }
  }

  try {
    emitToTenant(req.tenantId, 'employee_status_updated', {
      id: updatedRequest.employeeId,
      changeRequestId: updatedRequest.id,
      status: 'APPROVED',
    });
    emitToTenant(req.tenantId, 'profile_change_request_updated', {
      id: updatedRequest.id,
      employeeId: updatedRequest.employeeId,
      status: 'APPROVED',
    });
    const empEmail = updatedRequest.employee?.personalEmail || updatedRequest.employee?.email;
    if (empEmail) {
      sendMail({
        to: empEmail,
        subject: `Approved: ${updatedRequest.sectionLabel}`,
        html: `<p>Hi ${updatedRequest.employee?.name || 'Employee'},</p><p>Your <strong>${updatedRequest.sectionLabel}</strong> submission has been approved by <strong>${approverName}</strong>.</p>`,
        text: `Your ${updatedRequest.sectionLabel} submission has been approved by ${approverName}.`,
        event: 'PROFILE_CHANGE_APPROVED',
      }).catch(() => {});
    }
  } catch {
    // Non-fatal socket/email failure
  }

  return updatedRequest;
}

/**
 * Atomic rejection of a pending ProfileChangeRequest.
 * Preserves existing official profile data, records mandatory rejectionReason + audit trail,
 * enables single controlled resubmission for initial submissions, and notifies submitter + employee.
 */
export async function rejectProfileRequestWorkflow({ req, requestId, rejectionReason, allowResubmission = true }) {
  const cleanReason = String(rejectionReason || '').trim();
  if (!cleanReason) {
    throw Object.assign(new Error('Rejection remarks are required.'), { statusCode: 400 });
  }

  const initialRow = await prisma.profileChangeRequest.findFirst({
    where: { id: requestId, tenantId: req.tenantId },
    include: { employee: true },
  });
  if (!initialRow) {
    throw Object.assign(new Error('Profile change request not found.'), { statusCode: 404 });
  }
  if (initialRow.status !== 'PENDING') {
    throw Object.assign(new Error(`Request has already been ${initialRow.status.toLowerCase()}.`), {
      statusCode: 409,
      code: 'ALREADY_REVIEWED',
    });
  }

  const perm = await canActorReviewTargetUser(req, initialRow.employee, initialRow);
  if (!perm.allowed) {
    throw Object.assign(new Error(perm.error), { statusCode: perm.statusCode || 403, code: perm.code });
  }

  const reviewerName = req.user.name || req.user.email || 'HR';
  const reviewerRole = String(req.user.role || 'HR').toUpperCase();
  const now = new Date();

  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.profileChangeRequest.updateMany({
      where: { id: requestId, tenantId: req.tenantId, status: 'PENDING' },
      data: {
        status: 'REJECTED',
        pendingLockKey: null,
        rejectionReason: cleanReason,
        reviewedById: req.user.id,
        reviewedByName: reviewerName,
        reviewedByRole: reviewerRole,
        reviewedAt: now,
      },
    });
    if (claimed.count === 0) {
      throw Object.assign(new Error('Request has already been reviewed concurrently.'), {
        statusCode: 409,
        code: 'CONCURRENT_REVIEW_CONFLICT',
      });
    }

    const rej = await tx.profileChangeRequest.findUnique({ where: { id: requestId } });
    const existingState = await tx.profileSectionState.findUnique({
      where: { tenantId_employeeId_sectionKey: { tenantId: req.tenantId, employeeId: initialRow.employeeId, sectionKey: initialRow.section } },
    });

    const keepOfficialApproved =
      Boolean(existingState?.approvedAt) && initialRow.submissionType === 'HR_MODIFICATION';

    await tx.profileSectionState.upsert({
      where: { tenantId_employeeId_sectionKey: { tenantId: req.tenantId, employeeId: initialRow.employeeId, sectionKey: initialRow.section } },
      create: {
        tenantId: req.tenantId,
        employeeId: initialRow.employeeId,
        sectionKey: initialRow.section,
        status: keepOfficialApproved ? 'APPROVED' : 'REJECTED',
        hasUsedInitialSubmission: true,
        resubmissionAllowed: keepOfficialApproved ? false : Boolean(allowResubmission),
        latestRequestId: rej.id,
        rejectedById: req.user.id,
        rejectedByName: reviewerName,
        rejectedByRole: reviewerRole,
        rejectedAt: now,
        rejectionReason: cleanReason,
        version: rej.version || 1,
      },
      update: {
        status: keepOfficialApproved ? 'APPROVED' : 'REJECTED',
        resubmissionAllowed: keepOfficialApproved ? false : Boolean(allowResubmission),
        latestRequestId: rej.id,
        rejectedById: req.user.id,
        rejectedByName: reviewerName,
        rejectedByRole: reviewerRole,
        rejectedAt: now,
        rejectionReason: cleanReason,
      },
    });

    await tx.profileAuditLog.create({
      data: {
        tenantId: req.tenantId,
        employeeId: initialRow.employeeId,
        sectionKey: initialRow.section,
        requestId: rej.id,
        action: 'REJECTED',
        actorId: req.user.id,
        actorName: reviewerName,
        actorRole: reviewerRole,
        approverId: req.user.id,
        approverName: reviewerName,
        approverRole: reviewerRole,
        previousData: rej.oldValues,
        newData: rej.newValues,
        rejectionReason: cleanReason,
        version: rej.version || 1,
      },
    });

    const notifyTargets = new Set([initialRow.employeeId]);
    if (initialRow.submittedById && initialRow.submittedById !== initialRow.employeeId && initialRow.submittedById !== req.user.id) {
      notifyTargets.add(initialRow.submittedById);
    }

    await tx.notification.createMany({
      data: Array.from(notifyTargets).map((recipientId) => ({
        tenantId: req.tenantId,
        recipientId,
        senderId: req.user.id,
        type: 'PROFILE_CHANGE_REJECTED',
        title: `${initialRow.sectionLabel} Rejected`,
        body: `${reviewerName} (${reviewerRole}) rejected the ${initialRow.sectionLabel} update: "${cleanReason}".`,
        entityType: 'PROFILE',
        entityId: rej.id,
      })),
    });

    return rej;
  });

  try {
    emitToTenant(req.tenantId, 'profile_change_request_updated', {
      id: updated.id,
      employeeId: initialRow.employeeId,
      status: 'REJECTED',
    });
    const empEmail = initialRow.employee?.personalEmail || initialRow.employee?.email;
    if (empEmail) {
      sendMail({
        to: empEmail,
        subject: `Action Required: ${initialRow.sectionLabel} Returned`,
        html: `<p>Hi ${initialRow.employee?.name || 'Employee'},</p><p>Your <strong>${initialRow.sectionLabel}</strong> submission was returned by <strong>${reviewerName}</strong> with remarks:</p><blockquote>${cleanReason}</blockquote>`,
        text: `Your ${initialRow.sectionLabel} submission was returned by ${reviewerName}: ${cleanReason}`,
        event: 'PROFILE_CHANGE_REJECTED',
      }).catch(() => {});
    }
  } catch {
    // Non-fatal socket/email failure
  }

  return updated;
}
