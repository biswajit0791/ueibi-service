import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma.js';
import { env } from '../config/env.js';
import { sendMail } from '../lib/mailer.js';
import { emitToTenant } from '../lib/socket.js';
import { validatePasswordStrength } from '../lib/passwordPolicy.js';
import { SIDEBAR_MENU_CATALOG, getCallerSidebarVisibility } from '../services/roleHierarchy.service.js';
import { getEffectiveUserPermissions, getReportingDownlineUserIds } from '../services/permission.service.js';
import { getUser2FAStatus } from '../services/login2fa.service.js';
import { getPeriodMetadata } from './appraisal.controller.js';
import {
  computeProfileApprovalState,
  canActorReviewTargetUser,
  sectionHasOfficialData,
  SECTION_META,
} from '../services/profileApproval.service.js';

// Pages controlled strictly by Super Admin (employees and regular HR cannot grant/revoke these)
export const SUPER_ADMIN_ONLY_MODULES = new Set([
  'role_hierarchy',
  'company_settings',
  'payment_management',
  'departments',
  'document_templates',
  'hr_dashboard',
]);

// Top-row / HR-master fields that only HR/Admin can edit (never self-service)
const HR_ONLY_TOP_ROW_FIELDS = new Set([
  'name',
  'employeeId',
  'designation',
  'department',
  'email',
  'officeLocation',
  'status',
  'joinDate',
  'managerId',
  'empType',
  'band',
  'confirmationDate',
  'probationPeriodMonths',
  'role',
]);

const HR_ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN', 'HR'];
const ELEVATED_ROLES = ['SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'];

function maskValue(val, visibleEnd = 4, pattern = 'full') {
  if (!val) return '';
  const s = String(val).trim();
  if (!s) return '';
  if (pattern === 'pan' && s.length === 10) {
    return `${s.slice(0, 5)}****${s.slice(-1)}`;
  }
  if (pattern === 'aadhaar') {
    const clean = s.replace(/[\s-]/g, '');
    if (clean.length >= 4) return `XXXX-XXXX-${clean.slice(-4)}`;
  }
  if (pattern === 'ifsc' && s.length >= 6) {
    return `${s.slice(0, 4)}****${s.slice(-2)}`;
  }
  if (s.length <= visibleEnd) return '*'.repeat(s.length);
  return `${'*'.repeat(Math.max(4, s.length - visibleEnd))}${s.slice(-visibleEnd)}`;
}

function diffMonths(start, end = new Date()) {
  if (!start) return 0;
  const s = new Date(start);
  const e = new Date(end || new Date());
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || e < s) return 0;
  const months = (e.getFullYear() - s.getFullYear()) * 12 + (e.getMonth() - s.getMonth());
  const adjust = e.getDate() < s.getDate() ? -1 : 0;
  return Math.max(0, months + adjust);
}

function formatMonthsLabel(totalMonths) {
  const m = Math.max(0, Math.round(totalMonths || 0));
  const yrs = Math.floor(m / 12);
  const rem = m % 12;
  if (yrs === 0 && rem === 0) return '0 Months';
  const parts = [];
  if (yrs > 0) parts.push(`${yrs} ${yrs === 1 ? 'Year' : 'Years'}`);
  if (rem > 0) parts.push(`${rem} ${rem === 1 ? 'Month' : 'Months'}`);
  return parts.join(' ');
}

function toGoalsFinancialYear(fy) {
  const match = (fy || '').match(/(\d{4})/);
  if (!match) return fy;
  const start = parseInt(match[1], 10);
  return `FY ${start}-${String(start + 1).slice(-2)}`;
}

async function resolveProfileContext(req, rawTargetId) {
  const actorId = req.user.id;
  const actorRole = String(req.user.role || '').toUpperCase();
  const targetId = !rawTargetId || rawTargetId === 'me' ? actorId : rawTargetId;

  const targetUser = await prisma.tenantUser.findFirst({
    where: { id: targetId, tenantId: req.tenantId, isDeleted: false },
    include: {
      tenant: { select: { id: true, companyName: true, logoUrl: true } },
      manager: {
        select: {
          id: true,
          name: true,
          email: true,
          designation: true,
          profilePhoto: true,
          profileSnaps: true,
        },
      },
      bankDetails: true,
      workHistory: { orderBy: { startDate: 'desc' } },
      educations: { orderBy: { passingYear: 'desc' } },
      nominees: { orderBy: { createdAt: 'asc' } },
      certifications: { orderBy: { createdAt: 'desc' } },
      skillEntries: { orderBy: [{ category: 'asc' }, { createdAt: 'asc' }] },
      capabilities: { select: { capability: true } },
    },
  });

  if (!targetUser) {
    return { errorStatus: 404, error: 'Employee profile not found' };
  }

  const isSelf = targetUser.id === actorId;
  const isSuperAdmin = actorRole === 'SUPER_ADMIN';
  const isHrOrAdmin = HR_ADMIN_ROLES.includes(actorRole);
  const isElevated = ELEVATED_ROLES.includes(actorRole);

  let isReportingManager = targetUser.managerId === actorId;
  if (!isSelf && !isElevated && !isReportingManager && actorRole === 'MANAGER') {
    const downline = await getReportingDownlineUserIds(req.tenantId, actorId);
    isReportingManager = downline.includes(targetUser.id);
  }

  if (!isSelf && !isElevated && !isReportingManager) {
    return { errorStatus: 403, error: 'Forbidden: You are not authorized to view this employee profile' };
  }

  const approverId = targetUser.profileApprovedById || targetUser.verifiedBy || null;
  const approverUser = approverId
    ? await prisma.tenantUser.findUnique({
        where: { id: approverId },
        select: { id: true, name: true, role: true },
      })
    : null;
  const approverName = targetUser.profileApprovedByName || approverUser?.name || null;

  return {
    actorId,
    actorRole,
    targetUser,
    isSelf,
    isSuperAdmin,
    isHrOrAdmin,
    isElevated,
    isReportingManager,
    canRevealSensitive: isSelf || isHrOrAdmin,
    approverUser,
    approverName: approverName || null,
  };
}

function computeCertificationStatus(cert) {
  if (!cert || cert.noExpiry || !cert.expiryDate) return 'NO_EXPIRY';
  const todayStr = new Date().toISOString().slice(0, 10);
  const expStr = new Date(cert.expiryDate).toISOString().slice(0, 10);
  return expStr < todayStr ? 'EXPIRED' : 'VALID';
}

function isPageApproved(targetUser, pageKey) {
  if (pageKey && targetUser.pageApprovals && typeof targetUser.pageApprovals === 'object') {
    if (targetUser.pageApprovals[pageKey]?.approved) return true;
  }
  if (pageKey === 'education_certification') return false;
  return Boolean(targetUser.profileApproved);
}

function assertEditableSelfSection(targetUser, pageKey, approverName) {
  if (isPageApproved(targetUser, pageKey)) {
    const label = approverName || targetUser.profileApprovedByName || 'HR';
    const err = new Error(
      `This profile has been approved by HR (${label}). Once approved, no changes are allowed.`
    );
    err.statusCode = 403;
    err.code = 'PROFILE_HR_LOCKED';
    throw err;
  }
}

async function computeAccessSectionPayload(req, ctx) {
  const { actorId, actorRole, targetUser, isSelf, isSuperAdmin, isHrOrAdmin } = ctx;
  const tenantId = req.tenantId;

  const targetCaps = (targetUser.capabilities || []).map((c) => String(c.capability || '').toUpperCase());
  const targetRoleUpper = String(targetUser.role || 'EMPLOYEE').toUpperCase();
  const targetVis = await getCallerSidebarVisibility(tenantId, {
    id: targetUser.id,
    userId: targetUser.id,
    role: targetRoleUpper,
    capabilities: targetCaps,
  });

  // Check whether actor can edit module access for targetUser
  let actorCanManage = false;
  let actorSidebar = null;
  if (isSuperAdmin && !isSelf) {
    actorCanManage = targetRoleUpper !== 'SUPER_ADMIN';
  } else if (isSuperAdmin && isSelf) {
    actorCanManage = false; // Super Admin already holds full non-revocable access
  } else if (isHrOrAdmin && !isSelf && !['SUPER_ADMIN', 'ADMIN', 'CMD'].includes(targetRoleUpper)) {
    // Authorized HR/Admin can manage regular employee/manager modules if they hold user.permissions.manage
    const actorEffective = await getEffectiveUserPermissions(tenantId, actorId);
    const hasPerm = Boolean(actorEffective.effectivePermissions?.['user.permissions.manage']?.allowed);
    if (hasPerm || actorRole === 'ADMIN' || actorRole === 'HR') {
      actorCanManage = true;
      actorSidebar = await getCallerSidebarVisibility(tenantId, {
        id: actorId,
        userId: actorId,
        role: actorRole,
        capabilities: req.user.capabilities || [],
      });
    }
  }
  // Never allow employee (non-SUPER_ADMIN) or HR viewing self to toggle own access
  if (isSelf && !isSuperAdmin) {
    actorCanManage = false;
  }

  const modules = SIDEBAR_MENU_CATALOG.filter((item) => !item.key.startsWith('uskep_')).map((item) => {
    const superAdminOnly = SUPER_ADMIN_ONLY_MODULES.has(item.key);
    const allowed = targetRoleUpper === 'SUPER_ADMIN' ? true : targetVis?.[item.key] !== false;
    let canToggle = false;
    if (actorCanManage) {
      if (isSuperAdmin) {
        canToggle = item.key !== 'profile';
      } else {
        canToggle = !superAdminOnly && item.key !== 'profile' && actorSidebar?.[item.key] !== false;
      }
    }
    return {
      key: item.key,
      label: item.label,
      category: item.category,
      categoryLabel: item.categoryLabel,
      path: item.path,
      description: item.description,
      allowed,
      superAdminOnly,
      canToggle,
    };
  });

  let twoFactorStatus = {
    twoFactorEnabled: Boolean(targetUser.twoFactorEnabled),
    twoFactorEnabledAt: targetUser.twoFactorEnabledAt || null,
    twoFactorDisabledAt: targetUser.twoFactorDisabledAt || null,
    global2FAAllowed: true,
  };
  if (isSelf) {
    try {
      twoFactorStatus = await getUser2FAStatus(actorId);
    } catch {
      // Keep default from user record
    }
  }

  return {
    username: targetUser.email,
    role: targetRoleUpper,
    twoFactor: twoFactorStatus,
    canManageTwoFactor: isSelf,
    canChangePassword: isSelf,
    canManageAccess: actorCanManage,
    isSelf,
    modules,
  };
}

/**
 * GET /api/profile
 * GET /api/profile/:id
 */
export async function getProfileDossier(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) {
      return res.status(ctx.errorStatus).json({ error: ctx.error });
    }

    const { targetUser, canRevealSensitive, approverName, isSelf, isSuperAdmin, isHrOrAdmin, isReportingManager } = ctx;
    const tenantId = req.tenantId;
    const financialYear = req.query.financialYear || getPeriodMetadata('ANNUAL', new Date()).name;

    // Fetch attachments + Company Progress data in parallel
    const [goals, projectContribs, trainings, achievements, incidents, appreciations, cxoAppreciations, changeRequests] =
      await Promise.all([
        prisma.goal.findMany({
          where: {
            tenantId,
            financialYear: toGoalsFinancialYear(financialYear),
            OR: [{ employeeId: targetUser.id }, { assignments: { some: { employeeId: targetUser.id } } }],
          },
          include: {
            assignments: {
              where: { employeeId: targetUser.id },
              select: { status: true, progress: true, managerRating: true, finalScore: true },
            },
            closedBy: { select: { id: true, name: true } },
            ownerManager: { select: { id: true, name: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.projectContribution.findMany({
          where: { tenantId, employeeId: targetUser.id },
          include: { project: true },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.trainingRecord.findMany({
          where: { tenantId, employeeId: targetUser.id },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.achievement.findMany({
          where: { tenantId, employeeId: targetUser.id },
          include: { createdBy: { select: { id: true, name: true } } },
          orderBy: { occurredOn: 'desc' },
        }),
        prisma.incident.findMany({
          where: { tenantId, employeeId: targetUser.id },
          include: { reportedBy: { select: { id: true, name: true } } },
          orderBy: { occurredOn: 'desc' },
        }),
        prisma.employeeAppreciation.findMany({
          where: { tenantId, employeeId: targetUser.id },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.cxoMessage.findMany({
          where: {
            tenantId,
            category: 'APPRECIATION',
            OR: [{ targetLeaderId: targetUser.id }, { assignedToId: targetUser.id }],
          },
          include: { raisedBy: { select: { id: true, name: true } } },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.profileChangeRequest.findMany({
          where: { tenantId, employeeId: targetUser.id },
          orderBy: [{ status: 'asc' }, { submittedAt: 'desc' }],
        }),
      ]);

    // Attachments for trainings and achievements
    const trainingIds = trainings.map((t) => t.id);
    const awardIds = achievements.map((a) => a.id);
    const attachments =
      trainingIds.length > 0 || awardIds.length > 0
        ? await prisma.entityAttachment.findMany({
            where: {
              tenantId,
              OR: [
                ...(trainingIds.length ? [{ entityType: 'TRAINING_RECORD', entityId: { in: trainingIds } }] : []),
                ...(awardIds.length ? [{ entityType: 'ACHIEVEMENT', entityId: { in: awardIds } }] : []),
              ],
            },
            orderBy: { createdAt: 'desc' },
          })
        : [];

    const attByEntity = new Map();
    for (const att of attachments) {
      const key = `${att.entityType}:${att.entityId}`;
      if (!attByEntity.has(key)) attByEntity.set(key, []);
      attByEntity.get(key).push({
        id: att.id,
        originalName: att.originalName,
        mimeType: att.mimeType,
        size: att.size,
        downloadUrl: `/api/team/${att.entityType === 'TRAINING_RECORD' ? 'training' : 'achievements'}/${att.entityId}/attachment/${att.id}`,
      });
    }

    // Build experience summary & live expiry calculation for Ex-HR links
    const nowTime = Date.now();
    const workHistory = (targetUser.workHistory || []).map((w) => {
      const m = diffMonths(w.startDate, w.endDate || new Date());
      const isExpired =
        w.verifiedStatus === 'LINK_SENT' &&
        w.verificationLinkExpiresAt &&
        new Date(w.verificationLinkExpiresAt).getTime() < nowTime;
      const { otpHash: _ignoredOtpHash, verificationToken: _ignoredTok, ...safeWork } = w;
      return {
        ...safeWork,
        verifiedStatus: isExpired ? 'EXPIRED' : w.verifiedStatus,
        durationMonths: m,
        durationLabel: formatMonthsLabel(m),
      };
    });
    const previousMonths = workHistory.reduce((acc, w) => acc + (w.durationMonths || 0), 0);
    const currentMonths = diffMonths(targetUser.joinDate, new Date());
    const totalMonths = previousMonths + currentMonths;

    // Mask sensitive fields if caller shouldn't reveal raw PII (managers viewing peer/report)
    const panVal = targetUser.pan || '';
    const aadhaarVal = targetUser.aadhaar || '';
    const uanVal = targetUser.uan || '';
    const pfVal = targetUser.pfNumber || '';
    const esicVal = targetUser.esic || '';
    const acctVal = targetUser.bankDetails?.accountNumber || '';
    const ifscVal = targetUser.bankDetails?.ifscCode || '';

    const sensitive = {
      pan: canRevealSensitive ? panVal : maskValue(panVal, 1, 'pan'),
      panMasked: maskValue(panVal, 1, 'pan'),
      aadhaar: canRevealSensitive ? aadhaarVal : maskValue(aadhaarVal, 4, 'aadhaar'),
      aadhaarMasked: maskValue(aadhaarVal, 4, 'aadhaar'),
      uan: canRevealSensitive ? uanVal : maskValue(uanVal, 4),
      uanMasked: maskValue(uanVal, 4),
      pfNumber: canRevealSensitive ? pfVal : maskValue(pfVal, 3),
      pfNumberMasked: maskValue(pfVal, 3),
      esic: canRevealSensitive ? esicVal : maskValue(esicVal, 4),
      esicMasked: maskValue(esicVal, 4),
    };

    const bankDetails = targetUser.bankDetails
      ? {
          bankName: targetUser.bankDetails.bankName,
          accountHolderName: targetUser.name,
          accountNumber: canRevealSensitive ? acctVal : maskValue(acctVal, 4),
          accountNumberMasked: maskValue(acctVal, 4),
          ifscCode: canRevealSensitive ? ifscVal : maskValue(ifscVal, 2, 'ifsc'),
          ifscCodeMasked: maskValue(ifscVal, 2, 'ifsc'),
          branchName: targetUser.bankDetails.branchName,
        }
      : null;

    // Projects list combining real Goals & ProjectContribution rows
    const projectRows = [
      ...projectContribs.map((pc) => ({
        id: pc.id,
        source: 'CONTRIBUTION',
        name: pc.project?.name || 'Project',
        description: pc.project?.description || '',
        roleOnProject: pc.roleOnProject,
        startDate: pc.startDate,
        endDate: pc.endDate,
        financialYear: pc.financialYear || pc.project?.financialYear || financialYear,
        rating: pc.rating ?? null,
        status: pc.outcome,
        managerApprovalStatus: pc.managerApprovalStatus || 'PENDING',
        approvedByName: pc.approvedByName || null,
      })),
      ...goals.map((g) => {
        const assignment = g.assignments?.[0];
        const status = assignment?.status || g.status;
        const rating = assignment?.managerRating ?? g.managerRating ?? null;
        return {
          id: g.id,
          source: 'GOAL',
          name: g.title,
          description: g.description || '',
          roleOnProject: g.createdById === targetUser.id ? 'Owner' : 'Contributor',
          startDate: g.startDate,
          endDate: g.targetDate || g.dueDate,
          financialYear: g.financialYear || financialYear,
          rating,
          status,
          managerApprovalStatus:
            status === 'COMPLETED' ? 'APPROVED' : status === 'CHANGES_REQUESTED' ? 'REJECTED' : 'PENDING',
          approvedByName: g.closedBy?.name || g.ownerManager?.name || null,
        };
      }),
    ];

    // Skills combining EmployeeSkill + fallback from primarySkills/secondarySkills
    let skillsList = targetUser.skillEntries || [];
    if (skillsList.length === 0) {
      skillsList = [
        ...(targetUser.primarySkills || []).map((name, idx) => ({
          id: `legacy-p-${idx}`,
          name,
          category: 'PRIMARY',
          skillType: 'EXPERTISE',
          level: 'Expert',
          legacy: true,
        })),
        ...(targetUser.secondarySkills || []).map((name, idx) => ({
          id: `legacy-s-${idx}`,
          name,
          category: 'SECONDARY',
          skillType: 'INTEREST',
          level: 'Intermediate',
          legacy: true,
        })),
      ];
    }

    const mergedAppreciations = [
      ...appreciations.map((a) => ({
        id: a.id,
        financialYear: a.financialYear,
        details: a.details,
        addedByName: a.addedByName,
        approvalStatus: a.approvalStatus,
        approvedByName: a.approvedByName,
        createdAt: a.createdAt,
        source: 'DIRECT',
      })),
      ...cxoAppreciations.map((m) => ({
        id: m.id,
        financialYear,
        details: m.subject ? `${m.subject} — ${m.body}` : m.body,
        addedByName: m.raisedBy?.name || 'Colleague',
        approvalStatus: m.status === 'RESOLVED' ? 'APPROVED' : 'PENDING',
        approvedByName: null,
        createdAt: m.createdAt,
        source: 'CXO_CONNECT',
      })),
    ];

    const recommendationAuthor = targetUser.managerRecommendationById
      ? await prisma.tenantUser.findUnique({
          where: { id: targetUser.managerRecommendationById },
          select: { id: true, name: true, designation: true },
        })
      : null;

    const access = await computeAccessSectionPayload(req, ctx);

    const approval = computeProfileApprovalState({
      targetUser,
      approverUser: ctx.approverUser,
      changeRequests: changeRequests || [],
      nominees: targetUser.nominees || [],
      educations: targetUser.educations || [],
      certifications: targetUser.certifications || [],
      workHistory,
    });
    const reviewPerm = await canActorReviewTargetUser(req, targetUser);
    const canReviewProfile = Boolean(reviewPerm.allowed);

    res.json({
      viewer: {
        isSelf,
        isSuperAdmin,
        isHrOrAdmin,
        isReportingManager,
        canApprovePage: canReviewProfile,
        canApproveSections: canReviewProfile,
        canReviewChangeRequests: canReviewProfile,
        canEditHrHeader: isHrOrAdmin,
        canRevealSensitive,
        canEditSelfFields: isSelf,
        canEditProfileButton: isSelf || isHrOrAdmin,
      },
      approval,
      changeRequests: changeRequests || [],
      user: {
        id: targetUser.id,
        tenantId: targetUser.tenantId,
        companyName: targetUser.tenant?.companyName || '',
        name: targetUser.name,
        email: targetUser.email,
        employeeId: targetUser.employeeId || '',
        role: targetUser.role,
        status: targetUser.status,
        designation: targetUser.designation || '',
        department: targetUser.department || '',
        band: targetUser.band || '',
        officeLocation: targetUser.officeLocation || '',
        empType: targetUser.empType || 'PERMANENT',
        joinDate: targetUser.joinDate,
        confirmationDate: targetUser.confirmationDate,
        probationPeriodMonths: targetUser.probationPeriodMonths ?? 6,
        tenureLabel: formatMonthsLabel(currentMonths),
        managerId: targetUser.managerId || null,
        manager: targetUser.manager || null,
        profilePhoto: targetUser.profilePhoto || '',
        profileSnaps: targetUser.profileSnaps || [],
        // Personal Info
        dob: targetUser.dob,
        gender: targetUser.gender || '',
        maritalStatus: targetUser.maritalStatus || '',
        bloodGroup: targetUser.bloodGroup || '',
        nationality: targetUser.nationality || '',
        personalEmail: targetUser.personalEmail || '',
        phone: targetUser.phone || '',
        alternatePhone: targetUser.alternatePhone || '',
        emergencyContact: targetUser.emergencyContact || '',
        emergencyContactRelation: targetUser.emergencyContactRelation || '',
        emergencyContactName: targetUser.emergencyContactName || '',
        emergencyContactPhone: targetUser.emergencyContactPhone || '',
        // Addresses
        presentAddressLine1: targetUser.presentAddressLine1 || '',
        presentAddressLine2: targetUser.presentAddressLine2 || '',
        presentCity: targetUser.presentCity || '',
        presentState: targetUser.presentState || '',
        presentPincode: targetUser.presentPincode || '',
        permanentAddressLine1: targetUser.permanentAddressLine1 || '',
        permanentAddressLine2: targetUser.permanentAddressLine2 || '',
        permanentCity: targetUser.permanentCity || '',
        permanentState: targetUser.permanentState || '',
        permanentPincode: targetUser.permanentPincode || '',
        sameAsPresentAddress: Boolean(targetUser.sameAsPresentAddress),
        // Statutory & Bank
        ...sensitive,
        bankDetails,
        // Social
        linkedinUrl: targetUser.linkedinUrl || '',
        primarySkills: targetUser.primarySkills || [],
        secondarySkills: targetUser.secondarySkills || [],
        docs: targetUser.docs || [],
      },
      nominees: targetUser.nominees || [],
      educations: targetUser.educations || [],
      certifications: (targetUser.certifications || []).map((c) => ({
        ...c,
        status: computeCertificationStatus(c),
      })),
      employment: {
        summary: {
          totalExperienceLabel: formatMonthsLabel(totalMonths),
          totalMonths,
          previousExperienceLabel: formatMonthsLabel(previousMonths),
          previousMonths,
          currentCompanyExperienceLabel: formatMonthsLabel(currentMonths),
          currentMonths,
          totalCompanies: workHistory.length + (targetUser.joinDate ? 1 : 0),
        },
        workHistory,
      },
      progress: {
        financialYear,
        projects: projectRows,
        trainings: trainings.map((t) => ({
          ...t,
          attachments: attByEntity.get(`TRAINING_RECORD:${t.id}`) || [],
        })),
        skills: skillsList,
        summary: {
          profileSummary: targetUser.profileSummary || '',
          managerRecommendation: targetUser.managerRecommendation || '',
          managerRecommendationRequestedAt: targetUser.managerRecommendationRequestedAt || null,
          managerRecommendationGivenAt: targetUser.managerRecommendationGivenAt || null,
          recommendedBy: recommendationAuthor,
        },
        appreciations: mergedAppreciations,
        escalations: incidents.map((inc) => ({
          id: inc.id,
          financialYear: inc.financialYear || financialYear,
          title: inc.title,
          details: inc.description,
          severity: inc.severity,
          status: inc.status,
          addedByName: inc.reportedBy?.name || 'Manager',
          occurredOn: inc.occurredOn,
        })),
        awards: achievements.map((a) => ({
          id: a.id,
          title: a.title,
          description: a.description,
          category: a.category,
          occurredOn: a.occurredOn,
          addedByName: a.createdBy?.name || '',
          attachments: attByEntity.get(`ACHIEVEMENT:${a.id}`) || [],
        })),
      },
      access,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/profile/:id/self
 * Employee updates self-service fields (Personal Info, Contact, Address, Statutory, Bank, Summary).
 * Strictly enforces:
 *   1. HR top-row identity fields are rejected if modified by non-HR self.
 *   2. Once Approved by HR, NO changes are allowed (except profilePhoto & password change).
 */
export async function updateSelfProfile(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf && !ctx.isHrOrAdmin) {
      return res.status(403).json({ error: 'Only the employee or authorized HR can update this section.' });
    }

    const body = req.body || {};
    const bodyKeys = Object.keys(body);

    // Block employee from writing HR-managed top row fields
    if (ctx.isSelf && !ctx.isHrOrAdmin) {
      const forbiddenHrField = bodyKeys.find((k) => HR_ONLY_TOP_ROW_FIELDS.has(k));
      if (forbiddenHrField) {
        return res.status(403).json({
          error: `Field '${forbiddenHrField}' is managed by HR and cannot be edited by employees.`,
          code: 'HR_MANAGED_FIELD_FORBIDDEN',
        });
      }
    }

    const isPhotoOnly = bodyKeys.length === 1 && bodyKeys[0] === 'profilePhoto';
    const isSummaryOnly = bodyKeys.length === 1 && bodyKeys[0] === 'profileSummary';
    if (!isPhotoOnly && !isSummaryOnly) {
      assertEditableSelfSection(ctx.targetUser, 'personal_info', ctx.approverName);
    }

    const updateData = {};
    const strFields = [
      'dob',
      'gender',
      'maritalStatus',
      'bloodGroup',
      'nationality',
      'personalEmail',
      'phone',
      'alternatePhone',
      'emergencyContact',
      'emergencyContactRelation',
      'emergencyContactName',
      'emergencyContactPhone',
      'presentAddressLine1',
      'presentAddressLine2',
      'presentCity',
      'presentState',
      'presentPincode',
      'permanentAddressLine1',
      'permanentAddressLine2',
      'permanentCity',
      'permanentState',
      'permanentPincode',
      'uan',
      'pfNumber',
      'esic',
      'linkedinUrl',
      'profilePhoto',
      'profileSummary',
    ];

    for (const f of strFields) {
      if (Object.prototype.hasOwnProperty.call(body, f)) {
        if (f === 'dob') {
          updateData.dob = body.dob ? new Date(body.dob) : null;
        } else if (f === 'personalEmail') {
          updateData.personalEmail = body.personalEmail ? String(body.personalEmail).trim().toLowerCase() : null;
        } else {
          updateData[f] = body[f] === null ? null : String(body[f]).trim();
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, 'sameAsPresentAddress')) {
      updateData.sameAsPresentAddress = Boolean(body.sameAsPresentAddress);
      if (updateData.sameAsPresentAddress) {
        updateData.permanentAddressLine1 = updateData.presentAddressLine1 ?? ctx.targetUser.presentAddressLine1;
        updateData.permanentAddressLine2 = updateData.presentAddressLine2 ?? ctx.targetUser.presentAddressLine2;
        updateData.permanentCity = updateData.presentCity ?? ctx.targetUser.presentCity;
        updateData.permanentState = updateData.presentState ?? ctx.targetUser.presentState;
        updateData.permanentPincode = updateData.presentPincode ?? ctx.targetUser.presentPincode;
      }
    }

    if (body.pan && !/^([A-Z]{5}\*{4}[A-Z]|X{6}[0-9]{3,4}[A-Z]?)$/i.test(String(body.pan).trim())) {
      const cleanPan = String(body.pan).trim().toUpperCase();
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
        return res.status(400).json({ error: 'PAN must follow format ABCDE1234F.' });
      }
      updateData.pan = cleanPan;
    }
    if (body.aadhaar && !/^(X{4}-X{4}-\d{4}|X{8}\d{4}|[•*]{8}\d{4})$/i.test(String(body.aadhaar).trim())) {
      const cleanAadhaar = String(body.aadhaar).replace(/[\s-]/g, '');
      if (!/^\d{12}$/.test(cleanAadhaar) || /^(\d)\1{11}$/.test(cleanAadhaar)) {
        return res.status(400).json({ error: 'Aadhaar must be a valid 12-digit number.' });
      }
      updateData.aadhaar = cleanAadhaar;
    }

    if (body.emergencyContactName || body.emergencyContactPhone || body.emergencyContactRelation) {
      const n = updateData.emergencyContactName ?? ctx.targetUser.emergencyContactName ?? '';
      const r = updateData.emergencyContactRelation ?? ctx.targetUser.emergencyContactRelation ?? '';
      const p = updateData.emergencyContactPhone ?? ctx.targetUser.emergencyContactPhone ?? '';
      updateData.emergencyContact = [n, r ? `(${r})` : '', p].filter(Boolean).join(' ').trim() || undefined;
    }

    if (body.profilePhoto) {
      updateData.profileSnaps = [String(body.profilePhoto).trim()];
    }

    await prisma.$transaction(async (tx) => {
      if (Object.keys(updateData).length > 0) {
        await tx.tenantUser.update({
          where: { id: ctx.targetUser.id },
          data: updateData,
        });
      }

      if (body.bankDetails && typeof body.bankDetails === 'object') {
        const { bankName, accountNumber, ifscCode, branchName } = body.bankDetails;
        const cleanAcct = String(accountNumber || '').trim();
        const cleanIfsc = String(ifscCode || '').trim().toUpperCase();
        const cleanBank = String(bankName || '').trim();
        if (cleanBank || cleanAcct || cleanIfsc) {
          const acctMasked = cleanAcct.includes('*');
          const ifscMasked = cleanIfsc.includes('*');
          const finalAcct = acctMasked ? ctx.targetUser.bankDetails?.accountNumber : cleanAcct;
          const finalIfsc = ifscMasked ? ctx.targetUser.bankDetails?.ifscCode : cleanIfsc;
          if (!cleanBank || !finalAcct || !finalIfsc) {
            throw Object.assign(new Error('Bank name, account number, and IFSC code are required.'), { statusCode: 400 });
          }
          if (!/^\d{9,18}$/.test(finalAcct)) {
            throw Object.assign(new Error('Account number must be 9 to 18 digits.'), { statusCode: 400 });
          }
          if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(finalIfsc)) {
            throw Object.assign(new Error('IFSC code must look like SBIN0001234.'), { statusCode: 400 });
          }
          await tx.bankDetails.upsert({
            where: { userId: ctx.targetUser.id },
            update: {
              bankName: cleanBank,
              accountNumber: finalAcct,
              ifscCode: finalIfsc,
              branchName: branchName ? String(branchName).trim() : '',
            },
            create: {
              userId: ctx.targetUser.id,
              bankName: cleanBank,
              accountNumber: finalAcct,
              ifscCode: finalIfsc,
              branchName: branchName ? String(branchName).trim() : '',
            },
          });
        }
      }
    });

    res.json({ message: 'Profile saved successfully.' });
  } catch (err) {
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    next(err);
  }
}

/**
 * PATCH /api/profile/:id/hr-header
 * HR / Admin edits top-row & Current Employment fields (Name, Emp ID, Designation, Dept, Location, Manager, DOJ, Type, Grade, Probation, Confirmation).
 */
export async function updateHrHeaderProfile(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isHrOrAdmin) {
      return res.status(403).json({ error: 'Only authorized HR or Admin users can edit top-row employment identity.' });
    }
    if (
      (isPageApproved(ctx.targetUser, 'personal_info') || isPageApproved(ctx.targetUser, 'employment')) &&
      ctx.actorRole !== 'SUPER_ADMIN'
    ) {
      return res.status(403).json({
        error: `Current employment has already been approved by HR (${ctx.approverName || 'HR'}). No further changes are allowed.`,
        code: 'PROFILE_HR_LOCKED',
      });
    }

    const body = req.body || {};
    const data = {};
    if (typeof body.name === 'string' && body.name.trim()) data.name = body.name.trim();
    if (Object.prototype.hasOwnProperty.call(body, 'employeeId')) data.employeeId = body.employeeId ? String(body.employeeId).trim() : null;
    if (typeof body.designation === 'string') data.designation = body.designation.trim() || null;
    if (typeof body.department === 'string') data.department = body.department.trim() || null;
    if (typeof body.band === 'string') data.band = body.band.trim() || null;
    if (typeof body.officeLocation === 'string') data.officeLocation = body.officeLocation.trim() || null;
    if (typeof body.phone === 'string') data.phone = body.phone.trim() || null;
    if (body.empType && ['PERMANENT', 'CONTRACT', 'PROBATION', 'INTERN', 'PART_TIME'].includes(body.empType)) {
      data.empType = body.empType;
    }
    if (body.status && ['ACTIVE', 'INVITED', 'EXITED'].includes(body.status)) {
      data.status = body.status;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'managerId')) {
      if (body.managerId === ctx.targetUser.id) {
        return res.status(400).json({ error: 'Employee cannot be their own reporting manager.' });
      }
      data.managerId = body.managerId || null;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'joinDate')) {
      data.joinDate = body.joinDate ? new Date(body.joinDate) : null;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'confirmationDate')) {
      data.confirmationDate = body.confirmationDate ? new Date(body.confirmationDate) : null;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'probationPeriodMonths')) {
      data.probationPeriodMonths = body.probationPeriodMonths !== '' && body.probationPeriodMonths !== null ? Number(body.probationPeriodMonths) : null;
    }

    const updated = await prisma.tenantUser.update({
      where: { id: ctx.targetUser.id },
      data,
    });

    res.json({ message: 'Employment identity updated.', user: updated });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/profile/:id/hr-approve-page
 * HR clicks "Approve Page" -> marks profile/page approved by HR (<Name>) and locks self-edits permanently.
 */
export async function hrApproveProfilePage(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    const reviewCheck = await canActorReviewTargetUser(req, ctx.targetUser);
    if (!reviewCheck.allowed) {
      return res.status(reviewCheck.statusCode).json({ error: reviewCheck.error, code: reviewCheck.code });
    }

    const page = String(req.body?.page || 'all').trim();
    const approverName = req.user.name || req.user.email || 'HR';
    const approverRole = req.user.role || 'HR';
    const now = new Date();
    const existingApprovals =
      ctx.targetUser.pageApprovals && typeof ctx.targetUser.pageApprovals === 'object'
        ? { ...ctx.targetUser.pageApprovals }
        : {};
    const existingSections =
      existingApprovals.sections && typeof existingApprovals.sections === 'object'
        ? { ...existingApprovals.sections }
        : {};

    const approvalStamp = {
      approved: true,
      approvedById: ctx.actorId,
      approvedByName: approverName,
      approvedByRole: approverRole,
      approvedAt: now.toISOString(),
    };

    const pagesToStamp =
      page === 'all'
        ? ['personal_info', 'education_certification', 'employment', 'company_progress']
        : [page];
    for (const p of pagesToStamp) {
      existingApprovals[p] = approvalStamp;
    }

    // Stamp ONLY sections that actually contain submitted data (never fabricate approval for empty "Not added" sections)
    const recordsCtx = {
      nominees: ctx.targetUser.nominees || [],
      educations: ctx.targetUser.educations || [],
      certifications: ctx.targetUser.certifications || [],
      workHistory: ctx.targetUser.workHistory || [],
    };
    let stampedSectionCount = 0;
    for (const [secKey, meta] of Object.entries(SECTION_META)) {
      if (!pagesToStamp.includes(meta.pageKey)) continue;
      if (sectionHasOfficialData(secKey, ctx.targetUser, recordsCtx)) {
        existingSections[secKey] = approvalStamp;
        stampedSectionCount += 1;
      }
    }
    existingApprovals.sections = existingSections;

    const markFullApproved =
      stampedSectionCount > 0 &&
      (page === 'all' ||
        ['personal_info', 'education_certification', 'employment'].every((k) => existingApprovals[k]?.approved));

    await prisma.$transaction(async (tx) => {
      await tx.tenantUser.update({
        where: { id: ctx.targetUser.id },
        data: {
          pageApprovals: existingApprovals,
          profileApproved: markFullApproved,
          profileApprovedAt: markFullApproved ? now : ctx.targetUser.profileApprovedAt,
          profileApprovedById: markFullApproved ? ctx.actorId : ctx.targetUser.profileApprovedById,
          profileApprovedByName: markFullApproved ? approverName : ctx.targetUser.profileApprovedByName,
          isVerified: markFullApproved || ctx.targetUser.isVerified ? true : undefined,
          verificationStatus: markFullApproved || ctx.targetUser.isVerified ? 'VERIFIED' : undefined,
          verifiedAt: markFullApproved ? now : undefined,
          verifiedBy: markFullApproved ? ctx.actorId : undefined,
        },
      });

      if (page === 'all' || page === 'education_certification') {
        await tx.employeeEducation.updateMany({
          where: { userId: ctx.targetUser.id, approvalStatus: 'PENDING' },
          data: { approvalStatus: 'APPROVED', approvedById: ctx.actorId, approvedByName: approverName, approvedAt: now },
        });
        await tx.employeeCertification.updateMany({
          where: { userId: ctx.targetUser.id, approvalStatus: 'PENDING' },
          data: { approvalStatus: 'APPROVED', approvedById: ctx.actorId, approvedByName: approverName, approvedAt: now },
        });
      }

      if (ctx.targetUser.id !== ctx.actorId) {
        await tx.notification.create({
          data: {
            tenantId: req.tenantId,
            recipientId: ctx.targetUser.id,
            senderId: ctx.actorId,
            type: 'PROFILE_APPROVED',
            title: 'Profile Approved by HR',
            body: `Your profile page was reviewed and approved by HR (${approverName}).`,
            entityType: 'PROFILE',
            entityId: ctx.targetUser.id,
          },
        });
      }
    });

    try {
      emitToTenant(req.tenantId, 'employee_status_updated', {
        id: ctx.targetUser.id,
        profileApproved: true,
        profileApprovedByName: approverName,
      });
    } catch {
      // Ignore socket error
    }

    res.json({
      message: `Approved by HR (${approverName}). Profile is now locked against changes.`,
      approval: {
        profileApproved: true,
        approvedByName: approverName,
        approvedAt: now,
        pageApprovals: existingApprovals,
      },
    });
  } catch (err) {
    next(err);
  }
}

// ── Nominee CRUD ─────────────────────────────────────────────────────────────

export async function addNominee(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf && !ctx.isHrOrAdmin) return res.status(403).json({ error: 'Forbidden' });
    assertEditableSelfSection(ctx.targetUser, 'personal_info', ctx.approverName);

    const { name, relationship, dob, contactNumber, address } = req.body || {};
    if (!name?.trim() || !relationship?.trim()) {
      return res.status(400).json({ error: 'Nominee name and relationship are required.' });
    }

    const created = await prisma.employeeNominee.create({
      data: {
        tenantId: req.tenantId,
        userId: ctx.targetUser.id,
        name: name.trim(),
        relationship: relationship.trim(),
        dob: dob ? new Date(dob) : null,
        contactNumber: contactNumber?.trim() || null,
        address: address?.trim() || null,
      },
    });
    res.status(201).json({ nominee: created });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

export async function deleteNominee(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf && !ctx.isHrOrAdmin) return res.status(403).json({ error: 'Forbidden' });
    assertEditableSelfSection(ctx.targetUser, 'personal_info', ctx.approverName);

    const deleted = await prisma.employeeNominee.deleteMany({
      where: { id: req.params.nomineeId, userId: ctx.targetUser.id, tenantId: req.tenantId },
    });
    if (deleted.count === 0) return res.status(404).json({ error: 'Nominee not found' });
    res.json({ deleted: true });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

// ── Education & Certification CRUD + Approval ────────────────────────────────
// Rule: Added/edited ONLY by the employee self. Approved/rejected by HR. Once approved, NO changes allowed.

export async function addEducation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) {
      return res.status(403).json({
        error: 'Education records can only be added by the employee.',
        code: 'EMPLOYEE_ONLY_FIELD',
      });
    }

    const {
      qualification,
      institutionName,
      specialization,
      boardUniversity,
      passingYear,
      resultType,
      percentageCgpa,
      documentUrl,
      documentName,
    } = req.body || {};

    if (!qualification?.trim() || !institutionName?.trim()) {
      return res.status(400).json({ error: 'Qualification and institution are required.' });
    }

    const created = await prisma.employeeEducation.create({
      data: {
        userId: ctx.targetUser.id,
        qualification: qualification.trim(),
        institutionName: institutionName.trim(),
        specialization: specialization?.trim() || null,
        boardUniversity: boardUniversity?.trim() || specialization?.trim() || '',
        passingYear: String(passingYear || '').trim(),
        resultType: ['Percentage', 'CGPA', 'Grade'].includes(resultType) ? resultType : 'CGPA',
        percentageCgpa: percentageCgpa ? String(percentageCgpa).trim() : null,
        documentUrl: documentUrl?.trim() || null,
        documentName: documentName?.trim() || null,
        approvalStatus: 'PENDING',
        approvedById: null,
        approvedByName: null,
        approvedAt: null,
      },
    });
    res.status(201).json({ education: created });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

export async function updateEducation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) {
      return res.status(403).json({
        error: 'Education records can only be edited by the employee.',
        code: 'EMPLOYEE_ONLY_FIELD',
      });
    }

    const existing = await prisma.employeeEducation.findFirst({
      where: { id: req.params.eduId, userId: ctx.targetUser.id },
    });
    if (!existing) return res.status(404).json({ error: 'Education record not found' });
    if (existing.approvalStatus === 'APPROVED') {
      return res.status(403).json({
        error: `This education record was approved by HR (${existing.approvedByName || 'HR'}). Once approved, no changes are allowed.`,
        code: 'RECORD_APPROVED_LOCKED',
      });
    }

    const {
      qualification,
      institutionName,
      specialization,
      boardUniversity,
      passingYear,
      resultType,
      percentageCgpa,
      documentUrl,
      documentName,
    } = req.body || {};

    if (qualification !== undefined && !String(qualification).trim()) {
      return res.status(400).json({ error: 'Qualification cannot be empty.' });
    }
    if (institutionName !== undefined && !String(institutionName).trim()) {
      return res.status(400).json({ error: 'Institution cannot be empty.' });
    }

    const updated = await prisma.employeeEducation.update({
      where: { id: existing.id },
      data: {
        qualification: qualification !== undefined ? String(qualification).trim() : undefined,
        institutionName: institutionName !== undefined ? String(institutionName).trim() : undefined,
        specialization: specialization !== undefined ? (specialization ? String(specialization).trim() : null) : undefined,
        boardUniversity: specialization !== undefined ? (String(specialization || '').trim() || existing.boardUniversity) : undefined,
        passingYear: passingYear !== undefined ? String(passingYear).trim() : undefined,
        resultType: resultType && ['Percentage', 'CGPA', 'Grade'].includes(resultType) ? resultType : undefined,
        percentageCgpa: percentageCgpa !== undefined ? (percentageCgpa ? String(percentageCgpa).trim() : null) : undefined,
        documentUrl: documentUrl !== undefined ? (documentUrl || null) : undefined,
        documentName: documentName !== undefined ? (documentName || null) : undefined,
        approvalStatus: 'PENDING',
        approvedById: null,
        approvedByName: null,
        approvedAt: null,
      },
    });
    res.json({ education: updated });
  } catch (err) {
    next(err);
  }
}

export async function deleteEducation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) {
      return res.status(403).json({
        error: 'Education records can only be removed by the employee before HR approval.',
        code: 'EMPLOYEE_ONLY_FIELD',
      });
    }

    const existing = await prisma.employeeEducation.findFirst({
      where: { id: req.params.eduId, userId: ctx.targetUser.id },
    });
    if (!existing) return res.status(404).json({ error: 'Education record not found' });
    if (existing.approvalStatus === 'APPROVED') {
      return res.status(403).json({
        error: `This education record was approved by HR (${existing.approvedByName || 'HR'}). Once approved, no changes are allowed.`,
        code: 'RECORD_APPROVED_LOCKED',
      });
    }

    await prisma.employeeEducation.delete({ where: { id: existing.id } });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
}

export async function approveEducation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    const reviewCheck = await canActorReviewTargetUser(req, ctx.targetUser);
    if (!reviewCheck.allowed) {
      return res.status(reviewCheck.statusCode).json({ error: reviewCheck.error, code: reviewCheck.code });
    }

    const existing = await prisma.employeeEducation.findFirst({
      where: { id: req.params.eduId, userId: ctx.targetUser.id },
    });
    if (!existing) return res.status(404).json({ error: 'Education record not found' });
    if (existing.approvalStatus === 'APPROVED') {
      return res.status(409).json({
        error: `Education record already approved by HR (${existing.approvedByName || 'HR'}). Once approved, no changes are allowed.`,
        code: 'RECORD_APPROVED_LOCKED',
      });
    }

    const status = req.body?.status === 'REJECTED' ? 'REJECTED' : 'APPROVED';
    const approverName = req.user.name || req.user.email || 'HR';
    const updated = await prisma.employeeEducation.update({
      where: { id: existing.id },
      data: {
        approvalStatus: status,
        approvedById: ctx.actorId,
        approvedByName: approverName,
        approvedAt: new Date(),
      },
    });
    res.json({ education: updated, approvalStatus: status, approvedByName: approverName });
  } catch (err) {
    next(err);
  }
}

export async function addCertification(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) {
      return res.status(403).json({
        error: 'Certification records can only be added by the employee.',
        code: 'EMPLOYEE_ONLY_FIELD',
      });
    }

    const {
      name,
      issuingOrganization,
      issueDate,
      expiryDate,
      noExpiry,
      credentialId,
      documentUrl,
      documentName,
    } = req.body || {};

    if (!name?.trim() || !issuingOrganization?.trim()) {
      return res.status(400).json({ error: 'Certification name and issuing organization are required.' });
    }

    const hasNoExpiry = Boolean(noExpiry) || !expiryDate;
    const computedStatus = computeCertificationStatus({ noExpiry: hasNoExpiry, expiryDate });

    const created = await prisma.employeeCertification.create({
      data: {
        tenantId: req.tenantId,
        userId: ctx.targetUser.id,
        name: name.trim(),
        issuingOrganization: issuingOrganization.trim(),
        issueDate: issueDate ? new Date(issueDate) : null,
        expiryDate: hasNoExpiry ? null : new Date(expiryDate),
        noExpiry: hasNoExpiry,
        credentialId: credentialId?.trim() || null,
        documentUrl: documentUrl?.trim() || null,
        documentName: documentName?.trim() || null,
        status: computedStatus,
        approvalStatus: 'PENDING',
        approvedById: null,
        approvedByName: null,
        approvedAt: null,
      },
    });
    res.status(201).json({ certification: created });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

export async function updateCertification(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) {
      return res.status(403).json({
        error: 'Certification records can only be edited by the employee.',
        code: 'EMPLOYEE_ONLY_FIELD',
      });
    }

    const existing = await prisma.employeeCertification.findFirst({
      where: { id: req.params.certId, userId: ctx.targetUser.id, tenantId: req.tenantId },
    });
    if (!existing) return res.status(404).json({ error: 'Certification not found' });
    if (existing.approvalStatus === 'APPROVED') {
      return res.status(403).json({
        error: `This certification was approved by HR (${existing.approvedByName || 'HR'}). Once approved, no changes are allowed.`,
        code: 'RECORD_APPROVED_LOCKED',
      });
    }

    const {
      name,
      issuingOrganization,
      issueDate,
      expiryDate,
      noExpiry,
      credentialId,
      documentUrl,
      documentName,
    } = req.body || {};

    const nextNoExpiry = noExpiry !== undefined ? Boolean(noExpiry) : existing.noExpiry;
    const nextExpiryDate = nextNoExpiry
      ? null
      : expiryDate !== undefined
        ? (expiryDate ? new Date(expiryDate) : null)
        : existing.expiryDate;
    const computedStatus = computeCertificationStatus({ noExpiry: nextNoExpiry, expiryDate: nextExpiryDate });

    const updated = await prisma.employeeCertification.update({
      where: { id: existing.id },
      data: {
        name: name !== undefined ? String(name).trim() : undefined,
        issuingOrganization: issuingOrganization !== undefined ? String(issuingOrganization).trim() : undefined,
        issueDate: issueDate !== undefined ? (issueDate ? new Date(issueDate) : null) : undefined,
        expiryDate: nextExpiryDate,
        noExpiry: nextNoExpiry,
        credentialId: credentialId !== undefined ? (credentialId ? String(credentialId).trim() : null) : undefined,
        documentUrl: documentUrl !== undefined ? (documentUrl || null) : undefined,
        documentName: documentName !== undefined ? (documentName || null) : undefined,
        status: computedStatus,
        approvalStatus: 'PENDING',
        approvedById: null,
        approvedByName: null,
        approvedAt: null,
      },
    });
    res.json({ certification: updated });
  } catch (err) {
    next(err);
  }
}

export async function deleteCertification(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) {
      return res.status(403).json({
        error: 'Certification records can only be removed by the employee before HR approval.',
        code: 'EMPLOYEE_ONLY_FIELD',
      });
    }

    const existing = await prisma.employeeCertification.findFirst({
      where: { id: req.params.certId, userId: ctx.targetUser.id, tenantId: req.tenantId },
    });
    if (!existing) return res.status(404).json({ error: 'Certification not found' });
    if (existing.approvalStatus === 'APPROVED') {
      return res.status(403).json({
        error: `This certification was approved by HR (${existing.approvedByName || 'HR'}). Once approved, no changes are allowed.`,
        code: 'RECORD_APPROVED_LOCKED',
      });
    }

    await prisma.employeeCertification.delete({ where: { id: existing.id } });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
}

export async function approveCertification(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    const reviewCheck = await canActorReviewTargetUser(req, ctx.targetUser);
    if (!reviewCheck.allowed) {
      return res.status(reviewCheck.statusCode).json({ error: reviewCheck.error, code: reviewCheck.code });
    }

    const existing = await prisma.employeeCertification.findFirst({
      where: { id: req.params.certId, userId: ctx.targetUser.id, tenantId: req.tenantId },
    });
    if (!existing) return res.status(404).json({ error: 'Certification not found' });
    if (existing.approvalStatus === 'APPROVED') {
      return res.status(409).json({
        error: `Certification already approved by HR (${existing.approvedByName || 'HR'}). Once approved, no changes are allowed.`,
        code: 'RECORD_APPROVED_LOCKED',
      });
    }

    const approvalStatus = req.body?.status === 'REJECTED' ? 'REJECTED' : 'APPROVED';
    const approverName = req.user.name || req.user.email || 'HR';
    const updated = await prisma.employeeCertification.update({
      where: { id: existing.id },
      data: {
        approvalStatus,
        approvedById: ctx.actorId,
        approvedByName: approverName,
        approvedAt: new Date(),
      },
    });
    res.json({ certification: updated, approvalStatus, approvedByName: approverName });
  } catch (err) {
    next(err);
  }
}

// ── Work History (Employment Experience) ─────────────────────────────────────

export async function addWorkHistory(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) {
      return res.status(403).json({
        error: 'Previous employment records can only be added by the employee.',
        code: 'EMPLOYEE_ONLY_FIELD',
      });
    }
    assertEditableSelfSection(ctx.targetUser, 'employment', ctx.approverName);

    const {
      companyName,
      companyWebsite,
      companyAddress,
      designation,
      department,
      reportingManager,
      empType,
      startDate,
      endDate,
      reasonForExit,
      description,
      remarks,
      exHrName,
      exHrDesignation,
      exHrEmail,
      exHrPhone,
      experienceLetterUrl,
      experienceLetterName,
      employmentReportUrl,
      employmentReportName,
    } = req.body || {};

    if (!companyName?.trim() || !designation?.trim() || !startDate) {
      return res.status(400).json({ error: 'Company name, designation, and start date are required.' });
    }
    if (endDate && new Date(endDate) < new Date(startDate)) {
      return res.status(400).json({ error: 'End date cannot be earlier than start date.' });
    }
    if (exHrEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(exHrEmail).trim())) {
      return res.status(400).json({ error: 'Please enter a valid Previous HR email address.' });
    }

    const created = await prisma.workHistory.create({
      data: {
        userId: ctx.targetUser.id,
        companyName: companyName.trim(),
        companyWebsite: companyWebsite?.trim() || null,
        companyAddress: companyAddress?.trim() || null,
        designation: designation.trim(),
        department: department?.trim() || null,
        reportingManager: reportingManager?.trim() || null,
        empType: empType?.trim() || 'PERMANENT',
        startDate: new Date(startDate),
        endDate: endDate ? new Date(endDate) : null,
        reasonForExit: reasonForExit?.trim() || null,
        description: description?.trim() || null,
        remarks: remarks?.trim() || null,
        exHrName: exHrName?.trim() || null,
        exHrDesignation: exHrDesignation?.trim() || null,
        exHrEmail: exHrEmail ? String(exHrEmail).trim().toLowerCase() : null,
        exHrPhone: exHrPhone?.trim() || null,
        experienceLetterUrl: experienceLetterUrl?.trim() || null,
        experienceLetterName: experienceLetterName?.trim() || null,
        employmentReportUrl: employmentReportUrl?.trim() || null,
        employmentReportName: employmentReportName?.trim() || null,
        verifiedStatus: 'PENDING',
      },
    });
    res.status(201).json({ workHistory: created });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

export async function sendWorkHistoryVerificationLink(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf && !ctx.isHrOrAdmin) {
      return res.status(403).json({ error: 'Only the employee or authorized HR can send verification links.' });
    }

    const existing = await prisma.workHistory.findFirst({
      where: { id: req.params.whId, userId: ctx.targetUser.id },
    });
    if (!existing) return res.status(404).json({ error: 'Employment history record not found' });
    if (existing.verifiedStatus === 'VERIFIED') {
      return res.status(409).json({
        error: 'This previous employment record has already been verified by Ex-HR.',
        code: 'RECORD_APPROVED_LOCKED',
      });
    }

    const body = req.body || {};
    const finalHrName = (body.exHrName ?? existing.exHrName ?? '').trim();
    const finalHrDesignation = (body.exHrDesignation ?? existing.exHrDesignation ?? 'HR Manager').trim();
    const finalHrEmail = (body.exHrEmail ?? existing.exHrEmail ?? '').trim().toLowerCase();
    const finalHrPhone = (body.exHrPhone ?? existing.exHrPhone ?? '').trim();

    if (!finalHrName || !finalHrEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(finalHrEmail)) {
      return res.status(400).json({ error: 'Previous HR Name and valid HR Email are required to send a verification link.' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const updated = await prisma.workHistory.update({
      where: { id: existing.id },
      data: {
        exHrName: finalHrName,
        exHrDesignation: finalHrDesignation || null,
        exHrEmail: finalHrEmail,
        exHrPhone: finalHrPhone || null,
        verificationToken: token,
        verificationLinkSentAt: now,
        verificationLinkExpiresAt: expiresAt,
        verifiedStatus: 'LINK_SENT',
        otpHash: null,
        otpExpiresAt: null,
        otpVerifiedAt: null,
        otpAttempts: 0,
      },
    });

    const baseFrontend = (env.frontendOrigin || 'http://localhost:5173').replace(/\/+$/, '');
    const verificationUrl = `${baseFrontend}/verify-conduct/${token}`;

    try {
      await sendMail({
        to: finalHrEmail,
        subject: `Karyam Employment Reference Request for ${ctx.targetUser.name} (${existing.companyName})`,
        text: `Hello ${finalHrName},\n\n${ctx.targetUser.name} has authorized and requested you to submit an official Employment Reference regarding their tenure at ${existing.companyName}.\n\nVerify with your email OTP and submit the form here:\n${verificationUrl}\n\nThis secure link expires in 7 days.`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 24px; color: #1e1b4b; background: #f5f4fb;">
            <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e2f7; border-radius: 14px; padding: 24px;">
              <h2 style="margin: 0 0 8px; color: #5b21b6;">Karyam | Employment Reference Request</h2>
              <p style="font-size: 14px; color: #475569; line-height: 1.6;">
                Hello <strong>${finalHrName}</strong> (${finalHrDesignation}),<br /><br />
                <strong>${ctx.targetUser.name}</strong> has authorized and requested you to provide a professional employment reference regarding their role at <strong>${existing.companyName}</strong>.
              </p>
              <p style="font-size: 13px; color: #64748b;">
                Click below to sign in as a guest with your email (<strong>${finalHrEmail}</strong>), verify via a one-time OTP, and complete the reference form.
              </p>
              <a href="${verificationUrl}" style="display: inline-block; margin: 14px 0; padding: 11px 22px; background: linear-gradient(135deg, #6d28d9, #4f46e5); color: #ffffff; text-decoration: none; font-weight: 700; border-radius: 10px;">
                Open Employment Reference Form
              </a>
              <p style="font-size: 12px; color: #94a3b8; margin-top: 12px;">Link valid for 7 days and expires immediately once submitted.</p>
            </div>
          </div>
        `,
        event: 'EX_EMPLOYER_VERIFICATION_REQUESTED',
      });
    } catch (mailErr) {
      console.warn('[work-history/send-link] Email dispatch warning:', mailErr.message);
    }

    const { otpHash: _h, verificationToken: _t, ...safeUpdated } = updated;
    res.json({
      message: `Verification link sent to ${finalHrEmail}.`,
      verificationUrl,
      workHistory: safeUpdated,
    });
  } catch (err) {
    next(err);
  }
}

export async function verifyOrUpdateWorkHistory(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });

    const existing = await prisma.workHistory.findFirst({
      where: { id: req.params.whId, userId: ctx.targetUser.id },
    });
    if (!existing) return res.status(404).json({ error: 'Employment history record not found' });

    if (existing.verifiedStatus === 'VERIFIED' || isPageApproved(ctx.targetUser, 'employment')) {
      return res.status(403).json({
        error: 'Verified or HR-approved employment records cannot be modified.',
        code: 'RECORD_APPROVED_LOCKED',
      });
    }

    const body = req.body || {};
    const updateData = {};

    // Document uploads (allowed by self until approved/verified, or by HR)
    if (Object.prototype.hasOwnProperty.call(body, 'experienceLetterUrl')) {
      updateData.experienceLetterUrl = body.experienceLetterUrl || null;
      if (body.experienceLetterName !== undefined) updateData.experienceLetterName = body.experienceLetterName || null;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'employmentReportUrl')) {
      updateData.employmentReportUrl = body.employmentReportUrl || null;
      if (body.employmentReportName !== undefined) updateData.employmentReportName = body.employmentReportName || null;
    }

    // Verification & feedback strictly HR / Admin only
    if (body.verifiedStatus || Object.prototype.hasOwnProperty.call(body, 'hrFeedback')) {
      if (!ctx.isHrOrAdmin) {
        return res.status(403).json({ error: 'Only HR/Admin can update Ex-HR verification status or HR feedback.' });
      }
      if (body.verifiedStatus && ['PENDING', 'VERIFIED', 'REJECTED'].includes(body.verifiedStatus)) {
        updateData.verifiedStatus = body.verifiedStatus;
        updateData.verifiedAt = new Date();
        updateData.verifiedByExHrName = body.verifiedByExHrName?.trim() || req.user.name || req.user.email || 'HR';
      }
      if (Object.prototype.hasOwnProperty.call(body, 'hrFeedback')) {
        updateData.hrFeedback = body.hrFeedback ? String(body.hrFeedback).trim() : null;
      }
    }

    const updated = await prisma.workHistory.update({
      where: { id: existing.id },
      data: updateData,
    });
    const { otpHash: _h, verificationToken: _t, ...safeUpdated } = updated;
    res.json({ workHistory: safeUpdated });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

export async function deleteWorkHistory(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) {
      return res.status(403).json({ error: 'Only the employee can delete pending employment records.', code: 'EMPLOYEE_ONLY_FIELD' });
    }
    assertEditableSelfSection(ctx.targetUser, 'employment', ctx.approverName);

    const existing = await prisma.workHistory.findFirst({
      where: { id: req.params.whId, userId: ctx.targetUser.id },
    });
    if (!existing) return res.status(404).json({ error: 'Employment history record not found' });
    if (existing.verifiedStatus === 'VERIFIED') {
      return res.status(403).json({ error: 'Verified previous employment cannot be deleted.', code: 'RECORD_APPROVED_LOCKED' });
    }

    await prisma.workHistory.delete({ where: { id: existing.id } });
    res.json({ deleted: true });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

// ── Access Tab: Password Change & Module Visibility ──────────────────────────

export async function changeMyPassword(req, res, next) {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required.' });
    }
    const pwCheck = validatePasswordStrength(String(newPassword).trim());
    if (!pwCheck.ok) {
      return res.status(400).json({ error: pwCheck.message });
    }

    const user = await prisma.tenantUser.findUnique({ where: { id: req.user.id } });
    if (!user || user.isDeleted) return res.status(404).json({ error: 'User not found' });

    const valid = await bcrypt.compare(String(currentPassword), user.passwordHash);
    if (!valid) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }

    const passwordHash = await bcrypt.hash(String(newPassword).trim(), 10);
    await prisma.tenantUser.update({
      where: { id: user.id },
      data: { passwordHash, passwordChangedAt: new Date(), mustChangePassword: false },
    });

    res.json({ message: 'Password updated successfully.' });
  } catch (err) {
    next(err);
  }
}

export async function updateModuleAccess(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });

    const { actorId, actorRole, targetUser, isSelf, isSuperAdmin, isHrOrAdmin } = ctx;
    const targetRoleUpper = String(targetUser.role || 'EMPLOYEE').toUpperCase();

    // Security Guard 1: Employees / HR CANNOT modify their own permissions
    if (isSelf && !isSuperAdmin) {
      return res.status(403).json({
        error: 'Forbidden: Employees cannot grant themselves privileges or alter their own module access.',
        code: 'SELF_PRIVILEGE_ESCALATION_BLOCKED',
      });
    }
    if (!isSuperAdmin && !isHrOrAdmin) {
      return res.status(403).json({
        error: 'Forbidden: Only Super Admin or authorized HR can manage module access.',
      });
    }
    if (!isSuperAdmin && ['SUPER_ADMIN', 'ADMIN', 'CMD'].includes(targetRoleUpper)) {
      return res.status(403).json({
        error: 'Forbidden: Super Admin controls access for executive and administrative accounts.',
      });
    }
    if (targetRoleUpper === 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super Admin access is non-revocable.' });
    }

    const incoming = req.body?.modules;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ error: 'modules map object is required.' });
    }

    let actorSidebar = null;
    if (!isSuperAdmin) {
      const actorEffective = await getEffectiveUserPermissions(req.tenantId, actorId);
      const canManageUsers = Boolean(actorEffective.effectivePermissions?.['user.permissions.manage']?.allowed);
      if (!canManageUsers && actorRole !== 'ADMIN' && actorRole !== 'HR') {
        return res.status(403).json({ error: 'Forbidden: Your HR role lacks permission to manage user module access.' });
      }
      actorSidebar = await getCallerSidebarVisibility(req.tenantId, {
        id: actorId,
        userId: actorId,
        role: actorRole,
        capabilities: req.user.capabilities || [],
      });
    }

    const catalogKeys = new Set(SIDEBAR_MENU_CATALOG.map((m) => m.key));
    const currentOverrides =
      targetUser.moduleVisibilityOverrides && typeof targetUser.moduleVisibilityOverrides === 'object'
        ? { ...targetUser.moduleVisibilityOverrides }
        : {};

    for (const [key, val] of Object.entries(incoming)) {
      if (!catalogKeys.has(key) || key === 'profile') continue;
      if (typeof val !== 'boolean') continue;

      if (!isSuperAdmin) {
        if (SUPER_ADMIN_ONLY_MODULES.has(key)) {
          return res.status(403).json({
            error: `Forbidden: '${key}' is reserved exclusively for Super Admin control.`,
            code: 'SUPER_ADMIN_EXCLUSIVE_MODULE',
          });
        }
        if (val === true && actorSidebar?.[key] === false) {
          return res.status(403).json({
            error: `Delegation Error: You cannot grant '${key}' because your account does not hold access.`,
            code: 'PRIVILEGE_DELEGATION_VIOLATION',
          });
        }
      }
      currentOverrides[key] = val;
    }

    await prisma.$transaction(async (tx) => {
      await tx.tenantUser.update({
        where: { id: targetUser.id },
        data: { moduleVisibilityOverrides: currentOverrides },
      });
      await tx.permissionAuditLog.create({
        data: {
          tenantId: req.tenantId,
          actorId,
          actorRole,
          action: 'USER_PERMISSION_UPDATE',
          targetRole: targetRoleUpper,
          targetUserId: targetUser.id,
          ipAddress: req.ip || null,
          details: `Updated page/module visibility overrides for ${targetUser.name} (${targetUser.email}) via User Profile -> Access tab.`,
          changes: { moduleVisibilityOverrides: currentOverrides },
        },
      });
    });

    try {
      emitToTenant(req.tenantId, 'visibility:updated', { userId: targetUser.id });
    } catch {
      // Ignore socket failures
    }

    const access = await computeAccessSectionPayload(req, {
      ...ctx,
      targetUser: { ...targetUser, moduleVisibilityOverrides: currentOverrides },
    });

    res.json({ message: 'Module access permissions updated.', access });
  } catch (err) {
    next(err);
  }
}

// ── Company Progress Endpoints ───────────────────────────────────────────────

export async function addSkill(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf && !ctx.isHrOrAdmin && !ctx.isReportingManager) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { name, category = 'PRIMARY', skillType = 'EXPERTISE', level = 'Intermediate', yearsExperience } = req.body || {};
    if (!name?.trim()) return res.status(400).json({ error: 'Skill name is required.' });

    const cat = category === 'SECONDARY' ? 'SECONDARY' : 'PRIMARY';
    const type = skillType === 'INTEREST' ? 'INTEREST' : 'EXPERTISE';
    const created = await prisma.employeeSkill.create({
      data: {
        tenantId: req.tenantId,
        userId: ctx.targetUser.id,
        name: name.trim(),
        category: cat,
        skillType: type,
        level: level?.trim() || 'Intermediate',
        yearsExperience: yearsExperience !== undefined && yearsExperience !== '' ? Number(yearsExperience) : null,
      },
    });

    // Sync legacy array for backward compatibility
    const currentArr = cat === 'PRIMARY' ? [...(ctx.targetUser.primarySkills || [])] : [...(ctx.targetUser.secondarySkills || [])];
    if (!currentArr.includes(name.trim())) {
      currentArr.push(name.trim());
      await prisma.tenantUser.update({
        where: { id: ctx.targetUser.id },
        data: cat === 'PRIMARY' ? { primarySkills: currentArr } : { secondarySkills: currentArr },
      });
    }

    res.status(201).json({ skill: created });
  } catch (err) {
    next(err);
  }
}

export async function deleteSkill(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf && !ctx.isHrOrAdmin) return res.status(403).json({ error: 'Forbidden' });

    const existing = await prisma.employeeSkill.findFirst({
      where: { id: req.params.skillId, userId: ctx.targetUser.id, tenantId: req.tenantId },
    });
    if (!existing) return res.status(404).json({ error: 'Skill not found' });

    await prisma.employeeSkill.delete({ where: { id: existing.id } });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
}

export async function requestRecommendation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isSelf) return res.status(403).json({ error: 'Only the employee can request a manager recommendation.' });

    if (!ctx.targetUser.managerId) {
      return res.status(400).json({ error: 'No reporting manager is currently assigned to your profile.' });
    }

    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.tenantUser.update({
        where: { id: ctx.targetUser.id },
        data: { managerRecommendationRequestedAt: now },
      });
      await tx.notification.create({
        data: {
          tenantId: req.tenantId,
          recipientId: ctx.targetUser.managerId,
          senderId: ctx.actorId,
          type: 'RECOMMENDATION_REQUESTED',
          title: 'Manager Recommendation Requested',
          body: `${ctx.targetUser.name} requested a Reporting Manager Recommendation on their Company Progress profile.`,
          entityType: 'PROFILE',
          entityId: ctx.targetUser.id,
        },
      });
    });

    res.json({ message: 'Recommendation request sent to your reporting manager.', requestedAt: now });
  } catch (err) {
    next(err);
  }
}

export async function submitRecommendation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isReportingManager && !ctx.isHrOrAdmin) {
      return res.status(403).json({ error: 'Only reporting manager or HR can submit a recommendation.' });
    }

    const text = String(req.body?.recommendation || '').trim();
    if (!text) return res.status(400).json({ error: 'Recommendation text is required.' });

    const now = new Date();
    await prisma.tenantUser.update({
      where: { id: ctx.targetUser.id },
      data: {
        managerRecommendation: text,
        managerRecommendationGivenAt: now,
        managerRecommendationById: ctx.actorId,
      },
    });
    res.json({ message: 'Recommendation saved.', managerRecommendation: text, givenAt: now });
  } catch (err) {
    next(err);
  }
}

export async function addAppreciation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    const { financialYear, details } = req.body || {};
    if (!details?.trim()) return res.status(400).json({ error: 'Appreciation details are required.' });

    const fy = financialYear?.trim() || getPeriodMetadata('ANNUAL', new Date()).name;
    const isApprover = ctx.isHrOrAdmin || ctx.isReportingManager;
    const actorName = req.user.name || req.user.email || 'User';

    const created = await prisma.employeeAppreciation.create({
      data: {
        tenantId: req.tenantId,
        employeeId: ctx.targetUser.id,
        financialYear: fy,
        details: details.trim(),
        addedById: ctx.actorId,
        addedByName: actorName,
        approvalStatus: isApprover ? 'APPROVED' : 'PENDING',
        approvedById: isApprover ? ctx.actorId : null,
        approvedByName: isApprover ? actorName : null,
        approvedAt: isApprover ? new Date() : null,
      },
    });
    res.status(201).json({ appreciation: created });
  } catch (err) {
    next(err);
  }
}

export async function approveAppreciation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isHrOrAdmin && !ctx.isReportingManager) {
      return res.status(403).json({ error: 'Only HR or Reporting Manager can approve appreciations.' });
    }

    const status = req.body?.status === 'REJECTED' ? 'REJECTED' : 'APPROVED';
    const actorName = req.user.name || req.user.email || 'HR';
    const upd = await prisma.employeeAppreciation.updateMany({
      where: { id: req.params.appId, employeeId: ctx.targetUser.id, tenantId: req.tenantId },
      data: {
        approvalStatus: status,
        approvedById: ctx.actorId,
        approvedByName: actorName,
        approvedAt: new Date(),
      },
    });
    if (upd.count === 0) return res.status(404).json({ error: 'Appreciation not found' });
    res.json({ approvalStatus: status, approvedByName: actorName });
  } catch (err) {
    next(err);
  }
}

export async function approveGoalOrProject(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isReportingManager && !ctx.isHrOrAdmin) {
      return res.status(403).json({ error: 'Only reporting manager or HR can approve/rate project contributions.' });
    }

    const { source = 'GOAL', rating, status = 'APPROVED' } = req.body || {};
    const actorName = req.user.name || req.user.email || 'Manager';

    if (source === 'CONTRIBUTION') {
      await prisma.projectContribution.updateMany({
        where: { id: req.params.projId, employeeId: ctx.targetUser.id, tenantId: req.tenantId },
        data: {
          managerApprovalStatus: status === 'REJECTED' ? 'REJECTED' : 'APPROVED',
          rating: rating !== undefined && rating !== '' ? Number(rating) : undefined,
          approvedById: ctx.actorId,
          approvedByName: actorName,
          approvedAt: new Date(),
        },
      });
    } else {
      await prisma.goal.updateMany({
        where: { id: req.params.projId, tenantId: req.tenantId },
        data: {
          status: status === 'REJECTED' ? 'CHANGES_REQUESTED' : 'COMPLETED',
          managerRating: rating !== undefined && rating !== '' ? Number(rating) : undefined,
          closedById: status === 'REJECTED' ? null : ctx.actorId,
          closedAt: status === 'REJECTED' ? null : new Date(),
        },
      });
    }

    res.json({ message: 'Project approval updated.', approvedByName: actorName });
  } catch (err) {
    next(err);
  }
}

export async function addEscalation(req, res, next) {
  try {
    const ctx = await resolveProfileContext(req, req.params.id);
    if (ctx.errorStatus) return res.status(ctx.errorStatus).json({ error: ctx.error });
    if (!ctx.isHrOrAdmin && !ctx.isReportingManager) {
      return res.status(403).json({ error: 'Only reporting manager or HR can record an escalation.' });
    }

    const { financialYear, title, details, severity = 'MEDIUM' } = req.body || {};
    if (!details?.trim()) return res.status(400).json({ error: 'Escalation details are required.' });

    const fy = financialYear?.trim() || getPeriodMetadata('ANNUAL', new Date()).name;
    const created = await prisma.incident.create({
      data: {
        tenantId: req.tenantId,
        employeeId: ctx.targetUser.id,
        financialYear: fy,
        title: title?.trim() || 'Performance / Compliance Escalation',
        description: details.trim(),
        severity: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(severity) ? severity : 'MEDIUM',
        status: 'ESCALATED',
        occurredOn: new Date(),
        reportedById: ctx.actorId,
      },
      include: { reportedBy: { select: { id: true, name: true } } },
    });

    res.status(201).json({ escalation: created });
  } catch (err) {
    next(err);
  }
}

