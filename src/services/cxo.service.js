import path from 'node:path';
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { isLeadership, hasCapability, listCapabilityHolders, CAPABILITIES } from '../lib/capabilities.js';
import { hasRole } from '../lib/roles.js';
import { emitToUser } from '../lib/socket.js';
import { isCxoUserOnline } from '../lib/cxoPresence.js';
import { CXO_EVENTS, publishCxoEvent } from './cxoKafka.service.js';
import { storageService } from './storage/storage.service.js';
import { extractStorageKey } from './storage/storageKeys.js';

// Business days the SLA promise in the UI is based on ("responds within 5
// business days"). Kept here so the copy and the data agree.
const SLA_BUSINESS_DAYS = 5;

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

function resolveUserLastSeen(user) {
  if (!user) return null;
  return user.lastSeenAt ?? user.activeSessionAt ?? user.lastLoginAt ?? null;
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

  const senderId = msg.raisedBy?.id ?? msg.raisedById;
  const senderOnline = hideSender ? false : isCxoUserOnline(msg.tenantId, senderId);
  const senderLastSeenAt = hideSender ? null : resolveUserLastSeen(msg.raisedBy);

  const rootDeliveryStatus = msg.readByLeadershipAt
    ? 'READ'
    : msg.deliveredAt
      ? 'DELIVERED'
      : 'SENT';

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
    deliveryStatus: rootDeliveryStatus,
    deliveredAt: msg.deliveredAt ?? null,
    readByEmployeeAt: msg.readByEmployeeAt ?? null,
    readByLeadershipAt: msg.readByLeadershipAt ?? null,
    attachments: normalizeAttachments(msg.attachments),
    from: hideSender
      ? {
          id: null,
          name: 'Anonymous',
          designation: null,
          department: null,
          profileSnaps: [],
          online: false,
          lastSeenAt: null,
        }
      : {
          id: senderId,
          name: msg.raisedBy?.name ?? null,
          designation: msg.raisedBy?.designation ?? null,
          department: msg.raisedBy?.department ?? null,
          profileSnaps: msg.raisedBy?.profileSnaps ?? [],
          online: senderOnline,
          lastSeenAt: senderLastSeenAt,
        },
    targetLeader: msg.targetLeader
      ? {
          id: msg.targetLeader.id,
          name: msg.targetLeader.name,
          designation: msg.targetLeader.designation,
          profileSnaps: msg.targetLeader.profileSnaps ?? [],
          online: isCxoUserOnline(msg.tenantId, msg.targetLeader.id),
          lastSeenAt: resolveUserLastSeen(msg.targetLeader),
        }
      : null,
    assignedTo: msg.assignedTo
      ? {
          id: msg.assignedTo.id,
          name: msg.assignedTo.name,
          designation: msg.assignedTo.designation ?? null,
          profileSnaps: msg.assignedTo.profileSnaps ?? [],
          online: isCxoUserOnline(msg.tenantId, msg.assignedTo.id),
          lastSeenAt: resolveUserLastSeen(msg.assignedTo),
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
    messageId: reply.messageId,
    clientId: reply.clientId ?? null,
    body: reply.body,
    isLeadershipResponse: reply.isLeadershipResponse,
    deliveryStatus: reply.deliveryStatus ?? 'SENT',
    deliveredAt: reply.deliveredAt ?? null,
    readAt: reply.readAt ?? null,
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
  select: {
    id: true,
    name: true,
    designation: true,
    department: true,
    profileSnaps: true,
    lastSeenAt: true,
    activeSessionAt: true,
    lastLoginAt: true,
  },
};
const leaderSelect = {
  select: {
    id: true,
    name: true,
    designation: true,
    profileSnaps: true,
    lastSeenAt: true,
    activeSessionAt: true,
    lastLoginAt: true,
  },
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

    const leaderRecipients = targetLeaderId
      ? [targetLeaderId]
      : (await this.listLeaders(tenantId)).map((l) => l.id);

    const anyLeaderOnline = leaderRecipients.some(
      (uid) => uid !== raisedById && isCxoUserOnline(tenantId, uid)
    );
    if (anyLeaderOnline && !created.deliveredAt) {
      const deliveredAt = new Date();
      created = await prisma.cxoMessage.update({
        where: { id: created.id },
        data: { deliveredAt },
        include: { raisedBy: senderSelect, targetLeader: leaderSelect, assignedTo: leaderSelect },
      });
    }

    const allTargets = new Set([raisedById, ...leaderRecipients].filter(Boolean));
    const eventId = makeEventId('cxo-sub');
    const senderLabel = created.isAnonymous ? 'Anonymous' : (created.raisedBy?.name || 'An employee');
    const notifications = [];

    for (const userId of allTargets) {
      const wire = toWire(created, userId);
      emitToUser(tenantId, userId, 'cxo:submission:new', { eventId, submission: wire });
      emitToUser(tenantId, userId, 'cxo:message:new', {
        eventId,
        kind: 'submission',
        submissionId: created.id,
        messageId: created.id,
        submission: wire,
      });
      emitToUser(tenantId, userId, 'cxo:message', wire);

      if (userId === raisedById) {
        emitToUser(tenantId, userId, 'cxo:message:sent', {
          eventId: `${eventId}-sent`,
          submissionId: created.id,
          messageId: created.id,
          deliveryStatus: wire.deliveryStatus,
          createdAt: created.createdAt,
          submission: wire,
        });
      }

      if (created.deliveredAt) {
        emitToUser(tenantId, userId, 'cxo:message:delivered', {
          eventId: `${eventId}-dlv`,
          submissionId: created.id,
          messageId: created.id,
          replyIds: [],
          deliveryStatus: 'DELIVERED',
          deliveredAt: created.deliveredAt,
        });
      }

      if (userId !== raisedById) {
        notifications.push({
          recipientId: userId,
          title: `New CXO Connect: ${created.ticketNumber}`,
          body: `${senderLabel} submitted "${created.subject}".`,
          entityId: created.id,
        });
      }
    }

    await publishCxoEvent(CXO_EVENTS.SUBMISSION_CREATED, {
      eventId,
      tenantId,
      submissionId: created.id,
      raisedById,
      deliveryStatus: created.deliveredAt ? 'DELIVERED' : 'SENT',
      notifications,
    });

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

    // Opening the thread marks both message read timestamps and opposite-side replies as READ
    try {
      const readResult = await this.markRead({ tenantId, user, id });
      if (readResult?.readAt) {
        const field = isOwner ? 'readByEmployeeAt' : 'readByLeadershipAt';
        msg[field] = msg[field] || readResult.readAt;
        if (!isOwner && !msg.deliveredAt) msg.deliveredAt = readResult.readAt;
        const readSet = new Set(readResult.replyIds || []);
        for (const r of msg.replies || []) {
          if (readSet.has(r.id)) {
            r.deliveryStatus = 'READ';
            r.deliveredAt = r.deliveredAt || readResult.readAt;
            r.readAt = readResult.readAt;
          }
        }
      }
    } catch (err) {
      console.warn('[CXO] Failed to mark read on getMessage:', err?.message || err);
    }

    return toWire(msg, user.id);
  }

  async markDelivered({ tenantId, user, id, replyIds = null }) {
    const msg = await prisma.cxoMessage.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        raisedById: true,
        targetLeaderId: true,
        assignedToId: true,
        deliveredAt: true,
      },
    });
    if (!msg) throw Object.assign(new Error('Message not found'), { status: 404 });

    const isOwner = msg.raisedById === user.id;
    const leaderOk = !isOwner && isLeadership(user);
    if (!isOwner && !leaderOk) {
      throw Object.assign(new Error('You do not have access to this message'), { status: 403 });
    }
    if (leaderOk && msg.targetLeaderId && msg.targetLeaderId !== user.id && msg.assignedToId !== user.id) {
      throw Object.assign(new Error('You do not have access to this message'), { status: 403 });
    }

    const now = new Date();
    const pendingReplies = await prisma.cxoMessageReply.findMany({
      where: {
        tenantId,
        messageId: id,
        authorId: { not: user.id },
        deliveryStatus: 'SENT',
        ...(Array.isArray(replyIds) && replyIds.length > 0 ? { id: { in: replyIds } } : {}),
      },
      select: { id: true },
    });

    const deliveredReplyIds = pendingReplies.map((r) => r.id);
    const shouldMarkRoot = !isOwner && !msg.deliveredAt;

    if (deliveredReplyIds.length === 0 && !shouldMarkRoot) {
      return { submissionId: id, replyIds: [], deliveredAt: msg.deliveredAt ?? now, changed: false };
    }

    const tx = [];
    if (shouldMarkRoot) {
      tx.push(
        prisma.cxoMessage.update({
          where: { id },
          data: { deliveredAt: now },
        })
      );
    }
    if (deliveredReplyIds.length > 0) {
      tx.push(
        prisma.cxoMessageReply.updateMany({
          where: { id: { in: deliveredReplyIds }, tenantId, deliveryStatus: 'SENT' },
          data: { deliveryStatus: 'DELIVERED', deliveredAt: now },
        })
      );
    }
    await prisma.$transaction(tx);

    const eventId = makeEventId('cxo-dlv');
    const recipients = await this.resolveAuthorizedRecipients(tenantId, msg, [user.id]);
    for (const uid of recipients) {
      emitToUser(tenantId, uid, 'cxo:message:delivered', {
        eventId,
        submissionId: id,
        messageId: id,
        replyIds: deliveredReplyIds,
        deliveryStatus: 'DELIVERED',
        deliveredAt: now,
        recipientId: user.id,
      });
    }

    await publishCxoEvent(CXO_EVENTS.MESSAGE_DELIVERED, {
      eventId,
      tenantId,
      submissionId: id,
      replyIds: deliveredReplyIds,
      deliveredAt: now.toISOString(),
    });

    return { submissionId: id, replyIds: deliveredReplyIds, deliveredAt: now, changed: true };
  }

  /** Called when a user connects via Socket.IO to mark offline SENT items as DELIVERED. */
  async markPendingDeliveredForUser({ tenantId, userId }) {
    if (!tenantId || !userId) return;
    const rawUser = await prisma.tenantUser.findFirst({
      where: { id: userId, tenantId },
      select: {
        id: true,
        role: true,
        capabilities: { select: { capability: true } },
      },
    });
    if (!rawUser) return;
    const dbUser = {
      ...rawUser,
      capabilities: (rawUser.capabilities || []).map((c) => c.capability),
    };

    const leader = isLeadership(dbUser);
    const whereClause = leader
      ? {
          tenantId,
          OR: [{ targetLeaderId: userId }, { assignedToId: userId }, { targetLeaderId: null }],
        }
      : { tenantId, raisedById: userId };

    const candidateMessages = await prisma.cxoMessage.findMany({
      where: whereClause,
      select: {
        id: true,
        raisedById: true,
        targetLeaderId: true,
        assignedToId: true,
        deliveredAt: true,
        replies: {
          where: { authorId: { not: userId }, deliveryStatus: 'SENT' },
          select: { id: true },
        },
      },
    });

    for (const msg of candidateMessages) {
      const needsRoot = msg.raisedById !== userId && !msg.deliveredAt;
      if (needsRoot || msg.replies.length > 0) {
        await this.markDelivered({
          tenantId,
          user: dbUser,
          id: msg.id,
          replyIds: msg.replies.map((r) => r.id),
        }).catch(() => {});
      }
    }
  }

  async markRead({ tenantId, user, id, replyIds = null }) {
    const msg = await prisma.cxoMessage.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        raisedById: true,
        targetLeaderId: true,
        assignedToId: true,
        deliveredAt: true,
        readByEmployeeAt: true,
        readByLeadershipAt: true,
      },
    });
    if (!msg) throw Object.assign(new Error('Message not found'), { status: 404 });

    const isOwner = msg.raisedById === user.id;
    const leaderOk = !isOwner && isLeadership(user);
    if (!isOwner && !leaderOk) {
      throw Object.assign(new Error('You do not have access to this message'), { status: 403 });
    }
    if (leaderOk && msg.targetLeaderId && msg.targetLeaderId !== user.id && msg.assignedToId !== user.id) {
      throw Object.assign(new Error('You do not have access to this message'), { status: 403 });
    }

    const now = new Date();
    const unreadReplies = await prisma.cxoMessageReply.findMany({
      where: {
        tenantId,
        messageId: id,
        authorId: { not: user.id },
        deliveryStatus: { not: 'READ' },
        ...(Array.isArray(replyIds) && replyIds.length > 0 ? { id: { in: replyIds } } : {}),
      },
      select: { id: true, deliveredAt: true },
    });

    const readReplyIds = unreadReplies.map((r) => r.id);
    const field = isOwner ? 'readByEmployeeAt' : 'readByLeadershipAt';
    const needsMessageStamp = !msg[field] || (!isOwner && !msg.deliveredAt);

    if (!needsMessageStamp && readReplyIds.length === 0) {
      return { submissionId: id, replyIds: [], side: isOwner ? 'employee' : 'leadership', readAt: msg[field] || now, changed: false };
    }

    await prisma.$transaction(async (tx) => {
      if (needsMessageStamp) {
        await tx.cxoMessage.update({
          where: { id },
          data: {
            ...(msg[field] ? {} : { [field]: now }),
            ...(!isOwner && !msg.deliveredAt ? { deliveredAt: now } : {}),
          },
        });
      }

      if (readReplyIds.length > 0) {
        const missingDeliveredIds = unreadReplies.filter((r) => !r.deliveredAt).map((r) => r.id);
        const alreadyDeliveredIds = unreadReplies.filter((r) => Boolean(r.deliveredAt)).map((r) => r.id);

        if (missingDeliveredIds.length > 0) {
          await tx.cxoMessageReply.updateMany({
            where: { id: { in: missingDeliveredIds }, tenantId },
            data: { deliveryStatus: 'READ', deliveredAt: now, readAt: now },
          });
        }
        if (alreadyDeliveredIds.length > 0) {
          await tx.cxoMessageReply.updateMany({
            where: { id: { in: alreadyDeliveredIds }, tenantId },
            data: { deliveryStatus: 'READ', readAt: now },
          });
        }
      }
    });

    const eventId = makeEventId('cxo-read');
    const side = isOwner ? 'employee' : 'leadership';
    const recipients = await this.resolveAuthorizedRecipients(tenantId, msg, [user.id]);

    for (const uid of recipients) {
      emitToUser(tenantId, uid, 'cxo:message:read', {
        eventId,
        submissionId: id,
        messageId: id,
        replyIds: readReplyIds,
        side,
        readerId: isOwner && msg.isAnonymous && uid !== user.id ? null : user.id,
        deliveryStatus: 'READ',
        readAt: now,
      });
      emitToUser(tenantId, uid, 'cxo:submission:read', {
        eventId: `${eventId}-sub`,
        id,
        side,
        readAt: now,
      });
    }

    await publishCxoEvent(CXO_EVENTS.MESSAGE_READ, {
      eventId,
      tenantId,
      submissionId: id,
      replyIds: readReplyIds,
      side,
      readAt: now.toISOString(),
    });

    return { submissionId: id, replyIds: readReplyIds, side, readAt: now, changed: true };
  }

  async addReply({ tenantId, user, id, body, clientId = null }) {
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
    if (asLeader && !isOwner && msg.targetLeaderId && msg.targetLeaderId !== user.id && msg.assignedToId !== user.id) {
      throw Object.assign(new Error('You do not have access to this message'), { status: 403 });
    }
    if (msg.status === 'CLOSED') {
      throw Object.assign(new Error('This submission is closed'), { status: 400 });
    }

    if (clientId) {
      const existingReply = await prisma.cxoMessageReply.findFirst({
        where: { tenantId, clientId },
        include: { author: replyAuthorSelect },
      });
      if (existingReply) {
        if (existingReply.messageId !== id) {
          throw Object.assign(new Error('Duplicate client message identifier'), { status: 409 });
        }
        return toWireReply(existingReply, user.id, msg);
      }
    }

    const isLeadershipResponse = !isOwner && asLeader;
    const oppositeTargets = isLeadershipResponse
      ? [msg.raisedById]
      : (msg.assignedToId || msg.targetLeaderId)
        ? [msg.assignedToId, msg.targetLeaderId].filter(Boolean)
        : (await this.listLeaders(tenantId)).map((l) => l.id);

    const anyRecipientOnline = oppositeTargets.some(
      (uid) => uid !== user.id && isCxoUserOnline(tenantId, uid)
    );
    const now = new Date();
    const initialStatus = anyRecipientOnline ? 'DELIVERED' : 'SENT';
    const initialDeliveredAt = anyRecipientOnline ? now : null;

    let reply;
    let updatedMsg;
    try {
      [reply, updatedMsg] = await prisma.$transaction([
        prisma.cxoMessageReply.create({
          data: {
            tenantId,
            messageId: id,
            authorId: user.id,
            body,
            isLeadershipResponse,
            clientId: clientId || null,
            deliveryStatus: initialStatus,
            deliveredAt: initialDeliveredAt,
          },
          include: { author: replyAuthorSelect },
        }),
        prisma.cxoMessage.update({
          where: { id },
          data: {
            lastReplyAt: now,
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
    } catch (err) {
      if (clientId && err?.code === 'P2002') {
        const dup = await prisma.cxoMessageReply.findFirst({
          where: { tenantId, clientId, messageId: id },
          include: { author: replyAuthorSelect },
        });
        if (dup) return toWireReply(dup, user.id, msg);
      }
      throw err;
    }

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

      if (userId === user.id) {
        emitToUser(tenantId, userId, 'cxo:message:sent', {
          eventId: `${eventId}-sent`,
          submissionId: id,
          messageId: id,
          clientId: replyWire.clientId,
          deliveryStatus: replyWire.deliveryStatus,
          createdAt: replyWire.createdAt,
          reply: replyWire,
          submission: subWire,
        });
      }

      emitToUser(tenantId, userId, 'cxo:message:new', {
        eventId,
        kind: 'reply',
        messageId: id,
        submissionId: id,
        clientId: replyWire.clientId,
        reply: replyWire,
        submission: subWire,
        previousStatus: msg.status,
      });

      emitToUser(tenantId, userId, 'cxo:reply:new', {
        eventId,
        messageId: id,
        submissionId: id,
        reply: replyWire,
        submission: subWire,
        previousStatus: msg.status,
      });
      emitToUser(tenantId, userId, 'cxo:reply', { messageId: id, reply: replyWire });

      if (initialStatus === 'DELIVERED') {
        emitToUser(tenantId, userId, 'cxo:message:delivered', {
          eventId: `${eventId}-dlv`,
          submissionId: id,
          messageId: id,
          replyIds: [reply.id],
          clientId: replyWire.clientId,
          deliveryStatus: 'DELIVERED',
          deliveredAt: initialDeliveredAt,
        });
      }

      if (msg.status !== updatedMsg.status) {
        emitToUser(tenantId, userId, 'cxo:submission:updated', {
          eventId: `${eventId}-status`,
          previousStatus: msg.status,
          submission: subWire,
        });
      }
    }

    const notifications = [];
    for (const userId of new Set(oppositeTargets)) {
      if (userId !== user.id) {
        notifications.push({
          recipientId: userId,
          title: isLeadershipResponse
            ? `CXO Replied: ${msg.ticketNumber}`
            : `New Message: ${msg.ticketNumber}`,
          body: isLeadershipResponse
            ? `${responderLabel} responded to "${msg.subject}".`
            : `${responderLabel} sent a message on "${msg.subject}".`,
          entityId: msg.id,
        });
      }
    }

    await publishCxoEvent(CXO_EVENTS.MESSAGE_CREATED, {
      eventId,
      tenantId,
      submissionId: id,
      replyId: reply.id,
      authorId: user.id,
      deliveryStatus: initialStatus,
      notifications,
    });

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

    const notifications = [];
    if (status && msg.raisedById !== user.id) {
      const readableStatus =
        status === 'ACKNOWLEDGED'
          ? 'Under Review'
          : status === 'REPLIED'
            ? 'Replied'
            : status === 'CLOSED'
              ? 'Closed'
              : 'Awaiting Review';
      notifications.push({
        recipientId: msg.raisedById,
        title: `CXO Submission ${readableStatus}: ${msg.ticketNumber}`,
        body: `"${msg.subject}" is now marked as ${readableStatus}.`,
        entityId: msg.id,
      });
    }

    if (assignedToId && assignedToId !== msg.assignedToId && assignedToId !== user.id) {
      notifications.push({
        recipientId: assignedToId,
        title: `Assigned CXO Submission: ${msg.ticketNumber}`,
        body: `You were assigned "${msg.subject}".`,
        entityId: msg.id,
      });
    }

    await publishCxoEvent(CXO_EVENTS.SUBMISSION_UPDATED, {
      eventId,
      tenantId,
      submissionId: updated.id,
      status: updated.status,
      assignedToId: updated.assignedToId,
      notifications,
    });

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
      const key = extractStorageKey(att.fileUrl) || path.basename(att.fileName);
      if (key) {
        storageService.delete(key).catch(() => {});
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

    await publishCxoEvent(CXO_EVENTS.SUBMISSION_DELETED, {
      eventId,
      tenantId,
      submissionId: msg.id,
      ticketNumber: msg.ticketNumber,
    });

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
    const primaryKey = extractStorageKey(att.fileUrl) || safeFileName;
    let obj;
    try {
      obj = await storageService.getObjectWithMeta(primaryKey);
    } catch (err) {
      if (err?.status === 404 && primaryKey !== safeFileName) {
        obj = await storageService.getObjectWithMeta(safeFileName);
      } else {
        throw err;
      }
    }

    return {
      stream: obj.stream,
      contentLength: obj.contentLength,
      originalName: att.originalName || safeFileName,
      mimeType: att.mimeType || obj.contentType || 'application/octet-stream',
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
