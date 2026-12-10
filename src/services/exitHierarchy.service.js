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
    isSystemStep: true,
    actionType: 'KT_PLAN',
    fallbackRole: 'HR',
    dependsOnTaskKeys: [],
  },
  {
    stepNumber: 2,
    taskKey: 'KT_HANDOVER_APPROVE',
    title: 'Approve the KT/Handover complete',
    description: 'Confirm completion of KT and handover.',
    positionKey: 'REPORTING_MANAGER',
    assignedPosition: 'Reporting Manager',
    isRequired: true,
    isSystemStep: true,
    actionType: 'INLINE',
    fallbackRole: 'HR',
    dependsOnTaskKeys: ['KT_HANDOVER_PLAN'],
  },
  {
    stepNumber: 3,
    taskKey: 'IT_CLEARANCE',
    title: 'IT Clearance',
    description: 'Revoke access, recover IT assets and confirm clearance.',
    positionKey: 'IT_DEPT',
    assignedPosition: 'IT Department',
    isRequired: true,
    isSystemStep: true,
    actionType: 'IT_CHECKLIST',
    fallbackRole: 'HR',
    dependsOnTaskKeys: [],
  },
  {
    stepNumber: 4,
    taskKey: 'PROJECT_HEAD_CLEARANCE',
    title: 'Project Head Clearance',
    description: 'Project-related clearance (if applicable).',
    positionKey: 'DEPARTMENT_HEAD',
    assignedPosition: 'Department / Project Head',
    isRequired: false,
    isSystemStep: true,
    actionType: 'INLINE',
    fallbackRole: 'HR',
    dependsOnTaskKeys: [],
  },
  {
    stepNumber: 5,
    taskKey: 'EXIT_INTERVIEW',
    title: 'Exit Interview and Feedback',
    description: 'Conduct exit interview and capture employee feedback.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: false,
    isSystemStep: true,
    actionType: 'EXIT_INTERVIEW',
    fallbackRole: 'HR',
    dependsOnTaskKeys: [],
  },
  {
    stepNumber: 6,
    taskKey: 'MANAGER_FEEDBACK',
    title: 'Reporting Manager Feedback',
    description: "Capture reporting manager's feedback on performance and handover.",
    positionKey: 'REPORTING_MANAGER',
    assignedPosition: 'Reporting Manager',
    isRequired: false,
    isSystemStep: true,
    actionType: 'MANAGER_FEEDBACK',
    fallbackRole: 'HR',
    dependsOnTaskKeys: [],
  },
  {
    stepNumber: 7,
    taskKey: 'HR_FEEDBACK',
    title: 'HR Feedback',
    description: "Record HR's final feedback and remarks.",
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: false,
    isSystemStep: true,
    actionType: 'HR_FEEDBACK',
    fallbackRole: 'HR',
    dependsOnTaskKeys: [],
  },
  {
    stepNumber: 8,
    taskKey: 'RELIEVING_LETTER',
    title: 'Relieving Letter Issue',
    description: 'Prepare and issue the relieving letter.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: true,
    isSystemStep: true,
    actionType: 'RELIEVING_LETTER',
    fallbackRole: 'HR',
    dependsOnTaskKeys: [],
  },
  {
    stepNumber: 9,
    taskKey: 'LOCK_ACCESS_RELEASE_LICENSE',
    title: 'Lock Access and Release License',
    description: 'Deactivate user access and release assigned licenses.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: true,
    isSystemStep: true,
    actionType: 'BLOCK_ACCESS',
    fallbackRole: 'HR',
    dependsOnTaskKeys: ['KT_HANDOVER_PLAN', 'KT_HANDOVER_APPROVE', 'IT_CLEARANCE'],
  },
  {
    stepNumber: 10,
    taskKey: 'CLEAR_DUES',
    title: 'Clear Dues',
    description: 'Settle all pending dues and confirm clearance.',
    positionKey: 'FINANCE',
    assignedPosition: 'Finance',
    isRequired: true,
    isSystemStep: true,
    actionType: 'SETTLEMENT',
    fallbackRole: 'ADMIN',
    dependsOnTaskKeys: [],
  },
  {
    stepNumber: 11,
    taskKey: 'RELEASE_FNF_EXPERIENCE',
    title: 'Release FNF and Experience Letter',
    description: 'Process final settlement and issue experience letter.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: true,
    isSystemStep: true,
    actionType: 'FINAL_DOCUMENTS',
    fallbackRole: 'HR',
    dependsOnTaskKeys: ['CLEAR_DUES'],
  },
  {
    stepNumber: 12,
    taskKey: 'CLOSE_EXIT',
    title: 'Close the Exit Process',
    description: 'Review all clearances and close the employee exit process.',
    positionKey: 'HR',
    assignedPosition: 'HR',
    isRequired: true,
    isSystemStep: true,
    actionType: 'CLOSE_EXIT',
    fallbackRole: 'HR',
    dependsOnTaskKeys: [],
  },
];

const lower = (v) => String(v || '').trim().toLowerCase();

function isItDeptName(name) {
  return /\bit\b|information\s*tech|tech\s*ops|infrastructure|helpdesk/i.test(String(name || ''));
}

function isAdminDeptName(name) {
  return /\badmin\b|administration|facilit|workplace|office\s*ops/i.test(String(name || ''));
}

function isFinanceDeptName(name) {
  return /finance|accounts|payroll/i.test(String(name || ''));
}

/**
 * Ensures the tenant has OffboardingTaskTemplate rows seeded in DB.
 * Idempotent and safe under concurrent calls.
 */
export async function ensureTenantOffboardingTemplates(tenantId, actor = null) {
  const existing = await prisma.offboardingTaskTemplate.findMany({
    where: { tenantId },
    orderBy: { stepNumber: 'asc' },
  });
  if (existing.length > 0) return existing;

  await prisma.offboardingTaskTemplate.createMany({
    data: DEFAULT_12_EXIT_STEPS.map((s) => ({
      tenantId,
      stepNumber: s.stepNumber,
      taskKey: s.taskKey,
      title: s.title,
      description: s.description,
      positionKey: s.positionKey,
      assignedDepartmentName: s.assignedPosition,
      fallbackRole: s.fallbackRole || 'HR',
      isRequired: s.isRequired,
      isActive: true,
      isSystemStep: true,
      actionType: s.actionType,
      dependsOnTaskKeys: s.dependsOnTaskKeys || [],
    })),
    skipDuplicates: true,
  });

  if (actor?.id) {
    await prisma.offboardingConfigAuditLog.create({
      data: {
        tenantId,
        action: 'SEEDED',
        actorId: actor.id,
        actorName: actor.name || actor.email || 'System',
        actorRole: String(actor.role || 'HR'),
        remarks: 'Initialized default 12-step offboarding workflow templates',
      },
    }).catch(() => null);
  }

  return prisma.offboardingTaskTemplate.findMany({
    where: { tenantId },
    orderBy: { stepNumber: 'asc' },
  });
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
  const [employee, departments, activeUsers, settings, taskTemplates] = await Promise.all([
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
    ensureTenantOffboardingTemplates(tenantId),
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

  // Dynamic IT fallback when IT department does not exist: HR -> ADMIN -> SUPER_ADMIN -> CMD
  const itResolvedOwner = itDefaultOwner || hrDefault || null;
  if (!itDefaultOwner && itResolvedOwner) {
    warnings[warnings.length - 1] = {
      positionKey: 'IT_DEPT',
      message: `IT Department not configured — IT tasks dynamically routed to ${itResolvedOwner.name} (${itResolvedOwner.role}) as fallback.`,
    };
  }

  // 3b. Admin / Facilities Department Head & Members (falls back dynamically to HR/Admin if absent)
  const adminDept = (configuredDepartmentIds.ADMIN && departments.find((d) => d.id === configuredDepartmentIds.ADMIN))
    || departments.find((d) => isAdminDeptName(d.name))
    || null;
  const adminHead = adminDept?.headId && adminDept.headId !== employee.id ? userById.get(adminDept.headId) || null : null;
  const adminSubHead = adminDept?.alternateHeadId && adminDept.alternateHeadId !== employee.id
    ? userById.get(adminDept.alternateHeadId) || null
    : null;
  const adminMembers = activeUsers.filter(
    (u) => u.id !== employee.id && (adminDept ? (u.departmentId === adminDept.id || lower(u.department) === lower(adminDept.name)) : isAdminDeptName(u.department))
  );
  const adminResolvedOwner = adminHead || adminSubHead || adminMembers[0] || hrDefault || null;

  // 5. Finance Users (role === FINANCE or Finance department first, then ADMIN/SUPER_ADMIN/CMD/HR fallback)
  const finDept = (configuredDepartmentIds.FINANCE && departments.find((d) => d.id === configuredDepartmentIds.FINANCE))
    || departments.find((d) => isFinanceDeptName(d.name))
    || null;
  const financePrimary = activeUsers.filter(
    (u) => u.id !== employee.id && (configuredFinanceOwnerIds.includes(u.id) || u.role === 'FINANCE' || (finDept && u.departmentId === finDept.id))
  );
  const financeCandidates = financePrimary.length > 0 ? financePrimary : [...hrOversight, ...hrPrimary];
  const financeDefault = financePrimary[0] || financeCandidates[0] || null;
  if (financePrimary.length === 0) {
    warnings.push({
      positionKey: 'FINANCE',
      message: financeDefault
        ? `Finance department/role not found — Clear Dues routed to ${financeDefault.name} (${financeDefault.role}) as authorized fallback.`
        : 'No Finance user is configured for this tenant. Assign a Finance owner before final clearance.',
    });
  }

  const resolveFallbackUser = (fallbackRole = 'HR', fallbackUserId = null) => {
    if (fallbackUserId && userById.has(fallbackUserId) && fallbackUserId !== employee.id) {
      return userById.get(fallbackUserId);
    }
    const desired = String(fallbackRole || 'HR').toUpperCase();
    const direct = activeUsers.find((u) => u.id !== employee.id && u.role === desired);
    return direct || hrDefault || hrOversight[0] || null;
  };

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
      label: itDept ? itDept.name : 'IT Department (HR Fallback)',
      departmentId: itDept?.id || null,
      departmentName: itDept?.name || (hrDefault ? 'HR (IT Fallback)' : 'IT'),
      defaultOwner: formatUserOption(itResolvedOwner),
      approvalAuthority: formatUserOption(itHead || itSubHead || itResolvedOwner),
      eligibleOwners: [
        ...(itHead ? [formatUserOption(itHead)] : []),
        ...(itSubHead && itSubHead.id !== itHead?.id ? [formatUserOption(itSubHead)] : []),
        ...itMembers.filter((u) => u.id !== itHead?.id && u.id !== itSubHead?.id).map(formatUserOption),
        ...(itMembers.length === 0 && !itHead ? hrCandidates.map(formatUserOption) : []),
      ],
    },
    {
      positionKey: 'ADMIN_DEPT',
      label: adminDept ? adminDept.name : 'Admin / Facilities (HR Fallback)',
      departmentId: adminDept?.id || null,
      departmentName: adminDept?.name || (hrDefault ? 'HR (Admin Fallback)' : 'Admin'),
      defaultOwner: formatUserOption(adminResolvedOwner),
      approvalAuthority: formatUserOption(adminHead || adminSubHead || adminResolvedOwner),
      eligibleOwners: [
        ...(adminHead ? [formatUserOption(adminHead)] : []),
        ...(adminSubHead && adminSubHead.id !== adminHead?.id ? [formatUserOption(adminSubHead)] : []),
        ...adminMembers.filter((u) => u.id !== adminHead?.id && u.id !== adminSubHead?.id).map(formatUserOption),
        ...(adminMembers.length === 0 && !adminHead ? hrCandidates.map(formatUserOption) : []),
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

  const allPositions = [...positions, ...departmentPositions];
  const posMap = new Map(allPositions.map((p) => [p.positionKey, p]));

  const activeTemplates = (taskTemplates || []).filter((t) => t.isActive !== false);
  const defaultTasks = activeTemplates.map((tpl) => {
    const pos =
      (tpl.assignedDepartmentId && posMap.get(`DEPT:${tpl.assignedDepartmentId}`)) ||
      posMap.get(tpl.positionKey);

    let owner = pos?.defaultOwner || null;
    // Apply optional role/designation filter if configured on template
    if (tpl.designationFilter || tpl.assignedRole) {
      const roleFilter = String(tpl.assignedRole || '').toUpperCase();
      const desigFilter = lower(tpl.designationFilter);
      const pool = pos?.eligibleOwners?.length > 0 ? pos.eligibleOwners : activeUsers.filter((u) => u.id !== employee.id);
      const matched = pool.find((u) => {
        if (roleFilter && String(u.role || '').toUpperCase() !== roleFilter) return false;
        if (desigFilter && !lower(u.designation).includes(desigFilter)) return false;
        return true;
      });
      if (matched) owner = formatUserOption(matched);
    }

    // Never leave a mandatory task unassigned if an authorized fallback exists
    if (!owner && tpl.isRequired) {
      owner = formatUserOption(resolveFallbackUser(tpl.fallbackRole, tpl.fallbackUserId));
    }

    return {
      stepNumber: tpl.stepNumber,
      taskKey: tpl.taskKey,
      title: tpl.title,
      description: tpl.description || '',
      positionKey: tpl.assignedDepartmentId ? `DEPT:${tpl.assignedDepartmentId}` : tpl.positionKey,
      assignedPosition: pos?.label || tpl.assignedDepartmentName || tpl.positionKey,
      assignedDepartmentId: tpl.assignedDepartmentId || pos?.departmentId || null,
      assignedDepartmentName: tpl.assignedDepartmentName || pos?.departmentName || null,
      assignedOwnerId: owner?.id || null,
      assignedOwnerName: owner?.name || null,
      approvalAuthorityId: pos?.approvalAuthority?.id || owner?.id || null,
      approvalAuthorityName: pos?.approvalAuthority?.name || owner?.name || null,
      isRequired: tpl.isRequired !== false,
      actionType: tpl.actionType || 'INLINE',
      allowedActionRoles: tpl.allowedActionRoles || null,
      dependsOnTaskKeys: Array.isArray(tpl.dependsOnTaskKeys) ? tpl.dependsOnTaskKeys : [],
    };
  });

  return {
    employee: formatUserOption(employee),
    positions: allPositions,
    allEligibleUsers: activeUsers.filter((u) => u.id !== employee.id).map(formatUserOption),
    defaultTasks,
    departmentsSummary: {
      hasItDept: Boolean(itDept),
      hasAdminDept: Boolean(adminDept),
      hasFinanceDept: Boolean(finDept || financePrimary.length > 0),
    },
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
  const allowedConfigured = Array.isArray(task.allowedActionRoles) && task.allowedActionRoles.length > 0
    ? task.allowedActionRoles.map((r) => String(r).toUpperCase()).includes(role)
    : false;

  if (isOwner || isApprover || isFinance || isLeadership || allowedConfigured) {
    return {
      allowed: true,
      actingAs: isOwner
        ? 'OWNER'
        : isApprover
          ? 'APPROVAL_AUTHORITY'
          : isFinance
            ? 'FINANCE'
            : allowedConfigured
              ? 'CONFIGURED_ROLE'
              : 'OVERSIGHT',
    };
  }

  return {
    allowed: false,
    reason: `Only the assigned owner (${task.assignedOwnerName || task.assignedPosition}), approval authority, or authorized HR/Admin may act on this task`,
  };
}
