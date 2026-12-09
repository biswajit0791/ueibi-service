import { prisma } from '../lib/prisma.js';
import { emitToTenant } from '../lib/socket.js';

export const ONBOARDING_TASKS_TEMPLATE = [
  {
    taskKey: 'COMPLETE_PROFILE',
    title: 'Complete Employee Profile',
    description: 'Add your personal, contact and other required details.',
    responsibleLabel: 'You',
    ownerDepartment: 'EMPLOYEE',
    sortOrder: 1,
    isMandatory: true,
    taskType: 'EMPLOYEE',
    active: true,
  },
  {
    taskKey: 'DOCS_POLICY_SIGNOFF',
    title: 'Onboarding Docs and Policy Sign-off',
    description: 'Review and acknowledge the joining documents and company policies.',
    responsibleLabel: 'You',
    ownerDepartment: 'EMPLOYEE',
    sortOrder: 2,
    isMandatory: true,
    taskType: 'EMPLOYEE',
    active: true,
  },
  {
    taskKey: 'HR_VERIFICATION',
    title: 'Employee Profile and Document Verification',
    description: 'Verify the employee profile details and submitted documents.',
    responsibleLabel: 'HR',
    ownerDepartment: 'HR',
    sortOrder: 3,
    isMandatory: true,
    taskType: 'DEPARTMENT',
    responsibleDepartment: 'HR',
    active: true,
  },
  {
    taskKey: 'SYSTEM_ACCESS',
    title: 'Required System Access',
    description: 'Access to company applications (e.g., Email, HRMS, Finance, etc.).',
    responsibleLabel: 'HR / IT',
    ownerDepartment: 'HR_IT',
    sortOrder: 4,
    isMandatory: true,
    taskType: 'DEPARTMENT',
    responsibleDepartment: 'HR_IT',
    active: true,
  },
  {
    taskKey: 'IT_SETUP',
    title: 'IT Setup & Equipment',
    description: 'Laptop, accessories and IT setup for your work.',
    responsibleLabel: 'IT',
    ownerDepartment: 'IT',
    sortOrder: 5,
    isMandatory: true,
    taskType: 'DEPARTMENT',
    responsibleDepartment: 'IT',
    active: true,
  },
  {
    taskKey: 'ADMIN_FACILITIES',
    title: 'Admin Resources & Facilities',
    description: 'Workspace, ID card, office access and other facilities.',
    responsibleLabel: 'Admin',
    ownerDepartment: 'ADMIN',
    sortOrder: 6,
    isMandatory: true,
    taskType: 'DEPARTMENT',
    responsibleDepartment: 'ADMIN',
    active: true,
  },
];

export const VALID_TASK_STATUSES = ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED'];

function normalizeDepartmentName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function departmentTaskKey(name) {
  const normalized = normalizeDepartmentName(name);
  if (!normalized) return null;
  if (/\b(hr|human resource|human resources|people ops|people operations)\b/.test(normalized)) return 'HR';
  if (/\b(it|information technology|technology|tech ops|infrastructure|helpdesk)\b/.test(normalized)) return 'IT';
  if (/\b(admin|administration|facilit(y|ies)|workplace|office ops)\b/.test(normalized)) return 'ADMIN';
  return null;
}

/**
 * Normalises a tenant onboarding task template. The JSON configuration was
 * introduced after the original six-task workflow, so this accepts both the
 * old field names (sortOrder/isMandatory/ownerDepartment) and the new
 * management fields (displayOrder/mandatory/taskType/responsibleDepartment).
 */
export function normalizeOnboardingTaskTemplate(raw, index = 0) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const fallbackKey = `CUSTOM_${String(source.title || source.name || `TASK_${index + 1}`)
    .trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '') || index + 1}`;
  const taskKey = String(source.taskKey || source.id || fallbackKey).trim().toUpperCase();
  const title = String(source.title || source.name || '').trim();
  const taskType = String(source.taskType || (source.ownerDepartment === 'EMPLOYEE' ? 'EMPLOYEE' : 'DEPARTMENT')).toUpperCase() === 'EMPLOYEE'
    ? 'EMPLOYEE'
    : 'DEPARTMENT';
  const responsibleDepartmentId = source.responsibleDepartmentId || source.departmentId || null;
  const responsibleDepartment = String(
    source.responsibleDepartment || source.department || (taskType === 'DEPARTMENT' ? source.ownerDepartment || '' : ''),
  ).trim();
  const ownerDepartment = taskType === 'EMPLOYEE'
    ? 'EMPLOYEE'
    : String(source.ownerDepartment || responsibleDepartment || 'DEPARTMENT').trim();
  const displayOrder = Number.isFinite(Number(source.displayOrder ?? source.sortOrder))
    ? Number(source.displayOrder ?? source.sortOrder)
    : index + 1;
  return {
    taskKey,
    title,
    description: String(source.description || '').trim(),
    taskType,
    responsibleDepartmentId,
    responsibleDepartment,
    responsibleUserId: source.responsibleUserId || source.assignedToId || null,
    responsibleLabel: String(source.responsibleLabel || (taskType === 'EMPLOYEE' ? 'You' : responsibleDepartment || 'Department')).trim(),
    ownerDepartment,
    displayOrder,
    sortOrder: displayOrder,
    mandatory: source.mandatory ?? source.isMandatory !== false,
    isMandatory: source.mandatory ?? source.isMandatory !== false,
    active: source.active !== false,
    metadata: source.metadata && typeof source.metadata === 'object' ? source.metadata : {},
  };
}

export function getOnboardingTaskTemplatesFromConfig(dashboardConfig) {
  const configured = dashboardConfig && Object.prototype.hasOwnProperty.call(dashboardConfig, 'onboardingTasks')
    && Array.isArray(dashboardConfig.onboardingTasks);
  const values = configured ? dashboardConfig.onboardingTasks : ONBOARDING_TASKS_TEMPLATE;
  return {
    configured,
    templates: values.map((value, index) => normalizeOnboardingTaskTemplate(value, index)),
  };
}

function resolveTemplateDepartment(template, departments = []) {
  if (template.responsibleDepartmentId) {
    return departments.find((department) => department.id === template.responsibleDepartmentId) || null;
  }
  const requested = normalizeDepartmentName(template.responsibleDepartment || template.ownerDepartment);
  if (!requested) return null;
  return departments.find((department) => (
    normalizeDepartmentName(department.name) === requested
      || departmentTaskKey(department.name) === template.responsibleDepartment
      || departmentTaskKey(department.name) === template.ownerDepartment
  )) || null;
}

/** A task is generated only when its configured responsibility is applicable. */
export function isOnboardingTemplateApplicable(template, departments = []) {
  if (!template.active) return false;
  if (template.taskType === 'EMPLOYEE') return true;
  if (template.responsibleUserId) return true;
  if (template.responsibleDepartmentId) return Boolean(resolveTemplateDepartment(template, departments));
  if (template.responsibleDepartment === 'HR_IT' || template.ownerDepartment === 'HR_IT') {
    return departments.some((department) => ['HR', 'IT'].includes(departmentTaskKey(department.name)));
  }
  return Boolean(resolveTemplateDepartment(template, departments));
}

export function taskTemplateDepartment(template, departments = []) {
  if (template.taskType === 'EMPLOYEE') return null;
  return resolveTemplateDepartment(template, departments);
}

/**
 * Resolves department heads from Department Master Data. This is deliberately
 * tenant-scoped and uses stable department IDs/head IDs; names are only a
 * compatibility fallback for legacy onboarding tasks that pre-date metadata.
 */
export async function resolveOnboardingDepartmentAssignments(tenantId) {
  if (!tenantId) return [];
  const departments = await prisma.department.findMany({
    where: { tenantId, isActive: true },
    select: { id: true, name: true, headId: true, alternateHeadId: true },
  });
  const headIds = Array.from(new Set(departments.flatMap((d) => [d.headId, d.alternateHeadId]).filter(Boolean)));
  const heads = headIds.length
    ? await prisma.tenantUser.findMany({
        where: { tenantId, id: { in: headIds }, isDeleted: false, status: { not: 'EXITED' } },
        select: { id: true, name: true, role: true, departmentId: true, department: true },
      })
    : [];
  const headById = new Map(heads.map((head) => [head.id, head]));
  return departments.map((department) => ({
    departmentId: department.id,
    departmentName: department.name,
    taskKey: departmentTaskKey(department.name) || department.name,
    headId: headById.has(department.headId) ? department.headId : null,
    headName: headById.get(department.headId)?.name || null,
    alternateHeadId: headById.has(department.alternateHeadId) ? department.alternateHeadId : null,
    alternateHeadName: headById.get(department.alternateHeadId)?.name || null,
  }));
}

function taskDepartmentAssignment(task, assignments = []) {
  const metadataDepartmentId = task?.metadata && typeof task.metadata === 'object' ? task.metadata.departmentId : null;
  if (metadataDepartmentId) {
    const byId = assignments.find((assignment) => assignment.departmentId === metadataDepartmentId);
    if (byId) return byId;
  }
  const owner = normalizeDepartmentName(task?.ownerDepartment);
  return assignments.find((assignment) => {
    const name = normalizeDepartmentName(assignment.departmentName);
    return (assignment.taskKey && assignment.taskKey === task?.ownerDepartment)
      || name === owner
      || (task?.ownerDepartment === 'HR_IT' && ['HR', 'IT'].includes(assignment.taskKey));
  }) || null;
}

export function resolveOnboardingTaskDepartments(task, assignments = []) {
  if (!task || task.ownerDepartment === 'EMPLOYEE') return [];
  if (task.metadata && typeof task.metadata === 'object' && task.metadata.departmentId) {
    return assignments.filter((assignment) => assignment.departmentId === task.metadata.departmentId);
  }
  if (task.ownerDepartment === 'HR_IT') {
    return assignments.filter((assignment) => ['HR', 'IT'].includes(assignment.taskKey));
  }
  return assignments.filter((assignment) => (
    assignment.taskKey === task.ownerDepartment
      || normalizeDepartmentName(assignment.departmentName) === normalizeDepartmentName(task.ownerDepartment)
  ));
}

function isDepartmentHeadForTask(user, task, assignments = []) {
  const matching = assignments.filter((assignment) => {
    const resolved = taskDepartmentAssignment(task, [assignment]);
    return resolved?.departmentId === assignment.departmentId;
  });
  return matching.some((assignment) => [assignment.headId, assignment.alternateHeadId].includes(user?.id));
}

/**
 * Computes which onboarding departments and tracker scopes the actor owns.
 */
export function resolveOnboardingActorScopes(user) {
  const role = String(user?.role || '').toUpperCase();
  const dept = String(user?.department || '').trim().toLowerCase();
  const isTenantMember = !['PLATFORM_OWNER', 'PLATFORM_SALES'].includes(role);
  const isPrivilegedRole = ['SUPER_ADMIN', 'CMD', 'ADMIN', 'HR', 'MANAGER'].includes(role);

  const isSuperAdmin = role === 'SUPER_ADMIN' || role === 'CMD';
  const isHr = role === 'HR' || (isPrivilegedRole && /\bhr\b|human\s*resource|people\s*ops/.test(dept));
  const isItDept = isTenantMember && /\bit\b|information\s*tech|tech\s*ops|infrastructure|helpdesk/.test(dept);
  const isAdminDept = role === 'ADMIN' || (isTenantMember && /\badmin\b|facilit|workplace|office\s*ops/.test(dept));

  const allowedTaskDepartments = new Set();
  if (isSuperAdmin) {
    allowedTaskDepartments.add('HR');
    allowedTaskDepartments.add('HR_IT');
    allowedTaskDepartments.add('IT');
    allowedTaskDepartments.add('ADMIN');
    allowedTaskDepartments.add('EMPLOYEE');
  } else {
    if (isHr) {
      allowedTaskDepartments.add('HR');
      allowedTaskDepartments.add('HR_IT');
    }
    if (isItDept) {
      allowedTaskDepartments.add('IT');
      allowedTaskDepartments.add('HR_IT');
    }
    if (isAdminDept) {
      allowedTaskDepartments.add('ADMIN');
    }
  }

  const canManageTracker = isSuperAdmin || isHr || isItDept || isAdminDept;

  return {
    role,
    isSuperAdmin,
    isHr,
    isItDept,
    isAdminDept,
    canManageTracker,
    allowedTaskDepartments: Array.from(allowedTaskDepartments),
  };
}

/**
 * Checks whether an authenticated user belongs to an onboarding department scope or is the employee themselves.
 */
export function canUserUpdateTask(user, onboarding, task, departmentAssignments = []) {
  if (!user || !onboarding || !task) return { canUpdateStatus: false, canUpdateSelfRemarks: false, canUpdateTeamRemarks: false };
  const isSelf = user.id === onboarding.employeeId;
  const scopes = resolveOnboardingActorScopes(user);

  const ownsDepartment = scopes.allowedTaskDepartments.includes(task.ownerDepartment)
    || isDepartmentHeadForTask(user, task, departmentAssignments);
  const isExplicitOwner = Boolean(task.assignedToId && task.assignedToId === user.id);
  const canUpdateStatus =
    (isSelf && task.ownerDepartment === 'EMPLOYEE') ||
    (!isSelf && (scopes.isSuperAdmin || isExplicitOwner || (ownsDepartment && task.ownerDepartment !== 'EMPLOYEE')));

  const canUpdateSelfRemarks = isSelf;
  const canUpdateTeamRemarks = !isSelf && (scopes.isSuperAdmin || isExplicitOwner || (ownsDepartment && task.ownerDepartment !== 'EMPLOYEE'));

  return { canUpdateStatus, canUpdateSelfRemarks, canUpdateTeamRemarks };
}

export function enrichOnboardingActorScopes(scopes, user, departmentAssignments = []) {
  const allowed = new Set(scopes?.allowedTaskDepartments || []);
  const managedDepartmentIds = [];
  const managedDepartments = [];
  for (const assignment of departmentAssignments) {
    if (![assignment.headId, assignment.alternateHeadId].includes(user?.id)) continue;
    managedDepartmentIds.push(assignment.departmentId);
    managedDepartments.push({
      id: assignment.departmentId,
      name: assignment.departmentName,
      headId: assignment.headId,
      headName: assignment.headName,
      alternateHeadId: assignment.alternateHeadId,
      alternateHeadName: assignment.alternateHeadName,
    });
    allowed.add(assignment.taskKey);
  }
  return {
    ...scopes,
    allowedTaskDepartments: Array.from(allowed),
    managedDepartmentIds,
    managedDepartments,
    canManageTracker: Boolean(scopes?.canManageTracker || managedDepartments.length > 0),
  };
}

/**
 * Summarizes live employee profile completeness to help guide the "Complete Employee Profile" task.
 */
export function computeOnboardingProfileChecklist(emp, sectionStates = [], pendingRequests = []) {
  if (!emp) return { percent: 0, completedCount: 0, totalCount: 0, items: [] };
  const merged = { ...emp };
  const bankMerged = { ...(emp.bankDetails || {}) };
  for (const r of pendingRequests || []) {
    if (r.status !== 'PENDING' || !r.newValues || typeof r.newValues !== 'object') continue;
    if (r.section === 'bank_details') {
      Object.assign(bankMerged, r.newValues);
    } else {
      Object.assign(merged, r.newValues);
    }
  }
  const secMap = new Map((sectionStates || []).map((s) => [s.sectionKey, s.status]));
  const items = [
    { key: 'phone', label: 'Mobile Number', done: Boolean(merged.phone || secMap.get('contact_details') === 'PENDING_APPROVAL') },
    { key: 'personalEmail', label: 'Personal Email', done: Boolean(merged.personalEmail || secMap.get('contact_details') === 'PENDING_APPROVAL') },
    { key: 'dob', label: 'Date of Birth', done: Boolean(merged.dob || secMap.get('basic_info') === 'PENDING_APPROVAL') },
    { key: 'address', label: 'Present Address', done: Boolean((merged.presentAddressLine1 && merged.presentCity) || secMap.get('addresses') === 'PENDING_APPROVAL') },
    { key: 'emergency', label: 'Emergency Contact', done: Boolean((merged.emergencyContactName && merged.emergencyContactPhone) || secMap.get('emergency_contact') === 'PENDING_APPROVAL') },
    { key: 'ids', label: 'PAN / Aadhaar', done: Boolean(merged.pan || merged.aadhaar || secMap.get('identification_ids') === 'PENDING_APPROVAL') },
    { key: 'bank', label: 'Bank Details', done: Boolean((bankMerged.bankName && bankMerged.accountNumber) || secMap.get('bank_details') === 'PENDING_APPROVAL') },
  ];
  const completedCount = items.filter((i) => i.done).length;
  const totalCount = items.length;
  return {
    percent: Math.round((completedCount / totalCount) * 100),
    completedCount,
    totalCount,
    items,
  };
}

/**
 * Idempotently creates EmployeeOnboarding and its 6 default tasks inside a Prisma transaction.
 */
export async function ensureEmployeeOnboardingTx(tx, { tenantId, employeeId, joiningDate = null, actor = null }) {
  const existing = await tx.employeeOnboarding.findUnique({
    where: { employeeId },
    include: { tasks: { orderBy: { sortOrder: 'asc' } } },
  });
  if (existing) return existing;

  const settings = await tx.tenantSettings.findUnique({
    where: { tenantId },
    select: { dashboardConfig: true },
  });
  const { templates } = getOnboardingTaskTemplatesFromConfig(settings?.dashboardConfig);
  const departmentRows = await tx.department.findMany({
    where: { tenantId, isActive: true },
    select: { id: true, name: true, headId: true, alternateHeadId: true },
  });
  const template = templates
    .filter((task) => isOnboardingTemplateApplicable(task, departmentRows))
    .sort((a, b) => (a.displayOrder - b.displayOrder) || a.title.localeCompare(b.title));
  const responsibleUserIds = Array.from(new Set(template.map((task) => task.responsibleUserId).filter(Boolean)));
  const responsibleUsers = responsibleUserIds.length
    ? await tx.tenantUser.findMany({ where: { tenantId, id: { in: responsibleUserIds }, isDeleted: false }, select: { id: true, name: true } })
    : [];
  const responsibleUserNames = new Map(responsibleUsers.map((person) => [person.id, person.name]));

  const created = await tx.employeeOnboarding.create({
    data: {
      tenantId,
      employeeId,
      joiningDate: joiningDate ? new Date(joiningDate) : new Date(),
      overallStatus: 'PENDING',
      progressPercent: 0,
      completedTasksCount: 0,
      totalTasksCount: template.length,
      tasks: {
        create: template.map((t, idx) => ({
          tenantId,
          taskKey: t.taskKey,
          title: t.title,
          description: t.description || '',
          responsibleLabel: t.responsibleLabel,
          ownerDepartment: t.ownerDepartment,
          assignedToId: t.responsibleUserId || null,
          metadata: {
            ...(t.metadata && typeof t.metadata === 'object' ? t.metadata : {}),
            templateId: t.taskKey,
            taskType: t.taskType,
            responsibleDepartmentId: t.responsibleDepartmentId || null,
            responsibleUserId: t.responsibleUserId || null,
            responsibleUserName: t.responsibleUserId ? (responsibleUserNames.get(t.responsibleUserId) || null) : null,
            departmentId: taskTemplateDepartment(t, departmentRows)?.id || null,
          },
          sortOrder: t.displayOrder ?? idx + 1,
          isMandatory: t.isMandatory !== false,
          status: 'PENDING',
        })),
      },
      ...(actor
        ? {
            auditLogs: {
              create: {
                tenantId,
                actorId: actor.id,
                actorName: actor.name || 'HR',
                actorRole: actor.role || 'HR',
                action: 'CREATED',
                details: 'Employee onboarding checklist initialized with default department tasks.',
              },
            },
          }
        : {}),
    },
    include: { tasks: { orderBy: { sortOrder: 'asc' } } },
  });

  return created;
}

/**
 * Dynamically recomputes onboarding task completion counters, progress %, and lifecycle status.
 * Automatically transitions TenantUser.onboardingStatus to COMPLETED once all mandatory tasks are done.
 */
export async function recomputeOnboardingMetricsTx(tx, onboardingId, actor = null) {
  const onboarding = await tx.employeeOnboarding.findUnique({
    where: { id: onboardingId },
    include: { tasks: { orderBy: { sortOrder: 'asc' } } },
  });
  if (!onboarding) return null;

  const tasks = onboarding.tasks || [];
  const totalTasksCount = tasks.length;
  const completedTasksCount = tasks.filter((t) => t.status === 'COMPLETED').length;
  const progressPercent = totalTasksCount > 0 ? Math.round((completedTasksCount / totalTasksCount) * 100) : 0;

  const mandatoryIncomplete = tasks.filter((t) => t.isMandatory && t.status !== 'COMPLETED').length;
  const anyStarted = tasks.some((t) => t.status === 'IN_PROGRESS' || t.status === 'COMPLETED' || t.status === 'REJECTED');

  let overallStatus = 'PENDING';
  if (totalTasksCount > 0 && mandatoryIncomplete === 0) {
    overallStatus = 'COMPLETED';
  } else if (anyStarted) {
    overallStatus = 'IN_PROGRESS';
  }

  const now = new Date();
  const becameCompleted = onboarding.overallStatus !== 'COMPLETED' && overallStatus === 'COMPLETED';
  const reopenedFromCompleted = onboarding.overallStatus === 'COMPLETED' && overallStatus !== 'COMPLETED';

  const updated = await tx.employeeOnboarding.update({
    where: { id: onboardingId },
    data: {
      overallStatus,
      progressPercent,
      completedTasksCount,
      totalTasksCount,
      completedAt: overallStatus === 'COMPLETED' ? (onboarding.completedAt || now) : null,
      completedById: overallStatus === 'COMPLETED' ? (onboarding.completedById || actor?.id || null) : null,
      completedByName: overallStatus === 'COMPLETED' ? (onboarding.completedByName || actor?.name || 'System') : null,
    },
    include: {
      tasks: { orderBy: { sortOrder: 'asc' } },
      documents: { orderBy: { createdAt: 'desc' } },
    },
  });

  const userUpdateData = {
    onboardingStatus: overallStatus,
    onboardingCompletedAt: overallStatus === 'COMPLETED' ? (onboarding.completedAt || now) : null,
  };
  if (overallStatus === 'COMPLETED') {
    const empRow = await tx.tenantUser.findUnique({
      where: { id: onboarding.employeeId },
      select: { status: true },
    });
    if (empRow && empRow.status !== 'EXITED') {
      userUpdateData.status = 'ACTIVE';
      userUpdateData.isVerified = true;
      userUpdateData.verificationStatus = 'VERIFIED';
    }
  }

  await tx.tenantUser.update({
    where: { id: onboarding.employeeId },
    data: userUpdateData,
  });

  if (becameCompleted && actor) {
    await tx.onboardingAuditLog.create({
      data: {
        tenantId: onboarding.tenantId,
        onboardingId,
        actorId: actor.id,
        actorName: actor.name || 'System',
        actorRole: actor.role || 'SYSTEM',
        action: 'COMPLETED',
        details: 'All mandatory onboarding tasks completed. Employee transitioned to active Employee Records.',
      },
    });
  } else if (reopenedFromCompleted && actor) {
    await tx.onboardingAuditLog.create({
      data: {
        tenantId: onboarding.tenantId,
        onboardingId,
        actorId: actor.id,
        actorName: actor.name || 'System',
        actorRole: actor.role || 'SYSTEM',
        action: 'REOPENED',
        details: 'Onboarding reopened after task status change.',
      },
    });
  }

  return { updated, becameCompleted, reopenedFromCompleted };
}

/**
 * Creates persistent DB notifications and pushes real-time Socket.IO events for onboarding transitions.
 */
export async function notifyOnboardingParticipants({
  tenantId,
  senderId = null,
  recipientIds = [],
  type = 'ONBOARDING_UPDATE',
  title,
  body,
  entityId,
  metadata = null,
}) {
  try {
    const uniqueRecipients = Array.from(new Set(recipientIds.filter((id) => id && id !== senderId)));
    if (uniqueRecipients.length > 0) {
      await prisma.notification.createMany({
        data: uniqueRecipients.map((recipientId) => ({
          tenantId,
          recipientId,
          senderId,
          type,
          title,
          body,
          entityType: 'ONBOARDING',
          entityId,
          metadata,
        })),
      });
    }
    emitToTenant(tenantId, 'onboarding_updated', {
      onboardingId: entityId,
      type,
      title,
      body,
      recipientIds: uniqueRecipients,
    });
  } catch (err) {
    console.warn('[ONBOARDING] Non-fatal notification dispatch error:', err.message);
  }
}

/**
 * Resolves recipient user IDs inside a tenant matching target onboarding departments (HR, IT, ADMIN).
 */
export async function findDepartmentRecipients(tenantId, departments = []) {
  const assignments = await resolveOnboardingDepartmentAssignments(tenantId);
  const targetSet = new Set(departments);
  const configuredHeads = assignments
    .filter((assignment) => targetSet.has(assignment.taskKey))
    .flatMap((assignment) => [assignment.headId, assignment.alternateHeadId])
    .filter(Boolean);

  const users = await prisma.tenantUser.findMany({
    where: { tenantId, isDeleted: false, status: { not: 'EXITED' } },
    select: { id: true, role: true, department: true },
  });

  const scopeRecipients = users
    .filter((u) => {
      const scopes = resolveOnboardingActorScopes(u);
      return scopes.allowedTaskDepartments.some((d) => targetSet.has(d));
    })
    .map((u) => u.id);
  return Array.from(new Set([...configuredHeads, ...scopeRecipients]));
}
