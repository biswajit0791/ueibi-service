import { prisma } from '../lib/prisma.js';
import { emitToTenant } from '../lib/socket.js';
import { checkUserPermission } from '../services/permission.service.js';
import {
  SECTION_LABELS,
  APPROVAL_ELIGIBLE_ROLES,
  TENANT_WIDE_GOVERNANCE_ROLES,
  canActorReviewTargetUser,
} from '../services/profileApproval.service.js';
import {
  submitSectionOrModificationWorkflow,
  approveProfileRequestWorkflow,
  rejectProfileRequestWorkflow,
} from '../services/profileWorkflow.service.js';

export { SECTION_LABELS };

/**
 * POST /api/profile/:id/change-requests
 * POST /api/profile/:id/sections/:sectionKey/submit
 * Supports:
 *   1. Employee initial one-time submission per section (or single controlled correction after rejection).
 *   2. Authorized HR modification after submission (routed dynamically to higher authority).
 */
export async function submitProfileChangeRequest(req, res, next) {
  try {
    const rawTargetId = req.params.id;
    const targetId = !rawTargetId || rawTargetId === 'me' ? req.user.id : rawTargetId;

    const section = req.params.sectionKey || req.body?.section;
    const { action = 'UPDATE', entityId = null, values = {}, parentRequestId = null, remarks = '' } = req.body || {};

    if (!section || !SECTION_LABELS[section]) {
      return res.status(400).json({ error: 'Valid profile section is required.' });
    }

    const targetUser = await prisma.tenantUser.findFirst({
      where: { id: targetId, tenantId: req.tenantId, isDeleted: false },
      include: { bankDetails: true },
    });
    if (!targetUser) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    const result = await submitSectionOrModificationWorkflow({
      req,
      targetUser,
      section,
      action,
      entityId,
      values,
      parentRequestId,
      remarks,
    });

    const isSelf = targetUser.id === req.user.id;
    const msg = result.autoApplied
      ? `${SECTION_LABELS[section]} updated and audited.`
      : isSelf
        ? `${SECTION_LABELS[section]} submitted for approval. The section is now read-only until reviewed.`
        : `${SECTION_LABELS[section]} modification submitted for higher-authority approval. Official approved details remain active until approved.`;

    res.status(201).json({
      message: msg,
      autoApplied: Boolean(result.autoApplied),
      request: result.request,
    });
  } catch (err) {
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    next(err);
  }
}

/**
 * GET /api/profile/change-requests
 * Approval queue list scoped dynamically by role hierarchy, assigned scope, and reviewer eligibility.
 */
export async function listProfileChangeRequests(req, res, next) {
  try {
    const actorRole = String(req.user?.role || '').toUpperCase();
    const isReviewerRole = APPROVAL_ELIGIBLE_ROLES.includes(actorRole) || actorRole === 'MANAGER';
    const { status = 'ALL', employeeId, search = '' } = req.query || {};

    const where = { tenantId: req.tenantId };
    if (!isReviewerRole) {
      where.employeeId = req.user.id;
    } else if (employeeId) {
      where.employeeId = String(employeeId);
    }
    if (status && status !== 'ALL' && ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(String(status).toUpperCase())) {
      where.status = String(status).toUpperCase();
    }

    const rows = await prisma.profileChangeRequest.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            employeeId: true,
            department: true,
            designation: true,
            profilePhoto: true,
            profileSnaps: true,
            managerId: true,
          },
        },
      },
      orderBy: [{ status: 'asc' }, { submittedAt: 'desc' }],
    });

    let scoped = rows;
    if (isReviewerRole && !TENANT_WIDE_GOVERNANCE_ROLES.includes(actorRole)) {
      const checked = await Promise.all(
        rows.map(async (r) => {
          if (r.employeeId === req.user.id || r.submittedById === req.user.id || r.assignedApproverId === req.user.id || r.delegatedToId === req.user.id) {
            return r;
          }
          const perm = await checkUserPermission(req.tenantId, req.user.id, 'employee.records.edit', {
            targetUserId: r.employeeId,
            targetDepartment: r.employee?.department || undefined,
          });
          return perm.allowed ? r : null;
        })
      );
      scoped = checked.filter(Boolean);
    }

    const q = String(search || '').trim().toLowerCase();
    const filtered = q
      ? scoped.filter(
          (r) =>
            r.employee?.name?.toLowerCase().includes(q) ||
            r.employee?.employeeId?.toLowerCase().includes(q) ||
            r.sectionLabel?.toLowerCase().includes(q)
        )
      : scoped;

    const annotated = await Promise.all(
      filtered.map(async (r) => {
        const perm = await canActorReviewTargetUser(req, { ...r.employee, tenantId: req.tenantId }, r);
        return {
          ...r,
          canReview: Boolean(perm.allowed),
          reviewBlockedReason: perm.allowed ? null : perm.error,
        };
      })
    );

    const counts = {
      pending: scoped.filter((r) => r.status === 'PENDING').length,
      approved: scoped.filter((r) => r.status === 'APPROVED').length,
      rejected: scoped.filter((r) => r.status === 'REJECTED').length,
      total: scoped.length,
    };

    res.json({ requests: annotated, counts });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/profile/change-requests/:requestId/approve
 */
export async function approveProfileChangeRequest(req, res, next) {
  try {
    const remarks = String(req.body?.remarks || req.body?.reviewerRemarks || '').trim();
    const updatedRequest = await approveProfileRequestWorkflow({
      req,
      requestId: req.params.requestId,
      remarks,
    });

    res.json({
      message: `${updatedRequest.sectionLabel} changes approved and applied to official profile.`,
      request: updatedRequest,
    });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

/**
 * POST /api/profile/change-requests/:requestId/reject
 */
export async function rejectProfileChangeRequest(req, res, next) {
  try {
    const rejectionReason = String(req.body?.rejectionReason || req.body?.reason || '').trim();
    const allowResubmission = req.body?.allowResubmission !== false;
    const updated = await rejectProfileRequestWorkflow({
      req,
      requestId: req.params.requestId,
      rejectionReason,
      allowResubmission,
    });

    res.json({
      message: `${updated.sectionLabel} request rejected. Official approved profile remains unchanged.`,
      request: updated,
    });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

/**
 * POST /api/profile/:id/sections/:sectionKey/approve
 */
export async function approveProfileSection(req, res, next) {
  try {
    const { id: targetId, sectionKey } = req.params;
    if (!SECTION_LABELS[sectionKey]) {
      return res.status(400).json({ error: 'Valid profile section is required.' });
    }

    const employee = await prisma.tenantUser.findFirst({
      where: { id: targetId, tenantId: req.tenantId, isDeleted: false },
      include: { bankDetails: true },
    });
    if (!employee) return res.status(404).json({ error: 'Employee not found.' });

    const pendingReq = await prisma.profileChangeRequest.findFirst({
      where: { tenantId: req.tenantId, employeeId: targetId, section: sectionKey, status: 'PENDING' },
      orderBy: { submittedAt: 'desc' },
    });

    const perm = await canActorReviewTargetUser(req, employee, pendingReq);
    if (!perm.allowed) {
      return res.status(perm.statusCode || 403).json({ error: perm.error, code: perm.code });
    }

    if (pendingReq) {
      const remarks = String(req.body?.remarks || req.body?.reviewerRemarks || '').trim();
      const approved = await approveProfileRequestWorkflow({ req, requestId: pendingReq.id, remarks });
      return res.json({ message: `${SECTION_LABELS[sectionKey]} approved.`, request: approved });
    }

    const approverName = req.user.name || req.user.email || 'HR';
    const approverRole = String(req.user.role || 'HR').toUpperCase();
    const now = new Date();

    await prisma.$transaction(async (tx) => {
      const freshEmp = await tx.tenantUser.findUnique({ where: { id: employee.id }, select: { pageApprovals: true } });
      const existingApprovals =
        freshEmp?.pageApprovals && typeof freshEmp.pageApprovals === 'object'
          ? { ...freshEmp.pageApprovals }
          : {};
      const existingSections =
        existingApprovals.sections && typeof existingApprovals.sections === 'object'
          ? { ...existingApprovals.sections }
          : {};

      existingSections[sectionKey] = {
        approved: true,
        approvedById: req.user.id,
        approvedByName: approverName,
        approvedByRole: approverRole,
        approvedAt: now.toISOString(),
      };
      existingApprovals.sections = existingSections;

      await tx.tenantUser.update({
        where: { id: employee.id },
        data: {
          pageApprovals: existingApprovals,
          profileApprovedById: req.user.id,
          profileApprovedByName: approverName,
          profileApprovedAt: now,
        },
      });

      await tx.profileSectionState.upsert({
        where: { tenantId_employeeId_sectionKey: { tenantId: req.tenantId, employeeId: employee.id, sectionKey } },
        create: {
          tenantId: req.tenantId,
          employeeId: employee.id,
          sectionKey,
          status: 'APPROVED',
          hasUsedInitialSubmission: true,
          resubmissionAllowed: false,
          approvedById: req.user.id,
          approvedByName: approverName,
          approvedByRole: approverRole,
          approvedAt: now,
          version: 1,
        },
        update: {
          status: 'APPROVED',
          hasUsedInitialSubmission: true,
          resubmissionAllowed: false,
          approvedById: req.user.id,
          approvedByName: approverName,
          approvedByRole: approverRole,
          approvedAt: now,
        },
      });

      await tx.profileAuditLog.create({
        data: {
          tenantId: req.tenantId,
          employeeId: employee.id,
          sectionKey,
          action: 'APPROVED',
          actorId: req.user.id,
          actorName: approverName,
          actorRole: approverRole,
          approverId: req.user.id,
          approverName,
          approverRole,
          remarks: 'Section verified and approved',
          version: 1,
        },
      });

      await tx.notification.create({
        data: {
          tenantId: req.tenantId,
          recipientId: employee.id,
          senderId: req.user.id,
          type: 'PROFILE_SECTION_APPROVED',
          title: `${SECTION_LABELS[sectionKey]} Approved`,
          body: `${approverName} (${approverRole}) approved your ${SECTION_LABELS[sectionKey]} section.`,
          entityType: 'PROFILE',
          entityId: employee.id,
        },
      });
    });

    try {
      emitToTenant(req.tenantId, 'employee_status_updated', { id: employee.id, section: sectionKey, status: 'APPROVED' });
      emitToTenant(req.tenantId, 'profile_change_request_updated', { employeeId: employee.id, section: sectionKey, status: 'APPROVED' });
    } catch {
      // Ignore socket errors
    }

    res.json({ message: `${SECTION_LABELS[sectionKey]} approved.` });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

/**
 * POST /api/profile/:id/sections/:sectionKey/reject
 */
export async function rejectProfileSection(req, res, next) {
  try {
    const { id: targetId, sectionKey } = req.params;
    const rejectionReason = String(req.body?.rejectionReason || req.body?.reason || '').trim();
    if (!rejectionReason) {
      return res.status(400).json({ error: 'Rejection remarks are required.' });
    }

    const employee = await prisma.tenantUser.findFirst({
      where: { id: targetId, tenantId: req.tenantId, isDeleted: false },
    });
    if (!employee) return res.status(404).json({ error: 'Employee not found.' });

    const pendingReq = await prisma.profileChangeRequest.findFirst({
      where: { tenantId: req.tenantId, employeeId: targetId, section: sectionKey, status: 'PENDING' },
      orderBy: { submittedAt: 'desc' },
    });

    const perm = await canActorReviewTargetUser(req, employee, pendingReq);
    if (!perm.allowed) {
      return res.status(perm.statusCode || 403).json({ error: perm.error, code: perm.code });
    }

    if (pendingReq) {
      const updated = await rejectProfileRequestWorkflow({
        req,
        requestId: pendingReq.id,
        rejectionReason,
        allowResubmission: req.body?.allowResubmission !== false,
      });
      return res.json({ message: 'Section submission rejected with remarks.', request: updated });
    }

    const reviewerName = req.user.name || req.user.email || 'HR';
    const reviewerRole = String(req.user.role || 'HR').toUpperCase();
    const now = new Date();

    const created = await prisma.$transaction(async (tx) => {
      const rec = await tx.profileChangeRequest.create({
        data: {
          tenantId: req.tenantId,
          employeeId: employee.id,
          section: sectionKey,
          sectionLabel: SECTION_LABELS[sectionKey] || sectionKey,
          action: 'UPDATE',
          submissionType: 'INITIAL_SUBMISSION',
          oldValues: {},
          newValues: {},
          status: 'REJECTED',
          pendingLockKey: null,
          submittedById: employee.id,
          submittedByName: employee.name,
          submittedByRole: employee.role,
          reviewedById: req.user.id,
          reviewedByName: reviewerName,
          reviewedByRole: reviewerRole,
          reviewedAt: now,
          rejectionReason,
        },
      });

      await tx.profileSectionState.upsert({
        where: { tenantId_employeeId_sectionKey: { tenantId: req.tenantId, employeeId: employee.id, sectionKey } },
        create: {
          tenantId: req.tenantId,
          employeeId: employee.id,
          sectionKey,
          status: 'REJECTED',
          hasUsedInitialSubmission: true,
          resubmissionAllowed: true,
          latestRequestId: rec.id,
          rejectedById: req.user.id,
          rejectedByName: reviewerName,
          rejectedByRole: reviewerRole,
          rejectedAt: now,
          rejectionReason,
          version: 1,
        },
        update: {
          status: 'REJECTED',
          hasUsedInitialSubmission: true,
          resubmissionAllowed: true,
          latestRequestId: rec.id,
          rejectedById: req.user.id,
          rejectedByName: reviewerName,
          rejectedByRole: reviewerRole,
          rejectedAt: now,
          rejectionReason,
        },
      });

      await tx.profileAuditLog.create({
        data: {
          tenantId: req.tenantId,
          employeeId: employee.id,
          sectionKey,
          requestId: rec.id,
          action: 'REJECTED',
          actorId: req.user.id,
          actorName: reviewerName,
          actorRole: reviewerRole,
          approverId: req.user.id,
          approverName: reviewerName,
          approverRole: reviewerRole,
          rejectionReason,
          version: 1,
        },
      });

      await tx.notification.create({
        data: {
          tenantId: req.tenantId,
          recipientId: employee.id,
          senderId: req.user.id,
          type: 'PROFILE_CHANGE_REJECTED',
          title: `${SECTION_LABELS[sectionKey] || sectionKey} Rejected`,
          body: `${reviewerName} requested updates to ${SECTION_LABELS[sectionKey] || sectionKey}: "${rejectionReason}".`,
          entityType: 'PROFILE',
          entityId: rec.id,
        },
      });
      return rec;
    });

    try {
      emitToTenant(req.tenantId, 'profile_change_request_updated', {
        id: created.id,
        employeeId: employee.id,
        section: sectionKey,
        status: 'REJECTED',
      });
    } catch {
      // Ignore socket failure
    }

    res.json({ message: 'Section submission rejected with remarks.', request: created });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
}

/**
 * GET /api/profile/:id/audit-logs
 */
export async function getProfileAuditLogs(req, res, next) {
  try {
    const rawTargetId = req.params.id;
    const targetId = !rawTargetId || rawTargetId === 'me' ? req.user.id : rawTargetId;
    const targetUser = await prisma.tenantUser.findFirst({
      where: { id: targetId, tenantId: req.tenantId, isDeleted: false },
      select: { id: true, tenantId: true, department: true, role: true },
    });
    if (!targetUser) return res.status(404).json({ error: 'Employee not found' });

    const isSelf = targetUser.id === req.user.id;
    const actorRole = String(req.user.role || '').toUpperCase();
    const isGovernance = ['SUPER_ADMIN', 'CMD', 'ADMIN', 'HR'].includes(actorRole);
    if (!isSelf && !isGovernance) {
      const perm = await checkUserPermission(req.tenantId, req.user.id, 'employee.records.edit', {
        targetUserId: targetUser.id,
        targetDepartment: targetUser.department || undefined,
      });
      if (!perm.allowed) {
        return res.status(403).json({ error: 'Forbidden: Not authorized to view profile audit trail.' });
      }
    }

    const logs = await prisma.profileAuditLog.findMany({
      where: { tenantId: req.tenantId, employeeId: targetUser.id },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    res.json({ logs });
  } catch (err) {
    next(err);
  }
}
