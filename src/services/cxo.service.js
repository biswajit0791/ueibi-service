import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { isLeadership, hasCapability, listCapabilityHolders, CAPABILITIES } from '../lib/capabilities.js';
import { hasRole } from '../lib/roles.js';
import { emitToUser } from '../lib/socket.js';

// Business days the SLA promise in the UI is based on ("responds within 5
// business days"). Kept here so the copy and the data agree.
const SLA_BUSINESS_DAYS = 5;

const uploadsDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || './uploads');

function addBusinessDays(from, days) {
  const d = new Date(from);
  let added = 0;
  while (added < days) {
    d.setDate(d.getDate() + 1);
    const day = d.getDay();
    if (day !== 0 && day !== 6) added += 1;
  }
  return d;
}

function makeEventId(prefix = 'evt') {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

async function createAndPushNotification({ tenantId, recipientId, title, body, entityId }) {
  if (!tenantId || !recipientId) return null;
  try {
    const notif = await prisma.notification.create({
      data: {
        tenantId,
        recipientId,
        type: 'cxo_connect',
        title,
        body,
        entityType: 'cxo',
        entityId,
      },
    });
    emitToUser(tenantId, recipientId, 'notification', notif);
    emitToUser(tenantId, recipientId, 'cxo:notification:new', {
      eventId: notif.id,
      notification: notif,
    });
    return notif;
  } catch (err) {
    console.warn('[CXO Notification] Failed to dispatch:', err?.message || err);
    return null;
  }
}

async function nextTicketNumber(tenantId) {
  const year = new Date().getFullYear();
  const prefix = `CXO-${year}-`;

  const issued = await prisma.cxoMessage.findMany({
    where: { tenantId, ticketNumber: { startsWith: prefix } },
    select: { ticketNumber: true },
  });

  const highest = issued.reduce((max, row) => {
    const n = parseInt(row.ticketNumber.slice(prefix.length), 10);
    return Number.isFinite(n) && n > max ? n : max;
  }, 0);

  return `${prefix}${String(highest + 1).padStart(4, '0')}`;
}

function normalizeAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object' && item.fileName)
    .map((item) => ({
      id: String(item.id || item.fileName),
      fileName: path.basename(String(item.fileName)),
      originalName: String(item.originalName || item.fileName),
      fileUrl: String(item.fileUrl || `/api/uploads/${path.basename(String(item.fileName))}`),
      mimeType: item.mimeType ? String(item.mimeType) : null,
      size: Number(item.size) || 0,
    }));
}

/**
 * Shape a message for the wire.
 *
 * ANONYMITY: when `isAnonymous` is set, the sender is stripped for every viewer
 * except the sender themselves.
 */
function toWire(msg, viewerId) {
  if (!msg) return null;
  const isOwn = msg.raisedById === viewerId;
  const hideSender = msg.isAnonymous && !isOwn;

  const unread = isOwn
    ? Boolean(!msg.readByEmployeeAt && msg.status === 'REPLIED')
    : !msg.readByLeadershipAt;

  return {
    id: msg.id,
    ticketNumber: msg.ticketNumber,
    subject: msg.subject,
    body: msg.body,
    category: msg.category,
    status: msg.status,
    isAnonymous: msg.isAnonymous,
    isMine: isOwn,
    unread,
    attachments: normalizeAttachments(msg.attachments),
    from: hideSender
      ? { id: null, name: 'Anonymous', designation: null, department: null, profileSnaps: [] }
      : {
          id: msg.raisedBy?.id ?? msg.raisedById,
          name: msg.raisedBy?.name ?? null,
          designation: msg.raisedBy?.designation ?? null,
          department: msg.raisedBy?.department ?? null,
          profileSnaps: msg.raisedBy?.profileSnaps ?? [],
        },
    targetLeader: msg.targetLeader
      ? {
          id: msg.targetLeader.id,
          name: msg.targetLeader.name,
          designation: msg.targetLeader.designation,
          profileSnaps: msg.targetLeader.profileSnaps ?? [],
        }
      : null,
    assignedTo: msg.assignedTo
      ? {
          id: msg.assignedTo.id,
          name: msg.assignedTo.name,
          designation: msg.assignedTo.designation ?? null,
          profileSnaps: msg.assignedTo.profileSnaps ?? [],
        }
      : null,
    dueAt: msg.dueAt,
    isOverdue: Boolean(
      msg.dueAt && msg.status !== 'CLOSED' && msg.status !== 'REPLIED' && new Date(msg.dueAt) < new Date(),
    ),
    closedAt: msg.closedAt,
    lastReplyAt: msg.lastReplyAt,
    createdAt: msg.createdAt,
    updatedAt: msg.updatedAt,
    replyCount: msg._count?.replies ?? msg.replies?.length ?? 0,
    replies: Array.isArray(msg.replies)
      ? msg.replies.map((r) => toWireReply(r, viewerId, msg))
      : undefined,
  };
}

function toWireReply(reply, viewerId, msg) {
  const hide = msg?.isAnonymous && !reply.isLeadershipResponse && reply.authorId !== viewerId;
  return {
    id: reply.id,
    body: reply.body,
    isLeadershipResponse: reply.isLeadershipResponse,
    author: hide
      ? { id: null, name: 'Anonymous', designation: null, profileSnaps: [] }
      : {
          id: reply.author?.id ?? reply.authorId,
          name: reply.author?.name ?? null,
          designation: reply.author?.designation ?? null,
          profileSnaps: reply.author?.profileSnaps ?? [],
        },
    isMine: reply.authorId === viewerId,
    createdAt: reply.createdAt,
  };
}

const senderSelect = {
  select: { id: true, name: true, designation: true, department: true, profileSnaps: true },
};
const leaderSelect = {
  select: { id: true, name: true, designation: true, profileSnaps: true },
};
const replyAuthorSelect = {
  select: { id: true, name: true, designation: true, profileSnaps: true },
};

function buildSearchFilter(rawQ) {
  const q = String(rawQ || '').trim();
  if (!q) return null;
  const lower = q.toLowerCase();

  const matchingStatuses = [];
  if ('awaiting review'.includes(lower) || 'pending'.includes(lower)) matchingStatuses.push('PENDING');
  if ('under review'.includes(lower) || 'acknowledged'.includes(lower)) matchingStatuses.push('ACKNOWLEDGED');
  if ('replied'.includes(lower)) matchingStatuses.push('REPLIED');
  if ('closed'.includes(lower)) matchingStatuses.push('CLOSED');

  const matchingCategories = [];
  if ('appreciation'.includes(lower)) matchingCategories.push('APPRECIATION');
  if ('suggestion'.includes(lower)) matchingCategories.push('SUGGESTION');
  if ('concern'.includes(lower)) matchingCategories.push('CONCERN');
  if ('question'.includes(lower)) matchingCategories.push('QUESTION');

  return {
    OR: [
      { subject: { contains: q, mode: 'insensitive' } },
      { ticketNumber: { contains: q, mode: 'insensitive' } },
      { body: { contains: q, mode: 'insensitive' } },
      { targetLeader: { name: { contains: q, mode: 'insensitive' } } },
      { targetLeader: { designation: { contains: q, mode: 'insensitive' } } },
      { assignedTo: { name: { contains: q, mode: 'insensitive' } } },
      ...(matchingStatuses.length > 0 ? [{ status: { in: matchingStatuses } }] : []),
      ...(matchingCategories.length > 0 ? [{ category: { in: matchingCategories } }] : []),
    ],
  };
}

export class CxoService {
  /** Leaders an employee can address. */
  async listLeaders(tenantId) {
    return listCapabilityHolders(tenantId, CAPABILITIES.LEADERSHIP);
  }

  /** Helper: collect authorized recipient user IDs for a submission within this tenant. */
  async resolveAuthorizedRecipients(tenantId, msg, extraUserIds = []) {
    const ids = new Set([msg.raisedById, msg.targetLeaderId, msg.assignedToId, ...extraUserIds].filter(Boolean));
    if (!msg.targetLeaderId) {
      const panel = await this.listLeaders(tenantId);
      for (const l of panel) ids.add(l.id);
    }
    return [...ids];
  }

  async createMessage({ tenantId, raisedById, subject, body, category, isAnonymous, targetLeaderId, attachments = [] }) {
    if (targetLeaderId) {
      const leader = await prisma.userCapability.findFirst({
        where: { tenantId, userId: targetLeaderId, capability: CAPABILITIES.LEADERSHIP },
        select: { userId: true },
      });
      if (!leader) {
        throw Object.assign(new Error('That recipient is not on the leadership panel'), { status: 400 });
      }
      if (targetLeaderId === raisedById) {
        throw Object.assign(new Error('You cannot send a message to yourself'), { status: 400 });
      }
    }

    const sanitizedAttachments = normalizeAttachments(attachments).map((att) => ({
      ...att,
      fileUrl: `/api/uploads/${att.fileName}`,
    }));

    let created = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        created = await prisma.cxoMessage.create({
          data: {
            tenantId,
            ticketNumber: await nextTicketNumber(tenantId),
            subject,
            body,
            category,
            isAnonymous: Boolean(isAnonymous),
            raisedById,
            targetLeaderId: targetLeaderId ?? null,
            assignedToId: targetLeaderId ?? null,
            dueAt: addBusinessDays(new Date(), SLA_BUSINESS_DAYS),
            attachments: sanitizedAttachments,
          },
          include: { raisedBy: senderSelect, targetLeader: leaderSelect, assignedTo: leaderSelect },
        });
        break;
      } catch (err) {
        const isDuplicateTicket = err?.code === 'P2002'
          && (err?.meta?.target || []).includes('ticketNumber');
        if (!isDuplicateTicket || attempt === 4) throw err;
      }
    }

    // Emit after DB commit: notify sender tabs + authorized leadership recipients
    const leaderRecipients = targetLeaderId
      ? [targetLeaderId]
      : (await this.listLeaders(tenantId)).map((l) => l.id);
    const allTargets = new Set([raisedById, ...leaderRecipients].filter(Boolean));
    const eventId = makeEventId('cxo-sub');
    const senderLabel = created.isAnonymous ? 'Anonymous' : (created.raisedBy?.name || 'An employee');

    for (const userId of allTargets) {
      const wire = toWire(created, userId);
      emitToUser(tenantId, userId, 'cxo:submission:new', { eventId, submission: wire });
      emitToUser(tenantId, userId, 'cxo:message', wire);

      if (userId !== raisedById) {
        await createAndPushNotification({
          tenantId,
          recipientId: userId,
          title: `New CXO Connect: ${created.ticketNumber}`,
          body: `${senderLabel} submitted "${created.subject}".`,
          entityId: created.id,
        });
      }
    }

    return toWire(created, raisedById);
  }

  /**
   * Multi-tenant, role-scoped message listing with search, category, status counts & pagination.
   */
  async listMessages({ tenantId, user, status, category, scope, q, sort = 'newest', overdueOnly, limit = 20, offset = 0 }) {
    const leadership = isLeadership(user);
    const asLeader = leadership && scope !== 'mine';

    const andConditions = [{ tenantId }];

    if (asLeader) {
      andConditions.push({
        OR: [{ targetLeaderId: user.id }, { targetLeaderId: null }, { assignedToId: user.id }],
      });
    } else {
      andConditions.push({ raisedById: user.id });
    }

    if (category) {
      andConditions.push({ category });
    }

    if (overdueOnly) {
      andConditions.push({
        status: { in: ['PENDING', 'ACKNOWLEDGED'] },
        dueAt: { lt: new Date() },
      });
    }

    const searchClause = buildSearchFilter(q);
    if (searchClause) {
      andConditions.push(searchClause);
    }

    const baseWhereForCounts = { AND: andConditions };

    const queryAnd = [...andConditions];
    if (status === 'AWAITING_REVIEW') {
      queryAnd.push({ status: { in: ['PENDING', 'ACKNOWLEDGED'] } });
    } else if (status) {
      queryAnd.push({ status });
    }
    const where = { AND: queryAnd };

    const orderBy = (() => {
      if (sort === 'oldest') return [{ createdAt: 'asc' }];
      if (sort === 'updated') return [{ updatedAt: 'desc' }];
      if (sort === 'status') return [{ status: 'asc' }, { createdAt: 'desc' }];
      return [{ createdAt: 'desc' }];
    })();

    const [groupedCounts, total, rows] = await Promise.all([
      prisma.cxoMessage.groupBy({
        by: ['status'],
        where: baseWhereForCounts,
        _count: { _all: true },
      }),
      prisma.cxoMessage.count({ where }),
      prisma.cxoMessage.findMany({
        where,
        include: {
          raisedBy: senderSelect,
          targetLeader: leaderSelect,
          assignedTo: leaderSelect,
          _count: { select: { replies: true } },
        },
        orderBy,
        skip: offset,
        take: limit,
      }),
    ]);

    const statusCounts = { PENDING: 0, ACKNOWLEDGED: 0, REPLIED: 0, CLOSED: 0 };
    for (const row of groupedCounts) {
      statusCounts[row.status] = row._count?._all || 0;
    }
    const totalAll = statusCounts.PENDING + statusCounts.ACKNOWLEDGED + statusCounts.REPLIED + statusCounts.CLOSED;

    const onPanel = hasCapability(user, CAPABILITIES.LEADERSHIP);
    const hasMore = offset + rows.length < total;

    return {
      scope: asLeader ? 'leadership' : 'mine',
      onPanel,
      total,
      hasMore,
      nextOffset: hasMore ? offset + rows.length : null,
      limit,
      offset,
      counts: {
        all: totalAll,
        awaitingReview: statusCounts.PENDING + statusCounts.ACKNOWLEDGED,
        pending: statusCounts.PENDING,
        acknowledged: statusCounts.ACKNOWLEDGED,
        replied: statusCounts.REPLIED,
        closed: statusCounts.CLOSED,
      },
      messages: rows.map((m) => toWire(m, user.id)),
    };
  }

  async getMessage({ tenantId, user, id }) {
    const msg = await prisma.cxoMessage.findFirst({
      where: { id, tenantId },
      include: {
        raisedBy: senderSelect,
        targetLeader: leaderSelect,
        assignedTo: leaderSelect,
        replies: {
          orderBy: { createdAt: 'asc' },
          include: { author: replyAuthorSelect },
        },
      },
    });
    if (!msg) throw Object.assign(new Error('Message not found'), { status: 404 });

    const isOwner = msg.raisedById === user.id;
    if (!isOwner && !isLeadership(user)) {
      throw Object.assign(new Error('You do not have access to this message'), { status: 403 });
    }

    const field = isOwner ? 'readByEmployeeAt' : 'readByLeadershipAt';
    if (!msg[field]) {
      const readAt = new Date();
      try {
        await prisma.cxoMessage.update({ where: { id }, data: { [field]: readAt } });
        msg[field] = readAt;
        // Synchronize read status across all connected tabs for this user
        emitToUser(tenantId, user.id, 'cxo:submission:read', {
          eventId: makeEventId('cxo-read'),
          id: msg.id,
          side: isOwner ? 'employee' : 'leadership',
          readAt,
        });
      } catch (err) {
        console.warn('[CXO] Failed to mark read:', err?.message || err);
      }
    }

    return toWire(msg, user.id);
  }

  async addReply({ tenantId, user, id, body }) {
    const msg = await prisma.cxoMessage.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        raisedById: true,
        status: true,
        isAnonymous: true,
        targetLeaderId: true,
        assignedToId: true,
      },
    });
    if (!msg) throw Object.assign(new Error('Message not found'), { status: 404 });

    const isOwner = msg.raisedById === user.id;
    const asLeader = isLeadership(user);
    if (!isOwner && !asLeader) {
      throw Object.assign(new Error('You do not have access to this message'), { status: 403 });
    }
    if (msg.status === 'CLOSED') {
      throw Object.assign(new Error('This submission is closed'), { status: 400 });
    }

    const isLeadershipResponse = !isOwner && asLeader;

    const [reply, updatedMsg] = await prisma.$transaction([
      prisma.cxoMessageReply.create({
        data: { tenantId, messageId: id, authorId: user.id, body, isLeadershipResponse },
        include: { author: replyAuthorSelect },
      }),
      prisma.cxoMessage.update({
        where: { id },
        data: {
          lastReplyAt: new Date(),
          ...(isLeadershipResponse
            ? { status: 'REPLIED', assignedToId: msg.assignedToId ?? user.id, readByEmployeeAt: null }
            : { readByLeadershipAt: null }),
        },
        include: {
          raisedBy: senderSelect,
          targetLeader: leaderSelect,
          assignedTo: leaderSelect,
          _count: { select: { replies: true } },
        },
      }),
    ]);

    const wire = toWireReply(reply, user.id, msg);
    const eventId = makeEventId('cxo-rep');
    const recipients = await this.resolveAuthorizedRecipients(tenantId, msg, [user.id]);

    const responderLabel = isLeadershipResponse
      ? `${reply.author?.name || 'Leadership'}`
      : msg.isAnonymous
        ? 'Anonymous'
        : `${reply.author?.name || 'Employee'}`;

    for (const userId of recipients) {
      const replyWire = toWireReply(reply, userId, msg);
      const subWire = toWire(updatedMsg, userId);

      emitToUser(tenantId, userId, 'cxo:reply:new', {
        eventId,
        messageId: id,
        submissionId: id,
        reply: replyWire,
        submission: subWire,
        previousStatus: msg.status,
      });
      emitToUser(tenantId, userId, 'cxo:reply', { messageId: id, reply: replyWire });

      if (msg.status !== updatedMsg.status) {
        emitToUser(tenantId, userId, 'cxo:submission:updated', {
          eventId: `${eventId}-status`,
          previousStatus: msg.status,
          submission: subWire,
        });
      }
    }

    // Dispatch persistent notifications only to recipients on the opposite side
    const notifRecipients = isLeadershipResponse
      ? [msg.raisedById]
      : (msg.assignedToId || msg.targetLeaderId)
        ? [msg.assignedToId, msg.targetLeaderId].filter(Boolean)
        : (await this.listLeaders(tenantId)).map((l) => l.id);

    for (const userId of new Set(notifRecipients)) {
      if (userId !== user.id) {
        await createAndPushNotification({
          tenantId,
          recipientId: userId,
          title: isLeadershipResponse
            ? `CXO Replied: ${msg.ticketNumber}`
            : `New Follow-up: ${msg.ticketNumber}`,
          body: isLeadershipResponse
            ? `${responderLabel} responded to "${msg.subject}".`
            : `${responderLabel} added a follow-up on "${msg.subject}".`,
          entityId: msg.id,
        });
      }
    }

    return wire;
  }

  /** Leadership-only: assign, change status, acknowledge, close. */
  async updateMessage({ tenantId, user, id, status, assignedToId }) {
    if (!isLeadership(user)) {
      throw Object.assign(new Error('Only leadership can update a submission'), { status: 403 });
    }
    const msg = await prisma.cxoMessage.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        status: true,
        raisedById: true,
        targetLeaderId: true,
        assignedToId: true,
      },
    });
    if (!msg) throw Object.assign(new Error('Message not found'), { status: 404 });

    if (assignedToId) {
      const leader = await prisma.userCapability.findFirst({
        where: { tenantId, userId: assignedToId, capability: CAPABILITIES.LEADERSHIP },
        select: { userId: true },
      });
      if (!leader) {
        throw Object.assign(new Error('Can only assign to someone on the leadership panel'), { status: 400 });
      }
    }

    const updated = await prisma.cxoMessage.update({
      where: { id },
      data: {
        ...(status ? { status, ...(status === 'CLOSED' ? { closedAt: new Date() } : {}) } : {}),
        ...(assignedToId ? { assignedToId } : {}),
      },
      include: {
        raisedBy: senderSelect,
        targetLeader: leaderSelect,
        assignedTo: leaderSelect,
        _count: { select: { replies: true } },
      },
    });

    const eventId = makeEventId('cxo-upd');
    const recipients = await this.resolveAuthorizedRecipients(tenantId, msg, [assignedToId, user.id]);

    for (const uid of recipients) {
      const wire = toWire(updated, uid);
      emitToUser(tenantId, uid, 'cxo:submission:updated', {
        eventId,
        previousStatus: msg.status,
        submission: wire,
      });
      emitToUser(tenantId, uid, 'cxo:updated', wire);

      if (updated.status === 'CLOSED' && msg.status !== 'CLOSED') {
        emitToUser(tenantId, uid, 'cxo:submission:closed', {
          eventId: `${eventId}-closed`,
          id: updated.id,
          status: 'CLOSED',
          closedAt: updated.closedAt,
          submission: wire,
        });
      }
    }

    if (status && msg.raisedById !== user.id) {
      const readableStatus =
        status === 'ACKNOWLEDGED'
          ? 'Under Review'
          : status === 'REPLIED'
            ? 'Replied'
            : status === 'CLOSED'
              ? 'Closed'
              : 'Awaiting Review';
      await createAndPushNotification({
        tenantId,
        recipientId: msg.raisedById,
        title: `CXO Submission ${readableStatus}: ${msg.ticketNumber}`,
        body: `"${msg.subject}" is now marked as ${readableStatus}.`,
        entityId: msg.id,
      });
    }

    if (assignedToId && assignedToId !== msg.assignedToId && assignedToId !== user.id) {
      await createAndPushNotification({
        tenantId,
        recipientId: assignedToId,
        title: `Assigned CXO Submission: ${msg.ticketNumber}`,
        body: `You were assigned "${msg.subject}".`,
        entityId: msg.id,
      });
    }

    return toWire(updated, user.id);
  }

  /** Authorized deletion of a submission within the tenant. */
  async deleteMessage({ tenantId, user, id }) {
    const msg = await prisma.cxoMessage.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        ticketNumber: true,
        status: true,
        raisedById: true,
        targetLeaderId: true,
        assignedToId: true,
        attachments: true,
        _count: { select: { replies: true } },
      },
    });
    if (!msg) throw Object.assign(new Error('Submission not found'), { status: 404 });

    const isOwner = msg.raisedById === user.id;
    const isAdmin = hasRole(user?.role, ['SUPER_ADMIN', 'ADMIN']);
    const canOwnerWithdraw = isOwner && msg.status === 'PENDING' && (msg._count?.replies || 0) === 0;

    if (!isAdmin && !canOwnerWithdraw) {
      throw Object.assign(
        new Error('Only pending un-replied submissions can be withdrawn, or deleted by an Admin.'),
        { status: 403 }
      );
    }

    const recipients = await this.resolveAuthorizedRecipients(tenantId, msg, [user.id]);

    await prisma.$transaction([
      prisma.notification.deleteMany({
        where: { tenantId, entityType: 'cxo', entityId: id },
      }),
      prisma.cxoMessage.delete({
        where: { id },
      }),
    ]);

    // Remove uploaded attachment files best-effort after commit
    for (const att of normalizeAttachments(msg.attachments)) {
      const target = path.resolve(uploadsDir, path.basename(att.fileName));
      if (target.startsWith(uploadsDir) && fs.existsSync(target)) {
        fs.unlink(target, () => {});
      }
    }

    const eventId = makeEventId('cxo-del');
    for (const uid of recipients) {
      emitToUser(tenantId, uid, 'cxo:submission:deleted', {
        eventId,
        id: msg.id,
        ticketNumber: msg.ticketNumber,
        previousStatus: msg.status,
      });
    }

    return { deleted: true, id: msg.id, ticketNumber: msg.ticketNumber };
  }

  /** Secure attachment download authorization & path resolution scoped by tenant & role. */
  async resolveAttachment({ tenantId, user, messageId, attachmentId }) {
    const msg = await prisma.cxoMessage.findFirst({
      where: { id: messageId, tenantId },
      select: { id: true, raisedById: true, targetLeaderId: true, assignedToId: true, attachments: true },
    });
    if (!msg) throw Object.assign(new Error('Submission not found'), { status: 404 });

    const isOwner = msg.raisedById === user.id;
    if (!isOwner && !isLeadership(user)) {
      throw Object.assign(new Error('You do not have access to this attachment'), { status: 403 });
    }

    const list = normalizeAttachments(msg.attachments);
    const att = list.find((item) => item.id === attachmentId || item.fileName === attachmentId);
    if (!att) {
      throw Object.assign(new Error('Attachment not found'), { status: 404 });
    }

    const safeFileName = path.basename(att.fileName);
    const resolvedPath = path.resolve(uploadsDir, safeFileName);
    if (!resolvedPath.startsWith(uploadsDir) || !fs.existsSync(resolvedPath)) {
      throw Object.assign(new Error('Attachment file is missing on server'), { status: 404 });
    }

    return {
      filePath: resolvedPath,
      originalName: att.originalName || safeFileName,
      mimeType: att.mimeType || 'application/octet-stream',
    };
  }

  /** Counts for the nav badge. */
  async getStats({ tenantId, user }) {
    if (isLeadership(user)) {
      const [open, overdue, unread] = await Promise.all([
        prisma.cxoMessage.count({
          where: { tenantId, status: { in: ['PENDING', 'ACKNOWLEDGED'] }, OR: [{ targetLeaderId: user.id }, { targetLeaderId: null }, { assignedToId: user.id }] },
        }),
        prisma.cxoMessage.count({
          where: { tenantId, status: { in: ['PENDING', 'ACKNOWLEDGED'] }, dueAt: { lt: new Date() }, OR: [{ targetLeaderId: user.id }, { targetLeaderId: null }, { assignedToId: user.id }] },
        }),
        prisma.cxoMessage.count({
          where: { tenantId, readByLeadershipAt: null, OR: [{ targetLeaderId: user.id }, { targetLeaderId: null }, { assignedToId: user.id }] },
        }),
      ]);
      return { scope: 'leadership', onPanel: hasCapability(user, CAPABILITIES.LEADERSHIP), open, overdue, unread };
    }

    const [open, unread] = await Promise.all([
      prisma.cxoMessage.count({ where: { tenantId, raisedById: user.id, status: { not: 'CLOSED' } } }),
      prisma.cxoMessage.count({ where: { tenantId, raisedById: user.id, readByEmployeeAt: null, status: 'REPLIED' } }),
    ]);
    return { scope: 'mine', onPanel: false, open, overdue: 0, unread };
  }
}

export default new CxoService();
