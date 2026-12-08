/**
 * @file exitHierarchy.service.js
 * @description Dynamic organizational hierarchy & department-wise task assignment
 * resolution for the 12-step Employee Offboarding / Exit Management workflow.
 *
 * Rules:
 * - Zero hardcoded user names or global enum roles for department positions.
 * - Resolves Reporting Manager via TenantUser.managerId.
 * - Resolves Department Head / Sub-Head via Department.headId / alternateHeadId.
 * - Resolves IT, Finance & HR dynamically from tenant departments, roles & scopes.
 * - Separates Task Owner (executor) from Approval Authority.
 */
import { prisma } from '../lib/prisma.js';

export const DEFAULT_12_EXIT_STEPS = [
  {
    stepNumber: 1,
    taskKey: 'KT_HANDOVER_PLAN',
    title: 'Assign the KT/Handover plan & accept the relieving date',
    description: 'Define KT plan, handover responsibilities and confirm LWD.',
    positionKey: 'REPORTING_MANAGER',
    assignedPosition: 'Reporting Manager',
    isRequired: true,
  },
  {
    stepNumber: 2,
    taskKey: 'KT_HANDOVER_APPROVE',
    title: 'Approve the KT/Handover complete',
    description: 'Confirm completion of KT and handover.',
    positionKey: 'REPORTING_MANAGER',
    assignedPosition: 'Reporting Manager',
    isRequired: true,
  },
  {
    stepNumber: 3,
    taskKey: 'IT_CLEARANCE',
    title: 'IT Clearance',
    description: 'Revoke access, recover IT assets and confirm clearance.',
    positionKey: 'IT_DEPT',
    assignedPosition: 'IT Department',
    isRequired: true,
  },
  {
    stepNumber: 4,
    taskKey: 'PROJECT_HEAD_CLEARANCE',
    title: 'Project Head Clearance',
    description: 'Project-related clearance (if applicable).',
    positionKey: 'DEPARTMENT_HEAD',
    assignedPosition: 'Department / Project Head',
    isRequired: false,
  },
  {
    stepNumber: 5,
    taskKey: 'EXIT_INTERVIEW',
    title: 'Exit Interview and Feedback',
    description: 'Conduct exit interview and capture employee feedback.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: false,
  },
  {
    stepNumber: 6,
    taskKey: 'MANAGER_FEEDBACK',
    title: 'Reporting Manager Feedback',
    description: "Capture reporting manager's feedback on performance and handover.",
    positionKey: 'REPORTING_MANAGER',
    assignedPosition: 'Reporting Manager',
    isRequired: false,
  },
  {
    stepNumber: 7,
    taskKey: 'HR_FEEDBACK',
    title: 'HR Feedback',
    description: "Record HR's final feedback and remarks.",
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: false,
  },
  {
    stepNumber: 8,
    taskKey: 'RELIEVING_LETTER',
    title: 'Relieving Letter Issue',
    description: 'Prepare and issue the relieving letter.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: true,
  },
  {
    stepNumber: 9,
    taskKey: 'LOCK_ACCESS_RELEASE_LICENSE',
    title: 'Lock Access and Release License',
    description: 'Deactivate user access and release assigned licenses.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: true,
  },
  {
    stepNumber: 10,
    taskKey: 'CLEAR_DUES',
    title: 'Clear Dues',
    description: 'Settle all pending dues and confirm clearance.',
    positionKey: 'FINANCE',
    assignedPosition: 'Finance',
    isRequired: true,
  },
  {
    stepNumber: 11,
    taskKey: 'RELEASE_FNF_EXPERIENCE',
    title: 'Release FNF and Experience Letter',
    description: 'Process final settlement and issue experience letter.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: true,
  },
  {
    stepNumber: 12,
    taskKey: 'CLOSE_EXIT',
    title: 'Close the Exit Process',
    description: 'Review all clearances and close the employee exit process.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: true,
  },
];

const lower = (v) => String(v || '').trim().toLowerCase();

function isItDeptName(name) {
  return /\bit\b|information\s*tech|tech\s*ops|infrastructure|helpdesk/i.test(String(name || ''));
}

function formatUserOption(u) {
  if (!u) return null;
  return {
    id: u.id,
    name: u.name || u.email,
    email: u.email,
    role: u.role,
    department: u.department || null,
    designation: u.designation || null,
    managerId: u.managerId || null,
  };
}

/**
 * Resolves all dynamic hierarchy positions, eligible owners, and default
 * 12-step assignments for a given exiting employee within their tenant.
 * Never silently assigns a random employee when a required head/manager is missing.
 */
export async function resolveHierarchyOptionsForExit(tenantId, employeeId) {
  const [employee, departments, activeUsers, settings] = await Promise.all([
    prisma.tenantUser.findFirst({
      where: { id: employeeId, tenantId, isDeleted: false },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true,
        designation: true,
        managerId: true,
        departmentId: true,
      },
    }),
    prisma.department.findMany({
      where: { tenantId, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, headId: true, alternateHeadId: true },
    }),
    prisma.tenantUser.findMany({
      where: {
        tenantId,
        isDeleted: false,
        status: { in: ['ACTIVE', 'INVITED'] },
        role: { notIn: ['PLATFORM_OWNER', 'PLATFORM_SALES'] },
      },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true,
        designation: true,
        managerId: true,
        departmentId: true,
      },
    }),
    prisma.$queryRaw`SELECT "offboardingConfig" AS "offboardingConfig" FROM tenant_settings WHERE "tenantId" = ${tenantId} LIMIT 1`
      .then((rows) => rows[0] || null)
      .catch(() => null),
  ]);

  if (!employee) {
    throw Object.assign(new Error('Employee not found in tenant'), { statusCode: 404 });
  }

  const userById = new Map(activeUsers.map((u) => [u.id, u]));
  const warnings = [];

  // 1. Reporting Manager (from TenantUser.managerId)
  const reportingManager =
    employee.managerId && employee.managerId !== employee.id ? userById.get(employee.managerId) || null : null;
  if (!reportingManager) {
    warnings.push({
      positionKey: 'REPORTING_MANAGER',
      message: 'Reporting manager is not configured for this employee. Assign one in Employee Records or select an owner explicitly.',
    });
  }

  // 2. Employee's own Department Head & Sub-Head (alternateHeadId)
  const config = settings?.offboardingConfig && typeof settings.offboardingConfig === 'object'
    ? settings.offboardingConfig
    : {};
  const configuredDepartmentIds = config.departmentIds && typeof config.departmentIds === 'object'
    ? config.departmentIds
    : {};
  const empDept = (employee.departmentId && departments.find((d) => d.id === employee.departmentId))
    || departments.find((d) => lower(d.name) === lower(employee.department))
    || null;
  const empDeptHead = empDept?.headId && empDept.headId !== employee.id ? userById.get(empDept.headId) || null : null;
  const empDeptSubHead =
    empDept?.alternateHeadId && empDept.alternateHeadId !== employee.id
      ? userById.get(empDept.alternateHeadId) || null
      : null;

  // 3. IT Department Head & Members
  const itDept = (configuredDepartmentIds.IT && departments.find((d) => d.id === configuredDepartmentIds.IT))
    || departments.find((d) => isItDeptName(d.name))
    || null;
  const itHead = itDept?.headId && itDept.headId !== employee.id ? userById.get(itDept.headId) || null : null;
  const itSubHead =
    itDept?.alternateHeadId && itDept.alternateHeadId !== employee.id
      ? userById.get(itDept.alternateHeadId) || null
      : null;
  const itMembers = activeUsers.filter(
    (u) => u.id !== employee.id && (itDept ? u.departmentId === itDept.id : isItDeptName(u.department))
  );
  const itDefaultOwner = itHead || itSubHead || itMembers[0] || null;
  if (!itDefaultOwner) {
    warnings.push({
      positionKey: 'IT_DEPT',
      message: 'IT Department head or IT member is not configured. Configure an IT department head in Master Data.',
    });
  }

  // 4. HR Users (role === HR first, then ADMIN/SUPER_ADMIN/CMD oversight excluding self)
  const configuredHrOwnerIds = Array.isArray(config.ownerIds?.HR) ? config.ownerIds.HR : [];
  const configuredFinanceOwnerIds = Array.isArray(config.ownerIds?.FINANCE) ? config.ownerIds.FINANCE : [];
  const hrPrimary = activeUsers.filter((u) => u.id !== employee.id && (configuredHrOwnerIds.includes(u.id) || u.role === 'HR'));
  const hrOversight = activeUsers.filter((u) => u.id !== employee.id && ['ADMIN', 'SUPER_ADMIN', 'CMD'].includes(u.role));
  const hrCandidates = hrPrimary.length > 0 ? hrPrimary : hrOversight;
  const hrDefault = hrCandidates[0] || null;

  // 5. Finance Users (role === FINANCE first, then SUPER_ADMIN/CMD/ADMIN oversight excluding self)
  const financePrimary = activeUsers.filter((u) => u.id !== employee.id && (configuredFinanceOwnerIds.includes(u.id) || u.role === 'FINANCE'));
  const financeCandidates = financePrimary.length > 0 ? financePrimary : hrOversight;
  const financeDefault = financePrimary[0] || null;
  if (!financeDefault) {
    warnings.push({
      positionKey: 'FINANCE',
      message: 'No Finance user is configured for this tenant. Assign a Finance owner before final clearance.',
    });
  }

  // Build position catalog for the UI "Assigned To" dropdown
  const positions = [
    {
      positionKey: 'REPORTING_MANAGER',
      label: 'Reporting Manager',
      departmentId: empDept?.id || null,
      departmentName: empDept?.name || employee.department || null,
      defaultOwner: formatUserOption(reportingManager),
      approvalAuthority: formatUserOption(empDeptHead || reportingManager),
      eligibleOwners: reportingManager
        ? [formatUserOption(reportingManager), ...activeUsers.filter((u) => u.id !== employee.id && u.id !== reportingManager.id && ['MANAGER', 'HR', 'ADMIN', 'SUPER_ADMIN', 'CMD'].includes(u.role)).map(formatUserOption)]
        : activeUsers.filter((u) => u.id !== employee.id && ['MANAGER', 'HR', 'ADMIN', 'SUPER_ADMIN', 'CMD'].includes(u.role)).map(formatUserOption),
    },
    {
      positionKey: 'IT_DEPT',
      label: 'IT Department',
      departmentId: itDept?.id || null,
      departmentName: itDept?.name || 'IT',
      defaultOwner: formatUserOption(itDefaultOwner),
      approvalAuthority: formatUserOption(itHead || itSubHead || itDefaultOwner),
      eligibleOwners: [
        ...(itHead ? [formatUserOption(itHead)] : []),
        ...(itSubHead && itSubHead.id !== itHead?.id ? [formatUserOption(itSubHead)] : []),
        ...itMembers.filter((u) => u.id !== itHead?.id && u.id !== itSubHead?.id).map(formatUserOption),
      ],
    },
    {
      positionKey: 'DEPARTMENT_HEAD',
      label: empDept ? `${empDept.name} Head` : 'Department / Project Head',
      departmentId: empDept?.id || null,
      departmentName: empDept?.name || employee.department || null,
      defaultOwner: formatUserOption(empDeptHead || empDeptSubHead || reportingManager),
      approvalAuthority: formatUserOption(empDeptHead || empDeptSubHead),
      eligibleOwners: [
        ...(empDeptHead ? [formatUserOption(empDeptHead)] : []),
        ...(empDeptSubHead && empDeptSubHead.id !== empDeptHead?.id ? [formatUserOption(empDeptSubHead)] : []),
        ...activeUsers
          .filter(
            (u) =>
              u.id !== employee.id &&
              u.id !== empDeptHead?.id &&
              u.id !== empDeptSubHead?.id &&
              (u.departmentId === empDept?.id || ['MANAGER', 'ADMIN', 'SUPER_ADMIN', 'CMD'].includes(u.role))
          )
          .map(formatUserOption),
      ],
    },
    {
      positionKey: 'HR',
      label: 'HR',
      departmentId: departments.find((d) => /\bhr\b|human\s*resource/i.test(d.name))?.id || null,
      departmentName: departments.find((d) => /\bhr\b|human\s*resource/i.test(d.name))?.name || 'HR',
      defaultOwner: formatUserOption(hrDefault),
      approvalAuthority: formatUserOption(hrDefault),
      eligibleOwners: hrCandidates.map(formatUserOption),
    },
    {
      positionKey: 'FINANCE',
      label: 'Finance',
      departmentId: departments.find((d) => /finance|accounts/i.test(d.name))?.id || null,
      departmentName: departments.find((d) => /finance|accounts/i.test(d.name))?.name || 'Finance',
      defaultOwner: formatUserOption(financeDefault || financeCandidates[0] || null),
      approvalAuthority: formatUserOption(financeDefault || financeCandidates[0] || null),
      eligibleOwners: financeCandidates.map(formatUserOption),
    },
  ];

  // Add each tenant department dynamically so HR can assign any department head/sub-head
  const departmentPositions = departments.map((dept) => {
    const head = dept.headId && dept.headId !== employee.id ? userById.get(dept.headId) || null : null;
    const subHead =
      dept.alternateHeadId && dept.alternateHeadId !== employee.id ? userById.get(dept.alternateHeadId) || null : null;
    const members = activeUsers.filter((u) => u.id !== employee.id && u.departmentId === dept.id);
    const uniqueEligible = [];
    const seen = new Set();
    for (const u of [head, subHead, ...members]) {
      if (u && !seen.has(u.id)) {
        seen.add(u.id);
        uniqueEligible.push(formatUserOption(u));
      }
    }
    return {
      positionKey: `DEPT:${dept.id}`,
      label: `${dept.name} Head`,
      departmentId: dept.id,
      departmentName: dept.name,
      defaultOwner: formatUserOption(head || subHead || members[0] || null),
      approvalAuthority: formatUserOption(head || subHead),
      eligibleOwners: uniqueEligible,
    };
  });

  const posMap = new Map(positions.map((p) => [p.positionKey, p]));

  const defaultTasks = DEFAULT_12_EXIT_STEPS.map((step) => {
    const pos = posMap.get(step.positionKey);
    return {
      ...step,
      assignedDepartmentId: pos?.departmentId || null,
      assignedDepartmentName: pos?.departmentName || null,
      assignedOwnerId: pos?.defaultOwner?.id || null,
      assignedOwnerName: pos?.defaultOwner?.name || null,
      approvalAuthorityId: pos?.approvalAuthority?.id || null,
      approvalAuthorityName: pos?.approvalAuthority?.name || null,
    };
  });

  return {
    employee: formatUserOption(employee),
    positions: [...positions, ...departmentPositions],
    allEligibleUsers: activeUsers.filter((u) => u.id !== employee.id).map(formatUserOption),
    defaultTasks,
    warnings,
  };
}

/**
 * Checks whether the acting user is authorized to act on a specific exit task
 * (either as the assigned owner, approval authority, Finance for dues, or leadership oversight).
 * Never allows an employee to approve their own clearances.
 */
export function canActorActOnExitTask(actor, exitDetails, task) {
  if (!actor || !exitDetails || !task) return { allowed: false, reason: 'Invalid actor or task context' };
  if (actor.tenantId !== exitDetails.tenantId) {
    return { allowed: false, reason: 'Cross-tenant access denied' };
  }
  const role = String(actor.role || '').toUpperCase();
  if (['PLATFORM_OWNER', 'PLATFORM_SALES'].includes(role)) {
    return { allowed: false, reason: 'Platform users cannot operate on tenant exits' };
  }

  const isSelf = actor.id === exitDetails.userId;
  if (isSelf) {
    // Employee can only view or confirm relieving date / handover acknowledgement, never approve/complete clearances
    return { allowed: false, reason: 'Employees cannot approve or complete their own offboarding clearance tasks' };
  }

  const isLeadership = ['SUPER_ADMIN', 'CMD', 'ADMIN', 'HR'].includes(role);
  const isOwner = task.assignedOwnerId && task.assignedOwnerId === actor.id;
  const isApprover = task.approvalAuthorityId && task.approvalAuthorityId === actor.id;
  const isFinance = role === 'FINANCE' && task.taskKey === 'CLEAR_DUES';

  if (isOwner || isApprover || isFinance || isLeadership) {
    return {
      allowed: true,
      actingAs: isOwner ? 'OWNER' : isApprover ? 'APPROVAL_AUTHORITY' : isFinance ? 'FINANCE' : 'OVERSIGHT',
    };
  }

  return {
    allowed: false,
    reason: `Only the assigned owner (${task.assignedOwnerName || task.assignedPosition}), approval authority, or authorized HR/Admin may act on this task`,
  };
}
