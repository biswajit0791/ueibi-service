/**
 * @file exit12Step.controller.js
 * @description Complete 12-Step Employee Offboarding & Exit Management Controller.
 * Integrates dynamic Role Hierarchy & Department Head resolution, Planned/Unplanned
 * exit workflows, KT/Handover, Exit Interview, Manager & HR 8-dimension feedback,
 * IT clearance & real session/socket revocation, Document Templates dispatch,
 * Finance F&F backend settlement ledger, and strict 12-step closure validation.
 */
import { prisma } from '../lib/prisma.js';
import { sendMail } from '../lib/mailer.js';
import { emitToTenant } from '../lib/socket.js';
import {
  DEFAULT_12_EXIT_STEPS,
  resolveHierarchyOptionsForExit,
  canActorActOnExitTask,
} from '../services/exitHierarchy.service.js';
import {
  calculatePlannedNoticeDays,
  logExitTaskAuditTx,
  recomputeExitProgressTx,
  computeAndValidateSettlement,
  validateExitClosureReadiness,
  revokeEmployeeSessionsAndSocketsTx,
  notifyExitParticipants,
} from '../services/exitWorkflow.service.js';
import { createInitialClearances } from '../services/exitClearance.service.js';
import { getDefaultTemplate } from '../services/documentTemplate.service.js';
import { resolveTokensForEmployee } from '../services/documentToken.service.js';
import { renderDocumentPdf } from '../services/documentRenderer.service.js';
import {
  generateRelievingLetter,
  generateServiceCertificate,
} from '../services/pdf.service.js';
import { publicUploadUrl, buildAttachments } from '../lib/publicFiles.js';

const USER_SUMMARY_SELECT = {
  id: true,
  name: true,
  email: true,

  designation: true,
  department: true,
  employeeId: true,
  profilePhoto: true,
  managerId: true,
  role: true,
  status: true,
  joinDate: true,
  createdAt: true,


};

const FULL_EXIT_INCLUDE = {
  user: {
    select: {
      ...USER_SUMMARY_SELECT,
      manager: { select: { id: true, name: true, email: true, designation: true } },
    },
  },
  tasks: { orderBy: { stepNumber: 'asc' } },
  handoverItems: { orderBy: { sortOrder: 'asc' } },
  interview: true,
  feedbacks: true,
  itClearance: true,
  settlement: true,
  documentDispatches: { orderBy: { sentAt: 'desc' }, take: 25 },
  taskAuditLogs: { orderBy: { createdAt: 'desc' }, take: 50 },
};

const DEFAULT_IT_CHECKLIST = [
  { key: 'email_revoke', label: 'Revoke Corporate Email & SSO Access', completed: false, remarks: '' },
  { key: 'laptop_return', label: 'Recover Laptop, Charger & Company Hardware', completed: false, remarks: '' },
  { key: 'id_card', label: 'Recover Access Card / ID Badge', completed: false, remarks: '' },
  { key: 'code_vpn', label: 'Revoke VPN, GitHub & Cloud Console Access', completed: false, remarks: '' },
];

async function lockOpenExit(tx, exit, dispatchId) {
  const result = await tx.exitDetails.updateMany({
    where: {
      id: exit.id,
      tenantId: exit.tenantId,
      updatedAt: dispatchId ? undefined : exit.updatedAt,
      exitStatus: { not: 'COMPLETED' },
      documentDispatches: {
        none: { status: 'SENDING', ...(dispatchId ? { id: { not: dispatchId } } : {}) },
      },
    },
    data: { updatedAt: new Date() },
  });
  if (!result.count) throw Object.assign(new Error('Exit changed. Refresh before retrying.'), { statusCode: 409 });
}

async function reserveDispatch(exit, actor, documentType, documentName, fileUrl, recipientEmail) {
  return prisma.$transaction(async tx => {
    await lockOpenExit(tx, exit);
    const where = { tenantId: exit.tenantId, exitDetailsId: exit.id, documentType };
    const sent = await tx.exitDocumentDispatch.findFirst({ where: { ...where, status: { in: ['SENT', 'DELIVERED'] } } });
    if (sent) throw Object.assign(new Error('Document already dispatched'), { statusCode: 409 });
    const attempts = await tx.exitDocumentDispatch.count({ where });
    return tx.exitDocumentDispatch.create({ data: {
      ...where, documentName, fileUrl, recipientEmail, employeeId: exit.userId,
      sentById: actor.id, sentByName: actor.name || actor.email, status: 'SENDING', attemptNumber: attempts + 1,
    } });
  });
}

async function validateHandoverRecipient(tx, tenantId, id) {
  if (!id) return;
  const recipient = await tx.tenantUser.findFirst({
    where: { id, tenantId, isDeleted: false, isBlocked: false, status: 'ACTIVE' },
    select: { id: true },
  });
  if (!recipient) throw Object.assign(new Error('Handover recipient is unavailable'), { statusCode: 400 });
}

function visibleExit(exit, actor) {
  if (isLeadershipRole(actor.role) && actor.id !== exit.userId) return exit;
  const participant = task => task.assignedOwnerId === actor.id || task.approvalAuthorityId === actor.id;
  const tasks = exit.tasks.filter(task => participant(task) || actor.id === exit.userId);
  const permitted = key => tasks.some(task => task.taskKey === key && participant(task));
  const { id, userId, user, exitStatus, exitType, lastWorkingDay, resignationDate, completedTasksCount, totalTasksCount, progressPercent } = exit;
  return {
    id, userId, user, exitStatus, exitType, lastWorkingDay, resignationDate, completedTasksCount, totalTasksCount, progressPercent,
    tasks: tasks.map(task => participant(task) ? task : { id: task.id, taskKey: task.taskKey, stepNumber: task.stepNumber, title: task.title, status: task.status, assignedPosition: task.assignedPosition, assignedOwnerName: task.assignedOwnerName }),
    ...(permitted('KT_HANDOVER_PLAN') || userId === actor.id ? { handoverItems: exit.handoverItems, confirmedRelievingDate: exit.confirmedRelievingDate, relievingDateConfirmedByEmp: exit.relievingDateConfirmedByEmp } : {}),
    ...(permitted('IT_CLEARANCE') ? { itClearance: exit.itClearance } : {}),
    ...(permitted('EXIT_INTERVIEW') ? { interview: exit.interview } : {}),
    ...(actor.role === 'FINANCE' || permitted('CLEAR_DUES') ? { settlement: exit.settlement } : {}),
    feedbacks: (exit.feedbacks || []).filter(entry => permitted(entry.feedbackType + '_FEEDBACK')),
  };
}

function isLeadershipRole(role) {
  return ['SUPER_ADMIN', 'CMD', 'ADMIN', 'HR'].includes(String(role || '').toUpperCase());
}

/**
 * Shared helper to render a PDF URL from a selected DB DocumentTemplate ID,
 * built-in blueprint ID (e.g. "blueprint-relieving_letter"), or tenant default template,
 * falling back cleanly to legacy PDF generators if needed.
 */
async function generateDocumentUrlFromTemplate({
  tenantId,
  exit,
  currentUser,
  documentType,
  templateId,
  fileNamePrefix,
  fallbackGenerator,
}) {
  try {
    let tpl = null;
    if (templateId && !String(templateId).startsWith('blueprint-')) {
      tpl = await prisma.documentTemplate.findFirst({
        where: { id: templateId, tenantId, isActive: true },
      });
    }
    if (!tpl) {
      tpl = await getDefaultTemplate({ tenantId, documentType });
    }
    if (tpl) {
      const resolvedTokens = await resolveTokensForEmployee({
        tenantId,
        employeeId: exit.userId,
        exitDetailsId: exit.id,
        currentUser,
        documentType,
      });
      const rendered = await renderDocumentPdf({
        template: tpl,
        tokenValues: resolvedTokens,
        manualOverrides: {},
        fileNamePrefix,
        tenantId,
      });
      if (rendered?.fileUrl) return rendered.fileUrl;
    }
  } catch (err) {
    console.warn(`[generateDocumentUrlFromTemplate] Dynamic template render fallback (${documentType}):`, err.message);
  }

  if (fallbackGenerator) {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    const pdfPath = await fallbackGenerator(tenant);
    return publicUploadUrl(pdfPath);
  }
  return null;
}

/**
 * Ensures an ExitDetails record has 12 ExitTask rows (backfilling legacy exits lazily).
 */
async function ensure12TasksForExit(exit) {
  if (exit?.exitStatus === 'COMPLETED') return exit;
  if (!exit || (exit.tasks && exit.tasks.length > 0)) return exit;
  const hierarchy = await resolveHierarchyOptionsForExit(exit.tenantId, exit.userId).catch(() => null);
  const defaults = hierarchy?.defaultTasks || DEFAULT_12_EXIT_STEPS;
  const existingKeys = new Set((exit.tasks || []).map((t) => t.taskKey));

  const missing = defaults.filter((d) => !existingKeys.has(d.taskKey));
  if (missing.length > 0) {
    await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      for (const step of missing) {
        const legacyDone =
          (step.taskKey === 'KT_HANDOVER_PLAN' && exit.managerCleared) ||
          (step.taskKey === 'KT_HANDOVER_APPROVE' && exit.managerCleared) ||
          (step.taskKey === 'IT_CLEARANCE' && exit.itCleared) ||
          (step.taskKey === 'CLEAR_DUES' && exit.financeCleared) ||
          (step.taskKey === 'RELIEVING_LETTER' && Boolean(exit.relievingLetterUrl)) ||
          (step.taskKey === 'LOCK_ACCESS_RELEASE_LICENSE' && Boolean(exit.accessBlockedAt)) ||
          (step.taskKey === 'CLOSE_EXIT' && exit.exitStatus === 'COMPLETED');

        await tx.exitTask.upsert({
          where: { exitId_taskKey: { exitId: exit.id, taskKey: step.taskKey } },
          update: {},
          create: {
            tenantId: exit.tenantId,
            exitId: exit.id,
            stepNumber: step.stepNumber,
            taskKey: step.taskKey,
            title: step.title,
            description: step.description,
            assignedDepartmentId: step.assignedDepartmentId || null,
            assignedDepartmentName: step.assignedDepartmentName || null,
            assignedPosition: step.assignedPosition,
            assignedOwnerId: step.assignedOwnerId || null,
            assignedOwnerName: step.assignedOwnerName || null,
            approvalAuthorityId: step.approvalAuthorityId || null,
            approvalAuthorityName: step.approvalAuthorityName || null,
            isRequired: step.isRequired !== false,
            status: legacyDone ? 'COMPLETED' : 'PENDING',
            completedAt: legacyDone ? new Date() : null,
          },
        });
      }
      await recomputeExitProgressTx(tx, exit.id);
    });
  }

  return prisma.exitDetails.findUnique({
    where: { id: exit.id },
    include: FULL_EXIT_INCLUDE,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/exit/hierarchy-options/:employeeId
// ─────────────────────────────────────────────────────────────────────────────
export async function getExitHierarchyOptions(req, res, next) {
  try {
    const { employeeId } = req.params;
    const data = await resolveHierarchyOptionsForExit(req.tenantId, employeeId);
    res.json(data);
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/exit
// Directory for Employee Exit Process (In Process | Completed | All)
// ─────────────────────────────────────────────────────────────────────────────
export async function listOffboardingDirectory(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const role = String(req.user.role || '').toUpperCase();
    const {
      tab = 'in_process',
      search = '',
      exitType = '',
      status = '',
      department = '',
      fromDate = '',
      toDate = '',
    } = req.query;

    const baseWhere = { tenantId };
    // Non-leadership / non-Finance callers only see exits where they own a task, are approval authority, or are the exiting employee
    if (!isLeadershipRole(role) && role !== 'FINANCE') {
      baseWhere.OR = [
        { userId: req.user.id },
        { user: { managerId: req.user.id } },
        { tasks: { some: { OR: [{ assignedOwnerId: req.user.id }, { approvalAuthorityId: req.user.id }] } } },
      ];
    }

    const allExitsRaw = await prisma.exitDetails.findMany({
      where: baseWhere,
      include: FULL_EXIT_INCLUDE,
      orderBy: [{ lastWorkingDay: 'asc' }, { createdAt: 'desc' }],
    });

    // Ensure 12-step tasks exist on every exit record
    const allExits = [];
    for (const ex of allExitsRaw) {
      allExits.push(await ensure12TasksForExit(ex));
    }

    const counts = {
      inProcess: allExits.filter((e) => e.exitStatus !== 'COMPLETED').length,
      completed: allExits.filter((e) => e.exitStatus === 'COMPLETED').length,
      all: allExits.length,
    };

    const q = String(search || '').trim().toLowerCase();
    const filtered = allExits.filter((e) => {
      if (tab === 'in_process' && e.exitStatus === 'COMPLETED') return false;
      if (tab === 'completed' && e.exitStatus !== 'COMPLETED') return false;
      if (exitType && String(e.exitType || '').toUpperCase() !== String(exitType).toUpperCase()) return false;
      if (status && String(e.exitStatus || '').toUpperCase() !== String(status).toUpperCase()) return false;
      if (department && String(e.user?.department || '').toLowerCase() !== String(department).toLowerCase()) return false;
      if (fromDate) {
        const d = new Date(fromDate);
        if (!Number.isNaN(d.getTime()) && new Date(e.lastWorkingDay) < d) return false;
      }
      if (toDate) {
        const d = new Date(toDate);
        d.setHours(23, 59, 59, 999);
        if (!Number.isNaN(d.getTime()) && new Date(e.lastWorkingDay) > d) return false;
      }
      if (q) {
        const hay = `${e.user?.name || ''} ${e.user?.email || ''} ${e.user?.employeeId || ''} ${e.user?.department || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    res.json({ exits: filtered.map(exit => visibleExit(exit, req.user)), counts });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/exit/:exitId/detail
// ─────────────────────────────────────────────────────────────────────────────
export async function getOffboardingDetail(req, res, next) {
  try {
    const { exitId } = req.params;
    const raw = await prisma.exitDetails.findFirst({
      where: {
        tenantId: req.tenantId,
        OR: [{ id: exitId }, { userId: exitId }],
      },
      include: FULL_EXIT_INCLUDE,
    });
    if (!raw) {
      return res.status(404).json({ error: 'Exit record not found' });
    }

    const role = String(req.user.role || '').toUpperCase();
    const isSelf = req.user.id === raw.userId;
    const isTaskParticipant = (raw.tasks || []).some(
      (t) => t.assignedOwnerId === req.user.id || t.approvalAuthorityId === req.user.id
    );
    const isMgr = raw.user?.managerId === req.user.id;
    if (!isLeadershipRole(role) && role !== 'FINANCE' && !isSelf && !isTaskParticipant && !isMgr) {
      return res.status(403).json({ error: 'You are not authorized to view this exit record' });
    }

    const exit = await ensure12TasksForExit(raw);
    res.json({ exit: visibleExit(exit, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/exit/:employeeId/initiate
// Supports Planned Exit & Unplanned Exit + dynamic 12-step assignments
// ─────────────────────────────────────────────────────────────────────────────
export async function initiate12StepExit(req, res, next) {
  try {
    const { employeeId } = req.params;
    const tenantId = req.tenantId;
    const body = req.body || {};

    if (employeeId === req.user.id) {
      return res.status(400).json({ error: 'You cannot initiate your own exit' });
    }

    const exitType = String(body.exitType || 'PLANNED').toUpperCase() === 'UNPLANNED' ? 'UNPLANNED' : 'PLANNED';
    const exitReason = String(body.exitReason || '').trim();
    const feedbackRemarks = body.feedbackRemarks ? String(body.feedbackRemarks).trim() : null;

    if (!exitReason) {
      return res.status(400).json({ error: 'Exit reason is required' });
    }

    const resignationDateInput = body.resignationDate || body.effectiveExitDate || new Date().toISOString();
    const lastWorkingDayInput = body.lastWorkingDay || body.effectiveExitDate || resignationDateInput;
    const resDate = new Date(resignationDateInput);
    const lwdDate = new Date(lastWorkingDayInput);

    if (Number.isNaN(resDate.getTime()) || Number.isNaN(lwdDate.getTime())) {
      return res.status(400).json({ error: 'Invalid resignation or last working date' });
    }

    if (exitType === 'PLANNED' && lwdDate < resDate) {
      return res.status(400).json({ error: 'Last working day cannot be before resignation date for a planned exit' });
    }

    const noticePeriodDays =
      exitType === 'PLANNED'
        ? calculatePlannedNoticeDays(resDate, lwdDate)
        : Number.isFinite(Number(body.noticePeriodDays))
          ? Math.max(0, Number(body.noticePeriodDays))
          : 0;

    const employee = await prisma.tenantUser.findFirst({
      where: { id: employeeId, tenantId, isDeleted: false },
      select: { id: true, name: true, email: true, status: true, department: true, managerId: true },
    });

    if (!employee) {
      return res.status(404).json({ error: 'Active employee not found in tenant' });
    }
    if (employee.status === 'EXITED') {
      return res.status(409).json({ error: 'This employee has already been exited' });
    }

    const existing = await prisma.exitDetails.findUnique({ where: { userId: employeeId } });
    if (existing && existing.exitStatus !== 'COMPLETED') {
      return res.status(409).json({ error: 'An active exit process is already in progress for this employee', exitDetails: existing });
    }
    if (existing) {
      return res.status(409).json({ error: 'A completed exit already exists for this employment record' });
    }

    // Resolve dynamic hierarchy defaults
    const hierarchy = await resolveHierarchyOptionsForExit(tenantId, employeeId);
    const tenantUserIds = new Set(hierarchy.allEligibleUsers.map((u) => u.id));
    const userNameById = new Map(hierarchy.allEligibleUsers.map((u) => [u.id, u.name]));

    const overrideTasks = Array.isArray(body.tasks) ? body.tasks : [];
    const overrideByKey = new Map(overrideTasks.map((t) => [t.taskKey, t]));

    const resolvedTasks = hierarchy.defaultTasks.map((def) => {
      const ov = overrideByKey.get(def.taskKey) || {};
      const ownerId = ov.assignedOwnerId !== undefined ? ov.assignedOwnerId : def.assignedOwnerId;
      const approverId = ov.approvalAuthorityId !== undefined ? ov.approvalAuthorityId : def.approvalAuthorityId;

      if (ownerId && !tenantUserIds.has(ownerId)) {
        throw Object.assign(new Error(`Invalid owner selected for step ${def.stepNumber} (${def.title})`), { statusCode: 400 });
      }
      if (approverId && !tenantUserIds.has(approverId)) {
        throw Object.assign(new Error(`Invalid approval authority selected for step ${def.stepNumber}`), { statusCode: 400 });
      }

      const isOptionalInUnplanned =
        exitType === 'UNPLANNED' && ['KT_HANDOVER_PLAN', 'KT_HANDOVER_APPROVE', 'EXIT_INTERVIEW'].includes(def.taskKey)
          ? false
          : def.isRequired;

      return {
        stepNumber: def.stepNumber,
        taskKey: def.taskKey,
        title: ov.title || def.title,
        description: ov.description || def.description,
        assignedDepartmentId: ov.assignedDepartmentId ?? def.assignedDepartmentId,
        assignedDepartmentName: ov.assignedDepartmentName ?? def.assignedDepartmentName,
        assignedPosition: ov.assignedPosition || def.assignedPosition,
        assignedOwnerId: ownerId || null,
        assignedOwnerName: ownerId ? (userNameById.get(ownerId) || ov.assignedOwnerName || def.assignedOwnerName) : null,
        approvalAuthorityId: approverId || null,
        approvalAuthorityName: approverId ? (userNameById.get(approverId) || ov.approvalAuthorityName || def.approvalAuthorityName) : null,
        isRequired: ov.isRequired !== undefined ? Boolean(ov.isRequired) : isOptionalInUnplanned,
        actionType: def.actionType || 'INLINE',
        allowedActionRoles: def.allowedActionRoles ?? undefined,
        dependsOnTaskKeys: Array.isArray(def.dependsOnTaskKeys) ? def.dependsOnTaskKeys : undefined,
        dueDate: ov.dueDate ? new Date(ov.dueDate) : lwdDate,
      };
    });

    const created = await prisma.$transaction(async (tx) => {
      const exitRecord = await tx.exitDetails.create({
        data: {
          userId: employeeId,
          tenantId,
          exitType,
          resignationDate: resDate,
          lastWorkingDay: lwdDate,
          effectiveExitDate: exitType === 'UNPLANNED' ? new Date(body.effectiveExitDate || lwdDate) : null,
          exitReason,
          feedbackRemarks,
          noticePeriodDays,
          supportingDocs: Array.isArray(body.supportingDocs) ? body.supportingDocs : null,
          unplannedApprovalStatus: exitType === 'UNPLANNED' ? (body.requiresApproval === false ? 'APPROVED' : 'PENDING') : null,
          exitStatus: 'INITIATED',
          totalTasksCount: resolvedTasks.length,
          completedTasksCount: 0,
          progressPercent: 0,
        },
      });

      // Create 12 ExitTask rows
      for (const t of resolvedTasks) {
        await tx.exitTask.create({
          data: {
            tenantId,
            exitId: exitRecord.id,
            ...t,
            status: 'PENDING',
          },
        });
      }

      // Create legacy ExitClearance rows for existing modules
      await createInitialClearances(tx, exitRecord, employee);

      // Initialize IT Clearance checklist & Finance Settlement row
      await tx.exitItClearance.create({
        data: {
          tenantId,
          exitId: exitRecord.id,
          checklist: DEFAULT_IT_CHECKLIST,
          status: 'PENDING',
        },
      });

      await tx.exitSettlement.create({
        data: {
          tenantId,
          exitId: exitRecord.id,
          financeStatus: 'PENDING',
          paymentStatus: 'PENDING',
        },
      });

      await logExitTaskAuditTx(tx, {
        tenantId,
        exitId: exitRecord.id,
        action: 'CREATED',
        actor: req.user,
        newValue: { exitType, resignationDate: resDate, lastWorkingDay: lwdDate, exitReason },
        remarks: `${exitType} exit process initiated`,
      });

      return tx.exitDetails.findUnique({
        where: { id: exitRecord.id },
        include: FULL_EXIT_INCLUDE,
      });
    });

    // Notify employee & all assigned owners
    const ownerIds = resolvedTasks.map((t) => t.assignedOwnerId).filter(Boolean);
    await notifyExitParticipants({
      tenantId,
      exitId: created.id,
      recipientIds: [employeeId, ...ownerIds],
      senderId: req.user.id,
      type: 'EXIT_INITIATED',
      title: `Offboarding Initiated: ${employee.name}`,
      body: `${exitType === 'UNPLANNED' ? 'Unplanned' : 'Planned'} exit initiated for ${employee.name} (LWD: ${lwdDate.toISOString().slice(0, 10)}).`,
      event: 'exit_initiated',
      payload: { employeeId, employeeName: employee.name, exitType },
    });

    res.status(201).json({ message: 'Exit process initiated', exit: created });
  } catch (err) {
    next(err);
  }
}

// POST /api/exit/:exitId/unplanned-approval
// Approve or reject an unplanned exit without adding a separate workflow.
export async function decideUnplannedExit(req, res, next) {
  try {
    const { exitId } = req.params;
    const decision = String(req.body?.decision || '').toUpperCase();
    const reason = String(req.body?.reason || '').trim();
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be APPROVED or REJECTED' });
    }
    if (decision === 'REJECTED' && !reason) {
      return res.status(400).json({ error: 'A reason is required when rejecting an unplanned exit' });
    }

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { user: { select: { id: true, name: true, managerId: true } }, tasks: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    if (exit.exitType !== 'UNPLANNED') return res.status(409).json({ error: 'Only unplanned exits require this decision' });
    if (exit.unplannedApprovalStatus !== 'PENDING') {
      return res.status(409).json({ error: `Unplanned exit is already ${exit.unplannedApprovalStatus || 'DECIDED'}` });
    }
    const role = String(req.user.role || '').toUpperCase();
    if (!['SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'].includes(role)) {
      return res.status(403).json({ error: 'Only HR or authorized leadership can decide an unplanned exit' });
    }

    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      const row = await tx.exitDetails.update({
        where: { id: exitId },
        data: {
          unplannedApprovalStatus: decision,
          unplannedApprovedById: req.user.id,
          unplannedApprovedByName: req.user.name || req.user.email,
          unplannedApprovedAt: now,
          ...(decision === 'REJECTED' ? { feedbackRemarks: reason } : {}),
        },
        include: FULL_EXIT_INCLUDE,
      });
      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        action: decision === 'APPROVED' ? 'APPROVED' : 'REJECTED',
        actor: req.user,
        newValue: { unplannedApprovalStatus: decision, approvedAt: now.toISOString() },
        remarks: reason || `Unplanned exit ${decision.toLowerCase()}`,
      });
      return row;
    });

    await notifyExitParticipants({
      tenantId: req.tenantId,
      exitId,
      recipientIds: [exit.userId, exit.user?.managerId, ...exit.tasks.map((t) => t.assignedOwnerId)],
      senderId: req.user.id,
      type: `UNPLANNED_EXIT_${decision}`,
      title: `Unplanned exit ${decision.toLowerCase()}`,
      body: `The unplanned exit has been ${decision.toLowerCase()} by ${req.user.name || req.user.email}.${reason ? ` Reason: ${reason}` : ''}`,
      event: 'exit_clearance_updated',
      payload: { exitId, decision },
    });
    res.json({ message: `Unplanned exit ${decision.toLowerCase()}`, exit: visibleExit(updated, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/exit/:exitId/tasks/:taskId
// ─────────────────────────────────────────────────────────────────────────────
export async function updateExitTask(req, res, next) {
  try {
    const { exitId, taskId } = req.params;
    const { status, remarks, attachments } = req.body || {};

    const task = await prisma.exitTask.findFirst({
      where: { id: taskId, exitId, tenantId: req.tenantId },
      include: { exit: { include: { settlement: true } } },
    });
    if (!task) return res.status(404).json({ error: 'Exit task not found' });

    if (task.exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });
    const authCheck = canActorActOnExitTask(req.user, task.exit, task);
    if (!authCheck.allowed) {
      return res.status(403).json({ error: authCheck.reason });
    }

    const VALID = ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED'];
    const nextStatus = status ? String(status).toUpperCase() : task.status;
    if (!VALID.includes(nextStatus)) {
      return res.status(400).json({ error: `Invalid task status '${status}'` });
    }

    const isInlineTask =
      task.actionType === 'INLINE' ||
      ['KT_HANDOVER_APPROVE', 'PROJECT_HEAD_CLEARANCE'].includes(task.taskKey);
    if (nextStatus === 'COMPLETED' && status && !isInlineTask) {
      return res.status(409).json({ error: 'Complete the underlying operation to finish this task' });
    }
    if (status && nextStatus === 'COMPLETED' && Array.isArray(task.dependsOnTaskKeys) && task.dependsOnTaskKeys.length > 0) {
      const siblingTasks = await prisma.exitTask.findMany({
        where: { exitId, tenantId: req.tenantId, taskKey: { in: task.dependsOnTaskKeys } },
        select: { taskKey: true, title: true, status: true },
      });
      const pendingDeps = siblingTasks.filter((d) => d.status !== 'COMPLETED');
      if (pendingDeps.length > 0) {
        return res.status(400).json({
          error: `Complete prerequisite task(s) first: ${pendingDeps.map((d) => d.title).join(', ')}`,
        });
      }
    }
    if (status && nextStatus === 'COMPLETED' && task.taskKey === 'KT_HANDOVER_APPROVE') {
      const items = await prisma.exitHandoverItem.findMany({ where: { exitId, tenantId: req.tenantId }, select: { status: true } });
      if (!items.length || items.some(item => item.status !== 'COMPLETED')) return res.status(409).json({ error: 'Complete the handover items before approval' });
    }


    const result = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, task.exit);
      const updated = await tx.exitTask.update({
        where: { id: task.id, updatedAt: task.updatedAt },
        data: {
          status: nextStatus,
          ...(remarks !== undefined ? { remarks: String(remarks) } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          actedById: req.user.id,
          actedByName: req.user.name || req.user.email,
          completedAt: nextStatus === 'COMPLETED' ? new Date() : null,
          ...(nextStatus === 'COMPLETED' && authCheck.actingAs === 'APPROVAL_AUTHORITY'
            ? { approvedById: req.user.id, approvedByName: req.user.name || req.user.email, approvedAt: new Date() }
            : {}),
        },
      });

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: task.id,
        action: nextStatus === 'REJECTED' ? 'REJECTED' : 'STATUS_CHANGED',
        actor: req.user,
        previousValue: { status: task.status, remarks: task.remarks },
        newValue: { status: nextStatus, remarks: updated.remarks },
        remarks: remarks || null,
      });

      const progress = await recomputeExitProgressTx(tx, exitId);
      return { task: updated, progress };
    });

    await notifyExitParticipants({
      tenantId: req.tenantId,
      exitId,
      recipientIds: [task.exit.userId, task.assignedOwnerId, task.approvalAuthorityId],
      senderId: req.user.id,
      type: 'EXIT_TASK_UPDATED',
      title: `Step ${task.stepNumber} Updated: ${task.title}`,
      body: `${task.title} marked as ${nextStatus} by ${req.user.name || req.user.email}.`,
      event: 'exit_clearance_updated',
      payload: { taskId: task.id, taskKey: task.taskKey, status: nextStatus },
    });

    res.json({ message: 'Task updated', task: result.task, progress: { completedTasksCount: result.progress.completedTasksCount, totalTasksCount: result.progress.totalTasksCount, progressPercent: result.progress.progressPercent } });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/exit/:exitId/tasks/:taskId/reassign
// ─────────────────────────────────────────────────────────────────────────────
export async function reassignExitTask(req, res, next) {
  try {
    const { exitId, taskId } = req.params;
    const {
      assignedPosition,
      assignedDepartmentId,
      assignedDepartmentName,
      assignedOwnerId,
      approvalAuthorityId,
      isRequired,
      reason,
    } = req.body || {};

    const task = await prisma.exitTask.findFirst({
      where: { id: taskId, exitId, tenantId: req.tenantId },
      include: { exit: true },
    });
    if (!task) return res.status(404).json({ error: 'Exit task not found' });

    const role = String(req.user.role || '').toUpperCase();
    if (!isLeadershipRole(role) && task.approvalAuthorityId !== req.user.id) {
      return res.status(403).json({ error: 'Only authorized HR/Admin or task approval authority may reassign tasks' });
    }

    if (task.exit.exitStatus === 'COMPLETED' || task.status === 'COMPLETED') return res.status(409).json({ error: 'Completed assignments are historical records' });
    if (assignedOwnerId === task.exit.userId) {
      return res.status(400).json({ error: 'Cannot assign an offboarding clearance task to the exiting employee' });
    }

    let ownerName = task.assignedOwnerName;
    if (assignedOwnerId !== undefined) {
      if (assignedOwnerId) {
        const u = await prisma.tenantUser.findFirst({
          where: { id: assignedOwnerId, tenantId: req.tenantId, isDeleted: false },
          select: { id: true, name: true, email: true },
        });
        if (!u) return res.status(400).json({ error: 'New task owner not found in tenant' });
        ownerName = u.name || u.email;
      } else {
        ownerName = null;
      }
    }

    let approverName = task.approvalAuthorityName;
    if (approvalAuthorityId !== undefined) {
      if (approvalAuthorityId) {
        const u = await prisma.tenantUser.findFirst({
          where: { id: approvalAuthorityId, tenantId: req.tenantId, isDeleted: false },
          select: { id: true, name: true, email: true },
        });
        if (!u) return res.status(400).json({ error: 'Approval authority not found in tenant' });
        approverName = u.name || u.email;
      } else {
        approverName = null;
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, task.exit);
      const nextTask = await tx.exitTask.update({
        where: { id: task.id },
        data: {
          ...(assignedPosition !== undefined ? { assignedPosition: String(assignedPosition) } : {}),
          ...(assignedDepartmentId !== undefined ? { assignedDepartmentId } : {}),
          ...(assignedDepartmentName !== undefined ? { assignedDepartmentName } : {}),
          ...(assignedOwnerId !== undefined ? { assignedOwnerId: assignedOwnerId || null, assignedOwnerName: ownerName } : {}),
          ...(approvalAuthorityId !== undefined ? { approvalAuthorityId: approvalAuthorityId || null, approvalAuthorityName: approverName } : {}),
          ...(isRequired !== undefined ? { isRequired: Boolean(isRequired) } : {}),
        },
      });

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: task.id,
        action: 'REASSIGNED',
        actor: req.user,
        previousValue: {
          assignedPosition: task.assignedPosition,
          assignedOwnerId: task.assignedOwnerId,
          assignedOwnerName: task.assignedOwnerName,
        },
        newValue: {
          assignedPosition: nextTask.assignedPosition,
          assignedOwnerId: nextTask.assignedOwnerId,
          assignedOwnerName: nextTask.assignedOwnerName,
        },
        remarks: reason || 'Task reassigned',
      });

      await recomputeExitProgressTx(tx, exitId);
      return nextTask;
    });

    await notifyExitParticipants({
      tenantId: req.tenantId,
      exitId,
      recipientIds: [updated.assignedOwnerId, updated.approvalAuthorityId],
      senderId: req.user.id,
      type: 'EXIT_TASK_REASSIGNED',
      title: `Task Assigned: ${updated.title}`,
      body: `You have been assigned "${updated.title}" (${updated.assignedPosition}).`,
      event: 'exit_clearance_updated',
      payload: { taskId: updated.id, reassignedTo: updated.assignedOwnerId },
    });

    res.json({ message: 'Task reassigned', task: updated });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// KT / HANDOVER PLAN (Steps 1 & 2)
// ─────────────────────────────────────────────────────────────────────────────
export async function addHandoverItem(req, res, next) {
  try {
    const { exitId } = req.params;
    const { areaTitle, description, handoverToId, handoverToName, targetDate, attachments } = req.body || {};
    if (!areaTitle || (!handoverToId && !handoverToName)) {
      return res.status(400).json({ error: 'Handover area/task title and handover owner are required' });
    }

    const exit = await prisma.exitDetails.findFirst({ where: { id: exitId, tenantId: req.tenantId } });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    const plan = await prisma.exitTask.findFirst({ where: { tenantId: req.tenantId, exitId, taskKey: 'KT_HANDOVER_PLAN' } });
    if (!plan) return res.status(409).json({ error: 'Required exit task is missing' });
    const authority = canActorActOnExitTask(req.user, exit, plan);
    if (!authority.allowed) return res.status(403).json({ error: authority.reason });
    const count = await prisma.exitHandoverItem.count({ where: { exitId } });
    const item = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      await validateHandoverRecipient(tx, req.tenantId, handoverToId);
      const created = await tx.exitHandoverItem.create({
        data: {
          tenantId: req.tenantId,
          exitId,
          areaTitle: String(areaTitle).trim(),
          description: description ? String(description).trim() : null,
          handoverToId: handoverToId || null,
          handoverToName: String(handoverToName || 'Assigned Owner').trim(),
          targetDate: targetDate ? new Date(targetDate) : null,
          status: 'PENDING',
          attachments: attachments ?? undefined,
          sortOrder: count + 1,
        },
      });
      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        action: 'HANDOVER_UPDATED',
        actor: req.user,
        newValue: { areaTitle: created.areaTitle, handoverToName: created.handoverToName },
        remarks: `Added KT handover task: ${created.areaTitle}`,
      });
      return created;
    });

    res.status(201).json({ item });
  } catch (err) {
    next(err);
  }
}

export async function updateHandoverItem(req, res, next) {
  try {
    const { exitId, itemId } = req.params;
    const { status, employeeConfirmed, remarks, attachments, areaTitle, targetDate, handoverToName, handoverToId } = req.body || {};

    const item = await prisma.exitHandoverItem.findFirst({
      where: { id: itemId, exitId, tenantId: req.tenantId },
      include: { exit: { include: { tasks: true } } },
    });
    if (!item) return res.status(404).json({ error: 'Handover item not found' });
    if (item.exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });
    const plan = item.exit.tasks.find(t => t.taskKey === 'KT_HANDOVER_PLAN');
    if (!plan) return res.status(409).json({ error: 'Required exit task is missing' });
    const confirming = employeeConfirmed !== undefined;
    const permitted = confirming
      ? req.user.id === item.exit.userId && typeof employeeConfirmed === 'boolean' && Object.keys(req.body).length === 1
      : canActorActOnExitTask(req.user, item.exit, plan).allowed;
    if (!permitted) return res.status(403).json({ error: 'Handover update is outside your responsibility' });

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, item.exit);
      await validateHandoverRecipient(tx, req.tenantId, handoverToId);
      const nextItem = await tx.exitHandoverItem.update({
        where: { id: item.id },
        data: {
          ...(status !== undefined ? { status: String(status).toUpperCase() } : {}),
          ...(employeeConfirmed !== undefined ? { employeeConfirmed: Boolean(employeeConfirmed) } : {}),
          ...(remarks !== undefined ? { remarks: String(remarks) } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          ...(areaTitle !== undefined ? { areaTitle: String(areaTitle) } : {}),
          ...(handoverToId !== undefined ? { handoverToId: handoverToId || null } : {}),
          ...(handoverToName !== undefined ? { handoverToName: String(handoverToName) } : {}),
          ...(targetDate !== undefined ? { targetDate: targetDate ? new Date(targetDate) : null } : {}),
        },
      });
      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        action: 'HANDOVER_UPDATED',
        actor: req.user,
        previousValue: { status: item.status, employeeConfirmed: item.employeeConfirmed },
        newValue: { status: nextItem.status, employeeConfirmed: nextItem.employeeConfirmed },
        remarks: remarks || `Updated handover item: ${nextItem.areaTitle}`,
      });
      return nextItem;
    });

    res.json({ item: updated });
  } catch (err) {
    next(err);
  }
}

export async function confirmRelievingDateAndPlan(req, res, next) {
  try {
    const { exitId } = req.params;
    const { confirmedRelievingDate, employeeAgreed, remarks, markCompleted, attachments } = req.body || {};

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { tasks: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    const step1 = exit.tasks.find((t) => t.taskKey === 'KT_HANDOVER_PLAN');
    const isSelf = req.user.id === exit.userId;

    if (markCompleted && isSelf) {
      return res.status(403).json({ error: 'Only reporting manager or HR can mark KT Plan completed' });
    }
    if (!step1) return res.status(409).json({ error: 'Required exit task is missing' });
    if (isSelf && (typeof employeeAgreed !== 'boolean' || Object.keys(req.body).length !== 1)) return res.status(403).json({ error: 'Only employee acknowledgement is permitted' });
    if (!isSelf && employeeAgreed !== undefined) return res.status(403).json({ error: 'Only the employee may acknowledge the date' });
    if (isSelf && employeeAgreed && !exit.confirmedRelievingDate) return res.status(409).json({ error: 'A confirmed date is required for acknowledgement' });
    if (markCompleted && (!(confirmedRelievingDate || exit.confirmedRelievingDate) || !await prisma.exitHandoverItem.count({ where: { exitId, tenantId: req.tenantId } }))) return res.status(409).json({ error: 'A dated handover plan with items is required' });
    if (!isSelf) {
      const check = canActorActOnExitTask(req.user, exit, step1);
      if (!check.allowed) return res.status(403).json({ error: check.reason });
    }

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      await tx.exitDetails.update({
        where: { id: exitId },
        data: {
          ...(confirmedRelievingDate ? { confirmedRelievingDate: new Date(confirmedRelievingDate), ...(new Date(confirmedRelievingDate).getTime() !== exit.confirmedRelievingDate?.getTime() ? { relievingDateConfirmedByEmp: false, relievingDateConfirmedAt: null } : {}) } : {}),
          ...(employeeAgreed !== undefined
            ? {
                relievingDateConfirmedByEmp: Boolean(employeeAgreed),
                relievingDateConfirmedAt: employeeAgreed ? new Date() : null,
              }
            : {}),
        },
      });

      if (!isSelf) {
        await tx.exitTask.update({
          where: { id: step1.id },
          data: {
            ...(remarks !== undefined ? { remarks: String(remarks) } : {}),
            ...(attachments !== undefined ? { attachments } : {}),
            status: markCompleted ? 'COMPLETED' : 'IN_PROGRESS',
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            ...(markCompleted ? { completedAt: new Date() } : {}),
          },
        });
      }

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step1?.id || null,
        action: markCompleted ? 'STATUS_CHANGED' : 'COMMENTED',
        actor: req.user,
        newValue: { confirmedRelievingDate, employeeAgreed, markCompleted: Boolean(markCompleted) },
        remarks: remarks || 'Updated KT plan & relieving date confirmation',
      });

      await recomputeExitProgressTx(tx, exitId);
      return tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
    });

    emitToTenant(req.tenantId, 'exit_clearance_updated', { exitId });
    res.json({ exit: visibleExit(updated, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 5: EXIT INTERVIEW
// ─────────────────────────────────────────────────────────────────────────────
export async function saveExitInterview12Step(req, res, next) {
  try {
    const { exitId } = req.params;
    const b = req.body || {};

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { tasks: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    const step5 = exit.tasks.find((t) => t.taskKey === 'EXIT_INTERVIEW');
    if (!step5) return res.status(409).json({ error: 'Required exit task is missing' });
    {
      const check = canActorActOnExitTask(req.user, exit, step5);
      if (!check.allowed) return res.status(403).json({ error: check.reason });
    }

    const nextStatus = String(b.status || 'COMPLETED').toUpperCase() === 'DRAFT' ? 'DRAFT' : 'COMPLETED';
    if (nextStatus === 'COMPLETED' && ![b.whatWorkedWell, b.areasToImprove, b.reasonForLeaving, b.remarks, b.suggestions, b.experienceRating].some(value => String(value ?? '').trim())) return res.status(400).json({ error: 'Record interview feedback before completion' });

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      await tx.exitInterview.upsert({
        where: { exitId },
        update: {
          conductedById: req.user.id,
          conductedByName: req.user.name || req.user.email,
          interviewDate: b.interviewDate ? new Date(b.interviewDate) : new Date(),
          durationMinutes: b.durationMinutes != null ? Number(b.durationMinutes) : null,
          mode: b.mode || null,
          experienceRating: b.experienceRating != null ? Number(b.experienceRating) : null,
          rehireEligibility: b.rehireEligibility || null,
          whatWorkedWell: b.whatWorkedWell || null,
          areasToImprove: b.areasToImprove || null,
          reasonForLeaving: b.reasonForLeaving || null,
          suggestions: b.suggestions || null,
          remarks: b.remarks || null,
          attachments: b.attachments ?? undefined,
          status: nextStatus,
        },
        create: {
          tenantId: req.tenantId,
          exitId,
          conductedById: req.user.id,
          conductedByName: req.user.name || req.user.email,
          interviewDate: b.interviewDate ? new Date(b.interviewDate) : new Date(),
          durationMinutes: b.durationMinutes != null ? Number(b.durationMinutes) : null,
          mode: b.mode || null,
          experienceRating: b.experienceRating != null ? Number(b.experienceRating) : null,
          rehireEligibility: b.rehireEligibility || null,
          whatWorkedWell: b.whatWorkedWell || null,
          areasToImprove: b.areasToImprove || null,
          reasonForLeaving: b.reasonForLeaving || null,
          suggestions: b.suggestions || null,
          remarks: b.remarks || null,
          attachments: b.attachments ?? undefined,
          status: nextStatus,
        },
      });

      await tx.exitDetails.update({
        where: { id: exitId },
        data: {
          exitInterviewDate: b.interviewDate ? new Date(b.interviewDate) : new Date(),
          exitInterviewConductedBy: req.user.name || req.user.email,
          exitInterviewNotes: b.remarks || b.whatWorkedWell || null,
        },
      });

      if (step5) {
        await tx.exitTask.update({
          where: { id: step5.id },
          data: {
            status: nextStatus === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS',
            remarks: b.remarks || step5.remarks,
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            ...(nextStatus === 'COMPLETED' ? { completedAt: new Date() } : {}),
          },
        });
      }

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step5?.id || null,
        action: 'STATUS_CHANGED',
        actor: req.user,
        newValue: { interviewStatus: nextStatus, experienceRating: b.experienceRating },
        remarks: `Exit interview saved (${nextStatus})`,
      });

      await recomputeExitProgressTx(tx, exitId);
      return tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
    });

    emitToTenant(req.tenantId, 'exit_clearance_updated', { exitId });
    res.json({ exit: visibleExit(updated, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEPS 6 & 7: REPORTING MANAGER FEEDBACK & HR FEEDBACK (Separate Storage & RBAC)
// ─────────────────────────────────────────────────────────────────────────────
export async function submitExitFeedback(req, res, next) {
  try {
    const { exitId, feedbackType } = req.params;
    const type = String(feedbackType || '').toUpperCase();
    if (!['MANAGER', 'HR'].includes(type)) {
      return res.status(400).json({ error: "feedbackType must be 'manager' or 'hr'" });
    }

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { user: { select: { id: true, managerId: true, name: true } }, tasks: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    if (req.user.id === exit.userId) {
      return res.status(403).json({ error: 'Employees cannot submit manager or HR exit assessments for themselves' });
    }

    const role = String(req.user.role || '').toUpperCase();
    const taskKey = type === 'MANAGER' ? 'MANAGER_FEEDBACK' : 'HR_FEEDBACK';
    const step = exit.tasks.find((t) => t.taskKey === taskKey);

    const authority = canActorActOnExitTask(req.user, exit, step);
    if (!authority.allowed) return res.status(403).json({ error: authority.reason });
    if (type === 'HR' && !isLeadershipRole(role)) {
      return res.status(403).json({ error: 'Only authorized HR or Leadership can submit HR feedback' });
    }
    if (type === 'MANAGER') {
      const isMgr = exit.user?.managerId === req.user.id || step?.assignedOwnerId === req.user.id;
      if (!isMgr && !isLeadershipRole(role)) {
        return res.status(403).json({ error: 'Only the assigned Reporting Manager or authorized oversight can submit Manager feedback' });
      }
    }

    const b = req.body || {};
    if (!b.feedbackText || !String(b.feedbackText).trim()) {
      return res.status(400).json({ error: 'Feedback text is required' });
    }
    if (!b.confirmedTrue) {
      return res.status(400).json({ error: 'Confirmation checkbox must be checked before submission' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      await tx.exitFeedback.upsert({
        where: { exitId_feedbackType: { exitId, feedbackType: type } },
        update: {
          submittedById: req.user.id,
          submittedByName: req.user.name || req.user.email,
          ratings: b.ratings || {},
          overallConduct: b.overallConduct || null,
          positiveConductTags: b.positiveConductTags || [],
          negativeConductTags: b.negativeConductTags || [],
          rehireEligibility: b.rehireEligibility || null,
          feedbackText: String(b.feedbackText).trim(),
          attachmentUrl: b.attachmentUrl || null,
          attachmentName: b.attachmentName || null,
          confirmedTrue: true,
          submittedAt: new Date(),
        },
        create: {
          tenantId: req.tenantId,
          exitId,
          feedbackType: type,
          submittedById: req.user.id,
          submittedByName: req.user.name || req.user.email,
          ratings: b.ratings || {},
          overallConduct: b.overallConduct || null,
          positiveConductTags: b.positiveConductTags || [],
          negativeConductTags: b.negativeConductTags || [],
          rehireEligibility: b.rehireEligibility || null,
          feedbackText: String(b.feedbackText).trim(),
          attachmentUrl: b.attachmentUrl || null,
          attachmentName: b.attachmentName || null,
          confirmedTrue: true,
          submittedAt: new Date(),
        },
      });

      if (step) {
        await tx.exitTask.update({
          where: { id: step.id },
          data: {
            status: 'COMPLETED',
            remarks: String(b.feedbackText).trim().slice(0, 500),
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            completedAt: new Date(),
          },
        });
      }

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step?.id || null,
        action: 'STATUS_CHANGED',
        actor: req.user,
        newValue: { feedbackType: type, rehireEligibility: b.rehireEligibility, overallConduct: b.overallConduct },
        remarks: `${type} feedback submitted`,
      });

      await recomputeExitProgressTx(tx, exitId);
      return tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
    });

    emitToTenant(req.tenantId, 'exit_clearance_updated', { exitId });
    res.json({ exit: visibleExit(updated, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 3: IT CLEARANCE CHECKLIST & ACCESS REVOCATION
// ─────────────────────────────────────────────────────────────────────────────
export async function updateItClearance(req, res, next) {
  try {
    const { exitId } = req.params;
    const b = req.body || {};

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { tasks: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    const step3 = exit.tasks.find((t) => t.taskKey === 'IT_CLEARANCE');
    if (!step3) return res.status(409).json({ error: 'Required exit task is missing' });
    {
      const check = canActorActOnExitTask(req.user, exit, step3);
      if (!check.allowed) return res.status(403).json({ error: check.reason });
    }

    const nextStatus = ['PENDING', 'IN_PROGRESS', 'COMPLETED'].includes(String(b.status || '').toUpperCase())
      ? String(b.status).toUpperCase()
      : 'COMPLETED';

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      if (nextStatus === 'COMPLETED' && (!Array.isArray(b.checklist) || !DEFAULT_IT_CHECKLIST.every(required => b.checklist.some(item => item?.key === required.key && item.completed === true)))) throw Object.assign(new Error('Complete all required IT checklist items'), { statusCode: 409 });
      await tx.exitItClearance.upsert({
        where: { exitId },
        update: {
          ...(b.checklist !== undefined ? { checklist: b.checklist } : {}),
          ...(b.revokedApps !== undefined ? { revokedApps: b.revokedApps } : {}),
          ...(b.remarks !== undefined ? { remarks: String(b.remarks) } : {}),
          responsibleId: req.user.id,
          responsibleName: req.user.name || req.user.email,
          revokedAt: nextStatus === 'COMPLETED' ? new Date() : null,
          status: nextStatus,
        },
        create: {
          tenantId: req.tenantId,
          exitId,
          checklist: b.checklist || DEFAULT_IT_CHECKLIST,
          revokedApps: b.revokedApps || [],
          remarks: b.remarks || null,
          responsibleId: req.user.id,
          responsibleName: req.user.name || req.user.email,
          revokedAt: nextStatus === 'COMPLETED' ? new Date() : null,
          status: nextStatus,
        },
      });

      if (step3) {
        await tx.exitTask.update({
          where: { id: step3.id },
          data: {
            status: nextStatus,
            remarks: b.remarks || step3.remarks,
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            completedAt: nextStatus === 'COMPLETED' ? new Date() : null,
          },
        });
      }

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step3?.id || null,
        action: 'STATUS_CHANGED',
        actor: req.user,
        newValue: { status: nextStatus, revokedApps: b.revokedApps },
        remarks: b.remarks || `IT clearance updated (${nextStatus})`,
      });

      await recomputeExitProgressTx(tx, exitId);
      return tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
    });

    emitToTenant(req.tenantId, 'exit_clearance_updated', { exitId });
    res.json({ exit: visibleExit(updated, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 9: LOCK ACCESS, TERMINATE ACTIVE SESSIONS/SOCKETS & RELEASE LICENSE
// ─────────────────────────────────────────────────────────────────────────────
export async function blockAccessAndReleaseLicense12Step(req, res, next) {
  try {
    const { exitId } = req.params;
    const { remarks } = req.body || {};

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { user: true, tasks: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    if (req.user.id === exit.userId) {
      return res.status(403).json({ error: 'Employees cannot block/release their own access' });
    }

    const step9 = exit.tasks.find((t) => t.taskKey === 'LOCK_ACCESS_RELEASE_LICENSE');
    if (!step9) return res.status(409).json({ error: 'Required exit task is missing' });
    {
      const check = canActorActOnExitTask(req.user, exit, step9);
      if (!check.allowed) return res.status(403).json({ error: check.reason });
    }

    // Ensure prerequisite clearances (KT Plan, KT Approve, IT Clearance) are done before blocking access
    const preBlockRequired = exit.tasks.filter(
      (t) => t.isRequired && ['KT_HANDOVER_PLAN', 'KT_HANDOVER_APPROVE', 'IT_CLEARANCE'].includes(t.taskKey) && t.status !== 'COMPLETED'
    );
    if (preBlockRequired.length > 0 && !req.body?.overrideReason) {
      return res.status(400).json({
        error: `Complete prerequisite clearances first: ${preBlockRequired.map((t) => t.title).join(', ')}`,
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      const revRes = await revokeEmployeeSessionsAndSocketsTx(tx, {
        tenantId: req.tenantId,
        userId: exit.userId,
        actorId: req.user.id,
        reason: remarks || 'Access locked & license released during offboarding',
      });

      const now = new Date();
      await tx.exitDetails.update({
        where: { id: exitId },
        data: { accessBlockedAt: now, accessBlockedBy: req.user.id },
      });

      await tx.exitItClearance.upsert({
        where: { exitId },
        update: {
          sessionsTerminatedCount: { increment: revRes.sessionsTerminatedCount },
          revokedAt: now,
          responsibleId: req.user.id,
          responsibleName: req.user.name || req.user.email,
        },
        create: {
          tenantId: req.tenantId,
          exitId,
          checklist: DEFAULT_IT_CHECKLIST,
          sessionsTerminatedCount: revRes.sessionsTerminatedCount,
          revokedAt: now,
          responsibleId: req.user.id,
          responsibleName: req.user.name || req.user.email,
          status: 'COMPLETED',
        },
      });

      if (step9) {
        await tx.exitTask.update({
          where: { id: step9.id },
          data: {
            status: 'COMPLETED',
            remarks: remarks || 'Portal access blocked and license released',
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            completedAt: now,
          },
        });
      }

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step9?.id || null,
        action: 'ACCESS_REVOKED',
        actor: req.user,
        newValue: { sessionsTerminatedCount: revRes.sessionsTerminatedCount, status: 'EXITED' },
        remarks: remarks || 'Portal access revoked and license released',
      });

      await recomputeExitProgressTx(tx, exitId);
      const refreshed = await tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
      return { exit: refreshed, sessionsTerminatedCount: revRes.sessionsTerminatedCount };
    });

    emitToTenant(req.tenantId, 'exit_access_blocked', { exitId, userId: exit.userId });
    emitToTenant(req.tenantId, 'employee_status_updated', { userId: exit.userId, status: 'EXITED' });
    emitToTenant(req.tenantId, 'LICENSE_CAPACITY_UPDATED', { tenantId: req.tenantId });

    res.json({
      message: 'Access revoked, active sessions terminated, and license released',
      ...result,
      exit: visibleExit(result.exit, req.user),
    });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 10: FINANCE CLEARANCE & FULL & FINAL SETTLEMENT
// ─────────────────────────────────────────────────────────────────────────────
export async function getExitSettlement(req, res, next) {
  try {
    const { exitId } = req.params;
    const settlement = await prisma.exitSettlement.findFirst({
      where: { exitId, tenantId: req.tenantId },
    });
    if (!settlement) return res.status(404).json({ error: 'Settlement record not found' });
    res.json({ settlement });
  } catch (err) {
    next(err);
  }
}

export async function updateExitSettlement(req, res, next) {
  try {
    const { exitId } = req.params;
    const b = req.body || {};

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { tasks: true, settlement: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    const authority = canActorActOnExitTask(req.user, exit, exit.tasks.find(t => t.taskKey === 'CLEAR_DUES'));
    if (!authority.allowed) return res.status(403).json({ error: authority.reason });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    if (req.user.id === exit.userId) {
      return res.status(403).json({ error: 'Employees cannot approve or modify their own settlement' });
    }

    const role = String(req.user.role || '').toUpperCase();
    const step10 = exit.tasks.find((t) => t.taskKey === 'CLEAR_DUES');
    if (role !== 'FINANCE' && !isLeadershipRole(role) && step10?.assignedOwnerId !== req.user.id) {
      return res.status(403).json({ error: 'Only Finance or authorized leadership may update settlement details' });
    }

    // Server-side validated & computed F&F figures
    const hasComponentBreakdown = [
      'pendingSalary',
      'unpaidSalary',
      'leaveEncashment',
      'salaryAdjustments',
      'deductions',
      'advancesRecoveries',
      'otherPayable',
      'otherRecoverable',
    ].some((k) => b[k] !== undefined);

    let totals;
    if (hasComponentBreakdown) {
      totals = computeAndValidateSettlement({
        pendingSalary: b.pendingSalary ?? exit.settlement?.pendingSalary ?? 0,
        unpaidSalary: b.unpaidSalary ?? exit.settlement?.unpaidSalary ?? 0,
        leaveEncashment: b.leaveEncashment ?? exit.settlement?.leaveEncashment ?? 0,
        salaryAdjustments: b.salaryAdjustments ?? exit.settlement?.salaryAdjustments ?? 0,
        deductions: b.deductions ?? exit.settlement?.deductions ?? 0,
        advancesRecoveries: b.advancesRecoveries ?? exit.settlement?.advancesRecoveries ?? 0,
        otherPayable: b.otherPayable ?? exit.settlement?.otherPayable ?? 0,
        otherRecoverable: b.otherRecoverable ?? exit.settlement?.otherRecoverable ?? 0,
      });
    } else {
      // Allow direct net settlement entry while still validating non-negative number
      const directAmt = Number(b.finalPayableAmount ?? exit.settlement?.finalPayableAmount ?? 0);
      if (!Number.isFinite(directAmt) || directAmt < 0) {
        return res.status(400).json({ error: 'Settlement amount must be a valid non-negative number' });
      }
      totals = {
        pendingSalary: directAmt,
        unpaidSalary: 0,
        leaveEncashment: 0,
        salaryAdjustments: 0,
        deductions: 0,
        advancesRecoveries: 0,
        otherPayable: 0,
        otherRecoverable: 0,
        grossPayable: directAmt,
        totalDeductions: 0,
        finalPayableAmount: Math.round(directAmt * 100) / 100,
      };
    }

    const finStatus = String(b.financeStatus || 'CLEARED').toUpperCase();
    if (!['PENDING', 'CLEARED', 'RETURNED', 'REJECTED'].includes(finStatus)) {
      return res.status(400).json({ error: `Invalid financeStatus '${finStatus}'` });
    }

    const existingHistory = Array.isArray(exit.settlement?.calculationHistory)
      ? exit.settlement.calculationHistory
      : [];
    const historyEntry = {
      timestamp: new Date().toISOString(),
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
      financeStatus: finStatus,
      ...totals,
      settlementReferenceNo: b.settlementReferenceNo || exit.settlement?.settlementReferenceNo || null,
    };

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      await tx.exitSettlement.upsert({
        where: { exitId },
        update: {
          ...totals,
          settlementReferenceNo: b.settlementReferenceNo ?? exit.settlement?.settlementReferenceNo ?? null,
          clearanceDate: b.clearanceDate ? new Date(b.clearanceDate) : finStatus === 'CLEARED' ? new Date() : null,
          financeStatus: finStatus,
          paymentMode: b.paymentMode ?? exit.settlement?.paymentMode ?? null,
          paymentStatus: b.paymentStatus || (finStatus === 'CLEARED' ? 'PROCESSED' : 'PENDING'),
          paymentDate: b.paymentDate ? new Date(b.paymentDate) : null,
          remarks: b.remarks ?? exit.settlement?.remarks ?? null,
          supportingDocs: b.supportingDocs ?? exit.settlement?.supportingDocs ?? undefined,
          approvedById: finStatus === 'CLEARED' ? req.user.id : null,
          approvedByName: finStatus === 'CLEARED' ? (req.user.name || req.user.email) : null,
          approvedAt: finStatus === 'CLEARED' ? new Date() : null,
          calculationHistory: [...existingHistory, historyEntry],
        },
        create: {
          tenantId: req.tenantId,
          exitId,
          ...totals,
          settlementReferenceNo: b.settlementReferenceNo || null,
          clearanceDate: b.clearanceDate ? new Date(b.clearanceDate) : finStatus === 'CLEARED' ? new Date() : null,
          financeStatus: finStatus,
          paymentMode: b.paymentMode || null,
          paymentStatus: b.paymentStatus || (finStatus === 'CLEARED' ? 'PROCESSED' : 'PENDING'),
          paymentDate: b.paymentDate ? new Date(b.paymentDate) : null,
          remarks: b.remarks || null,
          supportingDocs: b.supportingDocs ?? undefined,
          approvedById: finStatus === 'CLEARED' ? req.user.id : null,
          approvedByName: finStatus === 'CLEARED' ? (req.user.name || req.user.email) : null,
          approvedAt: finStatus === 'CLEARED' ? new Date() : null,
          calculationHistory: [historyEntry],
        },
      });

      if (step10) {
        const taskStatus = finStatus === 'CLEARED' ? 'COMPLETED' : finStatus === 'REJECTED' ? 'REJECTED' : 'IN_PROGRESS';
        await tx.exitTask.update({
          where: { id: step10.id },
          data: {
            status: taskStatus,
            remarks: b.remarks || step10.remarks,
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            completedAt: taskStatus === 'COMPLETED' ? new Date() : null,
          },
        });
      }

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step10?.id || null,
        action: 'SETTLEMENT_UPDATED',
        actor: req.user,
        newValue: { financeStatus: finStatus, finalPayableAmount: totals.finalPayableAmount, settlementReferenceNo: b.settlementReferenceNo },
        remarks: b.remarks || `Finance settlement ${finStatus}`,
      });

      await recomputeExitProgressTx(tx, exitId);
      return tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
    });

    await notifyExitParticipants({
      tenantId: req.tenantId,
      exitId,
      recipientIds: [exit.userId],
      senderId: req.user.id,
      type: 'EXIT_SETTLEMENT_UPDATED',
      title: `Finance Settlement ${finStatus}`,
      body: `F&F Settlement status updated to ${finStatus} (Amount: ₹${totals.finalPayableAmount.toLocaleString('en-IN')}).`,
      event: 'exit_clearance_updated',
      payload: { financeStatus: finStatus },
    });

    res.json({ exit: visibleExit(updated, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 8: ISSUE RELIEVING LETTER (Document Template OR Custom Upload)
// ─────────────────────────────────────────────────────────────────────────────
export async function sendRelievingLetter12Step(req, res, next) {
  try {
    const { exitId } = req.params;
    const { templateId, customFileUrl, customFileName, recipientEmail, messageHtml } = req.body || {};

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { user: true, tasks: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    const authority = canActorActOnExitTask(req.user, exit, exit.tasks.find(t => t.taskKey === 'RELIEVING_LETTER'));
    if (!authority.allowed) return res.status(403).json({ error: authority.reason });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    const role = String(req.user.role || '').toUpperCase();
    if (!isLeadershipRole(role)) {
      return res.status(403).json({ error: 'Only authorized HR or Leadership can issue the relieving letter' });
    }

    let letterUrl = customFileUrl || exit.relievingLetterUrl;
    let letterName = customFileName || `Relieving_Letter_${(exit.user?.name || 'Employee').replace(/\s+/g, '_')}.pdf`;

    if (!customFileUrl) {
      letterUrl = await generateDocumentUrlFromTemplate({
        tenantId: req.tenantId,
        exit,
        currentUser: req.user,
        documentType: 'RELIEVING_LETTER',
        templateId,
        fileNamePrefix: 'relieving',
        fallbackGenerator: (tenant) => generateRelievingLetter({ employee: exit.user, exitDetails: exit, tenant }),
      });
    }

    const tenant = await prisma.tenant.findUnique({ where: { id: req.tenantId }, select: { companyName: true } });
    const toEmail = recipientEmail || exit.user?.personalEmail || exit.user?.email;
    const step8 = exit.tasks.find((t) => t.taskKey === 'RELIEVING_LETTER');

    const attachments = await buildAttachments(
      letterUrl ? [{ url: letterUrl, filename: letterName }] : []
    );
    if (attachments.length === 0) {
      return res.status(400).json({
        error: 'Relieving letter PDF file could not be generated or located on disk. Email was not sent.',
      });
    }

    if (!toEmail) {
      return res.status(400).json({ error: 'Employee email address is required to send the relieving letter.' });
    }

    const dispatch = await reserveDispatch(exit, req.user, 'relieving', letterName, letterUrl, toEmail);
    const mailResult = await sendMail({
      to: toEmail,
      fromName: tenant?.companyName ? `${tenant.companyName} via Karyam` : 'Karyam HR',
      subject: `Relieving Letter — ${exit.user?.name || 'Employee'}`,
      html: messageHtml || `<p>Dear ${exit.user?.name || 'Employee'},</p><p>Please find your Relieving Letter attached.</p>`,
      text: `Relieving Letter for ${exit.user?.name || 'Employee'} is attached.`,
      event: 'EXIT_RELIEVING_LETTER',
      attachments,
    });

    if (mailResult.status !== 'SENT' || mailResult.providerMessageId?.startsWith('sim_')) {
      await prisma.exitDocumentDispatch.update({ where: { id: dispatch.id }, data: { status: 'FAILED', failureReason: mailResult.error || 'Delivery failed' } });
      return res.status(502).json({
        error: `Relieving letter email delivery failed: ${mailResult.error || 'SMTP error'}`,
      });
    }

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit, dispatch.id);
      await tx.exitDocumentDispatch.update({ where: { id: dispatch.id, status: 'SENDING' }, data: { status: 'SENT', emailMessageId: mailResult.messageId, customMessage: messageHtml || null } });
      await tx.exitDetails.update({
        where: { id: exitId },
        data: { relievingLetterUrl: letterUrl },
      });

      if (step8) {
        await tx.exitTask.update({
          where: { id: step8.id },
          data: {
            status: 'COMPLETED',
            remarks: `Relieving letter sent to ${toEmail || 'employee'}`,
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            completedAt: new Date(),
          },
        });
      }

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step8?.id || null,
        action: 'LETTER_SENT',
        actor: req.user,
        newValue: { documentType: 'relieving', letterUrl, recipientEmail: toEmail },
        remarks: `Relieving letter dispatched to ${toEmail}`,
      });

      await recomputeExitProgressTx(tx, exitId);
      return tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
    });

    await notifyExitParticipants({
      tenantId: req.tenantId,
      exitId,
      recipientIds: [exit.userId],
      senderId: req.user.id,
      type: 'EXIT_RELIEVING_SENT',
      title: 'Relieving Letter Issued',
      body: 'Your Relieving Letter has been issued and dispatched.',
      event: 'exit_documents_sent',
      payload: { documentType: 'relieving', letterUrl },
    });

    res.json({ message: 'Relieving letter sent', relievingLetterUrl: letterUrl, exit: visibleExit(updated, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 11: SEND FINAL SETTLEMENT (F&F) & EXPERIENCE LETTER
// ─────────────────────────────────────────────────────────────────────────────
export async function sendFinalDocuments12Step(req, res, next) {
  try {
    const { exitId } = req.params;
    const {
      experienceTemplateId,
      customExperienceUrl,
      customExperienceName,
      fnfTemplateId,
      customFnfUrl,
      customFnfName,
      recipientEmail,
      messageHtml,
    } = req.body || {};

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { user: true, tasks: true, settlement: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    const authority = canActorActOnExitTask(req.user, exit, exit.tasks.find(t => t.taskKey === 'RELEASE_FNF_EXPERIENCE'));
    if (!authority.allowed) return res.status(403).json({ error: authority.reason });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    const role = String(req.user.role || '').toUpperCase();
    if (!isLeadershipRole(role)) {
      return res.status(403).json({ error: 'Only authorized HR or Leadership can send final settlement & experience documents' });
    }

    const duesTask = exit.tasks.find((t) => t.taskKey === 'CLEAR_DUES');
    if (duesTask?.isRequired && exit.settlement?.financeStatus !== 'CLEARED' ) {
      return res.status(400).json({ error: 'Finance clearance (Clear Dues) must be completed before releasing F&F & Experience Letter' });
    }

    let expUrl = customExperienceUrl || exit.experienceLetterUrl;
    if (!customExperienceUrl) {
      expUrl = await generateDocumentUrlFromTemplate({
        tenantId: req.tenantId,
        exit,
        currentUser: req.user,
        documentType: 'EXPERIENCE_LETTER',
        templateId: experienceTemplateId,
        fileNamePrefix: 'experience',
        fallbackGenerator: (tenant) => generateServiceCertificate({ employee: exit.user, exitDetails: exit, tenant }),
      });
    }

    let fnfUrl = customFnfUrl || exit.fnfStatementUrl;
    if (!customFnfUrl && fnfTemplateId) {
      fnfUrl = await generateDocumentUrlFromTemplate({
        tenantId: req.tenantId,
        exit,
        currentUser: req.user,
        documentType: 'CUSTOM',
        templateId: fnfTemplateId,
        fileNamePrefix: 'fnf',
      });
    }
    if (!fnfUrl) {
      // Generate a structured F&F Statement PDF from verified settlement data
      const tenantInfo = await prisma.tenant.findUnique({ where: { id: req.tenantId }, select: { companyName: true } });
      const s = exit.settlement || {};
      const fnfTpl = {
        name: 'Final Settlement (F&F) Statement',
        htmlContent: `
          <div style="font-family: Arial, sans-serif; padding: 28px; color: #0f172a;">
            <h2 style="color: #1d4ed8; margin-bottom: 4px;">Final Settlement (F&amp;F) Statement</h2>
            <p style="color: #475569; margin-top: 0;">${tenantInfo?.companyName || 'Karyam'}</p>
            <hr style="border: 0; border-top: 1px solid #cbd5e1; margin: 16px 0;" />
            <p><strong>Employee:</strong> ${exit.user?.name || ''} (${exit.user?.employeeId || exit.user?.email || ''})</p>
            <p><strong>Department / Designation:</strong> ${exit.user?.department || '—'} / ${exit.user?.designation || '—'}</p>
            <p><strong>Last Working Day:</strong> ${exit.lastWorkingDay ? new Date(exit.lastWorkingDay).toISOString().slice(0, 10) : '—'}</p>
            <p><strong>Settlement Reference No.:</strong> ${s.settlementReferenceNo || '—'}</p>
            <p><strong>Finance Status:</strong> ${s.financeStatus || 'PENDING'}</p>
            <table style="width: 100%; border-collapse: collapse; margin-top: 16px;">
              <tr><th style="text-align:left; border-bottom:1px solid #cbd5e1; padding:8px;">Component</th><th style="text-align:right; border-bottom:1px solid #cbd5e1; padding:8px;">Amount (INR)</th></tr>
              <tr><td style="padding:8px;">Pending Salary</td><td style="text-align:right; padding:8px;">${Number(s.pendingSalary || 0).toFixed(2)}</td></tr>
              <tr><td style="padding:8px;">Unpaid Salary</td><td style="text-align:right; padding:8px;">${Number(s.unpaidSalary || 0).toFixed(2)}</td></tr>
              <tr><td style="padding:8px;">Leave Encashment</td><td style="text-align:right; padding:8px;">${Number(s.leaveEncashment || 0).toFixed(2)}</td></tr>
              <tr><td style="padding:8px;">Gross Payable</td><td style="text-align:right; padding:8px;"><strong>${Number(s.grossPayable || 0).toFixed(2)}</strong></td></tr>
              <tr><td style="padding:8px;">Total Deductions</td><td style="text-align:right; padding:8px;">-${Number(s.totalDeductions || 0).toFixed(2)}</td></tr>
              <tr style="background:#eff6ff;"><td style="padding:10px;"><strong>Final Net Payable</strong></td><td style="text-align:right; padding:10px;"><strong>INR ${Number(s.finalPayableAmount || 0).toFixed(2)}</strong></td></tr>
            </table>
          </div>
        `,
      };
      const renderedFnf = await renderDocumentPdf({
        template: fnfTpl,
        tokenValues: {},
        manualOverrides: {},
        fileNamePrefix: 'fnf_statement',
        tenantId: req.tenantId,
      }).catch(() => null);
      if (renderedFnf?.fileUrl) fnfUrl = renderedFnf.fileUrl;
    }

    const tenant = await prisma.tenant.findUnique({ where: { id: req.tenantId }, select: { companyName: true } });
    const toEmail = recipientEmail || exit.user?.personalEmail || exit.user?.email;
    const step11 = exit.tasks.find((t) => t.taskKey === 'RELEASE_FNF_EXPERIENCE');

    const safeEmpName = (exit.user?.name || 'Employee').replace(/\s+/g, '_');
    const candidateFiles = [];
    if (expUrl) {
      candidateFiles.push({
        url: expUrl,
        filename: customExperienceName || `Experience_Letter_${safeEmpName}.pdf`,
      });
    }
    if (fnfUrl) {
      candidateFiles.push({
        url: fnfUrl,
        filename: customFnfName || `FNF_Statement_${safeEmpName}.pdf`,
      });
    }
    const attachments = await buildAttachments(candidateFiles);
    if (attachments.length !== 2) {
      return res.status(400).json({
        error: 'Experience Letter and F&F Statement PDF files could not be generated or located on disk. Email was not sent.',
      });
    }
    if (!toEmail) {
      return res.status(400).json({ error: 'Employee email address is required to send final documents.' });
    }

    const dispatch = await reserveDispatch(exit, req.user, 'experience_fnf', customExperienceName || customFnfName || 'Experience Letter & F&F Statement', expUrl || fnfUrl, toEmail);
    const mailResult = await sendMail({
      to: toEmail,
      fromName: tenant?.companyName ? `${tenant.companyName} via Karyam` : 'Karyam HR',
      subject: `Experience Letter & Final Settlement — ${exit.user?.name || 'Employee'}`,
      html: messageHtml || `<p>Dear ${exit.user?.name || 'Employee'},</p><p>Please find attached your Experience Letter and Final Settlement (F&amp;F) Statement.</p>`,
      text: `Experience Letter and Final Settlement (F&F) Statement for ${exit.user?.name || 'Employee'} are attached.`,
      event: 'EXIT_FINAL_DOCUMENTS',
      attachments,
    });

    if (mailResult.status !== 'SENT' || mailResult.providerMessageId?.startsWith('sim_')) {
      await prisma.exitDocumentDispatch.update({ where: { id: dispatch.id }, data: { status: 'FAILED', failureReason: mailResult.error || 'Delivery failed' } });
      return res.status(502).json({
        error: `Final documents email delivery failed: ${mailResult.error || 'SMTP error'}`,
      });
    }

    const updated = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit, dispatch.id);
      await tx.exitDocumentDispatch.update({ where: { id: dispatch.id, status: 'SENDING' }, data: { status: 'SENT', emailMessageId: mailResult.messageId, customMessage: messageHtml || null } });
      await tx.exitDetails.update({
        where: { id: exitId },
        data: {
          experienceLetterUrl: expUrl || null,
          serviceCertificateUrl: expUrl || null,
          fnfStatementUrl: fnfUrl || null,
        },
      });

      if (step11) {
        await tx.exitTask.update({
          where: { id: step11.id },
          data: {
            status: 'COMPLETED',
            remarks: `Final documents sent to ${toEmail || 'employee'}`,
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            completedAt: new Date(),
          },
        });
      }

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step11?.id || null,
        action: 'LETTER_SENT',
        actor: req.user,
        newValue: { experienceLetterUrl: expUrl, fnfStatementUrl: fnfUrl, recipientEmail: toEmail },
        remarks: `Experience letter & F&F statement dispatched to ${toEmail}`,
      });

      await recomputeExitProgressTx(tx, exitId);
      return tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
    });

    emitToTenant(req.tenantId, 'exit_documents_sent', { exitId, experienceLetterUrl: expUrl, fnfStatementUrl: fnfUrl });
    res.json({ message: 'Final documents dispatched', experienceLetterUrl: expUrl, fnfStatementUrl: fnfUrl, exit: visibleExit(updated, req.user) });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 12: CLOSE EXIT PROCESS (Strict Required-Task & Finance Validation)
// ─────────────────────────────────────────────────────────────────────────────
export async function closeExitProcess12Step(req, res, next) {
  try {
    const { exitId } = req.params;
    const { remarks } = req.body || {};

    const exit = await prisma.exitDetails.findFirst({
      where: { id: exitId, tenantId: req.tenantId },
      include: { user: true, tasks: { orderBy: { stepNumber: 'asc' } }, settlement: true, feedbacks: true, handoverItems: true, itClearance: true, interview: true, documentDispatches: true },
    });
    if (!exit) return res.status(404).json({ error: 'Exit record not found' });
    const authority = canActorActOnExitTask(req.user, exit, exit.tasks.find(t => t.taskKey === 'CLOSE_EXIT'));
    if (!authority.allowed) return res.status(403).json({ error: authority.reason });
    if (exit.exitStatus === 'COMPLETED') return res.status(409).json({ error: 'Exit is closed' });

    if (req.user.id === exit.userId) {
      return res.status(403).json({ error: 'Employees cannot close their own exit process' });
    }

    const readiness = validateExitClosureReadiness(exit, exit.tasks);
    if (!readiness.ready) {
      return res.status(400).json({
        error: 'Cannot close exit process until all required clearances and settlements are completed',
        blockers: readiness.blockers,
      });
    }

    const step12 = exit.tasks.find((t) => t.taskKey === 'CLOSE_EXIT');
    const now = new Date();

    const closed = await prisma.$transaction(async (tx) => {
      await lockOpenExit(tx, exit);
      // Revoke sessions & sockets and mark EXITED + soft-delete from active roster
      await revokeEmployeeSessionsAndSocketsTx(tx, {
        tenantId: req.tenantId,
        userId: exit.userId,
        actorId: req.user.id,
        reason: 'Exit process closed',
      });

      await tx.tenantUser.update({
        where: { id: exit.userId },
        data: { isDeleted: true, status: 'EXITED' },
      });

      // Re-route direct reports to exiting employee's manager
      await tx.tenantUser.updateMany({
        where: { tenantId: req.tenantId, managerId: exit.userId },
        data: { managerId: exit.user?.managerId ?? null },
      });

      if (step12) {
        await tx.exitTask.update({
          where: { id: step12.id },
          data: {
            status: 'COMPLETED',
            remarks: remarks || 'Exit process closed after all required clearances',
            actedById: req.user.id,
            actedByName: req.user.name || req.user.email,
            completedAt: now,
          },
        });
      }

      // Preserve history in ExEmployeeRecord
      const nameParts = String(exit.user?.name || 'Employee').trim().split(/\s+/);
      const firstName = nameParts[0] || 'Employee';
      const lastName = nameParts.slice(1).join(' ') || '-';
      const mgrFb = (exit.feedbacks || []).find((f) => f.feedbackType === 'MANAGER');

      await tx.exEmployeeRecord.upsert({
        where: {
          id: (await tx.exEmployeeRecord.findFirst({ where: { tenantId: req.tenantId, email: exit.user.email }, select: { id: true } }))?.id || '__new__',
        },
        update: {
          serviceEnd: exit.lastWorkingDay,
          exitReason: exit.exitReason,
          feedback: mgrFb?.feedbackText || exit.feedbackRemarks || 'Completed offboarding',
          status: 'COMPLETED',
          isDeleted: false,
        },
        create: {
          tenantId: req.tenantId,
          firstName,
          lastName,
          email: exit.user.email,
          phone: exit.user.phone || 'N/A',
          pan: exit.user.pan || 'N/A',
          designation: exit.user.designation || 'Employee',
          department: exit.user.department || 'General',
          serviceStart: exit.user.joinDate || exit.user.createdAt || new Date(),
          serviceEnd: exit.lastWorkingDay,
          exitReason: exit.exitReason,
          techRating: Number(mgrFb?.ratings?.technicalSkills || mgrFb?.ratings?.resultsDelivery || 5),
          attitudeRating: Number(mgrFb?.ratings?.collaborationTeamwork || mgrFb?.ratings?.ownershipAccountability || 5),
          conductValue: mgrFb?.overallConduct || 'Positive',
          feedback: mgrFb?.feedbackText || exit.feedbackRemarks || 'Completed offboarding',
          submittedBy: req.user.name || req.user.email || 'HR',
          status: 'COMPLETED',
        },
      });

      await tx.exitDetails.update({
        where: { id: exitId },
        data: {
          exitStatus: 'COMPLETED',
          closedAt: now,
          closedById: req.user.id,
          closedByName: req.user.name || req.user.email,
        },
      });

      await logExitTaskAuditTx(tx, {
        tenantId: req.tenantId,
        exitId,
        taskId: step12?.id || null,
        action: 'CLOSED',
        actor: req.user,
        newValue: { exitStatus: 'COMPLETED', closedAt: now },
        remarks: remarks || 'Exit process closed cleanly',
      });

      await recomputeExitProgressTx(tx, exitId);
      return tx.exitDetails.findUnique({ where: { id: exitId }, include: FULL_EXIT_INCLUDE });
    });

    await notifyExitParticipants({
      tenantId: req.tenantId,
      exitId,
      recipientIds: [exit.user?.managerId].filter(Boolean),
      senderId: req.user.id,
      type: 'EXIT_COMPLETED',
      title: `Exit Completed: ${exit.user?.name || 'Employee'}`,
      body: `Offboarding process for ${exit.user?.name || 'Employee'} has been closed.`,
      event: 'exit_completed',
      payload: { employeeId: exit.userId, exitStatus: 'COMPLETED' },
    });

    emitToTenant(req.tenantId, 'employee_status_updated', { userId: exit.userId, status: 'EXITED' });
    emitToTenant(req.tenantId, 'LICENSE_CAPACITY_UPDATED', { tenantId: req.tenantId });

    res.json({ message: 'Exit process closed successfully', exit: closed });
  } catch (err) {
    next(err);
  }
}
