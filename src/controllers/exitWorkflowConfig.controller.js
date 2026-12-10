/**
 * @file exitWorkflowConfig.controller.js
 * @description Dynamic Offboarding Workflow Configuration Controller.
 * Allows authorized HR/Admin users to add, edit, enable/disable, reorder,
 * and configure departments, roles, designations, fallbacks, dependencies,
 * and action permissions for offboarding tasks per tenant, with full audit trail.
 *
 * Configuration edits apply to newly initiated exits only; existing in-flight
 * and completed exits preserve their snapshotted ExitTask rows & history.
 */
import { prisma } from '../lib/prisma.js';
import { ensureTenantOffboardingTemplates } from '../services/exitHierarchy.service.js';

function slugifyTaskKey(title) {
  const base = String(title || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  return `${base || 'CUSTOM_TASK'}_${Date.now().toString(36).toUpperCase().slice(-4)}`;
}

async function logConfigAudit(tx, {
  tenantId,
  templateId = null,
  taskKey = null,
  action,
  actor,
  previousValue = null,
  newValue = null,
  remarks = null,
}) {
  return tx.offboardingConfigAuditLog.create({
    data: {
      tenantId,
      templateId,
      taskKey,
      action,
      actorId: actor.id,
      actorName: actor.name || actor.email || 'Admin',
      actorRole: String(actor.role || 'HR').toUpperCase(),
      previousValue: previousValue ?? undefined,
      newValue: newValue ?? undefined,
      remarks: remarks || null,
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/exit/config/tasks
// ─────────────────────────────────────────────────────────────────────────────
export async function getWorkflowConfig(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const tasks = await ensureTenantOffboardingTemplates(tenantId, req.user);

    const [departments, users, auditLogs] = await Promise.all([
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
        select: { id: true, name: true, email: true, role: true, department: true, designation: true },
      }),
      prisma.offboardingConfigAuditLog.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 40,
      }),
    ]);

    res.json({
      tasks,
      departments,
      users,
      auditLogs,
      roles: ['SUPER_ADMIN', 'CMD', 'ADMIN', 'HR', 'FINANCE', 'MANAGER', 'EMPLOYEE'],
    });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/exit/config/tasks
// ─────────────────────────────────────────────────────────────────────────────
export async function createWorkflowTask(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Task title is required' });
    }

    await ensureTenantOffboardingTemplates(tenantId, req.user);

    let assignedDepartmentName = b.assignedDepartmentName ? String(b.assignedDepartmentName).trim() : null;
    if (b.assignedDepartmentId) {
      const dept = await prisma.department.findFirst({
        where: { id: b.assignedDepartmentId, tenantId, isActive: true },
        select: { id: true, name: true },
      });
      if (!dept) return res.status(400).json({ error: 'Selected department not found in tenant' });
      assignedDepartmentName = dept.name;
    }

    if (b.fallbackUserId) {
      const fbUser = await prisma.tenantUser.findFirst({
        where: { id: b.fallbackUserId, tenantId, isDeleted: false },
        select: { id: true },
      });
      if (!fbUser) return res.status(400).json({ error: 'Selected fallback user not found in tenant' });
    }

    const existingCount = await prisma.offboardingTaskTemplate.count({ where: { tenantId } });
    const stepNumber = b.stepNumber != null ? Math.max(1, Number(b.stepNumber)) : existingCount + 1;
    const taskKey = b.taskKey ? String(b.taskKey).trim().toUpperCase() : slugifyTaskKey(title);

    const created = await prisma.$transaction(async (tx) => {
      const row = await tx.offboardingTaskTemplate.create({
        data: {
          tenantId,
          stepNumber,
          taskKey,
          title,
          description: b.description ? String(b.description).trim() : null,
          positionKey: String(b.positionKey || 'HR'),
          assignedDepartmentId: b.assignedDepartmentId || null,
          assignedDepartmentName,
          assignedRole: b.assignedRole ? String(b.assignedRole).toUpperCase() : null,
          designationFilter: b.designationFilter ? String(b.designationFilter).trim() : null,
          fallbackRole: String(b.fallbackRole || 'HR').toUpperCase(),
          fallbackUserId: b.fallbackUserId || null,
          isRequired: b.isRequired !== undefined ? Boolean(b.isRequired) : true,
          isActive: b.isActive !== undefined ? Boolean(b.isActive) : true,
          isSystemStep: false,
          actionType: b.actionType || 'INLINE',
          allowedActionRoles: Array.isArray(b.allowedActionRoles) ? b.allowedActionRoles : null,
          dependsOnTaskKeys: Array.isArray(b.dependsOnTaskKeys) ? b.dependsOnTaskKeys : [],
        },
      });

      await logConfigAudit(tx, {
        tenantId,
        templateId: row.id,
        taskKey: row.taskKey,
        action: 'CREATED',
        actor: req.user,
        newValue: row,
        remarks: `Created custom offboarding task "${row.title}"`,
      });

      return row;
    });

    res.status(201).json({ message: 'Offboarding task created', task: created });
  } catch (err) {
    if (err?.code === 'P2002') {
      return res.status(409).json({ error: 'A workflow task with this key already exists' });
    }
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/exit/config/tasks/:templateId
// ─────────────────────────────────────────────────────────────────────────────
export async function updateWorkflowTask(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { templateId } = req.params;
    const b = req.body || {};

    const existing = await prisma.offboardingTaskTemplate.findFirst({
      where: { id: templateId, tenantId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Workflow task template not found' });
    }

    let assignedDepartmentName = b.assignedDepartmentName !== undefined ? b.assignedDepartmentName : existing.assignedDepartmentName;
    if (b.assignedDepartmentId) {
      const dept = await prisma.department.findFirst({
        where: { id: b.assignedDepartmentId, tenantId, isActive: true },
        select: { id: true, name: true },
      });
      if (!dept) return res.status(400).json({ error: 'Selected department not found in tenant' });
      assignedDepartmentName = dept.name;
    } else if (b.assignedDepartmentId === null || b.assignedDepartmentId === '') {
      assignedDepartmentName = b.assignedDepartmentName ?? null;
    }

    if (b.fallbackUserId) {
      const fbUser = await prisma.tenantUser.findFirst({
        where: { id: b.fallbackUserId, tenantId, isDeleted: false },
        select: { id: true },
      });
      if (!fbUser) return res.status(400).json({ error: 'Selected fallback user not found in tenant' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const nextRow = await tx.offboardingTaskTemplate.update({
        where: { id: existing.id },
        data: {
          ...(b.title !== undefined ? { title: String(b.title).trim() } : {}),
          ...(b.description !== undefined ? { description: b.description ? String(b.description).trim() : null } : {}),
          ...(b.stepNumber !== undefined ? { stepNumber: Math.max(1, Number(b.stepNumber)) } : {}),
          ...(b.positionKey !== undefined ? { positionKey: String(b.positionKey) } : {}),
          ...(b.assignedDepartmentId !== undefined ? { assignedDepartmentId: b.assignedDepartmentId || null } : {}),
          ...(assignedDepartmentName !== existing.assignedDepartmentName ? { assignedDepartmentName } : {}),
          ...(b.assignedRole !== undefined ? { assignedRole: b.assignedRole ? String(b.assignedRole).toUpperCase() : null } : {}),
          ...(b.designationFilter !== undefined ? { designationFilter: b.designationFilter ? String(b.designationFilter).trim() : null } : {}),
          ...(b.fallbackRole !== undefined ? { fallbackRole: String(b.fallbackRole || 'HR').toUpperCase() } : {}),
          ...(b.fallbackUserId !== undefined ? { fallbackUserId: b.fallbackUserId || null } : {}),
          ...(b.isRequired !== undefined ? { isRequired: Boolean(b.isRequired) } : {}),
          ...(b.isActive !== undefined ? { isActive: Boolean(b.isActive) } : {}),
          ...(b.actionType !== undefined && !existing.isSystemStep ? { actionType: String(b.actionType) } : {}),
          ...(b.allowedActionRoles !== undefined ? { allowedActionRoles: b.allowedActionRoles } : {}),
          ...(b.dependsOnTaskKeys !== undefined ? { dependsOnTaskKeys: b.dependsOnTaskKeys } : {}),
        },
      });

      const isToggleOnly =
        b.isActive !== undefined &&
        Object.keys(b).every((k) => ['isActive', 'remarks'].includes(k));

      await logConfigAudit(tx, {
        tenantId,
        templateId: existing.id,
        taskKey: existing.taskKey,
        action: isToggleOnly ? 'TOGGLED' : 'UPDATED',
        actor: req.user,
        previousValue: existing,
        newValue: nextRow,
        remarks: b.remarks || `${isToggleOnly ? (nextRow.isActive ? 'Enabled' : 'Disabled') : 'Updated'} task "${nextRow.title}"`,
      });

      return nextRow;
    });

    res.json({ message: 'Workflow task updated', task: updated });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PUT /api/exit/config/tasks/reorder
// ─────────────────────────────────────────────────────────────────────────────
export async function reorderWorkflowTasks(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { orderedIds } = req.body || {};
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return res.status(400).json({ error: 'orderedIds array is required' });
    }

    const existing = await prisma.offboardingTaskTemplate.findMany({
      where: { tenantId },
      orderBy: { stepNumber: 'asc' },
    });
    const byId = new Map(existing.map((t) => [t.id, t]));
    for (const id of orderedIds) {
      if (!byId.has(id)) {
        return res.status(400).json({ error: `Invalid templateId '${id}' for this tenant` });
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      for (let idx = 0; idx < orderedIds.length; idx++) {
        await tx.offboardingTaskTemplate.update({
          where: { id: orderedIds[idx] },
          data: { stepNumber: idx + 1 },
        });
      }

      await logConfigAudit(tx, {
        tenantId,
        action: 'REORDERED',
        actor: req.user,
        previousValue: existing.map((t) => ({ id: t.id, stepNumber: t.stepNumber, taskKey: t.taskKey })),
        newValue: orderedIds.map((id, i) => ({ id, stepNumber: i + 1 })),
        remarks: 'Reordered offboarding workflow sequence',
      });

      return tx.offboardingTaskTemplate.findMany({
        where: { tenantId },
        orderBy: { stepNumber: 'asc' },
      });
    });

    res.json({ message: 'Workflow tasks reordered', tasks: updated });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /api/exit/config/tasks/:templateId
// ─────────────────────────────────────────────────────────────────────────────
export async function deleteWorkflowTask(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { templateId } = req.params;

    const existing = await prisma.offboardingTaskTemplate.findFirst({
      where: { id: templateId, tenantId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Workflow task template not found' });
    }
    if (existing.isSystemStep) {
      return res.status(400).json({
        error: 'Core 12-step system tasks cannot be deleted. You can disable them using isActive=false instead.',
      });
    }

    await prisma.$transaction(async (tx) => {
      await tx.offboardingTaskTemplate.delete({ where: { id: existing.id } });
      await logConfigAudit(tx, {
        tenantId,
        templateId: existing.id,
        taskKey: existing.taskKey,
        action: 'DELETED',
        actor: req.user,
        previousValue: existing,
        remarks: `Deleted custom offboarding task "${existing.title}"`,
      });
    });

    res.json({ message: 'Custom offboarding task deleted' });
  } catch (err) {
    next(err);
  }
}
