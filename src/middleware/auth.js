import { verifyToken } from '../lib/jwt.js';
import { ACCOUNT_EXITED } from '../lib/accountAccess.js';
import { parseCookies } from '../lib/cookies.js';
import { prisma } from '../lib/prisma.js';
import { loadCapabilities } from '../lib/capabilities.js';
import { tenantAccessDenial } from '../lib/tenantAccess.js';

export async function requireAuth(req, res, next) {
  try {
    let token = null;

    // Check Authorization Header
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    }

    // Check Cookie Header
    if (!token && req.headers.cookie) {
      const cookies = parseCookies(req.headers.cookie);
      token = cookies['ueibi_session'];
    }

    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const decoded = verifyToken(token);
    if (!decoded) {
      return res.status(401).json({ error: 'Invalid or expired session token' });
    }

    // Re-check the user against the DB on every request so that de-provisioned
    // accounts (soft-deleted, EXITED, or role-changed) cannot keep using a
    // still-valid JWT. Values from the DB win over the token payload.
    const user = await prisma.tenantUser.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true, email: true, role: true, name: true, tenantId: true,
        status: true, isDeleted: true, isBlocked: true,
        // Employment context — needed for department-scoped and cross-dept
        // authorization checks throughout task, goal and dependency controllers.
        departmentId: true, department: true, managerId: true, officeLocation: true, designation: true,
        // Read alongside the user for the same reason the user is re-read: a
        // suspension must take effect on the next request, not whenever the
        // JWT happens to expire.
        tenant: { select: { status: true } },
      },
    });

    if (!user || user.isDeleted) {
      return res.status(401).json({ error: 'Account is no longer active' });
    }
    if (user.isBlocked) {
      return res.status(403).json({
        error: 'Your account has been blocked by the platform administrator.',
        code: 'USER_BLOCKED',
      });
    }
    if (user.status === 'EXITED') {
      return res.status(403).json({ error: ACCOUNT_EXITED.message, code: ACCOUNT_EXITED.code });
    }
    const denial = tenantAccessDenial(user.tenant?.status);
    if (denial) {
      return res.status(403).json({ error: denial.message, code: denial.code });
    }

    // Verify session validity if sessionId is present in token payload
    if (decoded.sessionId) {
      const session = await prisma.userSession.findUnique({
        where: { id: decoded.sessionId },
        select: { status: true, expiresAt: true },
      });
      if (!session || session.status === 'TERMINATED' || session.status === 'LOGGED_OUT') {
        return res.status(401).json({
          error: 'Your session has been ended or terminated.',
          code: 'SESSION_TERMINATED',
        });
      }
      if (session.status === 'EXPIRED' || new Date(session.expiresAt).getTime() < Date.now()) {
        return res.status(401).json({
          error: 'Your session has expired. Please log in again.',
          code: 'SESSION_EXPIRED',
        });
      }
    }

    // Capabilities are read fresh alongside the user (same rationale as
    // re-checking the user itself): a revoked grant must take effect at once,
    // not linger until the JWT expires.
    const capabilities = await loadCapabilities(user.id);

    req.user = {
      id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      tenantId: user.tenantId,
      // Employment context now populated so controllers can use req.user.department,
      // req.user.managerId, req.user.officeLocation without extra DB round-trips.
      department: user.department || null,
      departmentId: user.departmentId || null,
      managerId: user.managerId || null,
      officeLocation: user.officeLocation || null,
      designation: user.designation || null,
      capabilities,
    };
    req.tenantId = user.tenantId;

    next();
  } catch (err) {
    next(err);
  }
}

