import { prisma } from '../lib/prisma.js';
import { checkUserPermission, getEffectiveUserPermissions } from './permission.service.js';

export const SELF_SERVICE_SECTIONS = [
  'basic_info',
  'contact_details',
  'emergency_contact',
  'addresses',
  'identification_ids',
  'bank_details',
  'nominee_details',
  'education',
  'certification',
  'employment',
  'professional_info',
  'supporting_documents',
];

export const HR_MANAGED_SECTIONS = [
  'current_employment',
  ...SELF_SERVICE_SECTIONS,
];

export const SECTION_META = {
  basic_info: { label: 'Basic Information', pageKey: 'personal_info', multiRecord: false },
  contact_details: { label: 'Contact Details', pageKey: 'personal_info', multiRecord: false },
  emergency_contact: { label: 'Emergency Contact', pageKey: 'personal_info', multiRecord: false },
  addresses: { label: 'Addresses', pageKey: 'personal_info', multiRecord: false },
  identification_ids: { label: 'Identification & Official IDs', pageKey: 'personal_info', multiRecord: false },
  bank_details: { label: 'Bank Details', pageKey: 'personal_info', multiRecord: false },
  nominee_details: { label: 'Nominee Details', pageKey: 'personal_info', multiRecord: true },
  supporting_documents: { label: 'Supporting Documents', pageKey: 'personal_info', multiRecord: true },
  professional_info: { label: 'Professional Information', pageKey: 'company_progress', multiRecord: false },
  education: { label: 'Education', pageKey: 'education_certification', multiRecord: true },
  certification: { label: 'Certifications', pageKey: 'education_certification', multiRecord: true },
  employment: { label: 'Previous Employment', pageKey: 'employment', multiRecord: true },
  current_employment: { label: 'Current Employment', pageKey: 'employment', multiRecord: false },
};

export const SECTION_LABELS = Object.fromEntries(
  Object.entries(SECTION_META).map(([k, v]) => [k, v.label])
);

export const SECTION_TO_PAGE_KEY = Object.fromEntries(
  Object.entries(SECTION_META).map(([k, v]) => [k, v.pageKey])
);

/**
 * Dynamic Role Hierarchy rank lookup matching SYSTEM_ROLE_DEFINITIONS in roleHierarchy.service.js.
 * Lower numbers represent lower tiers; higher numbers represent senior governance authorities.
 */
export const DEFAULT_ROLE_RANK_MAP = {
  PLATFORM_OWNER: 0,
  PLATFORM_SALES: 0,
  EMPLOYEE: 40,
  MANAGER: 60,
  FINANCE: 75,
  HR: 80,
  ADMIN: 90,
  CMD: 95,
  SUPER_ADMIN: 100,
};

export const APPROVAL_ELIGIBLE_ROLES = ['SUPER_ADMIN', 'CMD', 'ADMIN', 'HR'];
export const TENANT_WIDE_GOVERNANCE_ROLES = ['SUPER_ADMIN', 'CMD', 'ADMIN'];

export function getRoleRank(role, customRoleRanks = null) {
  const key = String(role || 'EMPLOYEE').toUpperCase();
  if (customRoleRanks && typeof customRoleRanks === 'object' && typeof customRoleRanks[key] === 'number') {
    return customRoleRanks[key];
  }
  return DEFAULT_ROLE_RANK_MAP[key] ?? 40;
}

/**
 * Loads tenant-level profile approval & delegation policy from TenantSettings.dashboardConfig.
 */
export async function getProfileApprovalPolicy(tenantId, db = prisma) {
  if (!tenantId) {
    return {
      hrModificationRequiresApproval: true,
      allowHigherManagerApproval: true,
      requirePeerApprovalForSuperAdmin: false,
      unavailableUserIds: [],
      delegations: [],
      customRoleRanks: null,
    };
  }
  const settings = await db.tenantSettings.findUnique({
    where: { tenantId },
    select: { dashboardConfig: true },
  });
  const cfg = settings?.dashboardConfig?.profileApprovalPolicy || {};
  const delegations = Array.isArray(cfg.delegations)
    ? cfg.delegations
    : Array.isArray(settings?.dashboardConfig?.approvalDelegations)
      ? settings.dashboardConfig.approvalDelegations
      : [];

  return {
    hrModificationRequiresApproval: cfg.hrModificationRequiresApproval !== false,
    allowHigherManagerApproval: cfg.allowHigherManagerApproval !== false,
    requirePeerApprovalForSuperAdmin: Boolean(cfg.requirePeerApprovalForSuperAdmin),
    unavailableUserIds: Array.isArray(cfg.unavailableUserIds) ? cfg.unavailableUserIds : [],
    delegations,
    customRoleRanks: cfg.customRoleRanks && typeof cfg.customRoleRanks === 'object' ? cfg.customRoleRanks : null,
  };
}

function isDelegationActive(d, nowMs = Date.now()) {
  if (!d || d.active === false) return false;
  if (d.startDate && new Date(d.startDate).getTime() > nowMs) return false;
  if (d.endDate && new Date(d.endDate).getTime() < nowMs) return false;
  return Boolean(d.fromUserId && d.toUserId);
}

/**
 * Checks whether an approver ID is valid (never self-approved for any role).
 */
export function isValidPersistedApprover(approvedById, targetUser) {
  if (!approvedById || !targetUser) return false;
  return approvedById !== targetUser.id;
}

export function sectionHasOfficialData(
  sectionKey,
  targetUser,
  { nominees = [], educations = [], certifications = [], workHistory = [] } = {}
) {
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
    case 'supporting_documents':
      return Array.isArray(targetUser.docs) && targetUser.docs.length > 0;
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
 * Dynamically inspects tenant Role Hierarchy, reporting manager chains, HR assignments/scopes,
 * department alternate heads, and configured approval delegations to resolve the exact next
 * authorized higher-level approver. Never hardcodes "Employee -> HR" or "HR -> Super Admin".
 */
export async function resolveNextApproverForProfileSubmission({
  tenantId,
  targetUser,
  submittedByUser = null,
  db = prisma,
}) {
  if (!tenantId || !targetUser) {
    return { primaryApprover: null, fallbackApprovers: [], candidateApproverIds: [], delegatedFrom: null };
  }

  const policy = await getProfileApprovalPolicy(tenantId, db);
  const actorUser = submittedByUser || targetUser;
  const targetRole = String(targetUser.role || 'EMPLOYEE').toUpperCase();
  const actorRole = String(actorUser.role || targetRole).toUpperCase();

  const subjectRank = Math.max(
    getRoleRank(targetRole, policy.customRoleRanks),
    getRoleRank(actorRole, policy.customRoleRanks)
  );

  // Load all active, non-deleted, non-platform candidates in this tenant
  const [candidates, departments] = await Promise.all([
    db.tenantUser.findMany({
      where: {
        tenantId,
        isDeleted: false,
        status: { in: ['ACTIVE', 'INVITED'] },
        role: { in: ['SUPER_ADMIN', 'CMD', 'ADMIN', 'HR', 'MANAGER'] },
        id: { notIn: Array.from(new Set([targetUser.id, actorUser.id].filter(Boolean))) },
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true,
        managerId: true,
        isBlocked: true,
        dataScope: {
          select: {
            scopeType: true,
            allowedDepartmentIds: true,
            allowedUserIds: true,
          },
        },
        userPermissions: {
          select: {
            permissionKey: true,
            accessType: true,
          },
        },
      },
    }),
    db.department.findMany({
      where: { tenantId, isActive: true },
      select: { id: true, name: true, headId: true, alternateHeadId: true },
    }),
  ]);

  const byId = new Map(candidates.map((c) => [c.id, c]));
  const unavailableSet = new Set(policy.unavailableUserIds || []);

  // Build ancestor reporting chain IDs in order (nearest reporting manager -> higher)
  const ancestorOrder = [];
  const visited = new Set([actorUser.id, targetUser.id]);
  let cursorId = actorUser.managerId || targetUser.managerId || null;
  let hops = 0;
  while (cursorId && !visited.has(cursorId) && hops < 12) {
    visited.add(cursorId);
    const mgr = byId.get(cursorId) || await db.tenantUser.findFirst({
      where: { id: cursorId, tenantId, isDeleted: false },
      select: { id: true, managerId: true },
    });
    if (!mgr) break;
    ancestorOrder.push(mgr.id);
    cursorId = mgr.managerId || null;
    hops += 1;
  }

  const targetDeptObj = targetUser.department
    ? departments.find((d) => d.name.toLowerCase() === String(targetUser.department).toLowerCase())
    : null;

  // Determine whether a candidate holds valid approval authority + scope over targetUser
  const rankedCandidates = [];
  for (const cand of candidates) {
    const candRole = String(cand.role || '').toUpperCase();
    const candRank = getRoleRank(candRole, policy.customRoleRanks);

    // Must outrank both targetUser and submitting actor (except peer SUPER_ADMIN when subjectRank === 100)
    const isPeerTopAuthority = subjectRank >= 100 && candRank >= 100;
    if (candRank <= subjectRank && !isPeerTopAuthority) continue;

    // Check explicit approval authority:
    // Executive/HR/Admin roles OR explicit permission grant (for higher managers/delegates)
    const hasExplicitEditGrant = (cand.userPermissions || []).some(
      (up) => up.permissionKey === 'employee.records.edit' && up.accessType === 'ALLOW'
    );
    const isRoleAuthority = APPROVAL_ELIGIBLE_ROLES.includes(candRole);
    const isReportingAncestor = ancestorOrder.includes(cand.id);

    if (!isRoleAuthority && !hasExplicitEditGrant) {
      continue;
    }

    // Check UserDataScope for HR/MANAGER (or custom restricted scope on ADMIN/CMD)
    let inScope = true;
    if (cand.dataScope) {
      const { scopeType, allowedDepartmentIds, allowedUserIds } = cand.dataScope;
      if (scopeType === 'OWN') {
        inScope = false;
      } else if (scopeType === 'ASSIGNED') {
        inScope = Array.isArray(allowedUserIds) && allowedUserIds.includes(targetUser.id);
      } else if (scopeType === 'DEPARTMENT') {
        const depts = Array.isArray(allowedDepartmentIds) ? allowedDepartmentIds.map((x) => String(x).toLowerCase()) : [];
        inScope = Boolean(
          (targetUser.department && depts.includes(String(targetUser.department).toLowerCase())) ||
          (targetDeptObj && depts.includes(targetDeptObj.id.toLowerCase()))
        );
      } else if (scopeType === 'DIRECT_REPORTS') {
        inScope = targetUser.managerId === cand.id || actorUser.managerId === cand.id;
      } else if (scopeType === 'REPORTING_TREE') {
        inScope = isReportingAncestor;
      }
    }
    if (!inScope) continue;

    // Priority scoring (lower score = picked first as direct next authority):
    // 1. Direct reporting manager/ancestor in higher role/authority tier
    // 2. Explicitly assigned HR (scopeType ASSIGNED/DEPARTMENT) or Department Head
    // 3. Closest seniority tier strictly above subjectRank (e.g., Employee->HR(80), HR->ADMIN(90)->CMD(95)->SUPER_ADMIN(100))
    const ancestorIdx = ancestorOrder.indexOf(cand.id);
    const isDeptHead = targetDeptObj?.headId === cand.id;
    const isExplicitlyAssigned = cand.dataScope?.scopeType === 'ASSIGNED' || cand.dataScope?.scopeType === 'DEPARTMENT';

    let priorityBucket = 4;
    if (ancestorIdx === 0) priorityBucket = 0;
    else if (ancestorIdx > 0) priorityBucket = 1;
    else if (isExplicitlyAssigned || isDeptHead) priorityBucket = 2;
    else priorityBucket = 3;

    rankedCandidates.push({
      ...cand,
      rank: candRank,
      priorityBucket,
      ancestorIdx: ancestorIdx === -1 ? 999 : ancestorIdx,
      isUnavailable: Boolean(cand.isBlocked || unavailableSet.has(cand.id)),
    });
  }

  rankedCandidates.sort((a, b) => {
    if (a.priorityBucket !== b.priorityBucket) return a.priorityBucket - b.priorityBucket;
    if (a.ancestorIdx !== b.ancestorIdx) return a.ancestorIdx - b.ancestorIdx;
    if (a.rank !== b.rank) return a.rank - b.rank; // Closest higher tier first (escalation goes step by step!)
    return a.name.localeCompare(b.name);
  });

  if (rankedCandidates.length === 0) {
    return {
      primaryApprover: null,
      fallbackApprovers: [],
      candidateApproverIds: [],
      delegatedFrom: null,
      policy,
    };
  }

  // Handle unavailable primary approver via configured delegation or next higher escalation
  const nowMs = Date.now();
  let primary = rankedCandidates.find((c) => !c.isUnavailable) || null;
  let delegatedFrom = null;

  const topCandidate = rankedCandidates[0];
  if (topCandidate.isUnavailable) {
    // 1) Look for configured active delegation from topCandidate -> delegate
    const activeDel = (policy.delegations || []).find(
      (d) => d.fromUserId === topCandidate.id && isDelegationActive(d, nowMs)
    );
    const delUser = activeDel ? byId.get(activeDel.toUserId) : null;
    if (
      delUser &&
      !delUser.isBlocked &&
      !unavailableSet.has(delUser.id) &&
      delUser.id !== targetUser.id &&
      delUser.id !== actorUser.id
    ) {
      delegatedFrom = { id: topCandidate.id, name: topCandidate.name, role: topCandidate.role };
      primary = { ...delUser, rank: getRoleRank(delUser.role, policy.customRoleRanks), isDelegated: true };
    } else if (targetDeptObj?.headId === topCandidate.id && targetDeptObj.alternateHeadId) {
      // 2) Department alternateHeadId fallback if primary is department head
      const alt = byId.get(targetDeptObj.alternateHeadId);
      if (alt && !alt.isBlocked && !unavailableSet.has(alt.id) && alt.id !== targetUser.id && alt.id !== actorUser.id) {
        delegatedFrom = { id: topCandidate.id, name: topCandidate.name, role: topCandidate.role };
        primary = { ...alt, rank: getRoleRank(alt.role, policy.customRoleRanks), isDelegated: true };
      }
    } else if (primary) {
      // 3) Escalated automatically to next higher available authority in Role Hierarchy
      delegatedFrom = { id: topCandidate.id, name: topCandidate.name, role: topCandidate.role, escalated: true };
    }
  }

  const availableIds = rankedCandidates.filter((c) => !c.isUnavailable).map((c) => c.id);
  if (primary?.id && !availableIds.includes(primary.id)) {
    availableIds.unshift(primary.id);
  }

  return {
    primaryApprover: primary
      ? { id: primary.id, name: primary.name, email: primary.email, role: primary.role, rank: primary.rank, isDelegated: Boolean(primary.isDelegated) }
      : null,
    fallbackApprovers: rankedCandidates.filter((c) => !c.isUnavailable && c.id !== primary?.id),
    candidateApproverIds: availableIds,
    delegatedFrom,
    policy,
  };
}

/**
 * Strict RBAC + Role Hierarchy enforcement for reviewing (approving/rejecting) a profile section or change request.
 * Enforces:
 *   1. Tenant isolation & active non-platform actor.
 *   2. Zero self-approval (blocks employee self-approval AND blocks an HR actor from approving their own HR modification or own profile, regardless of role!).
 *   3. Dynamic Role Hierarchy rank comparison: reviewer must outrank both targetUser AND submittedByUser (except peer SUPER_ADMIN).
 *   4. Approval authority & data-scope verification + configured delegation support.
 */
export async function canActorReviewTargetUser(req, targetUser, requestRow = null) {
  const actorRole = String(req.user?.role || '').toUpperCase();
  if (!targetUser || targetUser.tenantId !== req.tenantId) {
    return { allowed: false, statusCode: 404, error: 'Employee profile not found.' };
  }
  if (['PLATFORM_OWNER', 'PLATFORM_SALES'].includes(actorRole)) {
    return { allowed: false, statusCode: 403, error: 'Platform users cannot approve tenant employee profiles.' };
  }

  // Rule 1: A user can NEVER approve their own profile or a request they submitted themselves
  if (targetUser.id === req.user.id) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'SELF_APPROVAL_FORBIDDEN',
      error: 'You cannot approve or reject your own profile. An authorized higher-level approver is required.',
    };
  }
  if (requestRow && requestRow.submittedById === req.user.id) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'SELF_APPROVAL_FORBIDDEN',
      error: 'You cannot approve or reject changes that you submitted yourself. A higher-level authority must review them.',
    };
  }

  const policy = await getProfileApprovalPolicy(req.tenantId);

  // Check if actor has been explicitly delegated this request or acts for assignedApprover
  const isDelegatedReviewer = Boolean(
    requestRow &&
    (requestRow.delegatedToId === req.user.id ||
      (policy.delegations || []).some(
        (d) =>
          d.toUserId === req.user.id &&
          d.fromUserId === requestRow.assignedApproverId &&
          isDelegationActive(d)
      ))
  );

  // Rule 2: Verify actor holds profile approval authority
  let hasApprovalAuthority = APPROVAL_ELIGIBLE_ROLES.includes(actorRole) || isDelegatedReviewer;
  if (!hasApprovalAuthority) {
    const eff = await getEffectiveUserPermissions(req.tenantId, req.user.id);
    if (eff.effectivePermissions?.['employee.records.edit']?.allowed) {
      hasApprovalAuthority = true;
    }
  }
  if (!hasApprovalAuthority) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'APPROVAL_AUTHORITY_REQUIRED',
      error: 'Only authorized reviewers in the Role Hierarchy can approve or reject profile details.',
    };
  }

  // Rule 3: Dynamic hierarchy rank check — reviewer must outrank both target profile and request submitter
  const actorRank = getRoleRank(actorRole, policy.customRoleRanks);
  const targetRank = getRoleRank(targetUser.role, policy.customRoleRanks);
  const submitterRank = requestRow?.submittedByRole
    ? getRoleRank(requestRow.submittedByRole, policy.customRoleRanks)
    : targetRank;
  const requiredAboveRank = Math.max(targetRank, submitterRank);

  const isPeerSuperAdmin = actorRank >= 100 && requiredAboveRank >= 100;
  if (actorRank <= requiredAboveRank && !isPeerSuperAdmin && !isDelegatedReviewer) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'HIGHER_APPROVER_REQUIRED',
      error: `This profile action requires approval from a higher authority in the Role Hierarchy (above ${
        submitterRank > targetRank ? requestRow.submittedByRole : targetUser.role
      }).`,
    };
  }

  // Rule 4: Scope enforcement
  if (!TENANT_WIDE_GOVERNANCE_ROLES.includes(actorRole) && !isDelegatedReviewer) {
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
  } else if (actorRole !== 'SUPER_ADMIN' && !isDelegatedReviewer) {
    // Respect custom restricted UserDataScope if configured for ADMIN/CMD
    const scope = await prisma.userDataScope.findUnique({
      where: { userId: req.user.id },
      select: { scopeType: true, allowedUserIds: true, allowedDepartmentIds: true },
    });
    if (scope && scope.scopeType === 'OWN') {
      return {
        allowed: false,
        statusCode: 403,
        code: 'NOT_ASSIGNED_TO_EMPLOYEE',
        error: 'Forbidden: Your data scope is restricted to own records.',
      };
    }
  }

  return { allowed: true, isDelegated: isDelegatedReviewer };
}

/**
 * Checks whether an acting HR / Admin user can initiate a profile modification for `targetUser`.
 * Regular employees cannot call HR modification flows; peer/lower HR cannot modify higher leadership.
 */
export async function canActorModifyTargetProfile(req, targetUser) {
  const actorRole = String(req.user?.role || '').toUpperCase();
  if (!targetUser || targetUser.tenantId !== req.tenantId) {
    return { allowed: false, statusCode: 404, error: 'Employee profile not found.' };
  }
  if (['PLATFORM_OWNER', 'PLATFORM_SALES'].includes(actorRole)) {
    return { allowed: false, statusCode: 403, error: 'Platform users cannot modify tenant employee profiles.' };
  }

  const isHrActor = ['SUPER_ADMIN', 'ADMIN', 'HR'].includes(actorRole);
  let hasEditPerm = isHrActor;
  if (!hasEditPerm) {
    const perm = await checkUserPermission(req.tenantId, req.user.id, 'employee.records.edit', {
      targetUserId: targetUser.id,
      targetDepartment: targetUser.department || undefined,
    });
    hasEditPerm = Boolean(perm.allowed);
  }
  if (!hasEditPerm) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'HR_MODIFICATION_FORBIDDEN',
      error: 'Only authorized HR or Admin users can modify employee profile records.',
    };
  }

  // Prevent lower tier HR from modifying higher leadership profiles unless self
  const policy = await getProfileApprovalPolicy(req.tenantId);
  const actorRank = getRoleRank(actorRole, policy.customRoleRanks);
  const targetRank = getRoleRank(targetUser.role, policy.customRoleRanks);
  if (targetUser.id !== req.user.id && actorRole !== 'SUPER_ADMIN' && actorRank < targetRank) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'HIGHER_AUTHORITY_REQUIRED',
      error: `Only a higher-level authority can modify ${targetUser.role} profile records.`,
    };
  }

  if (targetUser.id !== req.user.id && !TENANT_WIDE_GOVERNANCE_ROLES.includes(actorRole)) {
    const perm = await checkUserPermission(req.tenantId, req.user.id, 'employee.records.edit', {
      targetUserId: targetUser.id,
      targetDepartment: targetUser.department || undefined,
    });
    if (!perm.allowed) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'NOT_ASSIGNED_TO_EMPLOYEE',
        error: 'Forbidden: Employee is outside your assigned HR scope.',
      };
    }
  }

  return { allowed: true };
}

/**
 * Computes strictly verified, independent section-wise approval statuses and overall profile approval state.
 * Prioritizes persisted ProfileSectionState rows + pending ProfileChangeRequest versioning,
 * with clean fallback for legacy records. Never shows self-approved HR statuses or exposes pending data to non-reviewers.
 */
export function computeProfileApprovalState({
  targetUser,
  approverUser = null,
  sectionStates = [],
  changeRequests = [],
  nominees = [],
  educations = [],
  certifications = [],
  workHistory = [],
  canSeePending = true,
}) {
  const rawPageApprovals =
    targetUser?.pageApprovals && typeof targetUser.pageApprovals === 'object'
      ? targetUser.pageApprovals
      : {};
  const sectionStamps =
    rawPageApprovals.sections && typeof rawPageApprovals.sections === 'object'
      ? rawPageApprovals.sections
      : {};

  const persistedStateMap = new Map((sectionStates || []).map((s) => [s.sectionKey, s]));
  const sectionStatuses = {};
  const recordsCtx = { nominees, educations, certifications, workHistory };

  for (const [sectionKey, meta] of Object.entries(SECTION_META)) {
    const persisted = persistedStateMap.get(sectionKey) || null;
    const hasData = sectionHasOfficialData(sectionKey, targetUser, recordsCtx);
    const matchingReqs = (changeRequests || []).filter((r) => r.section === sectionKey);
    const rawPendingReq = matchingReqs.find((r) => r.status === 'PENDING') || null;
    const pendingReq = canSeePending ? rawPendingReq : null;
    const latestReq = canSeePending ? (matchingReqs[0] || null) : null;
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
      let ceStatus = hasData ? 'APPROVED' : 'NOT_SUBMITTED';
      if (rawPendingReq) ceStatus = 'PENDING_APPROVAL';
      else if (persisted?.status && persisted.status !== 'NOT_SUBMITTED') {
        ceStatus = persisted.status;
      }

      sectionStatuses[sectionKey] = {
        section: sectionKey,
        label: meta.label,
        status: ceStatus,
        managedBy: 'HR',
        hasOfficialData: hasData,
        hasUsedInitialSubmission: true,
        resubmissionAllowed: false,
        canEmployeeEdit: false,
        approvedByName:
          persisted?.approvedByName ||
          latestApprovedReq?.reviewedByName ||
          validSectionStamp?.approvedByName ||
          validLegacyPageStamp?.approvedByName ||
          (hasData ? 'HR Managed' : null),
        approvedByRole:
          persisted?.approvedByRole ||
          latestApprovedReq?.reviewedByRole ||
          validSectionStamp?.approvedByRole ||
          'HR',
        approvedAt:
          persisted?.approvedAt ||
          latestApprovedReq?.reviewedAt ||
          validSectionStamp?.approvedAt ||
          validLegacyPageStamp?.approvedAt ||
          null,
        pendingRequest: pendingReq,
        latestRequest: latestReq,
        rejectionReason: latestReq?.status === 'REJECTED' ? latestReq.rejectionReason : null,
        version: persisted?.version || 1,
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
      if (rawPendingReq || persisted?.status === 'PENDING_APPROVAL' || childPending) {
        status = 'PENDING_APPROVAL';
      } else if (persisted?.status === 'REJECTED' || matchingReqs[0]?.status === 'REJECTED' || childRejected) {
        status = 'REJECTED';
      } else if (
        persisted?.status === 'APPROVED' ||
        childAllApproved ||
        (hasData && (validSectionStamp || validLegacyPageStamp || latestApprovedReq))
      ) {
        status = 'APPROVED';
      } else if (hasData) {
        status = 'PENDING_APPROVAL';
      }

      const firstApprovedChild =
        sectionKey === 'employment'
          ? childRows.find((r) => r.verifiedStatus === 'VERIFIED')
          : childRows.find((r) => r.approvalStatus === 'APPROVED');

      const hasUsedInitialSubmission = Boolean(
        persisted?.hasUsedInitialSubmission ||
        rawPendingReq ||
        status === 'PENDING_APPROVAL' ||
        status === 'APPROVED' ||
        (matchingReqs.length > 0) ||
        hasData
      );
      const resubmissionAllowed = Boolean(
        status === 'REJECTED' && (persisted ? persisted.resubmissionAllowed : true)
      );
      const canEmployeeEdit = !hasUsedInitialSubmission || resubmissionAllowed;

      sectionStatuses[sectionKey] = {
        section: sectionKey,
        label: meta.label,
        status,
        hasOfficialData: hasData,
        hasUsedInitialSubmission,
        resubmissionAllowed,
        resubmissionCount: persisted?.resubmissionCount || 0,
        canEmployeeEdit,
        approvedByName:
          persisted?.approvedByName ||
          latestApprovedReq?.reviewedByName ||
          validSectionStamp?.approvedByName ||
          firstApprovedChild?.approvedByName ||
          firstApprovedChild?.verifiedByExHrName ||
          validLegacyPageStamp?.approvedByName ||
          null,
        approvedByRole:
          persisted?.approvedByRole ||
          latestApprovedReq?.reviewedByRole ||
          validSectionStamp?.approvedByRole ||
          (firstApprovedChild ? 'HR' : null),
        approvedAt:
          persisted?.approvedAt ||
          latestApprovedReq?.reviewedAt ||
          validSectionStamp?.approvedAt ||
          firstApprovedChild?.approvedAt ||
          firstApprovedChild?.verifiedAt ||
          validLegacyPageStamp?.approvedAt ||
          null,
        rejectionReason:
          status === 'REJECTED'
            ? (persisted?.rejectionReason || matchingReqs[0]?.rejectionReason || null)
            : (matchingReqs[0]?.status === 'REJECTED' ? matchingReqs[0].rejectionReason : null),
        reviewedByName: persisted?.rejectedByName || latestReq?.reviewedByName || null,
        reviewedByRole: persisted?.rejectedByRole || latestReq?.reviewedByRole || null,
        reviewedAt: persisted?.rejectedAt || latestReq?.reviewedAt || null,
        assignedApproverId: rawPendingReq?.assignedApproverId || persisted?.assignedApproverId || null,
        assignedApproverName: rawPendingReq?.assignedApproverName || null,
        assignedApproverRole: rawPendingReq?.assignedApproverRole || null,
        pendingRequest: pendingReq,
        latestRequest: latestReq,
        version: persisted?.version || (matchingReqs[0]?.version || (hasData ? 1 : 0)),
      };
      continue;
    }

    const hasEmployeeContactSubmission =
      sectionKey !== 'contact_details'
        ? hasData
        : Boolean(targetUser?.personalEmail || targetUser?.alternatePhone);

    let status = 'NOT_SUBMITTED';
    let approvedByName = null;
    let approvedByRole = null;
    let approvedAt = null;

    if (rawPendingReq || persisted?.status === 'PENDING_APPROVAL') {
      status = 'PENDING_APPROVAL';
    } else if (persisted?.status === 'REJECTED' || matchingReqs[0]?.status === 'REJECTED') {
      // If official approved data ALREADY exists (from an earlier approval) and an HR modification was rejected,
      // official status stays APPROVED while latestRequest carries the rejected HR modification details.
      const priorApprovedExists = Boolean(
        persisted?.approvedAt && isValidPersistedApprover(persisted.approvedById, targetUser)
      ) || Boolean(validSectionStamp || latestApprovedReq);
      if (priorApprovedExists && matchingReqs[0]?.submissionType === 'HR_MODIFICATION') {
        status = 'APPROVED';
        approvedByName = persisted?.approvedByName || latestApprovedReq?.reviewedByName || validSectionStamp?.approvedByName || null;
        approvedByRole = persisted?.approvedByRole || latestApprovedReq?.reviewedByRole || validSectionStamp?.approvedByRole || 'HR';
        approvedAt = persisted?.approvedAt || latestApprovedReq?.reviewedAt || validSectionStamp?.approvedAt || null;
      } else {
        status = 'REJECTED';
      }
    } else if (persisted?.status === 'APPROVED' && isValidPersistedApprover(persisted.approvedById, targetUser)) {
      status = 'APPROVED';
      approvedByName = persisted.approvedByName;
      approvedByRole = persisted.approvedByRole || 'HR';
      approvedAt = persisted.approvedAt;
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

    const hasUsedInitialSubmission = Boolean(
      persisted?.hasUsedInitialSubmission ||
      rawPendingReq ||
      status === 'PENDING_APPROVAL' ||
      status === 'APPROVED' ||
      matchingReqs.length > 0 ||
      (sectionKey === 'contact_details' ? hasEmployeeContactSubmission : hasData)
    );
    const resubmissionAllowed = Boolean(
      status === 'REJECTED' && (persisted ? persisted.resubmissionAllowed : true)
    );
    const canEmployeeEdit = !hasUsedInitialSubmission || resubmissionAllowed;

    sectionStatuses[sectionKey] = {
      section: sectionKey,
      label: meta.label,
      status,
      hasOfficialData: hasData,
      hasUsedInitialSubmission,
      resubmissionAllowed,
      resubmissionCount: persisted?.resubmissionCount || 0,
      canEmployeeEdit,
      approvedByName,
      approvedByRole,
      approvedAt,
      rejectionReason:
        matchingReqs[0]?.status === 'REJECTED'
          ? matchingReqs[0].rejectionReason
          : (persisted?.rejectionReason || null),
      reviewedByName: persisted?.rejectedByName || matchingReqs[0]?.reviewedByName || null,
      reviewedByRole: persisted?.rejectedByRole || matchingReqs[0]?.reviewedByRole || null,
      reviewedAt: persisted?.rejectedAt || matchingReqs[0]?.reviewedAt || null,
      assignedApproverId: rawPendingReq?.assignedApproverId || persisted?.assignedApproverId || null,
      assignedApproverName: rawPendingReq?.assignedApproverName || null,
      assignedApproverRole: rawPendingReq?.assignedApproverRole || null,
      pendingRequest: pendingReq,
      latestRequest: latestReq,
      version: persisted?.version || (matchingReqs[0]?.version || (hasData ? 1 : 0)),
    };
  }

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
    pendingChangeCount: canSeePending ? pendingChangeCount : 0,
    pendingSectionsCount: pendingSections.length,
    approvedSectionsCount: approvedSections.length,
    rejectedSectionsCount: rejectedSections.length,
    pageApprovals: rawPageApprovals,
    sectionStatuses,
  };
}
