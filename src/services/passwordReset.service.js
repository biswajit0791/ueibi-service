import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { generateRawToken, hashToken } from '../lib/tokens.js';
import { env } from '../config/env.js';

/**
 * Issues a single-use password reset / activation token for `userId`, invalidating any
 * earlier unused ones, and returns the link to send.
 *
 * @param {string} userId
 * @param {{ expiresMinutes?: number, path?: string }} [opts]
 * @returns {Promise<{ resetUrl: string, tokenId: string, expiresMinutes: number, expiresAt: Date }>}
 */
export async function issuePasswordResetLink(userId, { expiresMinutes, path = '/reset-password' } = {}) {
  const minutes = expiresMinutes || env.passwordResetTokenExpiresMinutes || 30;
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
  const tokenId = `prt_${crypto.randomBytes(12).toString('hex')}`;

  // Atomically invalidate old tokens for this user and store the new token hash.
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `UPDATE "password_reset_tokens"
       SET "usedAt" = CURRENT_TIMESTAMP
       WHERE "userId" = $1 AND "usedAt" IS NULL`,
      userId
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO "password_reset_tokens" ("id", "userId", "tokenHash", "expiresAt", "usedAt", "createdAt")
       VALUES ($1, $2, $3, $4, NULL, CURRENT_TIMESTAMP)`,
      tokenId,
      userId,
      tokenHash,
      expiresAt
    );
  });

  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return {
    resetUrl: `${env.frontendOrigin}${cleanPath}?token=${rawToken}`,
    tokenId,
    expiresMinutes: minutes,
    expiresAt,
  };
}

/**
 * Inspects a password setup / reset token without consuming it.
 */
export async function inspectPasswordResetToken(rawToken) {
  const tokenStr = String(rawToken || '').trim();
  if (!tokenStr) {
    return { valid: false, reason: 'MISSING', error: 'Activation or reset token is missing.' };
  }

  const tokenHash = hashToken(tokenStr);
  const rows = await prisma.$queryRawUnsafe(
    `SELECT prt."id", prt."userId", prt."expiresAt", prt."usedAt", prt."createdAt",
            u."email", u."name", u."role", u."designation", u."status", u."isDeleted", u."isBlocked",
            u."mustChangePassword", u."passwordChangedAt",
            t."companyName"
     FROM "password_reset_tokens" prt
     JOIN "tenant_users" u ON prt."userId" = u."id"
     LEFT JOIN "tenants" t ON u."tenantId" = t."id"
     WHERE prt."tokenHash" = $1
     LIMIT 1`,
    tokenHash
  );

  const row = rows?.[0];
  if (!row) {
    return { valid: false, reason: 'INVALID', error: 'This setup link is invalid or does not exist.' };
  }
  if (row.isDeleted || row.status === 'EXITED') {
    return { valid: false, reason: 'EXITED', statusCode: 403, error: 'This account has been deactivated.' };
  }
  if (row.isBlocked) {
    return { valid: false, reason: 'BLOCKED', statusCode: 403, error: 'This account has been blocked by the administrator.' };
  }
  if (row.usedAt !== null) {
    return {
      valid: false,
      reason: 'USED',
      canLogin: row.status === 'ACTIVE',
      canResend: row.status === 'INVITED',
      email: row.status === 'INVITED' ? row.email : undefined,
      error: row.status === 'ACTIVE'
        ? 'This activation link has already been used. Please sign in with your password.'
        : 'This activation link is no longer active because a newer link was issued.',
    };
  }
  if (new Date(row.expiresAt) <= new Date()) {
    return {
      valid: false,
      reason: 'EXPIRED',
      canResend: row.status === 'INVITED',
      email: row.email,
      error: 'This setup link has expired. Request a new setup link below.',
    };
  }

  const [capRows, finPermRow] = await Promise.all([
    prisma.userCapability.findMany({
      where: { userId: row.userId },
      select: { capability: true },
    }).catch(() => []),
    prisma.userPermission.findFirst({
      where: { userId: row.userId, permissionKey: 'financial.invoices.manage', accessType: 'ALLOW' },
      select: { id: true },
    }).catch(() => null),
  ]);
  const capabilities = capRows.map((c) => c.capability);
  if (finPermRow && !capabilities.includes('FINANCE')) {
    capabilities.push('FINANCE');
  }

  const isActivation = row.status === 'INVITED' || (row.mustChangePassword && !row.passwordChangedAt);
  return {
    valid: true,
    mode: isActivation ? 'ACTIVATE' : 'RESET',
    userId: row.userId,
    email: row.email,
    name: row.name,
    role: row.role,
    designation: row.designation || null,
    capabilities,
    companyName: row.companyName || null,
    status: row.status,
    expiresAt: row.expiresAt,
  };
}

/**
 * Checks whether a token was issued for `userId` within the last `cooldownSeconds`.
 */
export async function getRecentTokenCooldownSeconds(userId, cooldownSeconds = 60) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT "createdAt" FROM "password_reset_tokens"
     WHERE "userId" = $1
     ORDER BY "createdAt" DESC
     LIMIT 1`,
    userId
  );
  const latest = rows?.[0]?.createdAt ? new Date(rows[0].createdAt).getTime() : 0;
  if (!latest) return 0;
  const elapsedSec = Math.floor((Date.now() - latest) / 1000);
  return elapsedSec < cooldownSeconds ? cooldownSeconds - elapsedSec : 0;
}
