import { Server } from 'socket.io';
import { env } from '../config/env.js';
import { verifyToken } from './jwt.js';
import { parseCookies } from './cookies.js';
import { prisma } from './prisma.js';
import { registerChatHandlers, handleChatDisconnect } from '../services/chatSocket.service.js';
import { registerCxoSocketHandlers, handleCxoDisconnect } from '../services/cxoSocket.service.js';
import { registerKConnectHandlers } from '../modules/kconnect/kconnectSocket.service.js';
import {
  registerSocketConnection,
  unregisterSocketConnection,
  touchSocketHeartbeat,
  startMonitoringBroadcaster,
  getServerAndDbMetrics,
} from '../services/serverMonitoring.service.js';

let io;

export function getIO() {
  return io;
}

export function initSocket(server) {
  io = new Server(server, {
    cors: {
      origin: env.corsOrigin || 'http://localhost:5173',
      credentials: true,
    },
  });

  // Socket.IO JWT Authentication Middleware
  io.use((socket, next) => {
    let token = socket.handshake.auth?.token;

    if (!token && socket.handshake.headers?.authorization) {
      const authHeader = socket.handshake.headers.authorization;
      if (authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7);
      }
    }

    if (!token && socket.handshake.headers?.cookie) {
      const cookies = parseCookies(socket.handshake.headers.cookie);
      token = cookies['ueibi_session'];
    }

    if (!token) {
      return next(new Error('Authentication error: Token required'));
    }

    const decoded = verifyToken(token);
    if (!decoded || !decoded.userId || !decoded.tenantId) {
      return next(new Error('Authentication error: Invalid or expired token'));
    }

    // Check user block/inactive status and session status
    prisma.tenantUser.findUnique({
      where: { id: decoded.userId },
      select: { isBlocked: true, isDeleted: true, status: true, role: true, tenantId: true, tenant: { select: { status: true } } },
    }).then((user) => {
      if (!user || user.isBlocked || user.isDeleted || user.status === 'EXITED' || user.tenantId !== decoded.tenantId || user.tenant?.status !== 'ACTIVE') {
        return next(new Error('Authentication error: User account is blocked or inactive'));
      }

      if (decoded.sessionId) {
        return prisma.userSession.findUnique({
          where: { id: decoded.sessionId },
          select: { status: true, expiresAt: true },
        }).then((session) => {
          if (!session || session.status === 'TERMINATED' || session.status === 'LOGGED_OUT' || session.status === 'EXPIRED' || new Date(session.expiresAt).getTime() < Date.now()) {
            return next(new Error('Authentication error: Session terminated or expired'));
          }
          socket.user = { ...decoded, role: user.role, tenantId: user.tenantId };
          socket.sessionId = decoded.sessionId;
          next();
        });
      }

      socket.user = { ...decoded, role: user.role, tenantId: user.tenantId };
      next();
    }).catch((err) => next(err));
  });

  io.on('connection', (socket) => {
    const authTenantId = socket.user.tenantId;
    const authUserId = socket.user.userId;
    const authRole = socket.user.role;

    // Register live socket connection in the server monitoring registry
    registerSocketConnection(socket);

    // Automatically join the authenticated user's tenant & personal rooms
    socket.join(`tenant_${authTenantId}`);
    socket.join(`tenant:${authTenantId}:user:${authUserId}`);

    // Platform Monitoring Room (restricted to Platform Owner / Platform Admin / authorized platform staff)
    const isPlatformPrivileged =
      authRole === 'PLATFORM_OWNER' ||
      authRole === 'PLATFORM_ADMIN' ||
      authRole === 'PLATFORM_SALES' ||
      authRole === 'SUPER_ADMIN';

    if (isPlatformPrivileged) {
      socket.join('platform_monitoring');
    }

    socket.on('join_platform_monitoring', async () => {
      if (isPlatformPrivileged) {
        socket.join('platform_monitoring');
        try {
          const metrics = await getServerAndDbMetrics();
          socket.emit('monitoring:metrics_update', metrics);
        } catch (e) {
          // ignore error
        }
      }
    });

    socket.on('leave_platform_monitoring', () => {
      socket.leave('platform_monitoring');
    });

    // Real-time heartbeat / ping
    socket.on('monitoring:ping', () => {
      touchSocketHeartbeat(socket.id);
      socket.emit('monitoring:pong', { timestamp: Date.now() });
    });

    // Explicit room join handlers (strictly validating against authenticated identity)
    socket.on('join_tenant', (tenantId) => {
      if (tenantId === authTenantId) {
        socket.join(`tenant_${tenantId}`);
      } else {
        console.warn(`[Socket] Unauthorized join_tenant attempt by ${authUserId} for tenant ${tenantId}`);
      }
    });

    socket.on('join_user', ({ tenantId, userId }) => {
      if (tenantId === authTenantId && userId === authUserId) {
        socket.join(`tenant:${tenantId}:user:${userId}`);
      } else {
        console.warn(`[Socket] Unauthorized join_user attempt by ${authUserId} for user ${userId}`);
      }
    });

    // Secure Goal Room Management
    // Validate tenant isolation and user authorization against database before joining
    socket.on('join_goal', async (goalId) => {
      if (!goalId || typeof goalId !== 'string') return;
      try {
        const goal = await prisma.goal.findFirst({
          where: { id: goalId, tenantId: authTenantId },
          include: {
            assignments: { select: { employeeId: true } },
            employee: { select: { id: true, managerId: true } },
          },
        });
        if (!goal) return;

        const isElevated = ['SUPER_ADMIN', 'ADMIN', 'HR', 'CMD'].includes(socket.user.role);
        const isAssignee = goal.employeeId === authUserId || goal.assignments?.some((a) => a.employeeId === authUserId);
        const isOwner = goal.ownerManagerId === authUserId;
        const isCreator = goal.createdById === authUserId;
        const isManager = goal.employee?.managerId === authUserId;

        if (isElevated || isAssignee || isOwner || isCreator || isManager) {
          socket.join(`tenant:${authTenantId}:goal:${goalId}`);
        } else {
          console.warn(`[Socket] Unauthorized join_goal attempt by ${authUserId} for goal ${goalId}`);
        }
      } catch (err) {
        console.error('[Socket] join_goal error:', err.message);
      }
    });

    socket.on('leave_goal', (goalId) => {
      if (goalId && typeof goalId === 'string') {
        socket.leave(`tenant:${authTenantId}:goal:${goalId}`);
      }
    });

    // Helper: check fresh CXO leadership capability from DB (elevated role or LEADERSHIP grant)
    const isAuthorizedCxoLeader = async () => {
      if (['SUPER_ADMIN', 'ADMIN', 'HR', 'CMD'].includes(authRole)) return true;
      const cap = await prisma.userCapability.findFirst({
        where: { tenantId: authTenantId, userId: authUserId, capability: 'LEADERSHIP' },
        select: { id: true },
      });
      return Boolean(cap);
    };

    // Automatically join authorized CXO leadership room within this tenant only
    isAuthorizedCxoLeader()
      .then((ok) => {
        if (ok) {
          socket.join(`tenant:${authTenantId}:cxo:leadership`);
        }
      })
      .catch(() => {});

    socket.on('join_cxo_leadership', async () => {
      try {
        if (await isAuthorizedCxoLeader()) {
          socket.join(`tenant:${authTenantId}:cxo:leadership`);
        } else {
          socket.leave(`tenant:${authTenantId}:cxo:leadership`);
          console.warn(`[Socket] Unauthorized join_cxo_leadership attempt by ${authUserId}`);
        }
      } catch (err) {
        console.error('[Socket] join_cxo_leadership error:', err.message);
      }
    });

    // Secure per-submission room subscription verified against DB ownership or leadership
    socket.on('join_cxo_submission', async (submissionId) => {
      if (!submissionId || typeof submissionId !== 'string') return;
      try {
        const msg = await prisma.cxoMessage.findFirst({
          where: { id: submissionId, tenantId: authTenantId },
          select: { id: true, raisedById: true, targetLeaderId: true, assignedToId: true },
        });
        if (!msg) return;

        const isOwner = msg.raisedById === authUserId;
        const leaderOk = isOwner ? false : await isAuthorizedCxoLeader();
        const isAllowedLeader =
          leaderOk &&
          (!msg.targetLeaderId || msg.targetLeaderId === authUserId || msg.assignedToId === authUserId);

        if (isOwner || isAllowedLeader) {
          socket.join(`tenant:${authTenantId}:cxo:submission:${submissionId}`);
        } else {
          console.warn(`[Socket] Unauthorized join_cxo_submission attempt by ${authUserId} for ${submissionId}`);
        }
      } catch (err) {
        console.error('[Socket] join_cxo_submission error:', err.message);
      }
    });

    socket.on('leave_cxo_submission', (submissionId) => {
      if (submissionId && typeof submissionId === 'string') {
        socket.leave(`tenant:${authTenantId}:cxo:submission:${submissionId}`);
      }
    });

    // HR Policies room: restricted strictly to elevated HR/Admin/Management roles
    const hrPolicyRoles = new Set(['SUPER_ADMIN', 'ADMIN', 'HR', 'CMD', 'LEADERSHIP', 'OWNER', 'DIRECTOR']);
    const isAuthorizedHrPolicies = () => hrPolicyRoles.has(String(authRole || '').toUpperCase());
    if (isAuthorizedHrPolicies()) {
      socket.join(`tenant:${authTenantId}:policies:hr`);
    }
    socket.on('join_hr_policies', () => {
      if (isAuthorizedHrPolicies()) {
        socket.join(`tenant:${authTenantId}:policies:hr`);
      } else {
        socket.leave(`tenant:${authTenantId}:policies:hr`);
      }
    });

    registerChatHandlers(socket, { tenantId: authTenantId, userId: authUserId });
    registerCxoSocketHandlers(socket, { tenantId: authTenantId, userId: authUserId });
    registerKConnectHandlers(socket, { tenantId: authTenantId, userId: authUserId });

    socket.on('disconnect', () => {
      unregisterSocketConnection(socket.id);
      handleChatDisconnect({ tenantId: authTenantId, userId: authUserId });
      handleCxoDisconnect({ tenantId: authTenantId, userId: authUserId, socketId: socket.id });
    });
  });

  // Start periodic server and session monitoring broadcaster
  startMonitoringBroadcaster();

  return io;
}

export function emitToTenant(tenantId, event, payload) {
  if (io && tenantId) {
    io.to(`tenant_${tenantId}`).emit(event, payload);
  }
}

export function emitToUser(tenantId, userId, event, payload) {
  if (io && tenantId && userId) {
    io.to(`tenant:${tenantId}:user:${userId}`).emit(event, payload);
  }
}

export function emitToCxoSubmissionRoom(tenantId, submissionId, event, payload) {
  if (io && tenantId && submissionId) {
    io.to(`tenant:${tenantId}:cxo:submission:${submissionId}`).emit(event, payload);
  }
}

export function emitToHrPolicies(tenantId, event, payload) {
  if (io && tenantId) {
    io.to(`tenant:${tenantId}:policies:hr`).emit(event, payload);
  }
}

export async function syncCxoLeadershipRoom(tenantId, userId, shouldJoin) {
  if (!io || !tenantId || !userId) return;
  try {
    const sockets = await io.in(`tenant:${tenantId}:user:${userId}`).fetchSockets();
    const room = `tenant:${tenantId}:cxo:leadership`;
    for (const s of sockets) {
      if (shouldJoin) s.join(room);
      else s.leave(room);
    }
  } catch (err) {
    console.warn('[Socket] syncCxoLeadershipRoom error:', err?.message || err);
  }
}

/**
 * Broadcast Goal Event securely to authorized users, goal room, and tenant room.
 *
 * Emits typed events ('goal:approved', 'goal:rejected', 'goal:updated')
 * as well as legacy 'goal_updated' for complete backward compatibility.
 *
 * @param {string} tenantId
 * @param {string} eventName - e.g. 'goal:approved', 'goal:rejected', 'goal:updated'
 * @param {object} payload - structured event data including goalId, status, employeeId, etc.
 * @param {string[]} authorizedUserIds - array of user IDs associated with this goal
 * @param {string} [goalId] - optional goal ID to also broadcast to active goal room subscribers
 */
export function emitGoalEvent(tenantId, eventName, payload, authorizedUserIds = [], goalId = null) {
  if (!io || !tenantId) return;

  let broadcaster = io.to(`tenant_${tenantId}`);

  if (Array.isArray(authorizedUserIds)) {
    for (const userId of authorizedUserIds) {
      if (userId) {
        broadcaster = broadcaster.to(`tenant:${tenantId}:user:${userId}`);
      }
    }
  }

  if (goalId) {
    broadcaster = broadcaster.to(`tenant:${tenantId}:goal:${goalId}`);
  }

  // 1. Emit primary event (e.g. 'goal:approved', 'goal:rejected', or 'goal:updated')
  broadcaster.emit(eventName, payload);

  // 2. Also emit 'goal:updated' if primary event was approved or rejected
  if (eventName !== 'goal:updated') {
    broadcaster.emit('goal:updated', payload);
  }

  // 3. Emit legacy 'goal_updated' event for backward compatibility
  broadcaster.emit('goal_updated', {
    action: payload.action || 'update',
    goalId: payload.goalId || payload.id,
    goal: payload.goal || payload,
  });
}

/**
 * Broadcast Task Dependency event to tenant and specific recipient user rooms.
 *
 * Supported events:
 * - dependency:created
 * - dependency:approval-requested
 * - dependency:approved
 * - dependency:rejected
 * - dependency:assigned
 * - dependency:unlocked
 * - dependency:verification-requested
 * - dependency:verified
 * - dependency:blocked
 * - dependency:rework-requested
 *
 * Also emits legacy 'task_updated' for backward compatibility.
 */
export function emitDependencyEvent(tenantId, eventName, payload, recipientUserIds = []) {
  if (!io || !tenantId) return;

  let broadcaster = io.to(`tenant_${tenantId}`);

  if (Array.isArray(recipientUserIds)) {
    for (const userId of recipientUserIds) {
      if (userId) {
        broadcaster = broadcaster.to(`tenant:${tenantId}:user:${userId}`);
      }
    }
  }

  // 1. Emit typed dependency event
  broadcaster.emit(eventName, payload);

  // 2. Also emit legacy task_updated for components still listening to it
  broadcaster.emit('task_updated', {
    action: eventName,
    taskId: payload.sourceTaskId || payload.taskId,
    dependencyId: payload.id || payload.dependencyId,
    status: payload.status,
  });
}

/**
 * Force-disconnect all live Socket.IO connections for an exited/blocked user.
 */
export function disconnectUserSockets(tenantId, userId, reason = 'Access revoked during offboarding') {
  if (!io || !tenantId || !userId) return 0;
  const room = `tenant:${tenantId}:user:${userId}`;
  try {
    io.to(room).emit('session_terminated', { reason });
    io.to(room).emit('force_logout', { reason });
    io.in(room).disconnectSockets(true);
    return 1;
  } catch {
    return 0;
  }
}



