import { prisma } from '../lib/prisma.js';
import { emitToUser } from '../lib/socket.js';
import { isLeadership, listCapabilityHolders, CAPABILITIES } from '../lib/capabilities.js';
import {
  addCxoPresence,
  removeCxoPresence,
  isCxoUserOnline,
  getOnlineCxoUsers,
  setCxoTypingTimer,
  clearCxoTypingTimer,
  drainUserTypingTimers,
} from '../lib/cxoPresence.js';
import {
  cxoSocketMessageSchema,
  cxoTypingSchema,
  cxoReceiptSchema,
  cxoPresenceSyncSchema,
} from '../validations/cxo.schema.js';
import cxoService from './cxo.service.js';

function respond(ack, value) {
  if (typeof ack === 'function') ack(value);
}

function flattenCapabilities(userRow) {
  if (!userRow) return null;
  return {
    ...userRow,
    capabilities: Array.isArray(userRow.capabilities)
      ? userRow.capabilities.map((c) => (typeof c === 'string' ? c : c.capability)).filter(Boolean)
      : [],
  };
}

async function getTenantUserWithCapabilities(tenantId, userId) {
  if (!tenantId || !userId) return null;
  const row = await prisma.tenantUser.findFirst({
    where: { id: userId, tenantId },
    select: {
      id: true,
      name: true,
      role: true,
      lastSeenAt: true,
      capabilities: { select: { capability: true } },
    },
  });
  return flattenCapabilities(row);
}

async function resolvePeerIdsForThread(tenantId, msg, excludeUserId = null) {
  const peerIds = new Set([msg.raisedById, msg.targetLeaderId, msg.assignedToId].filter(Boolean));
  if (!msg.targetLeaderId) {
    const panel = await listCapabilityHolders(tenantId, CAPABILITIES.LEADERSHIP);
    for (const leader of panel) peerIds.add(leader.id);
  }
  if (excludeUserId) peerIds.delete(excludeUserId);
  return [...peerIds];
}

/**
 * Determine which online users in `tenantId` may observe `subjectUserId`'s online/offline status.
 * Leaders are visible tenant-wide; employees are visible ONLY to leaders on their NON-ANONYMOUS threads.
 */
async function resolvePresenceRecipients(tenantId, subjectUserId) {
  const online = getOnlineCxoUsers(tenantId).filter((uid) => uid !== subjectUserId);
  if (online.length === 0) return [];

  const subject = await getTenantUserWithCapabilities(tenantId, subjectUserId);
  if (!subject) return [];

  if (isLeadership(subject)) {
    return online;
  }

  const nonAnonMsgs = await prisma.cxoMessage.findMany({
    where: { tenantId, raisedById: subjectUserId, isAnonymous: false },
    select: { targetLeaderId: true, assignedToId: true },
  });
  if (nonAnonMsgs.length === 0) return [];

  const allowedLeaders = new Set();
  let needsAllPanel = false;
  for (const m of nonAnonMsgs) {
    if (m.targetLeaderId) allowedLeaders.add(m.targetLeaderId);
    if (m.assignedToId) allowedLeaders.add(m.assignedToId);
    if (!m.targetLeaderId) needsAllPanel = true;
  }
  if (needsAllPanel) {
    const panel = await listCapabilityHolders(tenantId, CAPABILITIES.LEADERSHIP);
    for (const l of panel) allowedLeaders.add(l.id);
  }

  return online.filter((uid) => allowedLeaders.has(uid));
}

async function emitCxoPresenceChange(tenantId, userId, online, lastSeenAt) {
  try {
    const recipients = await resolvePresenceRecipients(tenantId, userId);
    const eventName = online ? 'cxo:user:online' : 'cxo:user:offline';
    const payload = {
      userId,
      online,
      lastSeenAt: lastSeenAt instanceof Date ? lastSeenAt.toISOString() : lastSeenAt || null,
    };
    for (const peerId of recipients) {
      emitToUser(tenantId, peerId, eventName, payload);
    }
  } catch (err) {
    console.warn('[CXO Socket] Presence broadcast error:', err?.message || err);
  }
}

export function registerCxoSocketHandlers(socket, { tenantId, userId }) {
  if (!tenantId || !userId) return;

  const justCameOnline = addCxoPresence(tenantId, userId, socket.id);
  const connectedAt = new Date();

  prisma.tenantUser
    .update({
      where: { id: userId },
      data: { lastSeenAt: connectedAt, activeSessionAt: connectedAt },
    })
    .catch(() => {});

  if (justCameOnline) {
    emitCxoPresenceChange(tenantId, userId, true, connectedAt);
    cxoService.markPendingDeliveredForUser({ tenantId, userId }).catch((err) => {
      console.warn('[CXO Socket] Auto-deliver on connect error:', err?.message || err);
    });
  }

  // Real-time chat send over Socket.IO (also available via REST)
  socket.on('cxo:message:new', async (data = {}, ack) => {
    const parsed = cxoSocketMessageSchema.safeParse(data ?? {});
    if (!parsed.success) {
      return respond(ack, {
        ok: false,
        error: parsed.error.issues[0]?.message || 'Validation failed',
      });
    }

    try {
      const dbUser = await getTenantUserWithCapabilities(tenantId, userId);
      if (!dbUser) return respond(ack, { ok: false, error: 'User not found' });

      const reply = await cxoService.addReply({
        tenantId,
        user: dbUser,
        id: parsed.data.submissionId,
        body: parsed.data.body,
        clientId: parsed.data.clientId,
      });
      return respond(ack, { ok: true, reply });
    } catch (err) {
      return respond(ack, { ok: false, error: err?.message || 'Failed to send message' });
    }
  });

  // Delivery acknowledgment from online recipient
  socket.on('cxo:message:delivered', async (data = {}, ack) => {
    const parsed = cxoReceiptSchema.safeParse(data ?? {});
    if (!parsed.success) {
      return respond(ack, { ok: false, error: 'Invalid delivery payload' });
    }
    try {
      const dbUser = await getTenantUserWithCapabilities(tenantId, userId);
      if (!dbUser) return respond(ack, { ok: false, error: 'User not found' });

      const res = await cxoService.markDelivered({
        tenantId,
        user: dbUser,
        id: parsed.data.submissionId,
        replyIds: parsed.data.replyIds,
      });
      return respond(ack, { ok: true, ...res });
    } catch (err) {
      return respond(ack, { ok: false, error: err?.message || 'Failed to mark delivered' });
    }
  });

  // Read receipt acknowledgment from active reader
  socket.on('cxo:message:read', async (data = {}, ack) => {
    const parsed = cxoReceiptSchema.safeParse(data ?? {});
    if (!parsed.success) {
      return respond(ack, { ok: false, error: 'Invalid read receipt payload' });
    }
    try {
      const dbUser = await getTenantUserWithCapabilities(tenantId, userId);
      if (!dbUser) return respond(ack, { ok: false, error: 'User not found' });

      const res = await cxoService.markRead({
        tenantId,
        user: dbUser,
        id: parsed.data.submissionId,
        replyIds: parsed.data.replyIds,
      });
      return respond(ack, { ok: true, ...res });
    } catch (err) {
      return respond(ack, { ok: false, error: err?.message || 'Failed to mark read' });
    }
  });

  // Typing indicators — Socket.IO ONLY, never persisted in Postgres or published to Kafka
  socket.on('cxo:typing:start', async (data = {}) => {
    const parsed = cxoTypingSchema.safeParse(data ?? {});
    if (!parsed.success) return;

    const { submissionId } = parsed.data;
    try {
      const [dbUser, msg] = await Promise.all([
        getTenantUserWithCapabilities(tenantId, userId),
        prisma.cxoMessage.findFirst({
          where: { id: submissionId, tenantId },
          select: {
            id: true,
            status: true,
            isAnonymous: true,
            raisedById: true,
            targetLeaderId: true,
            assignedToId: true,
          },
        }),
      ]);
      if (!dbUser || !msg || msg.status === 'CLOSED') return;

      const isOwner = msg.raisedById === userId;
      const leaderOk = !isOwner && isLeadership(dbUser);
      if (!isOwner && !leaderOk) return;
      if (leaderOk && msg.targetLeaderId && msg.targetLeaderId !== userId && msg.assignedToId !== userId) {
        return;
      }

      const peers = await resolvePeerIdsForThread(tenantId, msg, userId);
      if (peers.length === 0) return;

      const isLeadershipResponse = !isOwner && leaderOk;
      const maskActor = isOwner && msg.isAnonymous;
      const payload = {
        submissionId,
        userId: maskActor ? null : userId,
        name: maskActor ? 'Anonymous' : (dbUser.name || 'Participant'),
        isLeadershipResponse,
        timestamp: new Date().toISOString(),
      };

      for (const peerId of peers) {
        emitToUser(tenantId, peerId, 'cxo:typing:start', payload);
      }

      const timerKey = `${tenantId}:${submissionId}:${userId}`;
      const stopPayload = {
        submissionId,
        userId: payload.userId,
        name: payload.name,
        isLeadershipResponse,
      };
      const timeout = setTimeout(() => {
        clearCxoTypingTimer(timerKey);
        for (const peerId of peers) {
          emitToUser(tenantId, peerId, 'cxo:typing:stop', stopPayload);
        }
      }, 4500);
      setCxoTypingTimer(timerKey, timeout, { peers, stopPayload });
    } catch (err) {
      console.warn('[CXO Socket] typing:start error:', err?.message || err);
    }
  });

  socket.on('cxo:typing:stop', async (data = {}) => {
    const parsed = cxoTypingSchema.safeParse(data ?? {});
    if (!parsed.success) return;

    const { submissionId } = parsed.data;
    const timerKey = `${tenantId}:${submissionId}:${userId}`;
    const cached = clearCxoTypingTimer(timerKey);
    if (cached) {
      for (const peerId of cached.peers || []) {
        emitToUser(tenantId, peerId, 'cxo:typing:stop', cached.stopPayload);
      }
      return;
    }

    try {
      const [dbUser, msg] = await Promise.all([
        getTenantUserWithCapabilities(tenantId, userId),
        prisma.cxoMessage.findFirst({
          where: { id: submissionId, tenantId },
          select: {
            id: true,
            isAnonymous: true,
            raisedById: true,
            targetLeaderId: true,
            assignedToId: true,
          },
        }),
      ]);
      if (!dbUser || !msg) return;
      const isOwner = msg.raisedById === userId;
      const leaderOk = !isOwner && isLeadership(dbUser);
      if (!isOwner && !leaderOk) return;
      if (leaderOk && msg.targetLeaderId && msg.targetLeaderId !== userId && msg.assignedToId !== userId) {
        return;
      }

      const peers = await resolvePeerIdsForThread(tenantId, msg, userId);
      const maskActor = isOwner && msg.isAnonymous;
      const stopPayload = {
        submissionId,
        userId: maskActor ? null : userId,
        name: maskActor ? 'Anonymous' : (dbUser.name || 'Participant'),
        isLeadershipResponse: !isOwner && leaderOk,
      };
      for (const peerId of peers) {
        emitToUser(tenantId, peerId, 'cxo:typing:stop', stopPayload);
      }
    } catch { /* noop */ }
  });

  // Presence query scoped strictly to tenant & non-anonymous or leadership users
  socket.on('cxo:presence:sync', async (data = {}, ack) => {
    const parsed = cxoPresenceSyncSchema.safeParse(data ?? {});
    if (!parsed.success) return respond(ack, { ok: false, presence: {} });

    const requestedIds = [...new Set((parsed.data.userIds || []).filter(Boolean))];
    if (requestedIds.length === 0) return respond(ack, { ok: true, presence: {} });

    try {
      const [caller, targets, nonAnonWithCaller] = await Promise.all([
        getTenantUserWithCapabilities(tenantId, userId),
        prisma.tenantUser.findMany({
          where: { id: { in: requestedIds }, tenantId },
          select: {
            id: true,
            role: true,
            lastSeenAt: true,
            activeSessionAt: true,
            lastLoginAt: true,
            capabilities: { select: { capability: true } },
          },
        }),
        prisma.cxoMessage.findMany({
          where: {
            tenantId,
            isAnonymous: false,
            OR: [
              { raisedById: userId },
              { targetLeaderId: userId },
              { assignedToId: userId },
              { targetLeaderId: null },
            ],
          },
          select: { raisedById: true, targetLeaderId: true, assignedToId: true },
        }),
      ]);

      const callerIsLeader = isLeadership(caller);
      const nonAnonPeers = new Set();
      for (const m of nonAnonWithCaller) {
        nonAnonPeers.add(m.raisedById);
        if (m.targetLeaderId) nonAnonPeers.add(m.targetLeaderId);
        if (m.assignedToId) nonAnonPeers.add(m.assignedToId);
      }

      const result = {};
      for (const rawTarget of targets) {
        const t = flattenCapabilities(rawTarget);
        const canSee =
          t.id === userId ||
          isLeadership(t) ||
          (callerIsLeader && nonAnonPeers.has(t.id));
        if (canSee) {
          const online = isCxoUserOnline(tenantId, t.id);
          const lastSeen = t.lastSeenAt ?? t.activeSessionAt ?? t.lastLoginAt ?? null;
          result[t.id] = {
            online,
            lastSeenAt: lastSeen ? new Date(lastSeen).toISOString() : null,
          };
        }
      }
      return respond(ack, { ok: true, presence: result });
    } catch (err) {
      return respond(ack, { ok: false, error: err?.message || 'Presence sync failed', presence: {} });
    }
  });
}

export function handleCxoDisconnect({ tenantId, userId, socketId }) {
  if (!tenantId || !userId) return;
  const wentOffline = removeCxoPresence(tenantId, userId, socketId);
  if (!wentOffline) return;

  // Clear any lingering typing indicators if user's last socket closed
  const lingering = drainUserTypingTimers(tenantId, userId);
  for (const item of lingering) {
    for (const peerId of item.peers || []) {
      emitToUser(tenantId, peerId, 'cxo:typing:stop', item.stopPayload);
    }
  }

  const offlineAt = new Date();
  prisma.tenantUser
    .update({
      where: { id: userId },
      data: { lastSeenAt: offlineAt },
    })
    .catch(() => {});

  emitCxoPresenceChange(tenantId, userId, false, offlineAt);
}
