/**
 * kconnectSocket.service.js — Real-time Socket.IO handler for K-Connect (Karyam Assistant).
 * Enforces the exact same tenant isolation, active user check, module visibility RBAC,
 * and Zod validation as the REST /api/kconnect/ask endpoint.
 */
import { prisma } from '../../lib/prisma.js';
import { getCallerSidebarVisibility } from '../../services/roleHierarchy.service.js';
import { kconnectConfig } from './config.js';
import { askSchema } from './kconnect.validation.js';
import { answer } from './engine.js';

export function registerKConnectHandlers(socket, { tenantId, userId }) {
  socket.on('kconnect:ask', async (data = {}, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      if (!kconnectConfig.enabled) {
        return reply({ ok: false, status: 404, error: 'K-Connect is disabled.' });
      }
      if (!tenantId || !userId) {
        return reply({ ok: false, status: 401, error: 'Authentication required.' });
      }

      const parsed = askSchema.safeParse(data || {});
      if (!parsed.success) {
        return reply({ ok: false, status: 400, error: 'Invalid request' });
      }

      const user = await prisma.tenantUser.findFirst({
        where: { id: userId, tenantId, isDeleted: false, status: 'ACTIVE' },
        select: {
          id: true,
          tenantId: true,
          name: true,
          email: true,
          role: true,
          department: true,
          departmentId: true,
        },
      });
      if (!user) {
        return reply({ ok: false, status: 403, error: 'User account is inactive or unavailable.' });
      }

      const role = String(user.role || '').toUpperCase();
      if (role !== 'SUPER_ADMIN') {
        const sidebarVis = await getCallerSidebarVisibility(tenantId, user);
        if (sidebarVis && sidebarVis.kconnect === false) {
          return reply({ ok: false, status: 403, error: 'K-Connect module is disabled for your role.' });
        }
      }

      const result = await answer({
        user,
        ...parsed.data,
        context: parsed.data.context || null,
      });

      return reply({ ok: true, data: result });
    } catch (err) {
      console.error('[kconnect:socket] ask failed:', err?.message);
      return reply({ ok: false, status: err?.status || 500, error: err?.message || 'K-Connect request failed.' });
    }
  });
}
