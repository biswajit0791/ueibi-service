/**
 * platformBranding.service.js — Platform-wide branding and logo configuration.
 *
 * Stores the platform name, logo URLs, favicon, badge text, and color scheme.
 * Operates as a singleton row in PostgreSQL with fallback defaults so that
 * the application never breaks even if no record is saved yet.
 */
import { prisma } from '../lib/prisma.js';

const SINGLETON = 'singleton';
let cachedBranding = null;

function withVersion(url, version) {
  if (!url || !version) return url || null;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}v=${version}`;
}

let tableEnsured = false;
async function ensureTable(client = prisma) {
  if (tableEnsured) return;
  try {
    await client.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "platform_branding" (
        "id" TEXT NOT NULL DEFAULT 'singleton',
        "platformName" TEXT NOT NULL DEFAULT 'Karyam',
        "tagline" TEXT NOT NULL DEFAULT 'People • Progress • Results',
        "badgeText" TEXT NOT NULL DEFAULT 'ENTERPRISE HRMS',
        "logoUrl" TEXT,
        "logoDarkUrl" TEXT,
        "iconUrl" TEXT,
        "faviconUrl" TEXT,
        "primaryColor" TEXT NOT NULL DEFAULT '#054CAE',
        "gradientStart" TEXT NOT NULL DEFAULT '#054CAE',
        "gradientEnd" TEXT NOT NULL DEFAULT '#05AE87',
        "copyrightText" TEXT NOT NULL DEFAULT 'Karyam HRMS. All rights reserved.',
        "updatedById" TEXT,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "platform_branding_pkey" PRIMARY KEY ("id")
      );
    `);
    tableEnsured = true;
  } catch (e) {
    // Table may already exist or user lacks DDL; continue gracefully
  }
}

/** Fallback values matching the official Karyam Design System */
export function fallbackBranding() {
  return {
    id: SINGLETON,
    platformName: 'Karyam',
    tagline: 'People • Progress • Results',
    badgeText: 'ENTERPRISE HRMS',
    logoUrl: null,
    logoDarkUrl: null,
    iconUrl: null,
    faviconUrl: null,
    primaryColor: '#054CAE',
    gradientStart: '#054CAE',
    gradientEnd: '#05AE87',
    copyrightText: 'Karyam HRMS. All rights reserved.',
    updatedById: null,
    updatedAt: null,
    version: 1,
    isDefault: true,
  };
}

const toPlain = (row) => {
  const version = row.updatedAt ? new Date(row.updatedAt).getTime() : 1;
  return {
    id: row.id || SINGLETON,
    platformName: row.platformName || 'Karyam',
    tagline: row.tagline || 'People • Progress • Results',
    badgeText: row.badgeText || 'ENTERPRISE HRMS',
    logoUrl: withVersion(row.logoUrl || null, version),
    logoDarkUrl: withVersion(row.logoDarkUrl || null, version),
    iconUrl: withVersion(row.iconUrl || null, version),
    faviconUrl: withVersion(row.faviconUrl || null, version),
    primaryColor: row.primaryColor || '#054CAE',
    gradientStart: row.gradientStart || '#054CAE',
    gradientEnd: row.gradientEnd || '#05AE87',
    copyrightText: row.copyrightText || 'Karyam HRMS. All rights reserved.',
    updatedById: row.updatedById || null,
    updatedAt: row.updatedAt || null,
    version,
    isDefault: false,
  };
};

/** Synchronous getter for templates/PDFs — returns cached DB branding or official Karyam defaults */
export function getCachedPlatformBranding() {
  return cachedBranding || fallbackBranding();
}

/** Retrieves current platform branding with graceful fallback */
export async function getPlatformBranding(client = prisma) {
  try {
    await ensureTable(client);
    if (client.platformBranding) {
      const row = await client.platformBranding.findUnique({ where: { id: SINGLETON } });
      const result = row ? toPlain(row) : fallbackBranding();
      cachedBranding = result;
      return result;
    }
    // Fallback direct raw query if Prisma client has not regenerated yet
    const rows = await client.$queryRawUnsafe(`SELECT * FROM "platform_branding" WHERE id = $1 LIMIT 1`, SINGLETON);
    const result = rows && rows.length > 0 ? toPlain(rows[0]) : fallbackBranding();
    cachedBranding = result;
    return result;
  } catch (err) {
    console.warn('[Branding] Failed to read platform_branding row, using fallback:', err.message);
    return fallbackBranding();
  }
}

/** Saves / updates platform branding */
export async function savePlatformBranding(data, updatedById, client = prisma) {
  await ensureTable(client);
  const now = new Date();
  const stripQuery = (u) => (typeof u === 'string' ? u.split('?')[0] : null) || null;
  const payload = {
    platformName: data.platformName?.trim() || 'Karyam',
    tagline: data.tagline?.trim() || 'People • Progress • Results',
    badgeText: data.badgeText?.trim() || 'ENTERPRISE HRMS',
    logoUrl: stripQuery(data.logoUrl),
    logoDarkUrl: stripQuery(data.logoDarkUrl),
    iconUrl: stripQuery(data.iconUrl),
    faviconUrl: stripQuery(data.faviconUrl),
    primaryColor: data.primaryColor || '#054CAE',
    gradientStart: data.gradientStart || '#054CAE',
    gradientEnd: data.gradientEnd || '#05AE87',
    copyrightText: data.copyrightText?.trim() || 'Karyam HRMS. All rights reserved.',
    updatedById: updatedById || null,
  };

  try {
    if (client.platformBranding) {
      const row = await client.platformBranding.upsert({
        where: { id: SINGLETON },
        create: { id: SINGLETON, ...payload },
        update: { ...payload },
      });
      const result = toPlain(row);
      cachedBranding = result;
      return result;
    }
  } catch (prismaErr) {
    // Continue to raw upsert below if Prisma model not regenerated
  }

  // Safe raw SQL upsert
  await client.$executeRawUnsafe(
    `INSERT INTO "platform_branding"
      ("id", "platformName", "tagline", "badgeText", "logoUrl", "logoDarkUrl", "iconUrl", "faviconUrl", "primaryColor", "gradientStart", "gradientEnd", "copyrightText", "updatedById", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT ("id") DO UPDATE SET
      "platformName" = EXCLUDED."platformName",
      "tagline" = EXCLUDED."tagline",
      "badgeText" = EXCLUDED."badgeText",
      "logoUrl" = EXCLUDED."logoUrl",
      "logoDarkUrl" = EXCLUDED."logoDarkUrl",
      "iconUrl" = EXCLUDED."iconUrl",
      "faviconUrl" = EXCLUDED."faviconUrl",
      "primaryColor" = EXCLUDED."primaryColor",
      "gradientStart" = EXCLUDED."gradientStart",
      "gradientEnd" = EXCLUDED."gradientEnd",
      "copyrightText" = EXCLUDED."copyrightText",
      "updatedById" = EXCLUDED."updatedById",
      "updatedAt" = EXCLUDED."updatedAt";`,
    SINGLETON,
    payload.platformName,
    payload.tagline,
    payload.badgeText,
    payload.logoUrl,
    payload.logoDarkUrl,
    payload.iconUrl,
    payload.faviconUrl,
    payload.primaryColor,
    payload.gradientStart,
    payload.gradientEnd,
    payload.copyrightText,
    payload.updatedById,
    now
  );

  const result = toPlain({ id: SINGLETON, ...payload, updatedAt: now });
  cachedBranding = result;
  return result;
}

/** Resets platform branding to original defaults */
export async function resetPlatformBranding(updatedById, client = prisma) {
  const defaults = fallbackBranding();
  return savePlatformBranding(defaults, updatedById, client);
}
