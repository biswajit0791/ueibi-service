import { prisma } from '../lib/prisma.js';
import { checkUserPermission } from './permission.service.js';

export const SELF_SERVICE_SECTIONS = [
  'basic_info',
  'contact_details',
  'emergency_contact',
  'addresses',
  'identification_ids',
  'bank_details',
  'nominee_details',
  'professional_info',
];

export const SECTION_META = {
  basic_info: { label: 'Basic Information', pageKey: 'personal_info' },
  contact_details: { label: 'Contact Details', pageKey: 'personal_info' },
  emergency_contact: { label: 'Emergency Contact', pageKey: 'personal_info' },
  addresses: { label: 'Addresses', pageKey: 'personal_info' },
  identification_ids: { label: 'Identification & Official IDs', pageKey: 'personal_info' },
  bank_details: { label: 'Bank Details', pageKey: 'personal_info' },
  nominee_details: { label: 'Nominee Details', pageKey: 'personal_info' },
  professional_info: { label: 'Professional Information', pageKey: 'company_progress' },
  education: { label: 'Education', pageKey: 'education_certification' },
  certification: { label: 'Certifications', pageKey: 'education_certification' },
  employment: { label: 'Previous Employment', pageKey: 'employment' },
  current_employment: { label: 'Current Employment', pageKey: 'employment' },
};

const ELEVATED_REVIEW_ROLES = ['SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'];
const UNSCOPED_REVIEW_ROLES = ['SUPER_ADMIN', 'ADMIN'];

export function isValidPersistedApprover(approvedById, targetUser) {
  if (!approvedById || !targetUser) return false;
  if (approvedById === targetUser.id) {
    return String(targetUser.role || '').toUpperCase() === 'SUPER_ADMIN';
  }
  return true;
}

export function sectionHasOfficialData(sectionKey, targetUser, { nominees = [], educations = [], certifications = [], workHistory = [] } = {}) {
  if (!targetUser) return false;
  switch (sectionKey) {
    case 'basic_info':
      return Boolean(
        targetUser.dob ||
        targetUser.gender ||
        targetUser.maritalStatus ||
        targetUser.bloodGroup ||
        targetUser.nationality
      );
    case 'contact_details':
      return Boolean(targetUser.personalEmail || targetUser.alternatePhone || targetUser.phone);
    case 'emergency_contact':
      return Boolean(
        targetUser.emergencyContactRelation ||
        targetUser.emergencyContactName ||
        targetUser.emergencyContactPhone ||
        targetUser.emergencyContact
      );
    case 'addresses':
      return Boolean(
        targetUser.presentAddressLine1 ||
        targetUser.presentCity ||
        targetUser.permanentAddressLine1 ||
        targetUser.permanentCity
      );
    case 'identification_ids':
      return Boolean(
        targetUser.pan ||
        targetUser.aadhaar ||
        targetUser.uan ||
        targetUser.pfNumber ||
        targetUser.esic
      );
    case 'bank_details':
      return Boolean(
        targetUser.bankDetails?.bankName ||
        targetUser.bankDetails?.accountNumber ||
        targetUser.bankDetails?.ifscCode
      );
    case 'nominee_details':
      return (nominees?.length || 0) > 0;
    case 'professional_info':
      return Boolean(
        targetUser.profileSummary ||
        targetUser.linkedinUrl ||
        (Array.isArray(targetUser.primarySkills) && targetUser.primarySkills.length > 0) ||
        (Array.isArray(targetUser.secondarySkills) && targetUser.secondarySkills.length > 0)
      );
    case 'education':
      return (educations?.length || 0) > 0;
    case 'certification':
      return (certifications?.length || 0) > 0;
    case 'employment':
      return (workHistory?.length || 0) > 0;
    case 'current_employment':
      return Boolean(targetUser.designation || targetUser.department || targetUser.joinDate);
    default:
      return false;
  }
}

/**
 * Computes strictly verified, independent section-wise approval statuses and overall profile approval state.
 * Never trusts self-approvals by non-SUPER_ADMIN users and never marks empty/unsubmitted sections as Approved.
 */
export function computeProfileApprovalState({
  targetUser,
  approverUser = null,
  changeRequests = [],
  nominees = [],
  educations = [],
  certifications = [],
  workHistory = [],
}) {
  const rawPageApprovals =
    targetUser?.pageApprovals && typeof targetUser.pageApprovals === 'object'
      ? targetUser.pageApprovals
      : {};
  const sectionStamps =
    rawPageApprovals.sections && typeof rawPageApprovals.sections === 'object'
      ? rawPageApprovals.sections
      : {};

  const sectionStatuses = {};
  const recordsCtx = { nominees, educations, certifications, workHistory };

  for (const [sectionKey, meta] of Object.entries(SECTION_META)) {
    const hasData = sectionHasOfficialData(sectionKey, targetUser, recordsCtx);
    const matchingReqs = (changeRequests || []).filter((r) => r.section === sectionKey);
    const pendingReq = matchingReqs.find((r) => r.status === 'PENDING') || null;
    const latestReq = matchingReqs[0] || null;
    const latestApprovedReq =
      matchingReqs.find(
        (r) => r.status === 'APPROVED' && isValidPersistedApprover(r.reviewedById, targetUser)
      ) || null;

    const sectionStamp = sectionStamps[sectionKey];
    const pageStamp = rawPageApprovals[meta.pageKey];
    const validSectionStamp =
      sectionStamp?.approved && isValidPersistedApprover(sectionStamp.approvedById, targetUser)
        ? sectionStamp
        : null;
    const validLegacyPageStamp =
      !rawPageApprovals.sections &&
      pageStamp?.approved &&
      isValidPersistedApprover(pageStamp.approvedById, targetUser)
        ? pageStamp
        : null;

    if (sectionKey === 'current_employment') {
      sectionStatuses[sectionKey] = {
        section: sectionKey,
        label: meta.label,
        status: hasData ? 'APPROVED' : 'NOT_SUBMITTED',
        managedBy: 'HR',
        hasOfficialData: hasData,
        approvedByName: validSectionStamp?.approvedByName || validLegacyPageStamp?.approvedByName || (hasData ? 'HR Managed' : null),
        approvedByRole: validSectionStamp?.approvedByRole || 'HR',
        approvedAt: validSectionStamp?.approvedAt || validLegacyPageStamp?.approvedAt || null,
        pendingRequest: null,
        latestRequest: null,
        rejectionReason: null,
      };
      continue;
    }

    if (sectionKey === 'education' || sectionKey === 'certification' || sectionKey === 'employment') {
      const childRows =
        sectionKey === 'education' ? educations : sectionKey === 'certification' ? certifications : workHistory;
      const childPending =
        sectionKey === 'employment'
          ? false
          : childRows.some((r) => r.approvalStatus === 'PENDING');
      const childRejected =
        sectionKey === 'employment'
          ? childRows.find((r) => r.verifiedStatus === 'REJECTED')
          : childRows.find((r) => r.approvalStatus === 'REJECTED');
      const childAllApproved =
        childRows.length > 0 &&
        (sectionKey === 'employment'
          ? childRows.some((r) => r.verifiedStatus === 'VERIFIED') || Boolean(validSectionStamp || validLegacyPageStamp)
          : childRows.every((r) => r.approvalStatus === 'APPROVED' && isValidPersistedApprover(r.approvedById, targetUser)));

      let status = 'NOT_SUBMITTED';
      if (pendingReq || childPending) {
        status = 'PENDING_APPROVAL';
      } else if (latestReq?.status === 'REJECTED' || childRejected) {
        status = 'REJECTED';
      } else if (childAllApproved || (hasData && (validSectionStamp || validLegacyPageStamp || latestApprovedReq))) {
        status = 'APPROVED';
      } else if (hasData) {
        status = 'PENDING_APPROVAL';
      }

      const firstApprovedChild =
        sectionKey === 'employment'
          ? childRows.find((r) => r.verifiedStatus === 'VERIFIED')
          : childRows.find((r) => r.approvalStatus === 'APPROVED');

      sectionStatuses[sectionKey] = {
        section: sectionKey,
        label: meta.label,
        status,
        hasOfficialData: hasData,
        approvedByName:
          latestApprovedReq?.reviewedByName ||
          validSectionStamp?.approvedByName ||
          firstApprovedChild?.approvedByName ||
          firstApprovedChild?.verifiedByExHrName ||
          validLegacyPageStamp?.approvedByName ||
          null,
        approvedByRole:
          latestApprovedReq?.reviewedByRole ||
          validSectionStamp?.approvedByRole ||
          (firstApprovedChild ? 'HR' : null),
        approvedAt:
          latestApprovedReq?.reviewedAt ||
          validSectionStamp?.approvedAt ||
          firstApprovedChild?.approvedAt ||
          firstApprovedChild?.verifiedAt ||
          validLegacyPageStamp?.approvedAt ||
          null,
        rejectionReason: latestReq?.status === 'REJECTED' ? latestReq.rejectionReason : null,
        reviewedByName: latestReq?.reviewedByName || null,
        reviewedByRole: latestReq?.reviewedByRole || null,
        reviewedAt: latestReq?.reviewedAt || null,
        pendingRequest: pendingReq,
        latestRequest: latestReq,
      };
      continue;
    }

    // Contact Details should not auto-show "Approved" when employee hasn't submitted personalEmail/alternatePhone
    // unless HR explicitly approved contact_details section after review.
    const hasEmployeeContactSubmission =
      sectionKey !== 'contact_details'
        ? hasData
        : Boolean(targetUser?.personalEmail || targetUser?.alternatePhone);

    let status = 'NOT_SUBMITTED';
    let approvedByName = null;
    let approvedByRole = null;
    let approvedAt = null;

    if (pendingReq) {
      status = 'PENDING_APPROVAL';
    } else if (latestReq?.status === 'REJECTED') {
      status = 'REJECTED';
    } else if (latestApprovedReq && (hasData || hasEmployeeContactSubmission)) {
      status = 'APPROVED';
      approvedByName = latestApprovedReq.reviewedByName;
      approvedByRole = latestApprovedReq.reviewedByRole || 'HR';
      approvedAt = latestApprovedReq.reviewedAt;
    } else if (validSectionStamp && (hasData || sectionKey === 'contact_details')) {
      status = 'APPROVED';
      approvedByName = validSectionStamp.approvedByName;
      approvedByRole = validSectionStamp.approvedByRole || 'HR';
      approvedAt = validSectionStamp.approvedAt;
    } else if (validLegacyPageStamp && hasEmployeeContactSubmission) {
      status = 'APPROVED';
      approvedByName = validLegacyPageStamp.approvedByName;
      approvedByRole = validLegacyPageStamp.approvedByRole || 'HR';
      approvedAt = validLegacyPageStamp.approvedAt;
    } else if (sectionKey === 'contact_details' ? hasEmployeeContactSubmission : hasData) {
      status = 'PENDING_APPROVAL';
    }

    sectionStatuses[sectionKey] = {
      section: sectionKey,
      label: meta.label,
      status,
      hasOfficialData: hasData,
      approvedByName,
      approvedByRole,
      approvedAt,
      rejectionReason: latestReq?.status === 'REJECTED' ? latestReq.rejectionReason : null,
      reviewedByName: latestReq?.reviewedByName || null,
      reviewedByRole: latestReq?.reviewedByRole || null,
      reviewedAt: latestReq?.reviewedAt || null,
      pendingRequest: pendingReq,
      latestRequest: latestReq,
    };
  }

  // Overall status calculation across non-HR-managed sections
  const trackedKeys = Object.keys(sectionStatuses).filter((k) => k !== 'current_employment');
  const pendingSections = trackedKeys.filter((k) => sectionStatuses[k].status === 'PENDING_APPROVAL');
  const rejectedSections = trackedKeys.filter((k) => sectionStatuses[k].status === 'REJECTED');
  const approvedSections = trackedKeys.filter((k) => sectionStatuses[k].status === 'APPROVED');

  const pendingChangeCount = (changeRequests || []).filter((r) => r.status === 'PENDING').length;

  let overallStatus = 'NOT_SUBMITTED';
  if (pendingSections.length > 0) {
    overallStatus = 'PENDING_APPROVAL';
  } else if (rejectedSections.length > 0) {
    overallStatus = 'REJECTED';
  } else if (approvedSections.length > 0) {
    overallStatus = 'APPROVED';
  }

  // Determine valid overall approver only when NOT self-approved (for non-SUPER_ADMIN) and at least 1 section is APPROVED
  const latestApprovedSection = approvedSections
    .map((k) => sectionStatuses[k])
    .filter((s) => s.approvedByName && s.approvedByName !== 'HR Managed')
    .sort((a, b) => new Date(b.approvedAt || 0).getTime() - new Date(a.approvedAt || 0).getTime())[0];

  const validTopLevelApprover =
    Boolean(targetUser?.profileApproved) &&
    isValidPersistedApprover(targetUser.profileApprovedById, targetUser) &&
    approvedSections.length > 0;

  const profileApproved = overallStatus === 'APPROVED' && (validTopLevelApprover || approvedSections.length > 0);
  const resolvedApproverName = profileApproved
    ? latestApprovedSection?.approvedByName || (validTopLevelApprover ? (approverUser?.name || targetUser.profileApprovedByName) : null)
    : null;
  const resolvedApproverRole = profileApproved
    ? latestApprovedSection?.approvedByRole || (validTopLevelApprover ? (approverUser?.role || 'HR') : null)
    : null;
  const resolvedApprovedAt = profileApproved
    ? latestApprovedSection?.approvedAt || (validTopLevelApprover ? targetUser.profileApprovedAt : null)
    : null;

  return {
    overallStatus,
    profileApproved,
    approvedByName: resolvedApproverName,
    approvedByRole: resolvedApproverRole,
    approvedAt: resolvedApprovedAt,
    pendingChangeCount,
    pendingSectionsCount: pendingSections.length,
    approvedSectionsCount: approvedSections.length,
    rejectedSectionsCount: rejectedSections.length,
    pageApprovals: rawPageApprovals,
    sectionStatuses,
  };
}

/**
 * Shared RBAC enforcement for approving/rejecting another employee's profile or section request.
 * Blocks PLATFORM_OWNER, regular employees, self-approval by HR/Admin, peer HR->HR approval, and out-of-scope HR access.
 */
export async function canActorReviewTargetUser(req, targetUser) {
  const actorRole = String(req.user?.role || '').toUpperCase();
  if (!targetUser || targetUser.tenantId !== req.tenantId) {
    return { allowed: false, statusCode: 404, error: 'Employee profile not found.' };
  }
  if (!ELEVATED_REVIEW_ROLES.includes(actorRole)) {
    return { allowed: false, statusCode: 403, error: 'Only authorized HR or Admin reviewers can approve or reject profile details.' };
  }
  if (targetUser.id === req.user.id && actorRole !== 'SUPER_ADMIN') {
    return {
      allowed: false,
      statusCode: 403,
      code: 'SELF_APPROVAL_FORBIDDEN',
      error: 'You cannot approve or reject your own profile. An authorized higher-level approver is required.',
    };
  }
  if (String(targetUser.role || '').toUpperCase() === 'HR' && actorRole === 'HR') {
    return {
      allowed: false,
      statusCode: 403,
      code: 'HIGHER_APPROVER_REQUIRED',
      error: 'An HR profile must be approved by Admin, CMD, or Super Admin.',
    };
  }
  if (!UNSCOPED_REVIEW_ROLES.includes(actorRole)) {
    const perm = await checkUserPermission(req.tenantId, req.user.id, 'employee.records.edit', {
      targetUserId: targetUser.id,
      targetDepartment: targetUser.department || undefined,
    });
    if (!perm.allowed) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'NOT_ASSIGNED_TO_EMPLOYEE',
        error: 'Forbidden: You are only authorized to approve changes for employees assigned within your scope.',
      };
    }
  }
  return { allowed: true };
}
