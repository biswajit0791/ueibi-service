import crypto from 'node:crypto';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { emitToTenant, emitToUser, emitToHrPolicies } from '../lib/socket.js';
import { isDateInPast, normalizeVersionLabel } from '../validations/policy.schema.js';
import { hasRole } from '../lib/roles.js';
import { storageService } from './storage/storage.service.js';
import { extractStorageKey } from './storage/storageKeys.js';

const policyModelMeta = Prisma.dmmf?.datamodel?.models?.find((m) => m.name === 'Policy');
const hasPolicyVersionStringField = Boolean(policyModelMeta?.fields?.some((f) => f.name === 'versionString'));
const notifModelMeta = Prisma.dmmf?.datamodel?.models?.find((m) => m.name === 'Notification');
const hasNotifExtendedFields = Boolean(notifModelMeta?.fields?.some((f) => f.name === 'channel'));

function makePolicyEventId(prefix = 'pol') {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function formatVersionLabel(versionString, versionNumber = 1) {
  const normalized = normalizeVersionLabel(versionString);
  if (normalized) return normalized;
  const num = Number(versionNumber) || 1;
  return `v${num}.0`;
}

async function syncPolicyVersionColumn(policyId, versionString, archivedAt = undefined) {
  if (!policyId) return;
  const label = formatVersionLabel(versionString, 1);
  if (archivedAt !== undefined) {
    await prisma.$executeRaw`
      UPDATE "policies"
      SET "versionString" = ${label}, "archivedAt" = ${archivedAt}
      WHERE "id" = ${policyId}
    `.catch(() => {});
  } else {
    await prisma.$executeRaw`
      UPDATE "policies"
      SET "versionString" = ${label}
      WHERE "id" = ${policyId}
    `.catch(() => {});
  }
}

async function getPolicyExtrasMap(policyIds) {
  if (!Array.isArray(policyIds) || policyIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw`
    SELECT "id", "versionString", "archivedAt"
    FROM "policies"
    WHERE "id" IN (${Prisma.join(policyIds)})
  `.catch(() => []);
  return new Map(rows.map((r) => [r.id, r]));
}

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export class PolicyService {
  /**
   * Generates a deterministic SHA-256 hash of policy text and version for tamper-evidence.
   */
  computeContentHash(content, version) {
    return crypto
      .createHash('sha256')
      .update(`${version}:${content.trim()}`)
      .digest('hex');
  }

  /**
   * Logs a tamper-evident audit record for policy lifecycle events.
   */
  async logAudit({ tenantId, policyId, actorUserId, action, details, ipAddress, userAgent, metadata }) {
    return prisma.policyAuditLog.create({
      data: {
        tenantId,
        policyId: policyId || null,
        actorUserId,
        action,
        details: details || null,
        ipAddress: ipAddress || null,
        userAgent: userAgent || null,
        metadata: metadata || null,
      },
    });
  }

  /**
   * Extracts clean client IP from request headers or socket.
   */
  getClientIp(req) {
    const cfIp = req.headers['cf-connecting-ip'];
    const realIp = req.headers['x-real-ip'];
    const forwarded = req.headers['x-forwarded-for'];
    let raw =
      cfIp ||
      realIp ||
      (forwarded ? forwarded.split(',')[0].trim() : null) ||
      req.ip ||
      req.socket?.remoteAddress ||
      '127.0.0.1';

    if (raw === '::1' || raw === '::ffff:127.0.0.1') {
      return '127.0.0.1 (Localhost)';
    }
    if (typeof raw === 'string' && raw.startsWith('::ffff:')) {
      return raw.replace('::ffff:', '');
    }
    return String(raw);
  }

  /**
   * Create a new policy (Draft or Published) and optionally assign to employees.
   */
  async createPolicy({ tenantId, user, data, req }) {
    const resolvedName = (data.name || data.title || '').trim();
    const versionLabel = formatVersionLabel(data.version || data.versionString || 'v1.0', 1);
    const {
      content,
      category = 'Compliance',
      description,
      status = 'PUBLISHED',
      pdfUrl,
      pdfOriginalName,
      effectiveDate,
      dueDate,
      assignees,
      parentPolicyId,
    } = data;

    const resolvedDateStr = effectiveDate || dueDate;
    const effectiveDt = resolvedDateStr ? new Date(resolvedDateStr) : null;

    // Check if revising an existing policy by parentPolicyId or exact case-insensitive Name
    const existingSameTitle = parentPolicyId
      ? await prisma.policy.findFirst({
          where: { id: parentPolicyId, tenantId },
          include: { versions: { select: { id: true, versionNumber: true, versionString: true } } },
        })
      : await prisma.policy.findFirst({
          where: { tenantId, title: { equals: resolvedName, mode: 'insensitive' }, status: { not: 'ARCHIVED' } },
          include: { versions: { select: { id: true, versionNumber: true, versionString: true } } },
        });

    if (existingSameTitle) {
      const conflict = (existingSameTitle.versions || []).some(
        (v) => formatVersionLabel(v.versionString, v.versionNumber) === versionLabel
      );
      if (conflict || formatVersionLabel(null, existingSameTitle.version) === versionLabel) {
        const err = new Error(`Version ${versionLabel} already exists for "${existingSameTitle.title}". Please specify a new version (e.g., v1.1, v2.0).`);
        err.status = 409;
        throw err;
      }

      // Preserve history by appending a revised PolicyVersion under this policy
      return this.createPolicyVersion({
        tenantId,
        policyId: existingSameTitle.id,
        user,
        data: {
          title: resolvedName,
          version: versionLabel,
          content: content.trim(),
          category: category.trim(),
          description,
          status,
          pdfUrl: pdfUrl || null,
          pdfOriginalName: pdfOriginalName || null,
          effectiveDate: resolvedDateStr,
          dueDate: resolvedDateStr,
          changeNotes: data.changeNotes?.trim() || `Revised policy version ${versionLabel}`,
          assignees,
        },
        req,
      });
    }

    const version = 1;
    const contentHash = this.computeContentHash(content, version);
    const isPublished = status === 'PUBLISHED';
    const now = new Date();

    const policy = await prisma.policy.create({
      data: {
        tenantId,
        title: resolvedName,
        content: content.trim(),
        description: description?.trim() || null,
        category: category.trim(),
        status,
        version,
        ...(hasPolicyVersionStringField ? { versionString: versionLabel } : {}),
        pdfUrl: pdfUrl || null,
        pdfOriginalName: pdfOriginalName || null,
        contentHash,
        effectiveDate: effectiveDt,
        expiryDate: data.expiryDate ? new Date(data.expiryDate) : null,
        dueDate: effectiveDt,
        publishedAt: isPublished ? now : null,
        createdById: user.id,
        publishedById: isPublished ? user.id : null,
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true, role: true } },
      },
    });

    if (!hasPolicyVersionStringField) {
      await syncPolicyVersionColumn(policy.id, versionLabel);
    }

    // Create initial immutable PolicyVersion record
    await prisma.policyVersion.create({
      data: {
        tenantId,
        policyId: policy.id,
        versionNumber: version,
        versionString: versionLabel,
        title: policy.title,
        description: policy.description,
        changeNotes: data.changeNotes?.trim() || (isPublished ? 'Initial published policy version' : 'Initial draft policy version'),
        content: policy.content,
        category: policy.category,
        status: policy.status,
        isCurrent: isPublished,
        pdfUrl: policy.pdfUrl,
        pdfOriginalName: policy.pdfOriginalName,
        contentHash: policy.contentHash,
        effectiveDate: policy.effectiveDate || now,
        expiryDate: policy.expiryDate,
        dueDate: policy.dueDate,
        uploadedById: user.id,
        publishedById: isPublished ? user.id : null,
        publishedAt: policy.publishedAt,
      },
    }).catch(err => console.error('Failed to create initial policy version:', err));

    // Auto-assign if requested and policy is published
    let assignedCount = 0;
    if (isPublished && assignees) {
      assignedCount = await this.assignPolicyInternal({
        tenantId,
        policyId: policy.id,
        policyVersion: policy.version,
        policyVersionLabel: versionLabel,
        assignerId: user.id,
        assignees,
        dueAt: effectiveDt,
      });
    }

    await this.logAudit({
      tenantId,
      policyId: policy.id,
      actorUserId: user.id,
      action: isPublished ? 'POLICY_PUBLISHED' : 'POLICY_CREATED',
      details: `${user.name} (${user.role}) created ${isPublished ? 'and published ' : 'draft '}policy "${policy.title}" (${versionLabel}) with ${assignedCount} initial assignments.`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
      metadata: { initialAssignments: assignedCount, status, versionString: versionLabel },
    });

    const eventId = makePolicyEventId('pol-create');
    emitToTenant(tenantId, 'policy_created', { eventId, policyId: policy.id, title: policy.title, versionString: versionLabel });
    emitToHrPolicies(tenantId, 'policy:updated', { eventId, policyId: policy.id, title: policy.title, versionString: versionLabel, status });
    if (isPublished) {
      emitToTenant(tenantId, 'policy:published', { eventId, policyId: policy.id, title: policy.title, versionString: versionLabel });
      emitToTenant(tenantId, 'policy_published', { eventId, policyId: policy.id, title: policy.title, versionString: versionLabel });
    }
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyId: policy.id });

    return this.getPolicyById({ tenantId, id: policy.id });
  }

  /**
   * Internal helper to create assignments for target users.
   */
  async assignPolicyInternal({ tenantId, policyId, policyVersion, policyVersionLabel = null, assignerId, assignees, dueAt }) {
    let targetUserIds = [];

    if (assignees === 'ALL') {
      // Include INVITED users — employees are INVITED until they complete onboarding,
      // but they are still real members of the organisation who must receive policies.
      const allMembers = await prisma.tenantUser.findMany({
        where: { tenantId, isDeleted: false, status: { in: ['ACTIVE', 'INVITED'] } },
        select: { id: true },
      });
      targetUserIds = allMembers.map(u => u.id);
    } else if (Array.isArray(assignees)) {
      const validUsers = await prisma.tenantUser.findMany({
        where: { tenantId, id: { in: assignees }, isDeleted: false, status: { in: ['ACTIVE', 'INVITED'] } },
        select: { id: true },
      });
      targetUserIds = validUsers.map(u => u.id);
    }

    if (targetUserIds.length === 0) return 0;

    // Filter out users who already have an assignment for this exact policy version
    const existing = await prisma.policyAssignment.findMany({
      where: {
        tenantId,
        policyId,
        policyVersion,
        userId: { in: targetUserIds },
      },
      select: { userId: true },
    });

    const existingSet = new Set(existing.map(e => e.userId));
    const toCreate = targetUserIds.filter(uid => !existingSet.has(uid));

    if (toCreate.length === 0) return 0;

    const assignmentData = toCreate.map(userId => ({
      tenantId,
      policyId,
      policyVersion,
      userId,
      assignedById: assignerId,
      assignedAt: new Date(),
      dueAt: dueAt || null,
      status: 'PENDING',
    }));

    await prisma.policyAssignment.createMany({
      data: assignmentData,
      skipDuplicates: true,
    });

    if (policyVersionLabel) {
      await prisma.$executeRaw`
        UPDATE "policy_assignments"
        SET "policyVersionLabel" = ${policyVersionLabel}
        WHERE "tenantId" = ${tenantId}
          AND "policyId" = ${policyId}
          AND "policyVersion" = ${policyVersion}
          AND "userId" IN (${Prisma.join(toCreate)})
      `.catch(() => {});
    }

    // Notify assigned users
    const policy = await prisma.policy.findUnique({
      where: { id: policyId },
      select: { title: true },
    });

    const eventId = makePolicyEventId('pol-assign');
    const createdNotifs = [];
    for (const userId of toCreate) {
      const notif = await prisma.notification.create({
        data: {
          tenantId,
          recipientId: userId,
          type: 'policy_assigned',
          title: 'New Policy Assigned for Sign-off',
          body: `You have been assigned to read and digitally sign "${policy?.title}".`,
          entityType: 'policy',
          entityId: policyId,
          ...(hasNotifExtendedFields
            ? {
                senderId: assignerId || null,
                channel: 'Platform Message',
                deliveryStatus: 'SENT',
                metadata: {
                  messageType: 'Policy Assignment',
                  policyId,
                  policyName: policy?.title || null,
                  policyVersion: policyVersionLabel || formatVersionLabel(null, policyVersion),
                },
              }
            : {}),
        },
      });
      createdNotifs.push(notif);

      emitToUser(tenantId, userId, 'policy_assigned', {
        eventId,
        policyId,
        title: policy?.title,
      });
      emitToUser(tenantId, userId, 'policy:assigned', {
        eventId,
        policyId,
        title: policy?.title,
        version: policyVersionLabel || formatVersionLabel(null, policyVersion),
      });
      emitToUser(tenantId, userId, 'notification', notif);
      emitToUser(tenantId, userId, 'notification:new', { eventId, notification: notif });
    }

    emitToHrPolicies(tenantId, 'policy:assigned', {
      eventId,
      policyId,
      title: policy?.title,
      count: toCreate.length,
    });
    emitToHrPolicies(tenantId, 'compliance:updated', {
      eventId,
      policyId,
      assignedCount: toCreate.length,
    });
    emitToTenant(tenantId, 'policy_assigned', {
      eventId,
      policyId,
      title: policy?.title,
    });

    return toCreate.length;
  }

  /**
   * Explicit assign policy endpoint for HR/Admin.
   */
  async assignPolicy({ tenantId, user, policyId, data, req }) {
    const policy = await prisma.policy.findFirst({
      where: { id: policyId, tenantId },
    });

    if (!policy) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    if (policy.status !== 'PUBLISHED') {
      const err = new Error('Cannot assign an unpublished or archived policy');
      err.status = 400;
      throw err;
    }

    const { userIds, target, dueAt } = data;
    const assignees = target === 'ALL' ? 'ALL' : (userIds || []);

    const assignedCount = await this.assignPolicyInternal({
      tenantId,
      policyId,
      policyVersion: policy.version,
      assignerId: user.id,
      assignees,
      dueAt: dueAt ? new Date(dueAt) : (policy.dueDate || null),
    });

    await this.logAudit({
      tenantId,
      policyId,
      actorUserId: user.id,
      action: 'POLICY_ASSIGNED',
      details: `${user.name} assigned policy "${policy.title}" (v${policy.version}) to ${assignedCount} employee(s).`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
      metadata: { count: assignedCount, target },
    });

    return { success: true, count: assignedCount };
  }

  /**
   * Update an existing policy. Supports draft modification or new version generation.
   */
  async updatePolicy({ tenantId, user, id, data, req }) {
    const existing = await prisma.policy.findFirst({
      where: { id, tenantId },
    });

    if (!existing) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    const resolvedTitle = (data.name || data.title || '').trim();
    const effectiveDtStr = data.effectiveDate ?? data.dueDate;

    if (effectiveDtStr && isDateInPast(effectiveDtStr)) {
      const existingDateStr = (existing.effectiveDate || existing.dueDate)
        ? (existing.effectiveDate || existing.dueDate).toISOString().split('T')[0]
        : null;
      let newDateStr = null;
      try {
        newDateStr = new Date(effectiveDtStr).toISOString().split('T')[0];
      } catch {
        newDateStr = effectiveDtStr;
      }
      if (newDateStr !== existingDateStr) {
        const err = new Error('Effective Date cannot be in the past');
        err.status = 400;
        throw err;
      }
    }

    let version = existing.version;
    let content = data.content !== undefined ? data.content.trim() : existing.content;
    let contentHash = existing.contentHash;
    const requestedVerLabel = (data.version || data.versionString || '').trim();
    const normalizedVerLabel = requestedVerLabel ? formatVersionLabel(requestedVerLabel, version) : null;

    if (data.incrementVersion || (data.content && data.content.trim() !== existing.content)) {
      version += 1;
      contentHash = this.computeContentHash(content, version);
    }

    const updated = await prisma.policy.update({
      where: { id },
      data: {
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        ...(data.content ? { content: data.content.trim() } : {}),
        ...(data.category ? { category: data.category.trim() } : {}),
        ...(data.description !== undefined ? { description: data.description?.trim() || null } : {}),
        ...(data.status ? { status: data.status } : {}),
        ...(data.pdfUrl !== undefined ? { pdfUrl: data.pdfUrl } : {}),
        ...(data.pdfOriginalName !== undefined ? { pdfOriginalName: data.pdfOriginalName } : {}),
        ...(effectiveDtStr !== undefined
          ? {
              effectiveDate: effectiveDtStr ? new Date(effectiveDtStr) : null,
              dueDate: effectiveDtStr ? new Date(effectiveDtStr) : null,
            }
          : {}),
        version,
        contentHash,
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true, role: true } },
        publishedBy: { select: { id: true, name: true, email: true, role: true } },
        versions: {
          include: {
            uploadedBy: { select: { id: true, name: true, email: true, role: true } },
            publishedBy: { select: { id: true, name: true, email: true, role: true } },
          },
          orderBy: { versionNumber: 'desc' },
        },
      },
    });

    let newAssignedCount = 0;
    if (version > existing.version) {
      // Find all previously assigned active users for this policy
      const previousAssignments = await prisma.policyAssignment.findMany({
        where: { tenantId, policyId: id, policyVersion: existing.version },
        select: { userId: true },
      });
      const previousUserIds = previousAssignments.map(a => a.userId);

      // Combine previous assignees with any newly selected assignees
      let allTargetIds = previousUserIds;
      if (data.assignees === 'ALL') {
        // Include INVITED users — same fix as assignPolicyInternal
        const allMembers = await prisma.tenantUser.findMany({
          where: { tenantId, isDeleted: false, status: { in: ['ACTIVE', 'INVITED'] } },
          select: { id: true },
        });
        allTargetIds = allMembers.map(u => u.id);
      } else if (Array.isArray(data.assignees)) {
        allTargetIds = Array.from(new Set([...previousUserIds, ...data.assignees]));
      }

      if (allTargetIds.length > 0) {
        newAssignedCount = await this.assignPolicyInternal({
          tenantId,
          policyId: id,
          policyVersion: updated.version,
          assignerId: user.id,
          assignees: allTargetIds,
          dueAt: updated.dueDate,
        });
      }
    } else if (data.assignees) {
      newAssignedCount = await this.assignPolicyInternal({
        tenantId,
        policyId: id,
        policyVersion: updated.version,
        assignerId: user.id,
        assignees: data.assignees,
        dueAt: updated.dueDate,
      });
    }

    if (normalizedVerLabel) {
      await syncPolicyVersionColumn(id, normalizedVerLabel);
    }

    await this.logAudit({
      tenantId,
      policyId: id,
      actorUserId: user.id,
      action: 'POLICY_UPDATED',
      details: `${user.name} updated policy "${updated.title}" (${normalizedVerLabel || formatVersionLabel(null, updated.version)})${newAssignedCount > 0 ? ` and assigned to ${newAssignedCount} employee(s) for re-signing` : ''}.`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
      metadata: { newVersion: version, versionString: normalizedVerLabel, newAssignments: newAssignedCount },
    });

    const eventId = makePolicyEventId('pol-upd');
    emitToTenant(tenantId, 'policy_updated', { eventId, policyId: id, title: updated.title, version: updated.version });
    emitToHrPolicies(tenantId, 'policy:updated', { eventId, policyId: id, title: updated.title, version: updated.version });
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyId: id });

    return this.getPolicyById({ tenantId, id });
  }

  /**
   * Publish a draft policy.
   */
  async publishPolicy({ tenantId, user, id, assignees, req }) {
    const existing = await prisma.policy.findFirst({
      where: { id, tenantId },
    });

    if (!existing) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      const pol = await tx.policy.update({
        where: { id },
        data: {
          status: 'PUBLISHED',
          publishedAt: now,
          publishedById: user.id,
        },
      });
      await tx.policyVersion.updateMany({
        where: { policyId: id, tenantId, versionNumber: pol.version },
        data: { status: 'PUBLISHED', isCurrent: true, publishedAt: now, publishedById: user.id, archivedAt: null },
      });
      return pol;
    });

    await syncPolicyVersionColumn(id, formatVersionLabel(null, updated.version), null);

    let assignedCount = 0;
    if (assignees) {
      assignedCount = await this.assignPolicyInternal({
        tenantId,
        policyId: id,
        policyVersion: updated.version,
        assignerId: user.id,
        assignees,
        dueAt: updated.effectiveDate || updated.dueDate,
      });
    }

    await this.logAudit({
      tenantId,
      policyId: id,
      actorUserId: user.id,
      action: 'POLICY_PUBLISHED',
      details: `${user.name} published policy "${updated.title}" (v${updated.version}) with ${assignedCount} assignment(s).`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
    });

    const eventId = makePolicyEventId('pol-pub');
    emitToTenant(tenantId, 'policy_published', { eventId, policyId: id, title: updated.title });
    emitToTenant(tenantId, 'policy:published', { eventId, policyId: id, title: updated.title });
    emitToHrPolicies(tenantId, 'policy:updated', { eventId, policyId: id, title: updated.title, status: 'PUBLISHED' });
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyId: id });

    return this.getPolicyById({ tenantId, id });
  }

  /**
   * Archive a policy and record archivedAt timestamp without overwriting history.
   */
  async archivePolicy({ tenantId, user, id, req }) {
    const existing = await prisma.policy.findFirst({
      where: { id, tenantId },
    });

    if (!existing) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      const pol = await tx.policy.update({
        where: { id },
        data: { status: 'ARCHIVED' },
      });
      await tx.policyVersion.updateMany({
        where: { policyId: id, tenantId, isCurrent: true },
        data: { status: 'ARCHIVED', isCurrent: false, archivedAt: now },
      });
      return pol;
    });

    const extras = await getPolicyExtrasMap([id]);
    const currentLabel = extras.get(id)?.versionString || formatVersionLabel(null, updated.version);
    await syncPolicyVersionColumn(id, currentLabel, now);

    await this.logAudit({
      tenantId,
      policyId: id,
      actorUserId: user.id,
      action: 'POLICY_ARCHIVED',
      details: `${user.name} archived policy "${updated.title}".`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
    });

    const eventId = makePolicyEventId('pol-arch');
    emitToTenant(tenantId, 'policy_archived', { eventId, policyId: id });
    emitToTenant(tenantId, 'policy:archived', { eventId, policyId: id, title: updated.title });
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyId: id });

    return { success: true, message: 'Policy archived successfully' };
  }

  /**
   * Restore an archived policy back to Published or Draft without losing history.
   */
  async restorePolicy({ tenantId, user, id, req }) {
    const existing = await prisma.policy.findFirst({
      where: { id, tenantId },
    });

    if (!existing) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }
    if (existing.status !== 'ARCHIVED') {
      const err = new Error('Only archived policies can be restored');
      err.status = 400;
      throw err;
    }

    const targetStatus = existing.publishedAt ? 'PUBLISHED' : 'DRAFT';
    const updated = await prisma.$transaction(async (tx) => {
      const pol = await tx.policy.update({
        where: { id },
        data: { status: targetStatus },
      });
      await tx.policyVersion.updateMany({
        where: { policyId: id, tenantId, versionNumber: existing.version },
        data: {
          status: targetStatus,
          isCurrent: targetStatus === 'PUBLISHED',
          archivedAt: null,
        },
      });
      return pol;
    });

    const extras = await getPolicyExtrasMap([id]);
    const currentLabel = extras.get(id)?.versionString || formatVersionLabel(null, updated.version);
    await syncPolicyVersionColumn(id, currentLabel, null);

    await this.logAudit({
      tenantId,
      policyId: id,
      actorUserId: user.id,
      action: 'POLICY_RESTORED',
      details: `${user.name} restored policy "${updated.title}" to ${targetStatus}.`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
    });

    const eventId = makePolicyEventId('pol-rest');
    emitToTenant(tenantId, 'policy:restored', { eventId, policyId: id, title: updated.title, status: targetStatus });
    emitToHrPolicies(tenantId, 'policy:updated', { eventId, policyId: id, title: updated.title, status: targetStatus });
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyId: id });

    return this.getPolicyById({ tenantId, id });
  }

  /**
   * Bulk archive multiple selected policies in a single transaction.
   */
  async bulkArchivePolicies({ tenantId, user, policyIds, req }) {
    const uniqueIds = [...new Set(policyIds)];
    const owned = await prisma.policy.findMany({
      where: { tenantId, id: { in: uniqueIds }, status: { not: 'ARCHIVED' } },
      select: { id: true, title: true },
    });

    if (owned.length === 0) {
      return { success: true, count: 0, message: 'No active or draft policies selected to archive.' };
    }

    const now = new Date();
    const targetIds = owned.map((p) => p.id);

    await prisma.$transaction([
      prisma.policy.updateMany({
        where: { id: { in: targetIds }, tenantId },
        data: { status: 'ARCHIVED' },
      }),
      prisma.policyVersion.updateMany({
        where: { policyId: { in: targetIds }, tenantId, isCurrent: true },
        data: { status: 'ARCHIVED', isCurrent: false, archivedAt: now },
      }),
    ]);

    await prisma.$executeRaw`
      UPDATE "policies" SET "archivedAt" = ${now}
      WHERE "id" IN (${Prisma.join(targetIds)})
    `.catch(() => {});

    for (const p of owned) {
      await this.logAudit({
        tenantId,
        policyId: p.id,
        actorUserId: user.id,
        action: 'POLICY_ARCHIVED',
        details: `${user.name} bulk-archived policy "${p.title}".`,
        ipAddress: this.getClientIp(req),
        userAgent: req.headers['user-agent'],
      });
    }

    const eventId = makePolicyEventId('pol-barch');
    emitToTenant(tenantId, 'policy_archived', { eventId, policyIds: targetIds });
    emitToTenant(tenantId, 'policy:archived', { eventId, policyIds: targetIds });
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyIds: targetIds });

    return { success: true, count: targetIds.length, message: `${targetIds.length} policy(ies) archived.` };
  }

  /**
   * Permanently delete a policy and all its related assignments/acceptances.
   */
  async deletePolicy({ tenantId, user, id, req }) {
    const existing = await prisma.policy.findFirst({
      where: { id, tenantId },
    });

    if (!existing) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    await prisma.policy.delete({
      where: { id },
    });

    emitToTenant(tenantId, 'policy_deleted', { policyId: id, title: existing.title });

    return { success: true, message: `Policy "${existing.title}" deleted successfully` };
  }

  /**
   * List all versions and archives for a specific policy.
   */
  async getPolicyVersions({ tenantId, policyId }) {
    const policy = await prisma.policy.findFirst({
      where: { id: policyId, tenantId },
      select: { id: true, title: true, version: true, status: true },
    });

    if (!policy) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    const versions = await prisma.policyVersion.findMany({
      where: { policyId, tenantId },
      include: {
        uploadedBy: { select: { id: true, name: true, email: true, role: true } },
        publishedBy: { select: { id: true, name: true, email: true, role: true } },
      },
      orderBy: { versionNumber: 'desc' },
    });

    // Backfill if empty (legacy policy safety)
    if (versions.length === 0) {
      const fullPolicy = await prisma.policy.findUnique({ where: { id: policyId } });
      if (fullPolicy) {
        const v = await prisma.policyVersion.create({
          data: {
            tenantId,
            policyId: fullPolicy.id,
            versionNumber: fullPolicy.version || 1,
            versionString: (fullPolicy.version || 1).toFixed(1),
            title: fullPolicy.title,
            description: fullPolicy.description,
            changeNotes: 'Initial policy document',
            content: fullPolicy.content,
            category: fullPolicy.category,
            status: fullPolicy.status,
            isCurrent: fullPolicy.status === 'PUBLISHED',
            pdfUrl: fullPolicy.pdfUrl,
            pdfOriginalName: fullPolicy.pdfOriginalName,
            contentHash: fullPolicy.contentHash,
            effectiveDate: fullPolicy.effectiveDate || fullPolicy.createdAt,
            expiryDate: fullPolicy.expiryDate || null,
            dueDate: fullPolicy.dueDate,
            uploadedById: fullPolicy.createdById,
            publishedById: fullPolicy.publishedById,
            publishedAt: fullPolicy.publishedAt,
            createdAt: fullPolicy.createdAt,
          },
          include: {
            uploadedBy: { select: { id: true, name: true, email: true, role: true } },
            publishedBy: { select: { id: true, name: true, email: true, role: true } },
          },
        });
        versions.push(v);
      }
    }

    // Attach stats (signed / assigned count per version)
    const versionNumbers = versions.map(v => v.versionNumber);
    const [assignments, acceptances] = await Promise.all([
      prisma.policyAssignment.groupBy({
        by: ['policyVersion'],
        where: { policyId, tenantId, policyVersion: { in: versionNumbers } },
        _count: { id: true },
      }),
      prisma.policyAcceptance.groupBy({
        by: ['policyVersion'],
        where: { policyId, tenantId, policyVersion: { in: versionNumbers } },
        _count: { id: true },
      }),
    ]);

    const assignMap = new Map(assignments.map(a => [a.policyVersion, a._count.id]));
    const acceptMap = new Map(acceptances.map(a => [a.policyVersion, a._count.id]));

    const enrichedVersions = versions.map(v => {
      const totalAssigned = assignMap.get(v.versionNumber) || 0;
      const signedCount = acceptMap.get(v.versionNumber) || 0;
      const compliancePercentage = totalAssigned > 0 ? Math.round((signedCount / totalAssigned) * 100) : 0;
      return {
        ...v,
        totalAssigned,
        signedCount,
        compliancePercentage,
      };
    });

    const currentVersion = enrichedVersions.find(v => v.isCurrent) || enrichedVersions[0] || null;
    const archives = enrichedVersions.filter(v => v.id !== currentVersion?.id);

    return {
      policy: {
        id: policy.id,
        title: policy.title,
        currentVersionNumber: policy.version,
        status: policy.status,
      },
      currentVersion,
      archives,
      allVersions: enrichedVersions,
    };
  }

  /**
   * Get single policy version.
   */
  async getPolicyVersionById({ tenantId, policyId, versionId }) {
    const version = await prisma.policyVersion.findFirst({
      where: { id: versionId, policyId, tenantId },
      include: {
        uploadedBy: { select: { id: true, name: true, email: true, role: true } },
        publishedBy: { select: { id: true, name: true, email: true, role: true } },
      },
    });

    if (!version) {
      const err = new Error('Policy version not found');
      err.status = 404;
      throw err;
    }

    const [totalAssigned, signedCount] = await Promise.all([
      prisma.policyAssignment.count({
        where: { policyId, tenantId, policyVersion: version.versionNumber },
      }),
      prisma.policyAcceptance.count({
        where: { policyId, tenantId, policyVersion: version.versionNumber },
      }),
    ]);

    return {
      ...version,
      totalAssigned,
      signedCount,
      compliancePercentage: totalAssigned > 0 ? Math.round((signedCount / totalAssigned) * 100) : 0,
    };
  }

  /**
   * Upload a new policy PDF and create a new sequential version.
   * Requirement 1: Never overwrite or delete the existing policy document.
   * Requirement 2: Automatically archive the previous active version.
   * Requirement 3: Set newly uploaded policy as current active only after successful validation and publishing.
   * Requirement 4: Maintain sequential version numbers (1.0, 2.0, 3.0).
   * Requirement 5: Store policy name, version, PDF URL, upload date, uploaded by, effective date, expiry date, change notes, status.
   */
  async createPolicyVersion({ tenantId, policyId, user, data, req }) {
    const policy = await prisma.policy.findFirst({
      where: { id: policyId, tenantId },
    });

    if (!policy) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    const latestVersion = await prisma.policyVersion.findFirst({
      where: { policyId, tenantId },
      orderBy: { versionNumber: 'desc' },
    });

    const nextVersionNumber = latestVersion ? latestVersion.versionNumber + 1 : (policy.version ? policy.version + 1 : 2);
    const versionString = formatVersionLabel(data.version || data.versionString, nextVersionNumber);

    const existingVersions = await prisma.policyVersion.findMany({
      where: { policyId, tenantId },
      select: { versionString: true, versionNumber: true },
    });
    if (existingVersions.some((v) => formatVersionLabel(v.versionString, v.versionNumber) === versionString)) {
      const err = new Error(`Version ${versionString} already exists for "${policy.title}". Please use a unique version string.`);
      err.status = 409;
      throw err;
    }

    const isPublished = data.status === 'PUBLISHED';
    const now = new Date();
    const resolvedDate = data.effectiveDate || data.dueDate;
    const effectiveDate = resolvedDate ? new Date(resolvedDate) : (policy.effectiveDate || now);
    const expiryDate = data.expiryDate ? new Date(data.expiryDate) : null;
    const dueDate = resolvedDate ? new Date(resolvedDate) : (policy.dueDate || effectiveDate);
    const content = data.content !== undefined ? data.content.trim() : policy.content;
    const contentHash = this.computeContentHash(content, nextVersionNumber);

    const result = await prisma.$transaction(async (tx) => {
      if (isPublished) {
        // Automatically archive any currently active versions
        await tx.policyVersion.updateMany({
          where: { policyId, tenantId, isCurrent: true },
          data: { isCurrent: false, status: 'ARCHIVED', archivedAt: now },
        });
      }

      // Create new immutable PolicyVersion
      const newVersion = await tx.policyVersion.create({
        data: {
          tenantId,
          policyId,
          versionNumber: nextVersionNumber,
          versionString,
          title: (data.name || data.title || policy.title).trim(),
          description: data.description !== undefined ? (data.description ? data.description.trim() : null) : policy.description,
          changeNotes: data.changeNotes ? data.changeNotes.trim() : `Version ${versionString} uploaded`,
          content,
          category: data.category ? data.category.trim() : policy.category,
          status: isPublished ? 'PUBLISHED' : 'DRAFT',
          isCurrent: isPublished,
          pdfUrl: data.pdfUrl ?? policy.pdfUrl ?? null,
          pdfOriginalName: data.pdfOriginalName || (data.pdfUrl ? `${data.name || data.title || policy.title}_${versionString}.pdf` : policy.pdfOriginalName || null),
          contentHash,
          effectiveDate,
          expiryDate,
          dueDate,
          uploadedById: user.id,
          publishedById: isPublished ? user.id : null,
          publishedAt: isPublished ? now : null,
        },
        include: {
          uploadedBy: { select: { id: true, name: true, email: true, role: true } },
          publishedBy: { select: { id: true, name: true, email: true, role: true } },
        },
      });

      if (isPublished) {
        // Update parent policy to reflect this active version
        await tx.policy.update({
          where: { id: policyId },
          data: {
            title: newVersion.title,
            category: newVersion.category,
            version: nextVersionNumber,
            ...(hasPolicyVersionStringField ? { versionString } : {}),
            pdfUrl: newVersion.pdfUrl,
            pdfOriginalName: newVersion.pdfOriginalName,
            contentHash: newVersion.contentHash,
            effectiveDate: newVersion.effectiveDate,
            expiryDate: newVersion.expiryDate,
            dueDate: newVersion.dueDate,
            content: newVersion.content,
            status: 'PUBLISHED',
            publishedAt: now,
            publishedById: user.id,
          },
        });
      }

      return newVersion;
    });

    if (isPublished) {
      await syncPolicyVersionColumn(policyId, versionString, null);
    }

    let assignedCount = 0;
    if (isPublished) {
      let targetUserIds = [];
      if (data.assignees === 'ALL') {
        const allMembers = await prisma.tenantUser.findMany({
          where: { tenantId, isDeleted: false, status: { in: ['ACTIVE', 'INVITED'] } },
          select: { id: true },
        });
        targetUserIds = allMembers.map(u => u.id);
      } else if (Array.isArray(data.assignees) && data.assignees.length > 0) {
        targetUserIds = data.assignees;
      } else {
        const prevAssignments = await prisma.policyAssignment.findMany({
          where: { tenantId, policyId },
          select: { userId: true },
          distinct: ['userId'],
        });
        targetUserIds = prevAssignments.map(a => a.userId);
      }

      if (targetUserIds.length > 0) {
        assignedCount = await this.assignPolicyInternal({
          tenantId,
          policyId,
          policyVersion: nextVersionNumber,
          policyVersionLabel: versionString,
          assignerId: user.id,
          assignees: targetUserIds,
          dueAt: result.dueDate,
        });
      }
    }

    await this.logAudit({
      tenantId,
      policyId,
      actorUserId: user.id,
      action: isPublished ? 'POLICY_VERSION_PUBLISHED' : 'POLICY_VERSION_UPLOADED',
      details: `${user.name} uploaded new version ${versionString} for policy "${policy.title}" (${result.pdfOriginalName || 'Document text'})` + (isPublished ? ` and published as active (${assignedCount} assigned)` : ' as draft'),
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
      metadata: {
        versionNumber: nextVersionNumber,
        versionString,
        pdfUrl: result.pdfUrl,
        pdfOriginalName: result.pdfOriginalName,
        changeNotes: result.changeNotes,
        effectiveDate: result.effectiveDate,
        expiryDate: result.expiryDate,
        assignedCount,
      },
    });

    const eventId = makePolicyEventId('pol-ver');
    emitToTenant(tenantId, 'policy_version_updated', {
      eventId,
      policyId,
      versionId: result.id,
      versionString,
      isPublished,
    });
    emitToHrPolicies(tenantId, 'policy:updated', {
      eventId,
      policyId,
      title: result.title,
      versionId: result.id,
      versionString,
      isPublished,
    });
    if (isPublished) {
      emitToTenant(tenantId, 'policy:published', { eventId, policyId, title: result.title, versionString });
    }
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyId });

    return result;
  }

  /**
   * Publish a draft policy version.
   */
  async publishPolicyVersion({ tenantId, policyId, versionId, user, assignees, req }) {
    const version = await prisma.policyVersion.findFirst({
      where: { id: versionId, policyId, tenantId },
      include: { policy: true },
    });

    if (!version) {
      const err = new Error('Policy version not found');
      err.status = 404;
      throw err;
    }

    const now = new Date();

    const updatedVersion = await prisma.$transaction(async (tx) => {
      // Archive other active versions
      await tx.policyVersion.updateMany({
        where: { policyId, tenantId, isCurrent: true, id: { not: versionId } },
        data: { isCurrent: false, status: 'ARCHIVED', archivedAt: now },
      });

      // Mark this version active & published
      const published = await tx.policyVersion.update({
        where: { id: versionId },
        data: {
          status: 'PUBLISHED',
          isCurrent: true,
          publishedAt: now,
          publishedById: user.id,
        },
        include: {
          uploadedBy: { select: { id: true, name: true, email: true, role: true } },
          publishedBy: { select: { id: true, name: true, email: true, role: true } },
        },
      });

      // Update parent policy
      await tx.policy.update({
        where: { id: policyId },
        data: {
          version: published.versionNumber,
          pdfUrl: published.pdfUrl,
          pdfOriginalName: published.pdfOriginalName,
          contentHash: published.contentHash,
          effectiveDate: published.effectiveDate,
          expiryDate: published.expiryDate,
          dueDate: published.dueDate,
          content: published.content,
          status: 'PUBLISHED',
          publishedAt: now,
          publishedById: user.id,
        },
      });

      return published;
    });

    await syncPolicyVersionColumn(policyId, formatVersionLabel(updatedVersion.versionString, updatedVersion.versionNumber), null);

    let assignedCount = 0;
    if (assignees) {
      assignedCount = await this.assignPolicyInternal({
        tenantId,
        policyId,
        policyVersion: updatedVersion.versionNumber,
        policyVersionLabel: formatVersionLabel(updatedVersion.versionString, updatedVersion.versionNumber),
        assignerId: user.id,
        assignees,
        dueAt: updatedVersion.dueDate,
      });
    }

    await this.logAudit({
      tenantId,
      policyId,
      actorUserId: user.id,
      action: 'POLICY_VERSION_PUBLISHED',
      details: `${user.name} published policy version ${updatedVersion.versionString} as current active mandate (${assignedCount} assigned).`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
    });

    const eventId = makePolicyEventId('pol-vpub');
    emitToTenant(tenantId, 'policy_version_updated', {
      eventId,
      policyId,
      versionId: updatedVersion.id,
      versionString: updatedVersion.versionString,
      isPublished: true,
    });
    emitToTenant(tenantId, 'policy:published', {
      eventId,
      policyId,
      versionId: updatedVersion.id,
      versionString: updatedVersion.versionString,
    });
    emitToHrPolicies(tenantId, 'policy:updated', { eventId, policyId, versionId: updatedVersion.id });
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyId });

    return updatedVersion;
  }

  /**
   * Restore an archived version by creating a new incremented version.
   * Requirement 9: Support restoring a previous version without deleting existing versions.
   * Restoring must create a new version rather than overwrite history.
   */
  async restorePolicyVersion({ tenantId, policyId, versionId, user, data, req }) {
    const policy = await prisma.policy.findFirst({
      where: { id: policyId, tenantId },
    });

    if (!policy) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    const targetVersion = await prisma.policyVersion.findFirst({
      where: { id: versionId, policyId, tenantId },
    });

    if (!targetVersion) {
      const err = new Error('Policy version to restore not found');
      err.status = 404;
      throw err;
    }

    const latestVersion = await prisma.policyVersion.findFirst({
      where: { policyId, tenantId },
      orderBy: { versionNumber: 'desc' },
    });

    const nextVersionNumber = latestVersion ? latestVersion.versionNumber + 1 : (policy.version + 1);
    const versionString = `v${nextVersionNumber}.0`;
    const now = new Date();

    const changeNotes = data?.changeNotes?.trim() || `Restored from Version ${targetVersion.versionString} (${targetVersion.pdfOriginalName || 'previous document'})`;
    const effectiveDate = data?.effectiveDate ? new Date(data.effectiveDate) : now;
    const expiryDate = data?.expiryDate ? new Date(data.expiryDate) : targetVersion.expiryDate;
    const dueDate = data?.dueDate ? new Date(data.dueDate) : (policy.dueDate || effectiveDate);

    const newVersion = await prisma.$transaction(async (tx) => {
      // Archive current active versions
      await tx.policyVersion.updateMany({
        where: { policyId, tenantId, isCurrent: true },
        data: { isCurrent: false, status: 'ARCHIVED', archivedAt: now },
      });

      // Create brand-new sequential version preserving history
      const restored = await tx.policyVersion.create({
        data: {
          tenantId,
          policyId,
          versionNumber: nextVersionNumber,
          versionString,
          title: targetVersion.title,
          description: targetVersion.description,
          changeNotes,
          content: targetVersion.content,
          category: targetVersion.category,
          status: 'PUBLISHED',
          isCurrent: true,
          pdfUrl: targetVersion.pdfUrl,
          pdfOriginalName: targetVersion.pdfOriginalName,
          contentHash: targetVersion.contentHash,
          effectiveDate,
          expiryDate,
          dueDate,
          uploadedById: user.id,
          publishedById: user.id,
          publishedAt: now,
        },
        include: {
          uploadedBy: { select: { id: true, name: true, email: true, role: true } },
          publishedBy: { select: { id: true, name: true, email: true, role: true } },
        },
      });

      // Update parent policy
      await tx.policy.update({
        where: { id: policyId },
        data: {
          version: nextVersionNumber,
          ...(hasPolicyVersionStringField ? { versionString } : {}),
          pdfUrl: restored.pdfUrl,
          pdfOriginalName: restored.pdfOriginalName,
          contentHash: restored.contentHash,
          effectiveDate: restored.effectiveDate,
          expiryDate: restored.expiryDate,
          dueDate: restored.dueDate,
          content: restored.content,
          status: 'PUBLISHED',
          publishedAt: now,
          publishedById: user.id,
        },
      });

      return restored;
    });

    await syncPolicyVersionColumn(policyId, versionString, null);

    let assignedCount = 0;
    const prevAssignments = await prisma.policyAssignment.findMany({
      where: { tenantId, policyId },
      select: { userId: true },
      distinct: ['userId'],
    });
    const targetUserIds = prevAssignments.map(a => a.userId);

    if (targetUserIds.length > 0) {
      assignedCount = await this.assignPolicyInternal({
        tenantId,
        policyId,
        policyVersion: nextVersionNumber,
        policyVersionLabel: versionString,
        assignerId: user.id,
        assignees: targetUserIds,
        dueAt: newVersion.dueDate,
      });
    }

    await this.logAudit({
      tenantId,
      policyId,
      actorUserId: user.id,
      action: 'POLICY_VERSION_RESTORED',
      details: `${user.name} restored policy "${policy.title}" from Version ${targetVersion.versionString} as new active Version ${versionString} (${assignedCount} assigned for sign-off).`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
      metadata: {
        restoredFromVersionId: targetVersion.id,
        restoredFromVersionString: targetVersion.versionString,
        newVersionNumber: nextVersionNumber,
        newVersionString: versionString,
        changeNotes,
        assignedCount,
      },
    });

    const eventId = makePolicyEventId('pol-vrest');
    emitToTenant(tenantId, 'policy_version_updated', {
      eventId,
      policyId,
      versionId: newVersion.id,
      versionString,
      isPublished: true,
      restoredFrom: targetVersion.versionString,
    });
    emitToTenant(tenantId, 'policy:restored', {
      eventId,
      policyId,
      versionId: newVersion.id,
      versionString,
      title: policy.title,
    });
    emitToTenant(tenantId, 'policy:published', {
      eventId,
      policyId,
      versionId: newVersion.id,
      versionString,
      title: policy.title,
    });
    emitToHrPolicies(tenantId, 'compliance:updated', { eventId, policyId });

    return newVersion;
  }

  /**
   * Electronically sign and accept a policy.
   * Derives IP, userAgent, and timestamp securely on the backend.
   */
  async signPolicy({ tenantId, user, policyId, req }) {
    const policy = await prisma.policy.findFirst({
      where: { id: policyId, tenantId },
    });

    if (!policy) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    if (policy.status !== 'PUBLISHED') {
      const err = new Error('Cannot sign an unpublished or archived policy mandate');
      err.status = 400;
      throw err;
    }

    // Find assignment for this user and current policy version
    const assignment = await prisma.policyAssignment.findFirst({
      where: {
        tenantId,
        policyId,
        userId: user.id,
        policyVersion: policy.version,
      },
    });

    if (!assignment) {
      const err = new Error('This policy is not assigned to you or you are not authorized to sign it');
      err.status = 403;
      throw err;
    }

    if (assignment.status === 'SIGNED' || assignment.signedAt) {
      const err = new Error('You have already electronically signed this policy agreement');
      err.status = 400;
      throw err;
    }

    const ipAddress = this.getClientIp(req);
    const userAgent = req.headers['user-agent'] || 'Unknown Client';
    const signedAt = new Date();
    const legalDeclaration = `I hereby electronically sign and confirm that I have read, understood, and agree to follow all conditions outlined in the ${policy.title}.`;

    // Execute atomic transaction
    const result = await prisma.$transaction(async (tx) => {
      // Create immutable acceptance record
      const acceptance = await tx.policyAcceptance.create({
        data: {
          tenantId,
          policyId,
          policyVersion: policy.version,
          assignmentId: assignment.id,
          userId: user.id,
          signedAt,
          ipAddress,
          userAgent,
          contentHash: policy.contentHash,
          complianceCheck: 'Verified Audit',
          legalDeclaration,
        },
      });

      // Update assignment
      const updatedAssignment = await tx.policyAssignment.update({
        where: { id: assignment.id },
        data: {
          status: 'SIGNED',
          signedAt,
          acceptanceId: acceptance.id,
        },
      });

      // Log tamper-evident audit entry
      await tx.policyAuditLog.create({
        data: {
          tenantId,
          policyId,
          actorUserId: user.id,
          action: 'POLICY_SIGNED',
          details: `${user.name} electronically signed policy "${policy.title}" (v${policy.version}) from IP ${ipAddress}.`,
          ipAddress,
          userAgent,
          metadata: {
            acceptanceId: acceptance.id,
            version: policy.version,
            contentHash: policy.contentHash,
          },
        },
      });

      return { acceptance, updatedAssignment };
    });

    const extras = await getPolicyExtrasMap([policyId]);
    const signedVersionLabel = extras.get(policyId)?.versionString || formatVersionLabel(null, policy.version);

    const eventId = makePolicyEventId('pol-sign');
    emitToTenant(tenantId, 'policy_signed', {
      eventId,
      policyId,
      userId: user.id,
      userName: user.name,
      policyTitle: policy.title,
      version: signedVersionLabel,
      signedAt,
    });
    emitToHrPolicies(tenantId, 'policy:signed', {
      eventId,
      policyId,
      userId: user.id,
      userName: user.name,
      policyTitle: policy.title,
      version: signedVersionLabel,
      signedAt,
    });
    emitToUser(tenantId, user.id, 'policy:signed', {
      eventId,
      policyId,
      userId: user.id,
      userName: user.name,
      policyTitle: policy.title,
      version: signedVersionLabel,
      signedAt,
    });
    emitToHrPolicies(tenantId, 'compliance:updated', {
      eventId,
      policyId,
      userId: user.id,
    });

    return {
      success: true,
      message: 'Policy electronically signed and verified successfully',
      acceptance: result.acceptance,
    };
  }

  /**
   * Get policies assigned to currently authenticated user (Employee view).
   */
  async getMyPolicies({ tenantId, userId }) {
    const assignments = await prisma.policyAssignment.findMany({
      where: {
        tenantId,
        userId,
        policy: {
          status: { in: ['PUBLISHED', 'ARCHIVED'] },
        },
      },
      include: {
        policy: {
          select: {
            id: true,
            title: true,
            description: true,
            content: true,
            category: true,
            version: true,
            status: true,
            pdfUrl: true,
            pdfOriginalName: true,
            publishedAt: true,
            effectiveDate: true,
            dueDate: true,
          },
        },
        acceptance: {
          select: {
            id: true,
            signedAt: true,
            ipAddress: true,
            complianceCheck: true,
            contentHash: true,
          },
        },
      },
      orderBy: { assignedAt: 'desc' },
    });

    // ── Self-healing backfill ─────────────────────────────────────────────────
    // Policies published with "ALL" before the status-filter fix was deployed
    // will have 0 assignment records for any user. Detect and auto-assign this
    // user so they see the policy without HR needing to republish.
    const assignedPolicyIds = new Set(assignments.map(a => a.policyId));

    const unassignedPublished = await prisma.policy.findMany({
      where: {
        tenantId,
        status: 'PUBLISHED',
        id: { notIn: Array.from(assignedPolicyIds) },
        // Only backfill org-wide policies: those with 0 assignments at all
        assignments: { none: {} },
      },
      select: {
        id: true,
        version: true,
        createdById: true,
        dueDate: true,
        title: true,
        description: true,
        content: true,
        category: true,
        pdfUrl: true,
        pdfOriginalName: true,
        publishedAt: true,
        effectiveDate: true,
      },
    });

    if (unassignedPublished.length > 0) {
      // Confirm the current user is actually a valid tenant member before backfilling
      const isMember = await prisma.tenantUser.findFirst({
        where: { tenantId, id: userId, isDeleted: false, status: { in: ['ACTIVE', 'INVITED'] } },
        select: { id: true },
      });

      if (isMember) {
        const backfillData = unassignedPublished.map(p => ({
          tenantId,
          policyId: p.id,
          policyVersion: p.version,
          userId,
          assignedById: p.createdById,
          assignedAt: new Date(),
          dueAt: p.dueDate || null,
          status: 'PENDING',
        }));

        await prisma.policyAssignment.createMany({
          data: backfillData,
          skipDuplicates: true,
        });

        // Re-fetch so backfilled assignments are included in the response
        return this.getMyPolicies({ tenantId, userId });
      }
    }
    // ── End self-healing backfill ─────────────────────────────────────────────

    // Filter to latest policy version for each unique policy
    const policyMap = new Map();
    for (const a of assignments) {
      if (!policyMap.has(a.policyId)) {
        policyMap.set(a.policyId, a);
      } else {
        const existing = policyMap.get(a.policyId);
        if (a.policyVersion > existing.policyVersion) {
          policyMap.set(a.policyId, a);
        }
      }
    }

    const uniqueAssignments = Array.from(policyMap.values());

    return uniqueAssignments.map(a => ({
      assignmentId: a.id,
      id: a.policy.id,
      title: a.policy.title,
      description: a.policy.description,
      content: a.policy.content,
      category: a.policy.category,
      version: a.policyVersion,
      pdfUrl: a.policy.pdfUrl,
      pdfOriginalName: a.policy.pdfOriginalName,
      publishedAt: a.policy.publishedAt,
      effectiveDate: a.policy.effectiveDate,
      assignedAt: a.assignedAt,
      dueAt: a.dueAt || a.policy.dueDate,
      status: a.status,
      signedAt: a.signedAt,
      hasSigned: a.status === 'SIGNED' && Boolean(a.signedAt) && a.policyVersion === a.policy.version,
      acceptance: a.acceptance || null,
    }));
  }

  /**
   * List policies for HR/Admin with calculated compliance statistics from database.
   */
  async listPolicies({ tenantId, status, category, search, includeArchived = 'true', sortBy = 'createdAt', sortOrder = 'desc', page = 1, limit = 50 }) {
    const where = { tenantId };

    if (status && status !== 'ALL') {
      where.status = status;
    } else if (includeArchived === 'false') {
      where.status = { not: 'ARCHIVED' };
    }

    if (category && category !== 'ALL') {
      where.category = category;
    }

    if (search && search.trim()) {
      where.OR = [
        { title: { contains: search.trim(), mode: 'insensitive' } },
        { description: { contains: search.trim(), mode: 'insensitive' } },
        { category: { contains: search.trim(), mode: 'insensitive' } },
      ];
    }

    const orderDir = sortOrder === 'asc' ? 'asc' : 'desc';
    const orderByMap = {
      title: [{ title: orderDir }, { createdAt: 'desc' }],
      version: [{ version: orderDir }, { createdAt: 'desc' }],
      publishedAt: [{ publishedAt: orderDir }, { createdAt: 'desc' }],
      effectiveDate: [{ effectiveDate: orderDir }, { createdAt: 'desc' }],
      status: [{ status: orderDir }, { createdAt: 'desc' }],
      createdAt: [{ createdAt: orderDir }],
    };
    const orderBy = orderByMap[sortBy] || [{ createdAt: 'desc' }];

    const [total, policies, statusCounts] = await Promise.all([
      prisma.policy.count({ where }),
      prisma.policy.findMany({
        where,
        include: {
          createdBy: { select: { id: true, name: true, email: true } },
          publishedBy: { select: { id: true, name: true, email: true } },
          versions: {
            select: { id: true, versionNumber: true, versionString: true, isCurrent: true, archivedAt: true },
            orderBy: { versionNumber: 'desc' },
          },
          assignments: {
            select: {
              id: true,
              status: true,
              signedAt: true,
              userId: true,
            },
          },
        },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.policy.groupBy({
        by: ['status'],
        where: { tenantId },
        _count: { id: true },
      }),
    ]);

    const extrasMap = await getPolicyExtrasMap(policies.map((p) => p.id));

    const summary = { total: 0, active: 0, draft: 0, archived: 0 };
    for (const row of statusCounts) {
      const cnt = row._count?.id || 0;
      summary.total += cnt;
      if (row.status === 'PUBLISHED') summary.active += cnt;
      else if (row.status === 'DRAFT') summary.draft += cnt;
      else if (row.status === 'ARCHIVED') summary.archived += cnt;
    }

    const items = policies.map(p => {
      const totalAssigned = p.assignments.length;
      const signedCount = p.assignments.filter(a => a.status === 'SIGNED').length;
      const pendingCount = p.assignments.filter(a => a.status === 'PENDING').length;
      const compliancePercentage = totalAssigned > 0 ? Math.round((signedCount / totalAssigned) * 100) : 0;
      const currentVerRow = (p.versions || []).find((v) => v.isCurrent) || (p.versions || [])[0];
      const extra = extrasMap.get(p.id);
      const versionLabel = formatVersionLabel(
        extra?.versionString || currentVerRow?.versionString,
        p.version
      );

      return {
        id: p.id,
        title: p.title,
        name: p.title,
        description: p.description,
        content: p.content,
        category: p.category,
        status: p.status,
        version: p.version,
        versionString: versionLabel,
        pdfUrl: p.pdfUrl,
        pdfOriginalName: p.pdfOriginalName,
        publishedAt: p.publishedAt,
        effectiveDate: p.effectiveDate || p.dueDate,
        dueDate: p.dueDate || p.effectiveDate,
        archivedAt: extra?.archivedAt || currentVerRow?.archivedAt || null,
        createdAt: p.createdAt,
        createdBy: p.createdBy,
        publishedBy: p.publishedBy,
        totalAssigned,
        signedCount,
        pendingCount,
        compliancePercentage,
      };
    });

    return {
      items,
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get single policy with complete compliance details and assignment list.
   */
  async getPolicyById({ tenantId, id }) {
    const policy = await prisma.policy.findFirst({
      where: { id, tenantId },
      include: {
        createdBy: { select: { id: true, name: true, email: true, role: true } },
        publishedBy: { select: { id: true, name: true, email: true, role: true } },
        versions: {
          include: {
            uploadedBy: { select: { id: true, name: true, email: true, role: true } },
            publishedBy: { select: { id: true, name: true, email: true, role: true } },
          },
          orderBy: { versionNumber: 'desc' },
        },
        assignments: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
                department: true,
                designation: true,
              },
            },
            acceptance: {
              select: {
                id: true,
                signedAt: true,
                ipAddress: true,
                complianceCheck: true,
              },
            },
          },
          orderBy: { assignedAt: 'desc' },
        },
        auditLogs: {
          include: {
            actor: { select: { id: true, name: true, role: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
      },
    });

    if (!policy) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    const totalAssigned = policy.assignments.length;
    const signedCount = policy.assignments.filter(a => a.status === 'SIGNED').length;
    const pendingCount = policy.assignments.filter(a => a.status === 'PENDING').length;
    const compliancePercentage = totalAssigned > 0 ? Math.round((signedCount / totalAssigned) * 100) : 0;

    const extrasMap = await getPolicyExtrasMap([policy.id]);
    const extra = extrasMap.get(policy.id);
    const versions = (policy.versions || []).map((v) => ({
      ...v,
      versionString: formatVersionLabel(v.versionString, v.versionNumber),
    }));
    const currentVersion = versions.find(v => v.isCurrent) || versions.find(v => v.versionNumber === policy.version) || versions[0] || null;
    const archives = versions.filter(v => v.id !== currentVersion?.id);
    const versionString = formatVersionLabel(extra?.versionString || currentVersion?.versionString, policy.version);

    return {
      ...policy,
      name: policy.title,
      versionString,
      archivedAt: extra?.archivedAt || null,
      effectiveDate: policy.effectiveDate || policy.dueDate,
      currentVersion,
      archives,
      totalAssigned,
      signedCount,
      pendingCount,
      compliancePercentage,
    };
  }

  /**
   * HR Compliance Sign-Off Registry: audit log of all signed mandates across tenant.
   */
  async getComplianceRegistry({ tenantId, policyId, search, page = 1, limit = 50 }) {
    const where = { tenantId };

    if (policyId && policyId !== 'ALL') {
      where.policyId = policyId;
    }

    if (search && search.trim()) {
      where.OR = [
        { user: { name: { contains: search.trim(), mode: 'insensitive' } } },
        { user: { email: { contains: search.trim(), mode: 'insensitive' } } },
        { policy: { title: { contains: search.trim(), mode: 'insensitive' } } },
      ];
    }

    const [total, acceptances] = await Promise.all([
      prisma.policyAcceptance.count({ where }),
      prisma.policyAcceptance.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
              department: true,
              designation: true,
            },
          },
          policy: {
            select: {
              id: true,
              title: true,
              category: true,
              version: true,
            },
          },
        },
        orderBy: { signedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = acceptances.map(a => ({
      id: a.id,
      employeeName: a.user.name,
      userEmail: a.user.email,
      userId: a.user.id,
      department: a.user.department || 'General',
      designation: a.user.designation || 'Staff',
      policyId: a.policy.id,
      signedPolicyMandate: a.policy.title,
      policyCategory: a.policy.category,
      policyVersion: a.policyVersion,
      auditIpAddress: a.ipAddress,
      verificationTimestamp: a.signedAt.toISOString(),
      complianceCheck: a.complianceCheck || 'Verified Audit',
      contentHash: a.contentHash,
    }));

    return {
      items,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Pending Compliance: List of non-signed/pending employee assignments for reminder panel.
   */
  async getPendingCompliance({ tenantId, policyId, employeeId, managerId, version, search }) {
    const where = {
      tenantId,
      status: { in: ['PENDING', 'OVERDUE'] },
      policy: {
        status: 'PUBLISHED',
      },
    };

    if (policyId && policyId !== 'ALL') {
      where.policyId = policyId;
    }
    if (employeeId && employeeId !== 'ALL') {
      where.userId = employeeId;
    }
    if (managerId && managerId !== 'ALL') {
      where.user = { ...(where.user || {}), managerId };
    }

    const pending = await prisma.policyAssignment.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            department: true,
            designation: true,
            managerId: true,
            manager: { select: { id: true, name: true, email: true, designation: true } },
          },
        },
        policy: {
          select: {
            id: true,
            title: true,
            category: true,
            version: true,
            publishedAt: true,
            effectiveDate: true,
            dueDate: true,
            versions: { select: { versionNumber: true, versionString: true } },
          },
        },
      },
      orderBy: { assignedAt: 'desc' },
    });

    const extrasMap = await getPolicyExtrasMap([...new Set(pending.map((p) => p.policy.id))]);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    let items = pending.map((p) => {
      const verRow = (p.policy.versions || []).find((v) => v.versionNumber === p.policyVersion);
      const extra = extrasMap.get(p.policy.id);
      const versionLabel = formatVersionLabel(
        verRow?.versionString || (p.policyVersion === p.policy.version ? extra?.versionString : null),
        p.policyVersion
      );
      const effectiveDt = p.dueAt || p.policy.effectiveDate || p.policy.dueDate || null;
      const isPastDue = Boolean(effectiveDt && new Date(effectiveDt) < todayStart);

      return {
        assignmentId: p.id,
        userId: p.user.id,
        employeeId: p.user.id,
        userName: p.user.name,
        employeeName: p.user.name,
        userEmail: p.user.email,
        department: p.user.department || 'General',
        designation: p.user.designation || 'Staff',
        reportingManagerId: p.user.manager?.id || null,
        reportingManagerName: p.user.manager?.name || 'Unassigned',
        reportingManagerEmail: p.user.manager?.email || null,
        policyId: p.policy.id,
        policyTitle: p.policy.title,
        policyName: p.policy.title,
        policyCategory: p.policy.category,
        policyVersion: p.policyVersion,
        version: versionLabel,
        publishedDate: p.policy.publishedAt,
        effectiveDate: effectiveDt,
        assignedAt: p.assignedAt,
        dueAt: effectiveDt,
        reminderSentAt: p.reminderSentAt,
        reminderCount: p.reminderCount,
        status: isPastDue || p.status === 'OVERDUE' ? 'Overdue' : 'Pending',
      };
    });

    if (version && version !== 'ALL') {
      const norm = formatVersionLabel(version);
      items = items.filter((item) => item.version === norm);
    }

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      items = items.filter(
        (item) =>
          item.employeeName?.toLowerCase().includes(q) ||
          item.reportingManagerName?.toLowerCase().includes(q) ||
          item.policyName?.toLowerCase().includes(q) ||
          item.version?.toLowerCase().includes(q)
      );
    }

    return items;
  }

  /**
   * Send digital reminder to non-signed employees.
   */
  async sendReminders({ tenantId, user, policyId, data, req }) {
    const where = {
      tenantId,
      policyId,
      status: 'PENDING',
    };

    if (data?.userId) {
      where.userId = data.userId;
    }

    const pendingAssignments = await prisma.policyAssignment.findMany({
      where,
      include: {
        policy: { select: { title: true } },
        user: { select: { id: true, name: true, email: true } },
      },
    });

    if (pendingAssignments.length === 0) {
      return { success: true, count: 0, message: 'No pending employees to remind.' };
    }

    const now = new Date();
    const assignmentIds = pendingAssignments.map(a => a.id);

    // Update reminder counters
    await prisma.policyAssignment.updateMany({
      where: { id: { in: assignmentIds } },
      data: {
        reminderSentAt: now,
        reminderCount: { increment: 1 },
      },
    });

    const notifications = [];
    const eventId = makePolicyEventId('pol-rem');
    for (const a of pendingAssignments) {
      const notif = await prisma.notification.create({
        data: {
          tenantId,
          recipientId: a.user.id,
          type: 'policy_reminder',
          title: 'Reminder: Action Required for Policy Sign-off',
          body: data?.customMessage || `Please review and digitally sign the corporate mandate "${a.policy.title}".`,
          entityType: 'policy',
          entityId: policyId,
          ...(hasNotifExtendedFields
            ? {
                senderId: user.id,
                channel: 'Platform Message',
                deliveryStatus: 'SENT',
                metadata: {
                  messageType: 'Sign-Off Reminder',
                  policyId,
                  policyName: a.policy.title,
                },
              }
            : {}),
        },
      });
      notifications.push(notif);

      emitToUser(tenantId, a.user.id, 'policy_reminder', {
        eventId,
        policyId,
        title: a.policy.title,
        message: data?.customMessage,
      });
      emitToUser(tenantId, a.user.id, 'notification', notif);
      emitToUser(tenantId, a.user.id, 'notification:new', { eventId, notification: notif });
      emitToUser(tenantId, a.user.id, 'message:new', { eventId, notification: notif, policyId });
    }
    emitToHrPolicies(tenantId, 'message:new', { eventId, policyId, count: notifications.length });

    await this.logAudit({
      tenantId,
      policyId,
      actorUserId: user.id,
      action: 'POLICY_REMINDER_SENT',
      details: `${user.name} sent policy sign-off reminders to ${pendingAssignments.length} employee(s).`,
      ipAddress: this.getClientIp(req),
      userAgent: req.headers['user-agent'],
      metadata: { recipientCount: pendingAssignments.length, targetUserId: data?.userId || null },
    });

    return {
      success: true,
      count: pendingAssignments.length,
      message: `Successfully dispatched sign-off reminders to ${pendingAssignments.length} employee(s).`,
    };
  }

  /**
   * Generates dynamic CSV export of compliance records.
   */
  async exportComplianceCSV({ tenantId, policyId }) {
    const where = { tenantId };
    if (policyId && policyId !== 'ALL') {
      where.policyId = policyId;
    }

    const acceptances = await prisma.policyAcceptance.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            department: true,
            designation: true,
          },
        },
        policy: {
          select: {
            id: true,
            title: true,
            category: true,
            version: true,
          },
        },
      },
      orderBy: { signedAt: 'desc' },
    });

    const headers = [
      'Employee Name',
      'User ID',
      'Email',
      'Department',
      'Designation',
      'Signed Policy Mandate',
      'Category',
      'Policy Version',
      'Audit IP Address',
      'Verification Timestamp (UTC)',
      'Compliance Status',
      'Content SHA-256 Hash',
    ];

    const escapeCsv = (str) => {
      if (str === null || str === undefined) return '""';
      const val = String(str).replace(/"/g, '""');
      return `"${val}"`;
    };

    const rows = acceptances.map(a => [
      escapeCsv(a.user.name),
      escapeCsv(a.user.id),
      escapeCsv(a.user.email),
      escapeCsv(a.user.department || 'General'),
      escapeCsv(a.user.designation || 'Staff'),
      escapeCsv(a.policy.title),
      escapeCsv(a.policy.category),
      escapeCsv(`v${a.policyVersion}`),
      escapeCsv(a.ipAddress),
      escapeCsv(a.signedAt.toISOString()),
      escapeCsv(a.complianceCheck || 'Verified Audit'),
      escapeCsv(a.contentHash || 'N/A'),
    ]);

    return [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
  }

  /**
   * Resolve and authorize download/view of a policy attachment (PDF/DOCX) scoped strictly to tenantId.
   */
  async resolvePolicyAttachment({ tenantId, user, policyId, versionId = null }) {
    const policy = await prisma.policy.findFirst({
      where: { id: policyId, tenantId },
      select: { id: true, title: true, pdfUrl: true, pdfOriginalName: true, status: true },
    });
    if (!policy) {
      const err = new Error('Policy not found');
      err.status = 404;
      throw err;
    }

    const hrRoles = ['SUPER_ADMIN', 'ADMIN', 'HR', 'LEADERSHIP', 'OWNER', 'CMD', 'DIRECTOR'];
    const isHrViewer = hasRole(user?.role, hrRoles);
    if (!isHrViewer) {
      const assignment = await prisma.policyAssignment.findFirst({
        where: { tenantId, policyId, userId: user.id },
        select: { id: true },
      });
      if (!assignment || policy.status === 'DRAFT') {
        const err = new Error('You do not have permission to access this attachment');
        err.status = 403;
        throw err;
      }
    }

    let pdfUrl = policy.pdfUrl;
    let originalName = policy.pdfOriginalName;

    if (versionId) {
      const ver = await prisma.policyVersion.findFirst({
        where: { id: versionId, policyId, tenantId },
        select: { pdfUrl: true, pdfOriginalName: true },
      });
      if (!ver) {
        const err = new Error('Policy version not found');
        err.status = 404;
        throw err;
      }
      pdfUrl = ver.pdfUrl;
      originalName = ver.pdfOriginalName;
    }

    if (!pdfUrl) {
      const err = new Error('No file attachment found on this policy');
      err.status = 404;
      throw err;
    }

    const fileName = path.basename(String(pdfUrl).split('?')[0]);
    const primaryKey = extractStorageKey(pdfUrl) || fileName;
    let obj;
    try {
      obj = await storageService.getObjectWithMeta(primaryKey);
    } catch (err) {
      if (err?.status === 404 && primaryKey !== fileName) {
        obj = await storageService.getObjectWithMeta(fileName);
      } else {
        throw err;
      }
    }

    const ext = path.extname(fileName).toLowerCase();
    return {
      stream: obj.stream,
      contentLength: obj.contentLength,
      originalName: originalName || fileName,
      mimeType: MIME_BY_EXT[ext] || obj.contentType || 'application/octet-stream',
    };
  }

  /**
   * Cross-policy Version & Archive History with filters for Policy Name, Version, and Status.
   */
  async getVersionHistory({
    tenantId,
    policyId,
    policyName,
    version,
    status,
    search,
    sortBy = 'publishedAt',
    sortOrder = 'desc',
    page = 1,
    limit = 50,
  }) {
    // Ensure legacy policies missing PolicyVersion rows are represented once cleanly
    const policiesWithoutVersions = await prisma.policy.findMany({
      where: { tenantId, versions: { none: {} } },
    });
    if (policiesWithoutVersions.length > 0) {
      const extras = await getPolicyExtrasMap(policiesWithoutVersions.map((p) => p.id));
      for (const fp of policiesWithoutVersions) {
        const verLabel = formatVersionLabel(extras.get(fp.id)?.versionString, fp.version);
        await prisma.policyVersion.create({
          data: {
            tenantId,
            policyId: fp.id,
            versionNumber: fp.version || 1,
            versionString: verLabel,
            title: fp.title,
            description: fp.description,
            changeNotes: 'Initial policy document',
            content: fp.content,
            category: fp.category,
            status: fp.status,
            isCurrent: fp.status === 'PUBLISHED',
            pdfUrl: fp.pdfUrl,
            pdfOriginalName: fp.pdfOriginalName,
            contentHash: fp.contentHash,
            effectiveDate: fp.effectiveDate || fp.dueDate || fp.createdAt,
            dueDate: fp.dueDate || fp.effectiveDate,
            uploadedById: fp.createdById,
            publishedById: fp.publishedById,
            publishedAt: fp.publishedAt,
            archivedAt: fp.status === 'ARCHIVED' ? (extras.get(fp.id)?.archivedAt || fp.updatedAt) : null,
            createdAt: fp.createdAt,
          },
        }).catch(() => {});
      }
    }

    const allRows = await prisma.policyVersion.findMany({
      where: { tenantId },
      include: {
        policy: { select: { id: true, title: true, category: true, status: true } },
        uploadedBy: { select: { id: true, name: true, email: true } },
        publishedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    const formatted = allRows.map((v) => ({
      id: v.id,
      policyId: v.policyId,
      policyName: v.title || v.policy?.title || 'Untitled Policy',
      category: v.category || v.policy?.category || 'Compliance',
      versionNumber: v.versionNumber,
      version: formatVersionLabel(v.versionString, v.versionNumber),
      publishedDate: v.publishedAt,
      archivedDate: v.archivedAt,
      effectiveDate: v.effectiveDate || v.dueDate,
      status: v.status,
      isCurrent: v.isCurrent,
      pdfUrl: v.pdfUrl,
      pdfOriginalName: v.pdfOriginalName,
      content: v.content,
      changeNotes: v.changeNotes,
      uploadedBy: v.uploadedBy,
      publishedBy: v.publishedBy,
      createdAt: v.createdAt,
    }));

    const facetPolicyNames = [...new Set(formatted.map((r) => r.policyName))].sort((a, b) => a.localeCompare(b));
    const facetVersions = [...new Set(formatted.map((r) => r.version))].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

    let filtered = formatted;
    if (policyId && policyId !== 'ALL') {
      filtered = filtered.filter((r) => r.policyId === policyId);
    }
    if (policyName && policyName !== 'ALL') {
      const targetName = policyName.trim().toLowerCase();
      filtered = filtered.filter((r) => r.policyName.toLowerCase() === targetName);
    }
    if (version && version !== 'ALL') {
      const normVer = formatVersionLabel(version);
      filtered = filtered.filter((r) => r.version === normVer);
    }
    if (status && status !== 'ALL') {
      const st = status.toUpperCase() === 'ACTIVE' ? 'PUBLISHED' : status.toUpperCase();
      filtered = filtered.filter((r) => r.status === st);
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      filtered = filtered.filter(
        (r) =>
          r.policyName.toLowerCase().includes(q) ||
          r.version.toLowerCase().includes(q) ||
          r.category.toLowerCase().includes(q) ||
          r.status.toLowerCase().includes(q)
      );
    }

    const dir = sortOrder === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      if (sortBy === 'policyName') return dir * a.policyName.localeCompare(b.policyName);
      if (sortBy === 'version') return dir * a.version.localeCompare(b.version, undefined, { numeric: true });
      if (sortBy === 'status') return dir * a.status.localeCompare(b.status);
      if (sortBy === 'archivedAt') {
        return dir * ((a.archivedDate ? new Date(a.archivedDate).getTime() : 0) - (b.archivedDate ? new Date(b.archivedDate).getTime() : 0));
      }
      const ta = a.publishedDate ? new Date(a.publishedDate).getTime() : new Date(a.createdAt).getTime();
      const tb = b.publishedDate ? new Date(b.publishedDate).getTime() : new Date(b.createdAt).getTime();
      return dir * (ta - tb);
    });

    const total = filtered.length;
    const startIdx = (page - 1) * limit;
    const items = filtered.slice(startIdx, startIdx + limit);

    return {
      items,
      facets: {
        policyNames: facetPolicyNames,
        versions: facetVersions,
      },
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /**
   * Unified Compliance Overview: live PostgreSQL KPI statistics + sortable Compliance History across all employees.
   */
  async getComplianceOverview({
    tenantId,
    policyId,
    employeeId,
    managerId,
    version,
    status = 'ALL',
    search,
    sortBy = 'signedOn',
    sortOrder = 'desc',
    page = 1,
    limit = 50,
  }) {
    const [employees, assignments] = await Promise.all([
      prisma.tenantUser.findMany({
        where: { tenantId, isDeleted: false, status: { in: ['ACTIVE', 'INVITED'] } },
        select: {
          id: true,
          name: true,
          email: true,
          department: true,
          designation: true,
          managerId: true,
          manager: { select: { id: true, name: true, email: true } },
        },
        orderBy: { name: 'asc' },
      }),
      prisma.policyAssignment.findMany({
        where: {
          tenantId,
          policy: { status: 'PUBLISHED' },
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              department: true,
              designation: true,
              managerId: true,
              manager: { select: { id: true, name: true, email: true } },
            },
          },
          policy: {
            select: {
              id: true,
              title: true,
              category: true,
              version: true,
              publishedAt: true,
              effectiveDate: true,
              dueDate: true,
              versions: { select: { versionNumber: true, versionString: true } },
            },
          },
          acceptance: {
            select: { id: true, signedAt: true, ipAddress: true, complianceCheck: true },
          },
        },
        orderBy: { assignedAt: 'desc' },
      }),
    ]);

    const extrasMap = await getPolicyExtrasMap([...new Set(assignments.map((a) => a.policy.id))]);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    // Build employee-level status rollups for Dashboard KPIs
    const empAssignMap = new Map(employees.map((e) => [e.id, { hasOverdue: false, hasPending: false }]));
    for (const a of assignments) {
      const entry = empAssignMap.get(a.userId);
      if (!entry) continue;
      if (a.status === 'SIGNED') continue;
      const effectiveDt = a.dueAt || a.policy.effectiveDate || a.policy.dueDate;
      const pastDue = Boolean(effectiveDt && new Date(effectiveDt) < todayStart);
      if (a.status === 'OVERDUE' || pastDue) {
        entry.hasOverdue = true;
      } else {
        entry.hasPending = true;
      }
    }

    const totalEmployees = employees.length;
    let compliantCount = 0;
    let nonCompliantCount = 0;
    let pendingCount = 0;
    for (const st of empAssignMap.values()) {
      if (st.hasOverdue) nonCompliantCount += 1;
      else if (st.hasPending) pendingCount += 1;
      else compliantCount += 1;
    }

    const pct = (val) => (totalEmployees > 0 ? Number(((val / totalEmployees) * 100).toFixed(1)) : 0);

    const summary = {
      totalEmployees,
      compliant: compliantCount,
      compliantPct: pct(compliantCount),
      nonCompliant: nonCompliantCount,
      nonCompliantPct: pct(nonCompliantCount),
      pendingSignOff: pendingCount,
      pendingSignOffPct: pct(pendingCount),
    };

    const rows = assignments.map((a) => {
      const verRow = (a.policy.versions || []).find((v) => v.versionNumber === a.policyVersion);
      const extra = extrasMap.get(a.policy.id);
      const versionLabel = formatVersionLabel(
        verRow?.versionString || (a.policyVersion === a.policy.version ? extra?.versionString : null),
        a.policyVersion
      );
      const effectiveDt = a.dueAt || a.policy.effectiveDate || a.policy.dueDate || null;
      const pastDue = Boolean(effectiveDt && new Date(effectiveDt) < todayStart);
      const rowStatus = a.status === 'SIGNED'
        ? 'Signed'
        : (a.status === 'OVERDUE' || pastDue)
          ? 'Overdue'
          : 'Pending';

      return {
        id: a.id,
        assignmentId: a.id,
        employeeId: a.user.id,
        employeeName: a.user.name,
        employeeEmail: a.user.email,
        department: a.user.department || 'General',
        designation: a.user.designation || 'Staff',
        reportingManagerId: a.user.manager?.id || null,
        reportingManagerName: a.user.manager?.name || 'Unassigned',
        policyId: a.policy.id,
        policyName: a.policy.title,
        policyCategory: a.policy.category,
        policyVersion: a.policyVersion,
        version: versionLabel,
        publishedDate: a.policy.publishedAt,
        effectiveDate: effectiveDt,
        signedOn: a.signedAt || a.acceptance?.signedAt || null,
        status: rowStatus,
      };
    });

    // Facets built from real tenant assignments + employees
    const managerMap = new Map();
    for (const e of employees) {
      if (e.manager?.id) managerMap.set(e.manager.id, { id: e.manager.id, name: e.manager.name });
    }
    const policyFacetMap = new Map();
    const versionSet = new Set();
    for (const r of rows) {
      policyFacetMap.set(r.policyId, { id: r.policyId, name: r.policyName });
      versionSet.add(r.version);
    }

    let filtered = rows;
    if (policyId && policyId !== 'ALL') filtered = filtered.filter((r) => r.policyId === policyId);
    if (employeeId && employeeId !== 'ALL') filtered = filtered.filter((r) => r.employeeId === employeeId);
    if (managerId && managerId !== 'ALL') filtered = filtered.filter((r) => r.reportingManagerId === managerId);
    if (version && version !== 'ALL') {
      const norm = formatVersionLabel(version);
      filtered = filtered.filter((r) => r.version === norm);
    }
    if (status && status !== 'ALL') {
      filtered = filtered.filter((r) => r.status.toUpperCase() === status.toUpperCase());
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      filtered = filtered.filter(
        (r) =>
          r.employeeName.toLowerCase().includes(q) ||
          r.reportingManagerName.toLowerCase().includes(q) ||
          r.policyName.toLowerCase().includes(q) ||
          r.version.toLowerCase().includes(q)
      );
    }

    const dir = sortOrder === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      if (sortBy === 'employeeName') return dir * a.employeeName.localeCompare(b.employeeName);
      if (sortBy === 'reportingManager') return dir * a.reportingManagerName.localeCompare(b.reportingManagerName);
      if (sortBy === 'policyName') return dir * a.policyName.localeCompare(b.policyName);
      if (sortBy === 'version') return dir * a.version.localeCompare(b.version, undefined, { numeric: true });
      if (sortBy === 'status') return dir * a.status.localeCompare(b.status);
      if (sortBy === 'publishedDate') {
        return dir * ((a.publishedDate ? new Date(a.publishedDate).getTime() : 0) - (b.publishedDate ? new Date(b.publishedDate).getTime() : 0));
      }
      if (sortBy === 'effectiveDate') {
        return dir * ((a.effectiveDate ? new Date(a.effectiveDate).getTime() : 0) - (b.effectiveDate ? new Date(b.effectiveDate).getTime() : 0));
      }
      const ta = a.signedOn ? new Date(a.signedOn).getTime() : 0;
      const tb = b.signedOn ? new Date(b.signedOn).getTime() : 0;
      return dir * (ta - tb);
    });

    const total = filtered.length;
    const startIdx = (page - 1) * limit;
    const items = filtered.slice(startIdx, startIdx + limit);

    return {
      summary,
      items,
      facets: {
        employees: employees.map((e) => ({ id: e.id, name: e.name, managerId: e.managerId })),
        managers: [...managerMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
        policies: [...policyFacetMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
        versions: [...versionSet].sort((a, b) => b.localeCompare(a, undefined, { numeric: true })),
      },
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /**
   * Send compliance messages / reminders to individual employees, bulk employees, or Reporting Managers.
   * Persists Notifications + PolicyAuditLog and pushes live Socket.IO notification:new & message:new events.
   */
  async sendPolicyMessages({ tenantId, user, data, req }) {
    const {
      recipientMode,
      recipientIds,
      policyId = null,
      policyIds = [],
      assignmentIds = [],
      affectedEmployeeIds = [],
      messageType,
      customMessage,
    } = data;

    const validRecipients = await prisma.tenantUser.findMany({
      where: {
        tenantId,
        id: { in: recipientIds },
        isDeleted: false,
        status: { in: ['ACTIVE', 'INVITED'] },
      },
      select: { id: true, name: true, email: true, role: true },
    });

    if (validRecipients.length === 0) {
      const err = new Error('No valid recipients found in your organization');
      err.status = 400;
      throw err;
    }

    const resolvedPolicyIds = [...new Set([policyId, ...(policyIds || [])].filter(Boolean))];
    let primaryPolicy = null;
    let policySummaryName = 'Policy Compliance';
    let primaryVersionLabel = null;

    if (resolvedPolicyIds.length > 0) {
      const matchedPolicies = await prisma.policy.findMany({
        where: { tenantId, id: { in: resolvedPolicyIds } },
        select: { id: true, title: true, version: true },
      });
      if (matchedPolicies.length > 0) {
        primaryPolicy = matchedPolicies[0];
        const extras = await getPolicyExtrasMap([primaryPolicy.id]);
        primaryVersionLabel = formatVersionLabel(extras.get(primaryPolicy.id)?.versionString, primaryPolicy.version);
        policySummaryName = matchedPolicies.length === 1
          ? primaryPolicy.title
          : `${primaryPolicy.title} (+${matchedPolicies.length - 1} more)`;
      }
    }

    let affectedEmployees = [];
    if (affectedEmployeeIds.length > 0) {
      affectedEmployees = await prisma.tenantUser.findMany({
        where: { tenantId, id: { in: affectedEmployeeIds }, isDeleted: false },
        select: { id: true, name: true, managerId: true },
      });
    }

    const resolvedType =
      messageType ||
      (recipientMode === 'REPORTING_MANAGERS' ? 'Compliance Reminder' : 'Sign-Off Reminder');
    const now = new Date();

    if (assignmentIds.length > 0) {
      await prisma.policyAssignment.updateMany({
        where: { tenantId, id: { in: assignmentIds }, status: { in: ['PENDING', 'OVERDUE'] } },
        data: { reminderSentAt: now, reminderCount: { increment: 1 } },
      });
    }

    const title =
      recipientMode === 'REPORTING_MANAGERS'
        ? `Compliance Follow-Up: ${policySummaryName}`
        : `Policy Sign-Off Reminder: ${policySummaryName}`;

    const createdNotifications = [];
    const eventId = makePolicyEventId('pol-msg');

    for (const recipient of validRecipients) {
      const empUnderMgr = affectedEmployees
        .filter((e) => !e.managerId || e.managerId === recipient.id)
        .map((e) => e.name);
      const metadata = {
        messageType: resolvedType,
        recipientMode,
        recipientName: recipient.name,
        policyId: primaryPolicy?.id || null,
        policyIds: resolvedPolicyIds,
        policyName: policySummaryName,
        policyVersion: primaryVersionLabel,
        affectedEmployeeNames: empUnderMgr,
      };

      const notif = await prisma.notification.create({
        data: {
          tenantId,
          recipientId: recipient.id,
          type: 'policy_message',
          title,
          body: customMessage,
          entityType: 'policy',
          entityId: primaryPolicy?.id || null,
          ...(hasNotifExtendedFields
            ? {
                senderId: user.id,
                channel: 'Platform Message',
                deliveryStatus: 'SENT',
                metadata,
              }
            : {}),
        },
      });

      if (!hasNotifExtendedFields) {
        await prisma.$executeRaw`
          UPDATE "notifications"
          SET "senderId" = ${user.id},
              "channel" = 'Platform Message',
              "deliveryStatus" = 'SENT',
              "metadata" = ${JSON.stringify(metadata)}::jsonb
          WHERE "id" = ${notif.id}
        `.catch(() => {});
      }

      const historyEntry = {
        id: notif.id,
        sentOn: notif.createdAt,
        recipientId: recipient.id,
        recipientName: recipient.name,
        messageType: resolvedType,
        policyId: primaryPolicy?.id || null,
        policyName: policySummaryName,
        policyVersion: primaryVersionLabel,
        channel: 'Platform Message',
        status: 'Sent',
        body: customMessage,
      };
      createdNotifications.push(historyEntry);

      emitToUser(tenantId, recipient.id, 'notification', notif);
      emitToUser(tenantId, recipient.id, 'notification:new', { eventId, notification: notif });
      emitToUser(tenantId, recipient.id, 'message:new', { eventId, notification: notif, entry: historyEntry });
      emitToUser(tenantId, recipient.id, 'policy_reminder', {
        eventId,
        policyId: primaryPolicy?.id || null,
        title: policySummaryName,
        message: customMessage,
      });
    }

    await this.logAudit({
      tenantId,
      policyId: primaryPolicy?.id || null,
      actorUserId: user.id,
      action: 'POLICY_MESSAGE_SENT',
      details: `${user.name} sent ${resolvedType} to ${validRecipients.length} ${recipientMode === 'REPORTING_MANAGERS' ? 'reporting manager(s)' : 'employee(s)'}.`,
      ipAddress: this.getClientIp(req),
      userAgent: req?.headers?.['user-agent'],
      metadata: {
        recipientMode,
        recipientIds: validRecipients.map((r) => r.id),
        recipientNames: validRecipients.map((r) => r.name),
        messageType: resolvedType,
        policySummaryName,
      },
    });

    emitToHrPolicies(tenantId, 'message:new', {
      eventId,
      items: createdNotifications,
    });
    emitToHrPolicies(tenantId, 'notification:new', {
      eventId,
      items: createdNotifications,
    });

    return {
      success: true,
      count: createdNotifications.length,
      items: createdNotifications,
      message: `Message sent successfully to ${createdNotifications.length} ${recipientMode === 'REPORTING_MANAGERS' ? 'reporting manager(s)' : 'employee(s)'}.`,
    };
  }

  /**
   * Retrieve real Notification & Messaging History scoped strictly to tenantId.
   */
  async getNotificationHistory({
    tenantId,
    messageType,
    policyId,
    days,
    startDate,
    endDate,
    search,
    page = 1,
    limit = 50,
  }) {
    const where = {
      tenantId,
      entityType: 'policy',
    };

    if (policyId && policyId !== 'ALL') {
      where.entityId = policyId;
    }

    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    } else if (days) {
      where.createdAt = { gte: new Date(Date.now() - Number(days) * 24 * 60 * 60 * 1000) };
    }

    const notifications = await prisma.notification.findMany({
      where,
      include: {
        recipient: { select: { id: true, name: true, email: true, role: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });

    const ids = notifications.map((n) => n.id);
    let rawMetaMap = new Map();
    if (ids.length > 0 && !hasNotifExtendedFields) {
      const rawRows = await prisma.$queryRaw`
        SELECT "id", "channel", "deliveryStatus", "metadata"
        FROM "notifications"
        WHERE "id" IN (${Prisma.join(ids)})
      `.catch(() => []);
      rawMetaMap = new Map(rawRows.map((r) => [r.id, r]));
    }

    const entityPolicyIds = [...new Set(notifications.map((n) => n.entityId).filter(Boolean))];
    const policiesMap = new Map();
    if (entityPolicyIds.length > 0) {
      const polRows = await prisma.policy.findMany({
        where: { tenantId, id: { in: entityPolicyIds } },
        select: { id: true, title: true },
      });
      for (const p of polRows) policiesMap.set(p.id, p.title);
    }

    let items = notifications.map((n) => {
      const ext = hasNotifExtendedFields ? n : rawMetaMap.get(n.id) || {};
      const meta = ext.metadata && typeof ext.metadata === 'object' ? ext.metadata : {};
      const resolvedType =
        meta.messageType ||
        (n.type === 'policy_reminder'
          ? 'Sign-Off Reminder'
          : n.type === 'policy_assigned'
            ? 'Policy Assignment'
            : 'Compliance Reminder');
      const resolvedPolicyName = meta.policyName || policiesMap.get(n.entityId) || 'Company Policy';
      const delivery = n.isRead ? 'Read' : (ext.deliveryStatus === 'READ' ? 'Read' : 'Sent');

      return {
        id: n.id,
        sentOn: n.createdAt,
        recipientId: n.recipientId,
        recipientName: n.recipient?.name || meta.recipientName || 'Employee',
        recipientEmail: n.recipient?.email || null,
        messageType: resolvedType,
        policyId: n.entityId,
        policyName: resolvedPolicyName,
        policyVersion: meta.policyVersion || null,
        channel: ext.channel || 'Platform Message',
        status: delivery,
        body: n.body,
      };
    });

    if (messageType && messageType !== 'ALL') {
      items = items.filter((item) => item.messageType.toLowerCase() === messageType.toLowerCase());
    }

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      items = items.filter(
        (item) =>
          item.recipientName.toLowerCase().includes(q) ||
          item.policyName.toLowerCase().includes(q) ||
          item.messageType.toLowerCase().includes(q) ||
          (item.body || '').toLowerCase().includes(q)
      );
    }

    const total = items.length;
    const startIdx = (page - 1) * limit;
    const paginated = items.slice(startIdx, startIdx + limit);

    return {
      items: paginated,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }
}

export const policyService = new PolicyService();
