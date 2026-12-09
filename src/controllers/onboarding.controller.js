import { prisma } from '../lib/prisma.js';
import { canActorReviewTargetUser } from '../services/profileApproval.service.js';
import { emitToTenant } from '../lib/socket.js';
import {
  VALID_TASK_STATUSES,
  normalizeOnboardingTaskTemplate,
  getOnboardingTaskTemplatesFromConfig,
  resolveOnboardingActorScopes,
  enrichOnboardingActorScopes,
  canUserUpdateTask,
  computeOnboardingProfileChecklist,
  ensureEmployeeOnboardingTx,
  recomputeOnboardingMetricsTx,
  notifyOnboardingParticipants,
  findDepartmentRecipients,
  resolveOnboardingDepartmentAssignments,
  resolveOnboardingTaskDepartments,
} from '../services/onboarding.service.js';

function templateKeyFromTitle(title, existing = []) {
  const base = String(title || 'TASK').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'TASK';
  let key = `CUSTOM_${base}`;
  let n = 2;
  const keys = new Set(existing.map((item) => item.taskKey));
  while (keys.has(key)) key = `CUSTOM_${base}_${n++}`;
  return key;
}

function validateTemplateInput(body, existing = [], currentKey = null) {
  const title = String(body?.title ?? body?.name ?? '').trim();
  if (!title) return { error: 'Task title is required.' };
  if (title.length > 160) return { error: 'Task title must be 160 characters or fewer.' };
  const taskType = String(body?.taskType || 'DEPARTMENT').toUpperCase();
  if (!['EMPLOYEE', 'DEPARTMENT'].includes(taskType)) return { error: 'taskType must be EMPLOYEE or DEPARTMENT.' };
  const taskKey = String(body?.taskKey || currentKey || templateKeyFromTitle(title, existing)).trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_:-]{1,79}$/.test(taskKey)) return { error: 'Task key contains invalid characters.' };
  if (existing.some((item) => item.taskKey === taskKey && item.taskKey !== currentKey)) return { error: 'A task with this key already exists.' };
  const displayOrder = Number(body?.displayOrder ?? body?.sortOrder ?? 0);
  if (!Number.isInteger(displayOrder) || displayOrder < 0 || displayOrder > 10000) return { error: 'displayOrder must be a whole number from 0 to 10000.' };
  return { title, taskType, taskKey, displayOrder };
}

async function validateTemplateOwnership(tenantId, template, { requireStableDepartmentId = false } = {}) {
  if (template.responsibleDepartmentId) {
    const department = await prisma.department.findFirst({
      where: { id: template.responsibleDepartmentId, tenantId, isActive: true },
      select: { id: true, name: true },
    });
    if (!department) return { error: 'Responsible department is not active in this company.' };
    template.responsibleDepartment = department.name;
  }
  if (template.responsibleUserId) {
    const user = await prisma.tenantUser.findFirst({
      where: { id: template.responsibleUserId, tenantId, isDeleted: false, status: { not: 'EXITED' } },
      select: { id: true, name: true },
    });
    if (!user) return { error: 'Responsible user is not an active employee of this company.' };
    template.responsibleUserName = user.name;
  }
  if (template.taskType === 'DEPARTMENT' && requireStableDepartmentId && !template.responsibleDepartmentId && !template.responsibleUserId) {
    const requested = String(template.responsibleDepartment || '').trim();
    const departments = await prisma.department.findMany({ where: { tenantId, isActive: true }, select: { id: true, name: true } });
    const canonical = requested.toUpperCase() === 'HR_IT'
      ? departments.find((department) => ['HR', 'IT'].includes(String(department.name || '').trim().toUpperCase()))
      : departments.find((department) => String(department.name || '').trim().toLowerCase() === requested.toLowerCase());
    if (!canonical) return { error: 'Select an active responsible department by ID.' };
    template.responsibleDepartmentId = canonical.id;
    template.responsibleDepartment = canonical.name;
  }
  if (template.taskType === 'DEPARTMENT' && !template.responsibleDepartmentId && !template.responsibleUserId && !template.responsibleDepartment) {
    return { error: 'Select a responsible department or responsible user.' };
  }
  if (template.taskType === 'EMPLOYEE') {
    template.responsibleDepartmentId = null;
    template.responsibleDepartment = '';
    template.responsibleUserId = null;
    template.responsibleLabel = 'You';
    template.ownerDepartment = 'EMPLOYEE';
  }
  return { template };
}

async function loadOnboardingTemplateConfig(tenantId) {
  const settings = await prisma.tenantSettings.findUnique({ where: { tenantId }, select: { dashboardConfig: true } });
  return getOnboardingTaskTemplatesFromConfig(settings?.dashboardConfig);
}

async function saveOnboardingTemplates(tenantId, templates, actor = null, action = 'DASHBOARD_CONFIG_UPDATE') {
  const settings = await prisma.tenantSettings.findUnique({ where: { tenantId }, select: { dashboardConfig: true } });
  const dashboardConfig = settings?.dashboardConfig && typeof settings.dashboardConfig === 'object'
    ? settings.dashboardConfig
    : {};
  const normalized = templates.map((template, index) => {
    const item = normalizeOnboardingTaskTemplate(template, index);
    return {
      taskKey: item.taskKey,
      title: item.title,
      description: item.description,
      taskType: item.taskType,
      responsibleDepartmentId: item.responsibleDepartmentId,
      responsibleDepartment: item.responsibleDepartment,
      responsibleUserId: item.responsibleUserId,
      responsibleLabel: item.responsibleLabel,
      ownerDepartment: item.ownerDepartment,
      displayOrder: item.displayOrder,
      sortOrder: item.displayOrder,
      mandatory: item.mandatory,
      isMandatory: item.mandatory,
      active: item.active,
      metadata: item.metadata || {},
    };
  });
  await prisma.tenantSettings.upsert({
    where: { tenantId },
    create: { tenantId, dashboardConfig: { ...dashboardConfig, onboardingTasks: normalized } },
    update: { dashboardConfig: { ...dashboardConfig, onboardingTasks: normalized } },
  });
  if (actor?.id) {
    await prisma.permissionAuditLog.create({
      data: {
        tenantId,
        actorId: actor.id,
        actorRole: actor.role || 'HR',
        action,
        details: 'Onboarding task template configuration changed. Existing onboarding records were preserved.',
        changes: { onboardingTasks: normalized.map((item) => ({ taskKey: item.taskKey, active: item.active, displayOrder: item.displayOrder, mandatory: item.mandatory })) },
      },
    });
  }
  return normalized;
}

function serializeTemplateList(templates, departments = [], users = []) {
  const deptMap = new Map(departments.map((d) => [d.id, d]));
  const userMap = new Map(users.map((u) => [u.id, u]));
  return templates.map((template, index) => {
    const normalized = normalizeOnboardingTaskTemplate(template, index);
    const department = normalized.responsibleDepartmentId ? deptMap.get(normalized.responsibleDepartmentId) : null;
    const user = normalized.responsibleUserId ? userMap.get(normalized.responsibleUserId) : null;
    return {
      ...normalized,
      id: normalized.taskKey,
      departmentName: department?.name || normalized.responsibleDepartment || null,
      responsibleUserName: user?.name || null,
    };
  });
}

const SAFE_EMPLOYEE_SELECT = {
  id: true,
  employeeId: true,
  name: true,
  email: true,
  phone: true,
  personalEmail: true,
  department: true,
  designation: true,
  empType: true,
  joinDate: true,
  status: true,
  onboardingStatus: true,
  profilePhoto: true,
  dob: true,
  presentAddressLine1: true,
  presentCity: true,
  emergencyContactName: true,
  emergencyContactPhone: true,
  pan: true,
  aadhaar: true,
  bankDetails: {
    select: {
      bankName: true,
      accountNumber: true,
    },
  },
};

function serializeOnboardingRecord(record, actorUser, departmentAssignments = []) {
  if (!record) return null;
  const emp = record.employee || null;
  const profileChecklist = computeOnboardingProfileChecklist(emp);

  // Strip sensitive personal identifiers from tracker payloads while keeping checklist summary
  const safeEmployee = emp
    ? {
        id: emp.id,
        employeeId: emp.employeeId,
        name: emp.name,
        email: emp.email,
        department: emp.department,
        designation: emp.designation,
        empType: emp.empType,
        joinDate: emp.joinDate,
        status: emp.status,
        onboardingStatus: emp.onboardingStatus,
        profilePhoto: emp.profilePhoto,
      }
    : null;

  const tasks = (record.tasks || []).map((t) => {
    const perms = canUserUpdateTask(actorUser, record, t, departmentAssignments);
    const assignment = resolveOnboardingTaskDepartments(t, departmentAssignments)[0] || null;
    return {
      ...t,
      permissions: perms,
      assignedDepartmentId: assignment?.departmentId || null,
      assignedDepartmentName: assignment?.departmentName || null,
      assignedDepartmentHeadId: assignment?.headId || null,
      assignedDepartmentHeadName: assignment?.headName || null,
      assignedDepartmentAlternateHeadId: assignment?.alternateHeadId || null,
      assignedDepartmentAlternateHeadName: assignment?.alternateHeadName || null,
      assignedOwnerId: t.assignedToId || assignment?.headId || assignment?.alternateHeadId || null,
      assignedOwnerName: (t.metadata && typeof t.metadata === 'object' ? t.metadata.responsibleUserName : null)
        || assignment?.headName || assignment?.alternateHeadName || null,
    };
  });

  // `tasks` is included on every onboarding response. Keep a real zero for a
  // tenant that intentionally deactivated all templates; the old `|| 6`
  // fallback would make a dynamic checklist look like the legacy six-task one.
  const hasTaskCollection = Array.isArray(record.tasks);
  const totalTasksCount = hasTaskCollection ? tasks.length : (record.totalTasksCount ?? 6);
  const completedTasksCount = hasTaskCollection
    ? tasks.filter((t) => t.status === 'COMPLETED').length
    : (record.completedTasksCount || 0);
  const progressPercent = totalTasksCount > 0 ? Math.round((completedTasksCount / totalTasksCount) * 100) : 0;

  return {
    id: record.id,
    tenantId: record.tenantId,
    employeeId: record.employeeId,
    joiningDate: record.joiningDate || emp?.joinDate || record.createdAt,
    overallStatus: record.overallStatus,
    progressPercent,
    completedTasksCount,
    totalTasksCount,
    hrVerifiedAt: record.hrVerifiedAt,
    hrVerifiedByName: record.hrVerifiedByName,
    completedAt: record.completedAt,
    completedByName: record.completedByName,
    notes: record.notes,
    employee: safeEmployee,
    profileChecklist,
    tasks,
    documents: record.documents || [],
    auditLogs: record.auditLogs || [],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * GET /api/onboarding/me
 * Returns the logged-in employee's onboarding checklist, progress, documents & profile readiness.
 */
export async function getMyOnboarding(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const userId = req.user.id;
    const departmentAssignments = await resolveOnboardingDepartmentAssignments(tenantId);
    const viewerScopes = enrichOnboardingActorScopes(
      resolveOnboardingActorScopes(req.user),
      req.user,
      departmentAssignments,
    );

    const userRow = await prisma.tenantUser.findFirst({
      where: { id: userId, tenantId, isDeleted: false },
      select: SAFE_EMPLOYEE_SELECT,
    });
    if (!userRow) {
      return res.status(404).json({ error: 'Employee account not found.' });
    }

    let onboarding = await prisma.employeeOnboarding.findUnique({
      where: { employeeId: userId },
      include: {
        employee: { select: SAFE_EMPLOYEE_SELECT },
        tasks: { orderBy: { sortOrder: 'asc' } },
        documents: { orderBy: { createdAt: 'desc' } },
        auditLogs: { orderBy: { createdAt: 'desc' }, take: 25 },
      },
    });

    if (!onboarding && userRow.onboardingStatus !== 'COMPLETED') {
      await prisma.$transaction(async (tx) => {
        await ensureEmployeeOnboardingTx(tx, {
          tenantId,
          employeeId: userId,
          joiningDate: userRow.joinDate,
          actor: req.user,
        });
      });
      onboarding = await prisma.employeeOnboarding.findUnique({
        where: { employeeId: userId },
        include: {
          employee: { select: SAFE_EMPLOYEE_SELECT },
          tasks: { orderBy: { sortOrder: 'asc' } },
          documents: { orderBy: { createdAt: 'desc' } },
          auditLogs: { orderBy: { createdAt: 'desc' }, take: 25 },
        },
      });
    }

    const [sectionStates, pendingRequests] = await Promise.all([
      prisma.profileSectionState.findMany({ where: { tenantId, employeeId: userId } }),
      prisma.profileChangeRequest.findMany({ where: { tenantId, employeeId: userId, status: 'PENDING' } }),
    ]);

    res.json({
      onboarding: serializeOnboardingRecord(onboarding, req.user, departmentAssignments),
      alreadyCompleted: userRow.onboardingStatus === 'COMPLETED' && (!onboarding || onboarding.overallStatus === 'COMPLETED'),
      profileChecklist: computeOnboardingProfileChecklist(userRow, sectionStates, pendingRequests),
      viewerScopes,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/onboarding
 * HR / Admin / IT / Super Admin Onboarding Tracker list with dynamic counts & filters.
 */
export async function listOnboardings(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const departmentAssignments = await resolveOnboardingDepartmentAssignments(tenantId);
    const viewerScopes = enrichOnboardingActorScopes(
      resolveOnboardingActorScopes(req.user),
      req.user,
      departmentAssignments,
    );
    if (!viewerScopes.canManageTracker) {
      return res.status(403).json({ error: 'Only authorized HR, IT, Admin, or executive reviewers can access the Onboarding Tracker.' });
    }

    const {
      tab = 'onboarding',
      search = '',
      department = '',
      status = '',
      fromDate = '',
      toDate = '',
      sortBy = 'joiningDate',
      sortDir = 'desc',
    } = req.query || {};

    // Ensure any pending-onboarding employees without an EmployeeOnboarding row are initialized cleanly
    const unseededPendingUsers = await prisma.tenantUser.findMany({
      where: {
        tenantId,
        isDeleted: false,
        status: { not: 'EXITED' },
        onboardingStatus: { in: ['PENDING', 'IN_PROGRESS'] },
        onboarding: null,
      },
      select: { id: true, joinDate: true },
    });
    if (unseededPendingUsers.length > 0) {
      await prisma.$transaction(async (tx) => {
        for (const u of unseededPendingUsers) {
          await ensureEmployeeOnboardingTx(tx, {
            tenantId,
            employeeId: u.id,
            joiningDate: u.joinDate,
          });
        }
      });
    }

    const allRows = await prisma.employeeOnboarding.findMany({
      where: {
        tenantId,
        employee: { isDeleted: false, status: { not: 'EXITED' } },
      },
      include: {
        employee: { select: SAFE_EMPLOYEE_SELECT },
        tasks: { orderBy: { sortOrder: 'asc' } },
        documents: { orderBy: { createdAt: 'desc' } },
      },
      orderBy: [{ joiningDate: 'desc' }, { createdAt: 'desc' }],
    });

    const onboardingCount = allRows.filter((r) => r.overallStatus !== 'COMPLETED').length;
    const completedCount = allRows.filter((r) => r.overallStatus === 'COMPLETED').length;
    const departments = Array.from(
      new Set(allRows.map((r) => r.employee?.department).filter(Boolean))
    ).sort();

    let filtered = allRows;
    if (tab === 'onboarding') {
      filtered = filtered.filter((r) => r.overallStatus !== 'COMPLETED');
    } else if (tab === 'completed') {
      filtered = filtered.filter((r) => r.overallStatus === 'COMPLETED');
    }

    if (department && department !== 'ALL') {
      filtered = filtered.filter(
        (r) => String(r.employee?.department || '').toLowerCase() === String(department).trim().toLowerCase()
      );
    }

    if (status && status !== 'ALL') {
      filtered = filtered.filter((r) => r.overallStatus === String(status).toUpperCase());
    }

    if (fromDate) {
      const start = new Date(fromDate);
      if (!Number.isNaN(start.getTime())) {
        filtered = filtered.filter((r) => new Date(r.joiningDate || r.employee?.joinDate || r.createdAt) >= start);
      }
    }
    if (toDate) {
      const end = new Date(toDate);
      if (!Number.isNaN(end.getTime())) {
        end.setHours(23, 59, 59, 999);
        filtered = filtered.filter((r) => new Date(r.joiningDate || r.employee?.joinDate || r.createdAt) <= end);
      }
    }

    const q = String(search || '').trim().toLowerCase();
    if (q) {
      filtered = filtered.filter((r) => {
        const emp = r.employee || {};
        return (
          String(emp.name || '').toLowerCase().includes(q) ||
          String(emp.email || '').toLowerCase().includes(q) ||
          String(emp.employeeId || '').toLowerCase().includes(q) ||
          String(emp.department || '').toLowerCase().includes(q)
        );
      });
    }

    const serialized = filtered.map((r) => serializeOnboardingRecord(r, req.user, departmentAssignments));

    // Sort dynamically
    const dir = sortDir === 'asc' ? 1 : -1;
    serialized.sort((a, b) => {
      if (sortBy === 'name') {
        return dir * String(a.employee?.name || '').localeCompare(String(b.employee?.name || ''));
      }
      if (sortBy === 'progressPercent') {
        return dir * ((a.progressPercent || 0) - (b.progressPercent || 0));
      }
      return dir * (new Date(a.joiningDate).getTime() - new Date(b.joiningDate).getTime());
    });

    res.json({
      items: serialized,
      counts: {
        onboarding: onboardingCount,
        completed: completedCount,
        all: allRows.length,
      },
      departments,
      viewerScopes,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/onboarding/:id
 * Fetches a single onboarding record (accepts onboardingId or employeeId).
 */
export async function getOnboardingDetail(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const rawId = req.params.id;
    const departmentAssignments = await resolveOnboardingDepartmentAssignments(tenantId);
    const viewerScopes = enrichOnboardingActorScopes(
      resolveOnboardingActorScopes(req.user),
      req.user,
      departmentAssignments,
    );

    const record = await prisma.employeeOnboarding.findFirst({
      where: {
        tenantId,
        OR: [{ id: rawId }, { employeeId: rawId }],
      },
      include: {
        employee: { select: SAFE_EMPLOYEE_SELECT },
        tasks: { orderBy: { sortOrder: 'asc' } },
        documents: { orderBy: { createdAt: 'desc' } },
        auditLogs: { orderBy: { createdAt: 'desc' }, take: 40 },
      },
    });

    if (!record) {
      return res.status(404).json({ error: 'Onboarding record not found.' });
    }

    if (record.employeeId !== req.user.id && !viewerScopes.canManageTracker) {
      return res.status(403).json({ error: 'Forbidden: You are not authorized to inspect this onboarding record.' });
    }

    res.json({
      onboarding: serializeOnboardingRecord(record, req.user, departmentAssignments),
      viewerScopes,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/onboarding/:onboardingId/tasks/:taskId
 * Updates task status, selfRemarks, or teamRemarks respecting strict department ownership RBAC.
 */
export async function updateOnboardingTask(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { onboardingId, taskId } = req.params;
    const { status, selfRemarks, teamRemarks } = req.body || {};
    const departmentAssignments = await resolveOnboardingDepartmentAssignments(tenantId);

    const onboarding = await prisma.employeeOnboarding.findFirst({
      where: { id: onboardingId, tenantId },
      include: {
        employee: { select: { id: true, name: true, email: true, department: true } },
        tasks: { orderBy: { sortOrder: 'asc' } },
      },
    });
    if (!onboarding) {
      return res.status(404).json({ error: 'Onboarding record not found.' });
    }

    const task = onboarding.tasks.find((t) => t.id === taskId);
    if (!task) {
      return res.status(404).json({ error: 'Onboarding task not found.' });
    }

    const perm = canUserUpdateTask(req.user, onboarding, task, departmentAssignments);
    const hasStatusChange = status !== undefined && status !== task.status;
    const hasSelfRemarksChange = selfRemarks !== undefined;
    const hasTeamRemarksChange = teamRemarks !== undefined;

    if (hasStatusChange) {
      if (!VALID_TASK_STATUSES.includes(String(status))) {
        return res.status(400).json({ error: 'Invalid onboarding task status.' });
      }
      if (!perm.canUpdateStatus) {
        return res.status(403).json({
          error: `Forbidden: Only ${task.responsibleLabel} (${task.ownerDepartment}) can change status on "${task.title}".`,
          code: 'TASK_OWNERSHIP_FORBIDDEN',
        });
      }
      if (String(status) === 'REJECTED' && !String(teamRemarks ?? task.teamRemarks ?? '').trim()) {
        return res.status(400).json({ error: 'Team remarks are required when rejecting an onboarding task.' });
      }
    }

    if (hasTeamRemarksChange && !perm.canUpdateTeamRemarks) {
      return res.status(403).json({
        error: `Forbidden: You cannot modify Team Remarks on "${task.title}".`,
        code: 'TEAM_REMARKS_FORBIDDEN',
      });
    }

    if (hasSelfRemarksChange && !perm.canUpdateSelfRemarks) {
      return res.status(403).json({
        error: 'Only the onboarding employee can edit Self Remarks.',
        code: 'SELF_REMARKS_FORBIDDEN',
      });
    }

    const updateData = {};
    if (hasStatusChange) {
      updateData.status = String(status);
      updateData.completedAt = String(status) === 'COMPLETED' ? new Date() : null;
    }
    if (hasSelfRemarksChange) {
      updateData.selfRemarks = selfRemarks === null ? null : String(selfRemarks).trim().slice(0, 1000);
    }
    if (hasTeamRemarksChange) {
      updateData.teamRemarks = teamRemarks === null ? null : String(teamRemarks).trim().slice(0, 1000);
    }
    if (Object.keys(updateData).length === 0) {
      return res.status(200).json({
        onboarding: serializeOnboardingRecord(onboarding, req.user, departmentAssignments),
      });
    }

    updateData.updatedById = req.user.id;
    updateData.updatedByName = req.user.name || req.user.email;

    const { recomputed, becameCompleted } = await prisma.$transaction(async (tx) => {
      await tx.onboardingTask.update({
        where: { id: taskId },
        data: updateData,
      });

      if (task.taskKey === 'HR_VERIFICATION' && updateData.status === 'COMPLETED') {
        await tx.employeeOnboarding.update({
          where: { id: onboardingId },
          data: {
            hrVerifiedAt: new Date(),
            hrVerifiedById: req.user.id,
            hrVerifiedByName: req.user.name || 'HR',
          },
        });
      }

      const details = [
        hasStatusChange ? `Status changed from ${task.status} to ${updateData.status}` : null,
        hasSelfRemarksChange ? 'Self remarks updated' : null,
        hasTeamRemarksChange ? 'Team remarks updated' : null,
      ]
        .filter(Boolean)
        .join('; ');

      await tx.onboardingAuditLog.create({
        data: {
          tenantId,
          onboardingId,
          taskId,
          actorId: req.user.id,
          actorName: req.user.name || 'User',
          actorRole: req.user.role || 'EMPLOYEE',
          action: 'TASK_UPDATED',
          details: `${task.title}: ${details}`,
        },
      });

      const metrics = await recomputeOnboardingMetricsTx(tx, onboardingId, req.user);
      return { recomputed: metrics?.updated, becameCompleted: Boolean(metrics?.becameCompleted) };
    });

    const freshRecord = await prisma.employeeOnboarding.findUnique({
      where: { id: onboardingId },
      include: {
        employee: { select: SAFE_EMPLOYEE_SELECT },
        tasks: { orderBy: { sortOrder: 'asc' } },
        documents: { orderBy: { createdAt: 'desc' } },
        auditLogs: { orderBy: { createdAt: 'desc' }, take: 25 },
      },
    });

    // Dispatch Notifications & Real-Time Socket events
    if (hasStatusChange) {
      if (task.ownerDepartment === 'EMPLOYEE' && updateData.status === 'COMPLETED') {
        const hrRecipients = await findDepartmentRecipients(tenantId, ['HR']);
        await notifyOnboardingParticipants({
          tenantId,
          senderId: req.user.id,
          recipientIds: hrRecipients,
          type: 'ONBOARDING_SUBMITTED_FOR_VERIFICATION',
          title: 'Onboarding Task Completed by New Joiner',
          body: `${onboarding.employee?.name} completed "${task.title}" and is ready for review.`,
          entityId: onboardingId,
        });
      } else if (task.taskKey === 'HR_VERIFICATION' && updateData.status === 'COMPLETED') {
        const itAdminRecipients = await findDepartmentRecipients(tenantId, ['HR_IT', 'IT', 'ADMIN']);
        await notifyOnboardingParticipants({
          tenantId,
          senderId: req.user.id,
          recipientIds: [...itAdminRecipients, onboarding.employeeId],
          type: 'ONBOARDING_VERIFIED',
          title: 'Onboarding Verification Completed',
          body: `HR verified ${onboarding.employee?.name}'s profile & documents. IT and Admin setup can proceed.`,
          entityId: onboardingId,
        });
      } else if (updateData.status === 'REJECTED') {
        await notifyOnboardingParticipants({
          tenantId,
          senderId: req.user.id,
          recipientIds: [onboarding.employeeId],
          type: 'ONBOARDING_TASK_REJECTED',
          title: `Onboarding Task Needs Attention: ${task.title}`,
          body: updateData.teamRemarks || `${task.title} was marked rejected. Please review and update.`,
          entityId: onboardingId,
        });
      } else if (updateData.status === 'COMPLETED') {
        await notifyOnboardingParticipants({
          tenantId,
          senderId: req.user.id,
          recipientIds: [onboarding.employeeId],
          type: 'ONBOARDING_TASK_COMPLETED',
          title: `Onboarding Task Completed: ${task.title}`,
          body: `${req.user.name || task.responsibleLabel} marked "${task.title}" as completed.`,
          entityId: onboardingId,
        });
      }
    }

    if (becameCompleted) {
      const hrRecipients = await findDepartmentRecipients(tenantId, ['HR']);
      await notifyOnboardingParticipants({
        tenantId,
        senderId: req.user.id,
        recipientIds: [onboarding.employeeId, ...hrRecipients],
        type: 'ONBOARDING_COMPLETED',
        title: 'Employee Onboarding Completed',
        body: `${onboarding.employee?.name}'s onboarding is 100% complete and active in Employee Records.`,
        entityId: onboardingId,
      });
      emitToTenant(tenantId, 'employee_status_updated', {
        id: onboarding.employeeId,
        onboardingStatus: 'COMPLETED',
        status: 'ACTIVE',
      });
    } else if (recomputed) {
      emitToTenant(tenantId, 'onboarding_updated', {
        onboardingId,
        employeeId: onboarding.employeeId,
        overallStatus: recomputed.overallStatus,
        progressPercent: recomputed.progressPercent,
      });
    }

    res.json({
      message: 'Onboarding task updated.',
      onboarding: serializeOnboardingRecord(freshRecord, req.user, departmentAssignments),
      becameCompleted,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/onboarding/:onboardingId/documents
 * Employee (self) or HR uploads/attaches an onboarding document.
 */
export async function addOnboardingDocument(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { onboardingId } = req.params;
    const { docType = 'OTHER', title, fileUrl, fileName, fileSize = null, mimeType = null, remarks = null } = req.body || {};

    if (!title || !fileUrl || !fileName) {
      return res.status(400).json({ error: 'Document title, file URL, and file name are required.' });
    }

    const onboarding = await prisma.employeeOnboarding.findFirst({
      where: { id: onboardingId, tenantId },
      include: {
        employee: { select: { id: true, name: true } },
        tasks: true,
      },
    });
    if (!onboarding) {
      return res.status(404).json({ error: 'Onboarding record not found.' });
    }

    const scopes = resolveOnboardingActorScopes(req.user);
    if (onboarding.employeeId !== req.user.id && !scopes.isHr && !scopes.isSuperAdmin) {
      return res.status(403).json({ error: 'Forbidden: Only the employee or HR may upload onboarding documents.' });
    }

    const doc = await prisma.$transaction(async (tx) => {
      const created = await tx.onboardingDocument.create({
        data: {
          tenantId,
          onboardingId,
          employeeId: onboarding.employeeId,
          docType: String(docType).trim() || 'OTHER',
          title: String(title).trim(),
          fileUrl: String(fileUrl).trim(),
          fileName: String(fileName).trim(),
          fileSize: fileSize ? Number(fileSize) : null,
          mimeType: mimeType || null,
          remarks: remarks ? String(remarks).trim() : null,
          uploadedById: req.user.id,
          verificationStatus: 'PENDING',
        },
      });

      const docTask = onboarding.tasks.find((t) => t.taskKey === 'DOCS_POLICY_SIGNOFF');
      if (docTask && docTask.status === 'PENDING') {
        await tx.onboardingTask.update({
          where: { id: docTask.id },
          data: { status: 'IN_PROGRESS', updatedById: req.user.id, updatedByName: req.user.name || 'Employee' },
        });
      }

      await tx.onboardingAuditLog.create({
        data: {
          tenantId,
          onboardingId,
          actorId: req.user.id,
          actorName: req.user.name || 'Employee',
          actorRole: req.user.role || 'EMPLOYEE',
          action: 'DOC_UPLOADED',
          details: `Uploaded onboarding document "${created.title}" (${created.docType}).`,
        },
      });

      await recomputeOnboardingMetricsTx(tx, onboardingId, req.user);
      return created;
    });

    const hrRecipients = await findDepartmentRecipients(tenantId, ['HR']);
    await notifyOnboardingParticipants({
      tenantId,
      senderId: req.user.id,
      recipientIds: hrRecipients,
      type: 'ONBOARDING_DOCUMENT_UPLOADED',
      title: 'New Onboarding Document Uploaded',
      body: `${onboarding.employee?.name} uploaded "${doc.title}" for verification.`,
      entityId: onboardingId,
    });

    res.status(201).json({ message: 'Onboarding document uploaded.', document: doc });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/onboarding/:onboardingId/documents/:docId
 * HR verifies (APPROVED / REJECTED) an uploaded onboarding document.
 */
export async function reviewOnboardingDocument(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { onboardingId, docId } = req.params;
    const { verificationStatus, remarks = '' } = req.body || {};

    const scopes = resolveOnboardingActorScopes(req.user);
    if (!scopes.isHr && !scopes.isSuperAdmin) {
      return res.status(403).json({ error: 'Only HR or Super Admin can approve or reject onboarding documents.' });
    }

    if (!['APPROVED', 'REJECTED'].includes(String(verificationStatus))) {
      return res.status(400).json({ error: 'verificationStatus must be APPROVED or REJECTED.' });
    }
    if (String(verificationStatus) === 'REJECTED' && !String(remarks).trim()) {
      return res.status(400).json({ error: 'Remarks are required when rejecting a document.' });
    }

    const existing = await prisma.onboardingDocument.findFirst({
      where: { id: docId, onboardingId, tenantId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Onboarding document not found.' });
    }
    if (existing.employeeId === req.user.id) {
      return res.status(403).json({
        error: 'You cannot approve or reject your own onboarding documents.',
        code: 'SELF_APPROVAL_FORBIDDEN',
      });
    }
    const targetEmp = await prisma.tenantUser.findFirst({
      where: { id: existing.employeeId, tenantId, isDeleted: false },
    });
    const rev = await canActorReviewTargetUser(req, targetEmp);
    if (!rev.allowed) {
      return res.status(rev.statusCode || 403).json({ error: rev.error, code: rev.code });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const doc = await tx.onboardingDocument.update({
        where: { id: docId },
        data: {
          verificationStatus: String(verificationStatus),
          remarks: remarks ? String(remarks).trim() : null,
          verifiedById: req.user.id,
          verifiedByName: req.user.name || 'HR',
          verifiedAt: new Date(),
        },
      });

      await tx.onboardingAuditLog.create({
        data: {
          tenantId,
          onboardingId,
          actorId: req.user.id,
          actorName: req.user.name || 'HR',
          actorRole: req.user.role || 'HR',
          action: 'DOC_REVIEWED',
          details: `Document "${doc.title}" marked ${verificationStatus}${remarks ? ` (${remarks})` : ''}.`,
        },
      });

      return doc;
    });

    await notifyOnboardingParticipants({
      tenantId,
      senderId: req.user.id,
      recipientIds: [existing.employeeId],
      type: 'ONBOARDING_DOCUMENT_REVIEWED',
      title: `Onboarding Document ${verificationStatus === 'APPROVED' ? 'Approved' : 'Rejected'}`,
      body: `Your document "${updated.title}" was marked ${verificationStatus.toLowerCase()}${remarks ? `: ${remarks}` : '.'}`,
      entityId: onboardingId,
    });

    res.json({ message: `Document ${verificationStatus.toLowerCase()}.`, document: updated });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/onboarding/:onboardingId/sign-off
 * Employee completes mandatory joining policy acknowledgements & sign-off.
 */
export async function signOffOnboardingPolicies(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { onboardingId } = req.params;
    const { acknowledgedPolicies = [], remarks = '', markCompleted = true } = req.body || {};

    const onboarding = await prisma.employeeOnboarding.findFirst({
      where: { id: onboardingId, tenantId },
      include: {
        employee: { select: { id: true, name: true } },
        tasks: true,
      },
    });
    if (!onboarding) {
      return res.status(404).json({ error: 'Onboarding record not found.' });
    }
    if (onboarding.employeeId !== req.user.id) {
      return res.status(403).json({ error: 'Only the employee may sign off their own joining policies.' });
    }

    const docTask = onboarding.tasks.find((t) => t.taskKey === 'DOCS_POLICY_SIGNOFF');
    if (!docTask) {
      return res.status(404).json({ error: 'Onboarding Docs and Policy Sign-off task not found.' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.onboardingTask.update({
        where: { id: docTask.id },
        data: {
          status: markCompleted ? 'COMPLETED' : 'IN_PROGRESS',
          completedAt: markCompleted ? new Date() : null,
          selfRemarks: remarks ? String(remarks).trim() : docTask.selfRemarks,
          updatedById: req.user.id,
          updatedByName: req.user.name || 'Employee',
          metadata: {
            acknowledged: true,
            acknowledgedAt: new Date().toISOString(),
            acknowledgedPolicies: Array.isArray(acknowledgedPolicies) ? acknowledgedPolicies : [],
          },
        },
      });

      await tx.onboardingAuditLog.create({
        data: {
          tenantId,
          onboardingId,
          taskId: docTask.id,
          actorId: req.user.id,
          actorName: req.user.name || 'Employee',
          actorRole: req.user.role || 'EMPLOYEE',
          action: 'POLICY_SIGNED',
          details: 'Employee acknowledged joining policies and completed onboarding documentation sign-off.',
        },
      });

      await recomputeOnboardingMetricsTx(tx, onboardingId, req.user);
    });

    const hrRecipients = await findDepartmentRecipients(tenantId, ['HR']);
    await notifyOnboardingParticipants({
      tenantId,
      senderId: req.user.id,
      recipientIds: hrRecipients,
      type: 'ONBOARDING_POLICY_SIGNED',
      title: 'Policy Sign-Off Completed',
      body: `${onboarding.employee?.name} completed Onboarding Docs & Policy Sign-off.`,
      entityId: onboardingId,
    });

    const freshRecord = await prisma.employeeOnboarding.findUnique({
      where: { id: onboardingId },
      include: {
        employee: { select: SAFE_EMPLOYEE_SELECT },
        tasks: { orderBy: { sortOrder: 'asc' } },
        documents: { orderBy: { createdAt: 'desc' } },
        auditLogs: { orderBy: { createdAt: 'desc' }, take: 25 },
      },
    });

    res.json({
      message: 'Onboarding policies signed off successfully.',
      onboarding: serializeOnboardingRecord(freshRecord, req.user, await resolveOnboardingDepartmentAssignments(tenantId)),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/onboarding/:onboardingId/complete
 * Explicit HR/Admin completion action after all mandatory tasks are finished.
 */
export async function completeOnboarding(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { onboardingId } = req.params;
    const scopes = resolveOnboardingActorScopes(req.user);

    if (!scopes.isHr && !scopes.isSuperAdmin) {
      return res.status(403).json({ error: 'Only HR or Super Admin can mark onboarding as finalized.' });
    }

    const onboarding = await prisma.employeeOnboarding.findFirst({
      where: { id: onboardingId, tenantId },
      include: {
        employee: { select: { id: true, name: true } },
        tasks: { orderBy: { sortOrder: 'asc' } },
      },
    });
    if (!onboarding) {
      return res.status(404).json({ error: 'Onboarding record not found.' });
    }

    const incompleteMandatory = onboarding.tasks.filter((t) => t.isMandatory && t.status !== 'COMPLETED');
    if (incompleteMandatory.length > 0) {
      return res.status(400).json({
        error: `Cannot mark onboarding complete until all mandatory tasks are completed. Pending: ${incompleteMandatory.map((t) => t.title).join(', ')}`,
        pendingTasks: incompleteMandatory.map((t) => ({ id: t.id, title: t.title, status: t.status })),
      });
    }

    await prisma.$transaction(async (tx) => {
      await recomputeOnboardingMetricsTx(tx, onboardingId, req.user);
    });

    const freshRecord = await prisma.employeeOnboarding.findUnique({
      where: { id: onboardingId },
      include: {
        employee: { select: SAFE_EMPLOYEE_SELECT },
        tasks: { orderBy: { sortOrder: 'asc' } },
        documents: { orderBy: { createdAt: 'desc' } },
        auditLogs: { orderBy: { createdAt: 'desc' }, take: 25 },
      },
    });

    res.json({
      message: `${onboarding.employee?.name} is now active in Employee Records.`,
      onboarding: serializeOnboardingRecord(freshRecord, req.user, await resolveOnboardingDepartmentAssignments(tenantId)),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Tenant onboarding task-template management. Templates live in the existing
 * TenantSettings.dashboardConfig JSON so this feature is additive and does not
 * require a migration. Generated OnboardingTask rows are never rewritten.
 */
export async function listOnboardingTaskTemplates(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const [{ templates, configured }, departments, users] = await Promise.all([
      loadOnboardingTemplateConfig(tenantId),
      prisma.department.findMany({ where: { tenantId, isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true, headId: true, alternateHeadId: true } }),
      prisma.tenantUser.findMany({ where: { tenantId, isDeleted: false, status: { not: 'EXITED' } }, orderBy: { name: 'asc' }, select: { id: true, name: true, email: true, role: true, department: true, designation: true, status: true } }),
    ]);
    return res.json({
      templates: serializeTemplateList(templates, departments, users),
      configured,
      departments,
      users,
    });
  } catch (err) {
    next(err);
  }
}

export async function createOnboardingTaskTemplate(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const current = await loadOnboardingTemplateConfig(tenantId);
    const validation = validateTemplateInput(req.body, current.templates);
    if (validation.error) return res.status(400).json({ error: validation.error });
    const raw = {
      ...req.body,
      taskKey: validation.taskKey,
      title: validation.title,
      taskType: validation.taskType,
      displayOrder: validation.displayOrder,
      active: req.body?.active !== false,
      mandatory: req.body?.mandatory !== false,
      ownerDepartment: req.body?.ownerDepartment || req.body?.responsibleDepartment || (validation.taskType === 'EMPLOYEE' ? 'EMPLOYEE' : 'DEPARTMENT'),
    };
    const template = normalizeOnboardingTaskTemplate(raw, current.templates.length);
    const owned = await validateTemplateOwnership(tenantId, template, { requireStableDepartmentId: true });
    if (owned.error) return res.status(400).json({ error: owned.error });
    const templates = await saveOnboardingTemplates(tenantId, [...current.templates, owned.template], req.user);
    const departments = await prisma.department.findMany({ where: { tenantId, isActive: true }, select: { id: true, name: true } });
    const users = await prisma.tenantUser.findMany({ where: { tenantId, isDeleted: false, status: { not: 'EXITED' } }, select: { id: true, name: true } });
    return res.status(201).json({ message: 'Onboarding task template created.', template: serializeTemplateList([owned.template], departments, users)[0], templates: serializeTemplateList(templates, departments, users) });
  } catch (err) {
    next(err);
  }
}

export async function updateOnboardingTaskTemplate(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const current = await loadOnboardingTemplateConfig(tenantId);
    const key = String(req.params.taskKey || '').trim().toUpperCase();
    const existing = current.templates.find((item) => item.taskKey === key);
    if (!existing) return res.status(404).json({ error: 'Onboarding task template not found.' });
    const merged = { ...existing, ...req.body, taskKey: key, title: req.body?.title ?? existing.title, taskType: req.body?.taskType ?? existing.taskType, displayOrder: req.body?.displayOrder ?? existing.displayOrder, active: req.body?.active ?? existing.active, mandatory: req.body?.mandatory ?? existing.mandatory };
    const validation = validateTemplateInput(merged, current.templates, key);
    if (validation.error) return res.status(400).json({ error: validation.error });
    const template = normalizeOnboardingTaskTemplate({ ...merged, ...validation }, current.templates.findIndex((item) => item.taskKey === key));
    const owned = await validateTemplateOwnership(tenantId, template, {
      requireStableDepartmentId: ['responsibleDepartmentId', 'departmentId', 'responsibleDepartment'].some((field) => Object.prototype.hasOwnProperty.call(req.body || {}, field)),
    });
    if (owned.error) return res.status(400).json({ error: owned.error });
    const nextTemplates = current.templates.map((item) => item.taskKey === key ? owned.template : item);
    const templates = await saveOnboardingTemplates(tenantId, nextTemplates, req.user);
    const departments = await prisma.department.findMany({ where: { tenantId, isActive: true }, select: { id: true, name: true } });
    const users = await prisma.tenantUser.findMany({ where: { tenantId, isDeleted: false, status: { not: 'EXITED' } }, select: { id: true, name: true } });
    return res.json({ message: 'Onboarding task template updated.', template: serializeTemplateList([owned.template], departments, users)[0], templates: serializeTemplateList(templates, departments, users) });
  } catch (err) {
    next(err);
  }
}

export async function reorderOnboardingTaskTemplates(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const current = await loadOnboardingTemplateConfig(tenantId);
    const order = Array.isArray(req.body?.order) ? req.body.order.map((key) => String(key).trim().toUpperCase()) : [];
    const currentKeys = current.templates.map((item) => item.taskKey);
    if (order.length !== currentKeys.length || new Set(order).size !== order.length || order.some((key) => !currentKeys.includes(key))) {
      return res.status(400).json({ error: 'order must contain every task template exactly once.' });
    }
    const byKey = new Map(current.templates.map((item) => [item.taskKey, item]));
    const templates = await saveOnboardingTemplates(tenantId, order.map((key, index) => ({ ...byKey.get(key), displayOrder: index + 1, sortOrder: index + 1 })), req.user);
    return res.json({ message: 'Onboarding task order updated.', templates });
  } catch (err) {
    next(err);
  }
}

export async function deleteOnboardingTaskTemplate(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const key = String(req.params.taskKey || '').trim().toUpperCase();
    const current = await loadOnboardingTemplateConfig(tenantId);
    if (!current.templates.some((item) => item.taskKey === key)) return res.status(404).json({ error: 'Onboarding task template not found.' });
    const dependencyCount = await prisma.onboardingTask.count({ where: { tenantId, taskKey: key } });
    if (dependencyCount > 0) {
      return res.status(409).json({
        error: `This task is referenced by ${dependencyCount} existing onboarding record(s). Deactivate it instead of deleting it to preserve history.`,
        code: 'ONBOARDING_TEMPLATE_IN_USE',
        dependencyCount,
      });
    }
    const templates = await saveOnboardingTemplates(tenantId, current.templates.filter((item) => item.taskKey !== key), req.user);
    return res.json({ message: 'Onboarding task template deleted.', templates });
  } catch (err) {
    next(err);
  }
}
