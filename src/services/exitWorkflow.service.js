/**
 * @file exitWorkflow.service.js
 * @description Core transactional helpers, progress calculation, Finance F&F math,
 * session/socket revocation, closure validation, and DB + Socket.IO notifications
 * for the 12-step Employee Offboarding / Exit Management workflow.
 */
import { DEFAULT_12_EXIT_STEPS } from './exitHierarchy.service.js';
import { prisma } from '../lib/prisma.js';
import { emitToTenant, emitToUser, disconnectUserSockets } from '../lib/socket.js';

export function calculatePlannedNoticeDays(resignationDate, lastWorkingDay) {
  if (!resignationDate || !lastWorkingDay) return 0;
  const r = new Date(resignationDate);
  const l = new Date(lastWorkingDay);
  if (Number.isNaN(r.getTime()) || Number.isNaN(l.getTime())) return 0;
  const diff = Math.round((l.getTime() - r.getTime()) / (1000 * 60 * 60 * 24));
  return Math.max(0, diff);
}

/**
 * Append immutable audit trail entry inside a Prisma transaction or client.
 */
export async function logExitTaskAuditTx(tx, {
  tenantId,
  exitId,
  taskId = null,
  action,
  actor = null,
  previousValue = null,
  newValue = null,
  remarks = null,
}) {
  return tx.exitTaskAuditLog.create({
    data: {
      tenantId,
      exitId,
      taskId,
      action,
      actorId: actor?.id || null,
      actorName: actor?.name || actor?.email || null,
      actorRole: actor?.role || null,
      previousValue: previousValue ?? undefined,
      newValue: newValue ?? undefined,
      remarks: remarks || null,
    },
  });
}

/**
 * Recompute progress from actual ExitTask rows and mirror key statuses
 * onto ExitDetails legacy booleans & ExitClearance rows for backward compatibility.
 */
export async function recomputeExitProgressTx(tx, exitId) {
  const tasks = await tx.exitTask.findMany({
    where: { exitId },
    orderBy: { stepNumber: 'asc' },
  });

  const totalTasksCount = tasks.length || 12;
  const completedTasksCount = tasks.filter((t) => t.status === 'COMPLETED').length;
  const progressPercent = totalTasksCount > 0 ? Math.round((completedTasksCount / totalTasksCount) * 100) : 0;

  const byKey = new Map(tasks.map((t) => [t.taskKey, t]));
  const mgrPlanDone = byKey.get('KT_HANDOVER_PLAN')?.status === 'COMPLETED';
  const mgrApproveDone = byKey.get('KT_HANDOVER_APPROVE')?.status === 'COMPLETED';
  const itDone = byKey.get('IT_CLEARANCE')?.status === 'COMPLETED';
  const financeDone = byKey.get('CLEAR_DUES')?.status === 'COMPLETED';
  const closeDone = byKey.get('CLOSE_EXIT')?.status === 'COMPLETED';
  const interviewDone = byKey.get('EXIT_INTERVIEW')?.status === 'COMPLETED';
  const hrFeedbackDone = byKey.get('HR_FEEDBACK')?.status === 'COMPLETED';

  const requiredTasks = tasks.filter((t) => t.isRequired && t.taskKey !== 'CLOSE_EXIT');
  const allRequiredDone = requiredTasks.length > 0 && requiredTasks.every((t) => t.status === 'COMPLETED');

  const existing = await tx.exitDetails.findUnique({
    where: { id: exitId },
    select: {
      exitStatus: true,
      managerCleared: true,
      itCleared: true,
      hrCleared: true,
      financeCleared: true,
    },
  });

  let nextStatus = existing?.exitStatus || 'INITIATED';
  if (closeDone || nextStatus === 'COMPLETED') {
    nextStatus = 'COMPLETED';
  } else if (allRequiredDone) {
    nextStatus = 'ALL_CLEARED';
  } else if (completedTasksCount > 0) {
    nextStatus = interviewDone && completedTasksCount === 1 ? 'INTERVIEW_DONE' : 'PENDING_CLEARANCE';
  }

  const now = new Date();
  const updatedExit = await tx.exitDetails.update({
    where: { id: exitId },
    data: {
      totalTasksCount,
      completedTasksCount,
      progressPercent,
      exitStatus: nextStatus,
      managerCleared: mgrPlanDone && mgrApproveDone,
      ...(mgrPlanDone && mgrApproveDone && !existing?.managerCleared ? { managerClearedAt: now } : {}),
      itCleared: itDone,
      ...(itDone && !existing?.itCleared ? { itClearedAt: now } : {}),
      hrCleared: hrFeedbackDone || existing?.hrCleared || false,
      financeCleared: financeDone,
      ...(financeDone && !existing?.financeCleared ? { financeClearedAt: now } : {}),
      settlementStatus: financeDone ? 'COMPLETED' : 'PENDING',
    },
  });

  return { exit: updatedExit, tasks, completedTasksCount, totalTasksCount, progressPercent };
}

/**
 * Server-side deterministic F&F settlement validation & totals calculation.
 * Rejects invalid/negative component figures.
 */
export function computeAndValidateSettlement(input = {}) {
  const num = (val, label) => {
    const n = Number(val ?? 0);
    if (!Number.isFinite(n) || n < 0) {
      throw Object.assign(new Error(`${label} must be a non-negative number`), { statusCode: 400 });
    }
    return Math.round(n * 100) / 100;
  };

  const pendingSalary = num(input.pendingSalary, 'Pending salary');
  const unpaidSalary = num(input.unpaidSalary, 'Unpaid salary');
  const leaveEncashment = num(input.leaveEncashment, 'Leave encashment');
  const salaryAdjustments = Number.isFinite(Number(input.salaryAdjustments ?? 0))
    ? Math.round(Number(input.salaryAdjustments ?? 0) * 100) / 100
    : 0;
  const otherPayable = num(input.otherPayable, 'Other payable amount');

  const deductions = num(input.deductions, 'Deductions');
  const advancesRecoveries = num(input.advancesRecoveries, 'Advances & recoveries');
  const otherRecoverable = num(input.otherRecoverable, 'Other recoverable amount');

  const grossPayable =
    Math.round((pendingSalary + unpaidSalary + leaveEncashment + salaryAdjustments + otherPayable) * 100) / 100;
  const totalDeductions =
    Math.round((deductions + advancesRecoveries + otherRecoverable) * 100) / 100;
  const finalPayableAmount = Math.round((grossPayable - totalDeductions) * 100) / 100;

  return {
    pendingSalary,
    unpaidSalary,
    leaveEncashment,
    salaryAdjustments,
    deductions,
    advancesRecoveries,
    otherPayable,
    otherRecoverable,
    grossPayable,
    totalDeductions,
    finalPayableAmount,
  };
}

/**
 * Validates whether all mandatory requirements are satisfied prior to closing the exit.
 * Optional tasks NEVER block closure.
 */
export function validateExitClosureReadiness(exitDetails, tasks = []) {
  const blockers = [];
  const existingKeys = new Set(tasks.map((task) => task.taskKey));
  for (const step of DEFAULT_12_EXIT_STEPS) {
    if (!existingKeys.has(step.taskKey)) blockers.push('Missing workflow step: ' + step.title);
  }

  for (const t of tasks) {
    if (!t.isRequired) continue;
    if (t.taskKey === 'CLOSE_EXIT') continue;
    if (t.status !== 'COMPLETED') {
      blockers.push(`Step ${t.stepNumber}: ${t.title} is ${t.status}`);
    }
  }

  if (exitDetails?.exitType === 'UNPLANNED' && exitDetails?.unplannedApprovalStatus === 'PENDING') {
    blockers.push('Unplanned exit approval is still pending');
  }

  const evidence = {
    KT_HANDOVER_PLAN: exitDetails.confirmedRelievingDate && exitDetails.handoverItems?.length,
    KT_HANDOVER_APPROVE: exitDetails.handoverItems?.length && exitDetails.handoverItems.every(item => item.status === 'COMPLETED'),
    IT_CLEARANCE: exitDetails.itClearance?.status === 'COMPLETED' && Array.isArray(exitDetails.itClearance.checklist) && exitDetails.itClearance.checklist.length > 0 && exitDetails.itClearance.checklist.every(item => item?.completed === true),
    LOCK_ACCESS_RELEASE_LICENSE: exitDetails.accessBlockedAt,
    RELIEVING_LETTER: exitDetails.relievingLetterUrl && exitDetails.documentDispatches?.some(row => row.documentType === 'relieving' && ['SENT', 'DELIVERED'].includes(row.status)),
    RELEASE_FNF_EXPERIENCE: exitDetails.experienceLetterUrl && exitDetails.fnfStatementUrl && exitDetails.documentDispatches?.some(row => row.documentType === 'experience_fnf' && ['SENT', 'DELIVERED'].includes(row.status)),
    EXIT_INTERVIEW: exitDetails.interview?.status === 'COMPLETED',
    MANAGER_FEEDBACK: exitDetails.feedbacks?.some(row => row.feedbackType === 'MANAGER'),
    HR_FEEDBACK: exitDetails.feedbacks?.some(row => row.feedbackType === 'HR'),
  };
  for (const task of tasks) {
    if (task.isRequired && task.taskKey in evidence && !evidence[task.taskKey]) blockers.push('Missing evidence: ' + task.title);
  }

  const settlementTask = tasks.find((t) => t.taskKey === 'CLEAR_DUES');
  if (settlementTask?.isRequired && exitDetails?.settlement?.financeStatus !== 'CLEARED') {
    blockers.push(`Finance settlement status is ${exitDetails?.settlement?.financeStatus || 'MISSING'} (must be CLEARED)`);
  }

  return {
    ready: blockers.length === 0,
    blockers,
  };
}

/**
 * Revokes all active sessions, marks the user EXITED + blocked, and force-disconnects
 * live Socket.IO connections so permissions & tokens are invalidated immediately.
 */
export async function revokeEmployeeSessionsAndSocketsTx(tx, {
  tenantId,
  userId,
  actorId = null,
  reason = 'Access revoked during offboarding',
}) {
  const now = new Date();
  const sessionUpdate = await tx.userSession.updateMany({
    where: {
      tenantId,
      userId,
      status: { notIn: ['TERMINATED', 'LOGGED_OUT', 'EXPIRED'] },
    },
    data: {
      status: 'TERMINATED',
      endedAt: now,
      endReason: reason,
    },
  });

  await tx.tenantUser.update({
    where: { id: userId },
    data: {
      status: 'EXITED',
      isBlocked: true,
      blockedAt: now,
      blockedBy: actorId || null,
      blockedReason: reason,
    },
  });

  // Disconnect active sockets immediately
  disconnectUserSockets(tenantId, userId, reason);

  return { sessionsTerminatedCount: sessionUpdate.count || 0 };
}

/**
 * Creates persistent DB Notification records for targeted users and broadcasts
 * real-time Socket.IO events (tenant-aware and permission-aware).
 */
export async function notifyExitParticipants({
  tenantId,
  exitId,
  recipientIds = [],
  senderId = null,
  type = 'OFFBOARDING_UPDATE',
  title,
  body,
  event = 'exit_updated',
  payload = {},
}) {
  const uniqueIds = Array.from(new Set((recipientIds || []).filter((id) => id && id !== senderId)));

  if (uniqueIds.length > 0) {
    try {
      await prisma.notification.createMany({
        data: uniqueIds.map((recipientId) => ({
          tenantId,
          recipientId,
          senderId: senderId || null,
          type,
          title,
          body,
          entityType: 'EXIT',
          entityId: exitId,
          channel: 'IN_APP',
          deliveryStatus: 'SENT',
          metadata: payload,
        })),
      });

      for (const recipientId of uniqueIds) {
        emitToUser(tenantId, recipientId, 'notification', {
          type,
          title,
          body,
          entityType: 'EXIT',
          entityId: exitId,
          createdAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      console.error('[notifyExitParticipants] Failed to create DB notifications:', err.message);
    }
  }

  if (event) {
    emitToTenant(tenantId, event, { exitId, ...payload });
  }
}
