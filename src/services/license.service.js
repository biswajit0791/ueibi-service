/**
 * @file license.service.js
 * @description Centralized, single-source-of-truth for all employee license capacity
 *   calculations. Every controller must use these helpers instead of duplicating
 *   count() queries.
 *
 * License Rule (canonical definition):
 *   Only non-deleted TenantUser records with status IN ['ACTIVE', 'INVITED']
 *   consume a license slot for the given tenant.
 *
 *   ExEmployeeRecord and NonJoinerRecord rows NEVER consume a license.
 */

import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { env } from '../config/env.js';
import { emitToUser, emitToTenant } from '../lib/socket.js';
import { getRegistrationConfig } from './registrationConfig.service.js';
import {
  calculateProRataLicensePrice,
  calculateDailyProRataLicensePrice,
  resolveLicenseTerm,
  resolveAnnualUnitPrice,
  round2,
} from './billing.service.js';

export const PLATFORM_ONLY_ROLES = ['PLATFORM_OWNER', 'PLATFORM_SALES'];

/**
 * Canonical unique-user license counter for a tenant.
 * Counts every unique, non-deleted TenantUser row in ACTIVE or INVITED state belonging
 * to `tenantId` — including CMD (SUPER_ADMIN / ADMIN), FINANCE, HR, MANAGER, and EMPLOYEE —
 * regardless of multi-role capabilities or permission assignments.
 */
export async function countTenantLicensedUsers(client, tenantId) {
  if (!tenantId) return 0;
  return client.tenantUser.count({
    where: {
      tenantId,
      isDeleted: false,
      status: { in: ['ACTIVE', 'INVITED'] },
      role: { notIn: PLATFORM_ONLY_ROLES },
    },
  });
}

/**
 * Loads a tenant's dynamic license release policy from TenantSettings.
 */
export async function getTenantReleasePolicy(tenantId, { client = prisma, calendarYear = new Date().getFullYear() } = {}) {
  let settings = await client.tenantSettings.findUnique({
    where: { tenantId },
    select: {
      annualReleaseLimit: true,
      allowEmployeeLicenseRelease: true,
      allowPurchasedLicenseRelease: true,
      walletCreditRule: true,
      walletCreditPercentage: true,
      allowWalletRenewalRedemption: true,
      licenseReleasePolicyNotes: true,
    },
  });

  if (!settings && client === prisma) {
    settings = await prisma.tenantSettings.upsert({
      where: { tenantId },
      update: {},
      create: { tenantId },
      select: {
        annualReleaseLimit: true,
        allowEmployeeLicenseRelease: true,
        allowPurchasedLicenseRelease: true,
        walletCreditRule: true,
        walletCreditPercentage: true,
        allowWalletRenewalRedemption: true,
        licenseReleasePolicyNotes: true,
      },
    });
  }

  return {
    annualReleaseLimit: settings?.annualReleaseLimit ?? 10,
    allowEmployeeLicenseRelease: settings?.allowEmployeeLicenseRelease ?? true,
    allowPurchasedLicenseRelease: settings?.allowPurchasedLicenseRelease ?? true,
    walletCreditRule: settings?.walletCreditRule || 'PRO_RATA_REMAINING_MONTHS',
    walletCreditPercentage: Number(settings?.walletCreditPercentage ?? 100),
    allowWalletRenewalRedemption: settings?.allowWalletRenewalRedemption ?? true,
    customNotes: Array.isArray(settings?.licenseReleasePolicyNotes) ? settings.licenseReleasePolicyNotes : null,
    calendarYear,
  };
}

/**
 * Loads a tenant's current annual licence term and per-seat annual price.
 * Pass `client: tx` inside a transaction.
 *
 * @returns {Promise<{ startsAt: Date, endsAt: Date, remainingMonths: number, annualUnitPrice: number, subscription: object|null }>}
 */
export async function getLicenseTerm(tenantId, { client = prisma, now = new Date() } = {}) {
  const [tenant, configuredGstRate, taxEnabled, configuredUnitPrice] = await Promise.all([
    client.tenant.findUnique({
      where: { id: tenantId },
      select: {
        createdAt: true,
        planEndsAt: true,
        registration: {
          select: {
            unitPrice: true,
            gstRate: true,
            gstEnabled: true,
            paidDurationMonths: true,
            freeDurationMonths: true,
            totalDurationMonths: true,
          },
        },
        // The active subscription in force now — never a future queued renewal.
        subscriptions: {
          where: { state: { in: ['ACTIVE', 'PENDING'] }, startsAt: { lte: now } },
          orderBy: { startsAt: 'desc' },
          take: 1,
          select: {
            id: true,
            packageName: true,
            seatCount: true,
            state: true,
            startsAt: true,
            endsAt: true,
            paidEndsAt: true,
            paidDurationMonths: true,
            freeDurationMonths: true,
            totalDurationMonths: true,
            promotion: { select: { paidMonths: true, freeMonths: true } },
            package: { select: { unitPrice: true } },
            invoices: {
              where: { state: { not: 'VOID' } },
              orderBy: { createdAt: 'asc' },
              take: 1,
              select: { unitPrice: true, gstRate: true },
            },
          },
        },
      },
    }),
    getRegistrationConfig('GST_RATE', env.gstRate ?? 0.18).catch(() => env.gstRate ?? 0.18),
    getRegistrationConfig('TAX_ENABLED', true).catch(() => true),
    getRegistrationConfig('LICENSE_UNIT_PRICE', 0).catch(() => 0),
  ]);

  const sub = tenant?.subscriptions?.[0] || null;
  const reg = tenant?.registration || null;
  const freeDurationMonths =
    sub?.freeDurationMonths ??
    sub?.promotion?.freeMonths ??
    reg?.freeDurationMonths ??
    0;
  const paidDurationMonths =
    sub?.paidDurationMonths ??
    sub?.promotion?.paidMonths ??
    reg?.paidDurationMonths ??
    12;
  const totalDurationMonths =
    sub?.totalDurationMonths ??
    reg?.totalDurationMonths ??
    (paidDurationMonths + freeDurationMonths);

  const term = resolveLicenseTerm({
    subscriptionStartsAt: sub?.startsAt,
    subscriptionEndsAt: sub?.endsAt,
    paidEndsAt: sub?.paidEndsAt,
    paidDurationMonths,
    freeDurationMonths,
    promoMonths: sub?.promotion?.freeMonths ?? 0,
    totalDurationMonths,
    planEndsAt: tenant?.planEndsAt,
    tenantCreatedAt: tenant?.createdAt,
  }, now);

  const annualUnitPrice = resolveAnnualUnitPrice({
    invoiceUnitPrice: sub?.invoices?.[0]?.unitPrice,
    packageUnitPrice: sub?.package?.unitPrice,
    registrationUnitPrice: reg?.unitPrice,
    configuredUnitPrice: Number(configuredUnitPrice) > 0 ? configuredUnitPrice : null,
  });

  const isTaxEnabled = reg?.gstEnabled === false ? false : Boolean(taxEnabled);
  const rawGstRate = sub?.invoices?.[0]?.gstRate ?? reg?.gstRate ?? configuredGstRate ?? 0.18;
  const gstRate = isTaxEnabled ? Math.max(0, Number(rawGstRate)) : 0;

  return {
    ...term,
    daysRemaining: term.remainingDays,
    annualUnitPrice,
    dailyUnitRate: Number((annualUnitPrice / 365).toFixed(4)),
    gstRate,
    subscription: sub,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns a complete license + employee statistics snapshot for a tenant.
 * Does NOT need a transaction – safe to run outside any tx context.
 *
 * @param {string} tenantId
 * @returns {Promise<{
 *   totalCapacity: number,
 *   activeEmployees: number,
 *   availableLicenses: number,
 *   exEmployees: number,
 *   nonJoiners: number,
 *   databaseIntegrity: number,
 *   billingCycle: string,
 *   planStartsAt: string | null,
 *   planEndsAt: string | null,
 *   renewalDate: string | null,
 *   daysRemaining: number | null,
 *   isExpiringSoon: boolean,
 *   isOverdue: boolean,
 *   subscriptionState: string,
 * }>}
 */
export async function getLicenseStats(tenantId) {
  const calendarYear = new Date().getFullYear();
  const [tenant, activeEmployees, exEmployees, nonJoiners, verifiedWithPan, releaseAgg, totalReleaseRecords, policy] =
    await Promise.all([
      // 1. Tenant row (for licenseLimit, planEndsAt, and active subscription)
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          licenseLimit: true,
          creditBalance: true,
          planEndsAt: true,
          createdAt: true,
          subscriptions: {
            where: { state: { in: ['ACTIVE', 'PENDING'] } },
            orderBy: { startsAt: 'desc' },
            take: 1,
            select: {
              id: true,
              packageName: true,
              seatCount: true,
              state: true,
              startsAt: true,
              endsAt: true,
            },
          },
        },
      }),

      // 2. Canonical licensed user count (all unique ACTIVE + INVITED users in tenant incl. CMD, Finance, HR, Employees)
      countTenantLicensedUsers(prisma, tenantId),

      // 3. Ex-employee records count
      prisma.exEmployeeRecord.count({
        where: { tenantId, isDeleted: false },
      }),

      // 4. Non-joiner records count
      prisma.nonJoinerRecord.count({
        where: { tenantId, isDeleted: false },
      }),

      // 5. How many active users have a PAN (for Database Integrity metric)
      prisma.tenantUser.count({
        where: {
          tenantId,
          isDeleted: false,
          status: { in: ['ACTIVE', 'INVITED'] },
          pan: { not: null },
        },
      }),

      // 6. Calendar-year license releases used
      prisma.licenseRelease.aggregate({
        where: { tenantId, calendarYear },
        _sum: { seatsReleased: true },
        _count: { id: true },
      }),

      // 7. Total license release history count
      prisma.licenseRelease.count({
        where: { tenantId },
      }),

      // 8. Dynamic release policy from TenantSettings
      getTenantReleasePolicy(tenantId, { calendarYear }),
    ]);

  const totalCapacity = tenant?.licenseLimit ?? 0;
  const availableLicenses = Math.max(0, totalCapacity - activeEmployees);

  // Database Integrity — percentage of active employees who have submitted a PAN.
  const databaseIntegrity =
    activeEmployees > 0
      ? Math.round((verifiedWithPan / activeEmployees) * 1000) / 10  // 1 decimal place
      : 100;

  // Annual Billing Cycle & Renewal calculation — shared with purchase, retraction and renewal.
  const now = new Date();
  const activeSub = tenant?.subscriptions?.[0] || null;
  const term = await getLicenseTerm(tenantId, { now });
  const planStartsAt = term.startsAt;
  const planEndsAt = term.endsAt;
  const isOverdue = Boolean(planEndsAt && new Date(planEndsAt).getTime() <= now.getTime());
  const daysRemaining = planEndsAt
    ? (isOverdue
        ? Math.ceil((new Date(planEndsAt).getTime() - now.getTime()) / 86400000)
        : term.remainingDays)
    : null;

  const isExpiringSoon = daysRemaining !== null && daysRemaining <= 30 && daysRemaining >= 0;

  const { remainingMonths, remainingTotalMonths, remainingDays, annualUnitPrice, gstRate, dailyUnitRate, paidEndsAt, paidDurationMonths, freeDurationMonths, totalDurationMonths } = term;
  const dailyProRata = calculateDailyProRataLicensePrice({
    annualUnitPrice,
    remainingDays,
    seats: 1,
    taxRate: gstRate,
  });
  const proRataPricing = calculateProRataLicensePrice({
    annualUnitPrice,
    remainingMonths,
    seats: 1,
  });

  const creditPct = policy.walletCreditRule === 'NONE'
    ? 0
    : Math.max(0, Math.min(100, Number(policy.walletCreditPercentage ?? 100))) / 100;
  const effectiveRetractionUnitCredit = round2(proRataPricing.proRataUnitPrice * creditPct);
  const releasesUsed = Number(releaseAgg?._sum?.seatsReleased || 0);
  const annualReleaseLimit = policy.annualReleaseLimit;
  const releasesRemaining = Math.max(0, annualReleaseLimit - releasesUsed);

  return {
    totalCapacity,
    activeEmployees,
    assignedLicenses: activeEmployees,
    creditBalance: Number(tenant?.creditBalance || 0),
    unusedLicenses: availableLicenses,
    maxRetractableSeats: availableLicenses,
    retractionUnitCredit: effectiveRetractionUnitCredit,
    eligibleRetractionCredit: round2(availableLicenses * effectiveRetractionUnitCredit),
    availableLicenses,
    exEmployees,
    nonJoiners,
    databaseIntegrity,
    // License Release quota & policy (dynamic from TenantSettings)
    calendarYear,
    releasesUsed,
    annualReleaseLimit,
    releasesRemaining,
    totalReleaseRecords,
    licenseReleasePolicy: {
      ...policy,
      releasesUsed,
      releasesRemaining,
      proRataUnitCredit: effectiveRetractionUnitCredit,
      remainingMonths,
      daysRemaining: Math.max(0, remainingDays ?? 0),
      annualUnitPrice,
      gstRate,
    },
    // Subscription Cycle, Promotional Free Months & Daily Pro-Rata info
    billingCycle: 'Annual',
    annualUnitPrice,
    dailyUnitRate,
    gstRate,
    proRataUnitPrice: dailyProRata.proRataUnitPrice,
    remainingMonths,
    remainingTotalMonths,
    paidDurationMonths,
    freeDurationMonths,
    totalDurationMonths,
    paidEndsAt: paidEndsAt ? new Date(paidEndsAt).toISOString() : null,
    planStartsAt: planStartsAt ? new Date(planStartsAt).toISOString() : null,
    planEndsAt: planEndsAt ? new Date(planEndsAt).toISOString() : null,
    renewalDate: planEndsAt ? new Date(planEndsAt).toISOString() : null,
    daysRemaining,
    isExpiringSoon,
    isOverdue,
    subscriptionState: activeSub?.state || (isOverdue ? 'EXPIRED' : 'ACTIVE'),
  };
}

/**
 * Asserts that the tenant has at least ONE available license slot.
 * Must be called inside a Prisma interactive transaction so that the count
 * and the subsequent create() are atomic and protected against race conditions.
 *
 * Throws a structured Error with { code: 'LICENSE_LIMIT_REACHED', statusCode: 400 }
 * if no slots are available, which the global error handler (or the
 * calling controller) must propagate as HTTP 400.
 *
 * @param {import('@prisma/client').PrismaClient} tx  — the Prisma transaction client
 * @param {string} tenantId
 */
export async function assertLicenseAvailable(tx, tenantId) {
  await tx.$queryRawUnsafe(`SELECT "id" FROM "tenants" WHERE "id" = $1 FOR UPDATE`, tenantId);
  const tenant = await tx.tenant.findUnique({
    where: { id: tenantId },
    select: { licenseLimit: true },
  });

  if (!tenant) {
    const err = new Error('Tenant not found');
    err.statusCode = 404;
    throw err;
  }

  const activeCount = await countTenantLicensedUsers(tx, tenantId);

  if (activeCount >= tenant.licenseLimit) {
    const err = new Error(
      `License capacity reached (${activeCount}/${tenant.licenseLimit}). ` +
      `Deactivate or exit an active employee before adding another.`
    );
    err.statusCode = 400;
    err.code = 'LICENSE_LIMIT_REACHED';
    err.details = {
      totalCapacity: tenant.licenseLimit,
      activeEmployees: activeCount,
      availableLicenses: 0,
    };
    throw err;
  }
}

/**
 * Asserts that the tenant has at least `requiredSlots` available license slots.
 * Designed for bulk import: validates the entire batch fits BEFORE creating any
 * rows. Must be called inside a Prisma interactive transaction.
 *
 * @param {import('@prisma/client').PrismaClient} tx  — the Prisma transaction client
 * @param {string} tenantId
 * @param {number} requiredSlots — number of new users to be created
 */
export async function assertBulkLicenseAvailable(tx, tenantId, requiredSlots) {
  await tx.$queryRawUnsafe(`SELECT "id" FROM "tenants" WHERE "id" = $1 FOR UPDATE`, tenantId);
  const tenant = await tx.tenant.findUnique({
    where: { id: tenantId },
    select: { licenseLimit: true },
  });

  if (!tenant) {
    const err = new Error('Tenant not found');
    err.statusCode = 404;
    throw err;
  }

  const activeCount = await countTenantLicensedUsers(tx, tenantId);

  const available = Math.max(0, tenant.licenseLimit - activeCount);

  if (requiredSlots > available) {
    const err = new Error(
      `Not enough license slots. Need ${requiredSlots} but only ${available} available ` +
      `(${activeCount}/${tenant.licenseLimit} used). ` +
      `Offboard existing employees or upgrade your license to continue.`
    );
    err.statusCode = 400;
    err.code = 'LICENSE_LIMIT_EXCEEDED';
    err.details = {
      totalCapacity: tenant.licenseLimit,
      activeEmployees: activeCount,
      availableLicenses: available,
      requiredSlots,
    };
    throw err;
  }
}

/**
 * Returns a list of active (non-deleted, ACTIVE or INVITED) employees for a
 * tenant that are eligible to be assigned as a reporting manager.
 * Used to populate the manager dropdown on the invite / bulk import form.
 *
 * @param {string} tenantId
 * @returns {Promise<Array<{ id: string, name: string, designation: string, department: string }>>}
 */
export async function listEligibleManagers(tenantId) {
  return prisma.tenantUser.findMany({
    where: {
      tenantId,
      isDeleted: false,
      status: { in: ['ACTIVE', 'INVITED'] },
    },
    select: {
      id: true,
      name: true,
      email: true,
      designation: true,
      department: true,
      role: true,
    },
    orderBy: { name: 'asc' },
  });
}

/**
 * Notify CEO/CMD, Finance, and HR users about licensing activities (requests, payments, approvals, rejections).
 */
export async function notifyLicensingActivity({
  tenantId,
  actor,
  action, // 'REQUESTED' | 'PURCHASED' | 'REJECTED'
  seats,
  totalAmount,
  paymentMethod,
  paymentRef,
  reason,
  requestId,
  newCapacity,
}) {
  try {
    const users = await prisma.tenantUser.findMany({
      where: {
        tenantId,
        isDeleted: false,
        status: { in: ['ACTIVE', 'INVITED'] },
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true,
        designation: true,
        capabilities: { select: { capability: true } },
      },
    });

    const isCeo = (u) =>
      ['SUPER_ADMIN', 'CMD'].includes(u.role) ||
      u.capabilities?.some((c) => c.capability === 'LEADERSHIP') ||
      /(ceo|chief executive|cmd|director|founder|managing director)/i.test(u.designation || '');

    const isFinance = (u) =>
      u.role === 'FINANCE' ||
      /finance/i.test(u.department || '') ||
      /finance/i.test(u.designation || '');

    const isHr = (u) =>
      u.role === 'HR' ||
      /(hr|human resources?|people ops|talent)/i.test(u.department || '') ||
      /(hr|talent acquisition|people ops)/i.test(u.designation || '');

    const notifiedIds = new Set();
    const formattedAmount = totalAmount ? Number(totalAmount).toLocaleString('en-IN') : '0';

    for (const u of users) {
      let title = '';
      let body = '';

      if (action === 'REQUESTED') {
        // Finance and CEO are alerted when HR requests additional licenses
        if (isFinance(u) || isCeo(u)) {
          title = `New License Request from HR (+${seats} Seats)`;
          body = `${actor?.name || 'HR'} requested ${seats} employee licenses for "${reason || 'Onboarding'}". Total amount: ₹${formattedAmount}. Please review and process payment.`;
        }
      } else if (action === 'PURCHASED') {
        // CEO, Finance, and HR are all notified of completed payment and license purchase
        if (isCeo(u)) {
          title = `License Capacity Expanded (+${seats} Seats)`;
          body = `Finance (${actor?.name || 'Finance'}) completed payment of ₹${formattedAmount} for ${seats} employee licenses. Total capacity is now ${newCapacity} seats.`;
        } else if (isFinance(u)) {
          title = `License Payment Confirmed (+${seats} Seats)`;
          body = `Payment of ₹${formattedAmount} via ${paymentMethod || 'Online'} (Ref: ${paymentRef || 'N/A'}) was confirmed. ${seats} new license seats added.`;
        } else if (isHr(u)) {
          title = `Licenses Approved & Purchased (+${seats} Seats)`;
          body = `Finance has completed payment for ${seats} new employee licenses. Total capacity is now ${newCapacity}. You may now invite and onboard employees.`;
        }
      } else if (action === 'RETRACTED') {
        if (isCeo(u)) {
          title = `License Retraction Processed (-${seats} Seats)`;
          body = `Finance (${actor?.name || 'Finance'}) retracted ${seats} unused license(s). ₹${formattedAmount} converted to Company Wallet Credit for renewal. Capacity is now ${newCapacity} seats.`;
        } else if (isFinance(u)) {
          title = `Unused Licenses Retracted & Credited (-${seats} Seats)`;
          body = `Successfully retracted ${seats} unused license(s). Converted to ₹${formattedAmount} wallet credit balance redeemable against upcoming renewal.`;
        } else if (isHr(u)) {
          title = `License Capacity Adjusted (-${seats} Seats)`;
          body = `Company license capacity was reduced by ${seats} unused seat(s). New seat capacity is ${newCapacity}.`;
        }
      } else if (action === 'APPROVED') {
        if (isHr(u) || isCeo(u)) {
          title = `License Request Approved (+${seats} Seats)`;
          body = `Finance approved your request for ${seats} additional licenses (₹${formattedAmount}). Seats will be activated once payment is settled.`;
        }
      } else if (action === 'REJECTED') {
        if (isHr(u) || isCeo(u)) {
          title = `License Request Declined (${seats} Seats)`;
          body = `Finance declined the request for ${seats} employee licenses. Reason: ${reason || 'Not approved at this time.'}`;
        }
      }

      if (title && body && !notifiedIds.has(u.id)) {
        notifiedIds.add(u.id);
        const notif = await prisma.notification.create({
          data: {
            tenantId,
            recipientId: u.id,
            type: 'license_activity',
            title,
            body,
            entityType: 'license',
            entityId: requestId || null,
          },
        });
        emitToUser(tenantId, u.id, 'notification', notif);
      }
    }
  } catch (err) {
    console.error('[notifyLicensingActivity] Error notifying licensing activity:', err);
  }
}

/**
 * Automatically notify HR and Finance when available license slots drop below 10% or 2 seats remaining,
 * allowing proactive procurement before onboarding hits a hard block.
 */
export async function checkAndNotifyLowLicenseCapacity(tenantId) {
  try {
    if (!tenantId) return;
    const stats = await getLicenseStats(tenantId);
    const { totalCapacity, availableLicenses } = stats;

    if (totalCapacity <= 0) return;

    const percentRemaining = (availableLicenses / totalCapacity) * 100;
    const isBelowThreshold = availableLicenses <= 2 || percentRemaining <= 10;

    if (!isBelowThreshold) return;

    // Deduplicate / Throttle: avoid spamming if an alert was already dispatched recently with the same or fewer available seats
    const recentAlert = await prisma.notification.findFirst({
      where: {
        tenantId,
        type: 'license_low_capacity',
        createdAt: { gte: new Date(Date.now() - 12 * 60 * 60 * 1000) },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (recentAlert && recentAlert.body && recentAlert.body.includes(`${availableLicenses} of ${totalCapacity}`)) {
      return;
    }

    const users = await prisma.tenantUser.findMany({
      where: {
        tenantId,
        isDeleted: false,
        status: { in: ['ACTIVE', 'INVITED'] },
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true,
        designation: true,
        capabilities: { select: { capability: true } },
      },
    });

    const isFinance = (u) =>
      u.role === 'FINANCE' ||
      /finance/i.test(u.department || '') ||
      /finance/i.test(u.designation || '');

    const isHr = (u) =>
      u.role === 'HR' ||
      /(hr|human resources?|people ops|talent)/i.test(u.department || '') ||
      /(hr|talent acquisition|people ops)/i.test(u.designation || '');

    const isCeo = (u) =>
      ['SUPER_ADMIN', 'CMD'].includes(u.role) ||
      u.capabilities?.some((c) => c.capability === 'LEADERSHIP') ||
      /(ceo|chief executive|cmd|director|founder|managing director)/i.test(u.designation || '');

    const roundedPercent = Math.round(percentRemaining);
    const notifiedIds = new Set();

    for (const u of users) {
      if (!isFinance(u) && !isHr(u) && !isCeo(u)) continue;
      if (notifiedIds.has(u.id)) continue;
      notifiedIds.add(u.id);

      let title = `⚠️ Low License Capacity (${availableLicenses} Remaining)`;
      let body = '';

      if (isHr(u)) {
        body = `Only ${availableLicenses} of ${totalCapacity} license slots (${roundedPercent}%) remain available. Please submit a license expansion request to Finance to prevent onboarding delays.`;
      } else {
        // Finance and Leadership
        body = `Only ${availableLicenses} of ${totalCapacity} license slots (${roundedPercent}%) remain available. Please review license capacity and purchase additional seats.`;
      }

      const notif = await prisma.notification.create({
        data: {
          tenantId,
          recipientId: u.id,
          type: 'license_low_capacity',
          title,
          body,
          entityType: 'license',
          entityId: null,
        },
      });

      emitToUser(tenantId, u.id, 'notification', notif);
    }

    emitToTenant(tenantId, 'LOW_LICENSE_CAPACITY', {
      availableLicenses,
      totalCapacity,
      percentRemaining: roundedPercent,
    });
  } catch (err) {
    console.error('[checkAndNotifyLowLicenseCapacity] Error checking low license capacity:', err);
  }
}




/**
 * Calculates a detailed quote for retracting unused licenses and converting them into wallet credit.
 *
 * @param {string} tenantId
 * @returns {Promise<{
 *   totalCapacity: number,
 *   activeEmployees: number,
 *   unusedLicenses: number,
 *   maxRetractableSeats: number,
 *   annualUnitPrice: number,
 *   remainingMonths: number,
 *   unitCreditValue: number,
 *   maxCreditValue: number,
 *   currentWalletBalance: number,
 *   renewalDate: string | null,
 *   daysRemaining: number | null,
 *   isExpiringSoon: boolean,
 * }>}
 */
export async function calculateLicenseRetractionQuote(tenantId) {
  const stats = await getLicenseStats(tenantId);
  const {
    totalCapacity,
    activeEmployees,
    availableLicenses,
    annualUnitPrice,
    remainingMonths,
    proRataUnitPrice,
    renewalDate,
    daysRemaining,
    isExpiringSoon,
    creditBalance,
  } = stats;

  const unusedLicenses = availableLicenses;
  const unitCreditValue = proRataUnitPrice;
  const maxCreditValue = round2(unusedLicenses * unitCreditValue);

  return {
    totalCapacity,
    activeEmployees,
    unusedLicenses,
    maxRetractableSeats: unusedLicenses,
    annualUnitPrice,
    remainingMonths,
    unitCreditValue,
    maxCreditValue,
    currentWalletBalance: creditBalance,
    renewalDate,
    daysRemaining,
    isExpiringSoon,
  };
}

/**
 * Retracts unused license seats from a tenant, reducing licenseLimit and converting the
 * eligible prorated value of those seats into a wallet credit balance redeemable against renewal.
 *
 * @param {Object} params
 * @param {string} params.tenantId
 * @param {number} params.seatsToRetract
 * @param {Object} params.actor - Authenticated user performing retraction
 * @param {string} [params.reason]
 */
export async function retractUnusedLicenses({ tenantId, seatsToRetract, actor, reason, idempotencyKey }) {
  const seats = parseInt(seatsToRetract, 10);
  if (!seats || isNaN(seats) || seats <= 0) {
    const err = new Error('Please specify a positive integer of licenses to retract.');
    err.statusCode = 400;
    throw err;
  }

  const now = new Date();
  const calendarYear = now.getFullYear();

  // Interactive transaction ensuring atomicity and preventing concurrent over-retraction
  const txResult = await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT "id" FROM "tenants" WHERE "id" = $1 FOR UPDATE`, tenantId);
    if (idempotencyKey) {
      const existingRelease = await tx.licenseRelease.findUnique({
        where: { idempotencyKey },
      });
      if (existingRelease && existingRelease.tenantId === tenantId) {
        return { idempotentHit: true, existingRelease };
      }
    }

    const policy = await getTenantReleasePolicy(tenantId, { client: tx, calendarYear });
    if (!policy.allowPurchasedLicenseRelease) {
      const err = new Error('Releasing purchased licenses to wallet credit is disabled in Company Settings.');
      err.statusCode = 403;
      err.code = 'RELEASE_POLICY_DISABLED';
      throw err;
    }

    const releaseAgg = await tx.licenseRelease.aggregate({
      where: { tenantId, calendarYear },
      _sum: { seatsReleased: true },
    });
    const usedThisYear = Number(releaseAgg?._sum?.seatsReleased || 0);
    if (usedThisYear + seats > policy.annualReleaseLimit) {
      const remaining = Math.max(0, policy.annualReleaseLimit - usedThisYear);
      const err = new Error(
        `Annual license release limit reached (${usedThisYear} of ${policy.annualReleaseLimit} used in ${calendarYear}). You can release at most ${remaining} more license(s) this calendar year.`
      );
      err.statusCode = 400;
      err.code = 'ANNUAL_RELEASE_LIMIT_EXCEEDED';
      err.details = { usedThisYear, annualReleaseLimit: policy.annualReleaseLimit, remaining };
      throw err;
    }

    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        companyName: true,
        licenseLimit: true,
        creditBalance: true,
        planEndsAt: true,
        createdAt: true,
        subscriptions: {
          where: { state: { in: ['ACTIVE', 'PENDING'] } },
          orderBy: { startsAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!tenant) {
      const err = new Error('Tenant not found.');
      err.statusCode = 404;
      throw err;
    }

    const activeCount = await countTenantLicensedUsers(tx, tenantId);

    const totalCapacity = tenant.licenseLimit ?? 0;
    const availableUnused = Math.max(0, totalCapacity - activeCount);

    if (seats > availableUnused) {
      const err = new Error(
        `Cannot retract ${seats} license(s). Only ${availableUnused} unused license(s) available. Active employees (${activeCount} seats) cannot have their licenses retracted.`
      );
      err.statusCode = 400;
      err.code = 'EXCEEDS_UNUSED_CAPACITY';
      err.details = {
        totalCapacity,
        activeEmployees: activeCount,
        availableUnused,
        requestedRetraction: seats,
      };
      throw err;
    }

    const activeSub = tenant.subscriptions?.[0] || null;
    const { remainingMonths, annualUnitPrice } = await getLicenseTerm(tenantId, { client: tx, now });
    const grossProRataUnit = round2((annualUnitPrice * remainingMonths) / 12);
    const releasedValue = round2(seats * grossProRataUnit);
    const creditPct = policy.walletCreditRule === 'NONE'
      ? 0
      : Math.max(0, Math.min(100, Number(policy.walletCreditPercentage ?? 100))) / 100;
    const unitCredit = round2(grossProRataUnit * creditPct);
    const totalCreditAmount = round2(seats * unitCredit);

    const newLimit = totalCapacity - seats;
    const currentBalance = Number(tenant.creditBalance || 0);
    const newCreditBalance = round2(currentBalance + totalCreditAmount);

    // Update tenant license limit & credit balance
    await tx.tenant.update({
      where: { id: tenantId },
      data: {
        licenseLimit: newLimit,
        creditBalance: newCreditBalance,
      },
    });

    // Update active subscription seat capacity
    if (activeSub) {
      await tx.subscription.update({
        where: { id: activeSub.id },
        data: {
          seatCount: newLimit,
          packageName: `${newLimit} Licenses (Annual)`,
        },
      });
    }

    // Record wallet ledger transaction
    let walletTx = null;
    if (totalCreditAmount > 0) {
      walletTx = await tx.walletTransaction.create({
        data: {
          tenantId,
          type: 'RETRACTION_CREDIT',
          amount: totalCreditAmount,
          balanceAfter: newCreditBalance,
          seatsRetracted: seats,
          unitCredit,
          remainingMonths,
          description: reason?.trim() || `Released ${seats} purchased license(s) @ ₹${unitCredit}/seat (${remainingMonths}/12 mo pro-rata). Added to Wallet.`,
          createdById: actor?.id || null,
        },
      });
    }

    const licenseRelease = await tx.licenseRelease.create({
      data: {
        tenantId,
        releaseType: 'CAPACITY_WALLET_CREDIT',
        calendarYear,
        seatsReleased: seats,
        reason: reason?.trim() || 'Purchased license capacity released to Wallet',
        releasedValue,
        walletCredit: totalCreditAmount,
        status: totalCreditAmount > 0 ? 'CREDITED_TO_WALLET' : 'COMPLETED',
        walletTransactionId: walletTx?.id || null,
        idempotencyKey: idempotencyKey || `rel_cap_${crypto.randomBytes(8).toString('hex')}`,
        performedById: actor?.id || null,
      },
    });

    return {
      newLimit,
      totalCreditAmount,
      releasedValue,
      newCreditBalance,
      seatsRetracted: seats,
      unitCredit,
      remainingMonths,
      walletTx,
      licenseRelease,
    };
  });

  if (txResult.idempotentHit) {
    const stats = await getLicenseStats(tenantId);
    return {
      success: true,
      idempotent: true,
      message: 'This license release was already processed.',
      retractedSeats: txResult.existingRelease.seatsReleased,
      creditAmount: Number(txResult.existingRelease.walletCredit),
      walletBalance: stats.creditBalance,
      licenseStats: stats,
      release: txResult.existingRelease,
    };
  }

  // Post-transaction notifications and events
  await notifyLicensingActivity({
    tenantId,
    actor,
    action: 'RETRACTED',
    seats: txResult.seatsRetracted,
    totalAmount: txResult.totalCreditAmount,
    reason,
    newCapacity: txResult.newLimit,
  });

  const stats = await getLicenseStats(tenantId);

  emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
    licenseStats: stats,
    message: `Tenant license capacity reduced by ${seats} seat(s). ₹${txResult.totalCreditAmount} added to Wallet.`,
  });

  if (txResult.walletTx) {
    emitToTenant(tenantId, 'WALLET_BALANCE_UPDATED', {
      creditBalance: txResult.newCreditBalance,
      transaction: txResult.walletTx,
    });
  }

  return {
    success: true,
    message: `Successfully released ${seats} purchased license(s). ₹${txResult.totalCreditAmount.toLocaleString('en-IN')} has been credited to your company wallet balance.`,
    retractedSeats: seats,
    creditAmount: txResult.totalCreditAmount,
    newCapacity: txResult.newLimit,
    walletBalance: txResult.newCreditBalance,
    licenseStats: stats,
    transaction: txResult.walletTx,
    release: txResult.licenseRelease,
  };
}

/**
 * Releases an individual employee's assigned license (optionally converting to wallet capacity or keeping free for reassignment).
 * Enforces annual release limit, prevents duplicate releases, and logs an atomic LicenseRelease audit trail.
 */
export async function releaseEmployeeLicense({
  tenantId,
  employeeId,
  mode = 'EMPLOYEE_REASSIGNMENT', // 'EMPLOYEE_REASSIGNMENT' | 'EMPLOYEE_AND_WALLET'
  reason,
  actor,
  idempotencyKey,
}) {
  if (!employeeId) {
    const err = new Error('Employee ID is required to release an assigned license.');
    err.statusCode = 400;
    throw err;
  }
  if (actor?.id && employeeId === actor.id) {
    const err = new Error('You cannot release your own active account license.');
    err.statusCode = 400;
    throw err;
  }

  const now = new Date();
  const calendarYear = now.getFullYear();
  const alsoConvertWallet = mode === 'EMPLOYEE_AND_WALLET';

  const txResult = await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT "id" FROM "tenants" WHERE "id" = $1 FOR UPDATE`, tenantId);
    if (idempotencyKey) {
      const existing = await tx.licenseRelease.findUnique({ where: { idempotencyKey } });
      if (existing && existing.tenantId === tenantId) {
        return { idempotentHit: true, existingRelease: existing };
      }
    }

    const policy = await getTenantReleasePolicy(tenantId, { client: tx, calendarYear });
    if (!policy.allowEmployeeLicenseRelease) {
      const err = new Error('Releasing employee licenses for reassignment is disabled in Company Settings.');
      err.statusCode = 403;
      err.code = 'RELEASE_POLICY_DISABLED';
      throw err;
    }
    if (alsoConvertWallet && !policy.allowPurchasedLicenseRelease) {
      const err = new Error('Converting released licenses to wallet credit is disabled in Company Settings.');
      err.statusCode = 403;
      err.code = 'RELEASE_POLICY_DISABLED';
      throw err;
    }

    const releaseAgg = await tx.licenseRelease.aggregate({
      where: { tenantId, calendarYear },
      _sum: { seatsReleased: true },
    });
    const usedThisYear = Number(releaseAgg?._sum?.seatsReleased || 0);
    if (usedThisYear + 1 > policy.annualReleaseLimit) {
      const err = new Error(
        `Annual license release limit reached (${usedThisYear} of ${policy.annualReleaseLimit} used in ${calendarYear}).`
      );
      err.statusCode = 400;
      err.code = 'ANNUAL_RELEASE_LIMIT_EXCEEDED';
      throw err;
    }

    const employee = await tx.tenantUser.findFirst({
      where: { id: employeeId, tenantId },
      select: {
        id: true,
        name: true,
        email: true,
        employeeId: true,
        status: true,
        isDeleted: true,
        managerId: true,
        role: true,
      },
    });

    if (!employee) {
      const err = new Error('Employee not found.');
      err.statusCode = 404;
      throw err;
    }

    if (employee.isDeleted || employee.status === 'EXITED') {
      const err = new Error('Duplicate release blocked: this employee no longer holds an active license.');
      err.statusCode = 409;
      err.code = 'DUPLICATE_LICENSE_RELEASE';
      throw err;
    }

    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        licenseLimit: true,
        creditBalance: true,
        subscriptions: {
          where: { state: { in: ['ACTIVE', 'PENDING'] } },
          orderBy: { startsAt: 'desc' },
          take: 1,
        },
      },
    });

    const { remainingMonths, annualUnitPrice } = await getLicenseTerm(tenantId, { client: tx, now });
    const releasedValue = round2((annualUnitPrice * remainingMonths) / 12);

    // 1. Re-route direct reports to departed employee's manager
    await tx.tenantUser.updateMany({
      where: { tenantId, managerId: employee.id, isDeleted: false },
      data: { managerId: employee.managerId || null },
    });

    // 2. Terminate active sessions & release license slot by transitioning user status to EXITED
    await tx.userSession.updateMany({
      where: { userId: employee.id, status: 'ACTIVE' },
      data: {
        status: 'TERMINATED',
        endedAt: now,
        logoutAt: now,
        endReason: 'LICENSE_RELEASED',
      },
    });

    await tx.tenantUser.update({
      where: { id: employee.id },
      data: {
        status: 'EXITED',
        isBlocked: true,
        blockedAt: now,
        blockedReason: reason?.trim() || 'License released by administrator',
        blockedBy: actor?.id || null,
      },
    });

    let walletCredit = 0;
    let newCreditBalance = Number(tenant?.creditBalance || 0);
    let newLimit = tenant?.licenseLimit ?? 0;
    let walletTx = null;

    if (alsoConvertWallet) {
      const creditPct = policy.walletCreditRule === 'NONE'
        ? 0
        : Math.max(0, Math.min(100, Number(policy.walletCreditPercentage ?? 100))) / 100;
      walletCredit = round2(releasedValue * creditPct);
      newLimit = Math.max(0, newLimit - 1);
      newCreditBalance = round2(newCreditBalance + walletCredit);

      await tx.tenant.update({
        where: { id: tenantId },
        data: { licenseLimit: newLimit, creditBalance: newCreditBalance },
      });

      const activeSub = tenant?.subscriptions?.[0];
      if (activeSub) {
        await tx.subscription.update({
          where: { id: activeSub.id },
          data: { seatCount: newLimit, packageName: `${newLimit} Licenses (Annual)` },
        });
      }

      if (walletCredit > 0) {
        walletTx = await tx.walletTransaction.create({
          data: {
            tenantId,
            type: 'RETRACTION_CREDIT',
            amount: walletCredit,
            balanceAfter: newCreditBalance,
            seatsRetracted: 1,
            unitCredit: walletCredit,
            remainingMonths,
            description: `Released ${employee.name}'s license (${reason?.trim() || 'Reassignment/Surrender'}) — pro-rata wallet credit (${remainingMonths}/12 mo).`,
            createdById: actor?.id || null,
          },
        });
      }
    }

    const releaseRecord = await tx.licenseRelease.create({
      data: {
        tenantId,
        releaseType: alsoConvertWallet ? 'CAPACITY_WALLET_CREDIT' : 'EMPLOYEE_REASSIGNMENT',
        calendarYear,
        seatsReleased: 1,
        employeeId: employee.id,
        employeeName: employee.name,
        employeeEmail: employee.email,
        employeeCode: employee.employeeId || null,
        reason: reason?.trim() || 'Released employee license for reassignment',
        releasedValue,
        walletCredit,
        status: alsoConvertWallet && walletCredit > 0 ? 'CREDITED_TO_WALLET' : 'AVAILABLE_FOR_REASSIGNMENT',
        walletTransactionId: walletTx?.id || null,
        idempotencyKey: idempotencyKey || `rel_emp_${employee.id}_${now.getTime()}`,
        performedById: actor?.id || null,
      },
      include: {
        performedBy: { select: { id: true, name: true, email: true, role: true } },
      },
    });

    await tx.platformAuditLog.create({
      data: {
        actorId: actor?.id || 'SYSTEM',
        action: 'LICENSE_RELEASED',
        targetType: 'TenantUser',
        targetId: employee.id,
        tenantId,
        beforeValue: { status: employee.status, licenseLimit: tenant?.licenseLimit },
        afterValue: {
          status: 'EXITED',
          releaseType: releaseRecord.releaseType,
          walletCredit,
          newLimit,
        },
        reason: reason?.trim() || 'License released',
      },
    });

    return {
      employee,
      releaseRecord,
      walletCredit,
      newCreditBalance,
      newLimit,
      walletTx,
    };
  });

  if (txResult.idempotentHit) {
    const stats = await getLicenseStats(tenantId);
    return {
      success: true,
      idempotent: true,
      message: 'This employee license release has already been recorded.',
      licenseStats: stats,
      release: txResult.existingRelease,
    };
  }

  const stats = await getLicenseStats(tenantId);

  emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
    licenseStats: stats,
    message: `Released license for ${txResult.employee.name}. Available seats: ${stats.availableLicenses}.`,
  });
  emitToTenant(tenantId, 'employee_status_updated', {
    id: txResult.employee.id,
    status: 'EXITED',
  });
  if (txResult.walletTx) {
    emitToTenant(tenantId, 'WALLET_BALANCE_UPDATED', {
      creditBalance: txResult.newCreditBalance,
      transaction: txResult.walletTx,
    });
  }

  return {
    success: true,
    message: alsoConvertWallet
      ? `Released ${txResult.employee.name}'s license and credited ₹${txResult.walletCredit.toLocaleString('en-IN')} to your Wallet.`
      : `Released ${txResult.employee.name}'s license. 1 license is now available for reassignment.`,
    licenseStats: stats,
    release: txResult.releaseRecord,
    walletCredit: txResult.walletCredit,
    walletBalance: txResult.newCreditBalance,
  };
}

/**
 * Releases 1 or more selected active/invited employees' licenses atomically in one transaction.
 */
export async function releaseMultipleEmployeeLicenses({
  tenantId,
  employeeIds = [],
  mode = 'EMPLOYEE_AND_WALLET',
  reason,
  actor,
  idempotencyKey,
}) {
  const uniqueIds = Array.from(new Set((employeeIds || []).filter(Boolean)));
  if (uniqueIds.length === 0) {
    const err = new Error('Please select at least one employee to release.');
    err.statusCode = 400;
    throw err;
  }
  if (uniqueIds.length === 1) {
    return releaseEmployeeLicense({
      tenantId,
      employeeId: uniqueIds[0],
      mode,
      reason,
      actor,
      idempotencyKey,
    });
  }
  if (actor?.id && uniqueIds.includes(actor.id)) {
    const err = new Error('You cannot release your own active account license.');
    err.statusCode = 400;
    throw err;
  }

  const now = new Date();
  const calendarYear = now.getFullYear();
  const alsoConvertWallet = mode === 'EMPLOYEE_AND_WALLET';

  const txResult = await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT "id" FROM "tenants" WHERE "id" = $1 FOR UPDATE`, tenantId);
    if (idempotencyKey) {
      const existing = await tx.licenseRelease.findUnique({ where: { idempotencyKey } });
      if (existing && existing.tenantId === tenantId) {
        return { idempotentHit: true, existingRelease: existing };
      }
    }

    const policy = await getTenantReleasePolicy(tenantId, { client: tx, calendarYear });
    if (!policy.allowEmployeeLicenseRelease) {
      const err = new Error('Releasing employee licenses is disabled in Company Settings.');
      err.statusCode = 403;
      err.code = 'RELEASE_POLICY_DISABLED';
      throw err;
    }
    if (alsoConvertWallet && !policy.allowPurchasedLicenseRelease) {
      const err = new Error('Converting released licenses to wallet credit is disabled in Company Settings.');
      err.statusCode = 403;
      err.code = 'RELEASE_POLICY_DISABLED';
      throw err;
    }

    const releaseAgg = await tx.licenseRelease.aggregate({
      where: { tenantId, calendarYear },
      _sum: { seatsReleased: true },
    });
    const usedThisYear = Number(releaseAgg?._sum?.seatsReleased || 0);
    if (usedThisYear + uniqueIds.length > policy.annualReleaseLimit) {
      const remaining = Math.max(0, policy.annualReleaseLimit - usedThisYear);
      const err = new Error(
        `Annual license release limit exceeded (${usedThisYear} of ${policy.annualReleaseLimit} used in ${calendarYear}). Only ${remaining} release(s) remaining.`
      );
      err.statusCode = 400;
      err.code = 'ANNUAL_RELEASE_LIMIT_EXCEEDED';
      throw err;
    }

    const employees = await tx.tenantUser.findMany({
      where: { id: { in: uniqueIds }, tenantId },
      select: { id: true, name: true, email: true, employeeId: true, status: true, isDeleted: true, managerId: true },
    });
    if (employees.length !== uniqueIds.length) {
      const err = new Error('One or more selected employees were not found in this organization.');
      err.statusCode = 404;
      throw err;
    }
    const alreadyExited = employees.filter((e) => e.isDeleted || e.status === 'EXITED');
    if (alreadyExited.length > 0) {
      const err = new Error(
        `Duplicate release blocked: ${alreadyExited.map((e) => e.name).join(', ')} no longer hold an active license.`
      );
      err.statusCode = 409;
      err.code = 'DUPLICATE_LICENSE_RELEASE';
      throw err;
    }

    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        licenseLimit: true,
        creditBalance: true,
        subscriptions: {
          where: { state: { in: ['ACTIVE', 'PENDING'] } },
          orderBy: { startsAt: 'desc' },
          take: 1,
        },
      },
    });

    const { remainingMonths, annualUnitPrice } = await getLicenseTerm(tenantId, { client: tx, now });
    const unitReleasedValue = round2((annualUnitPrice * remainingMonths) / 12);
    const creditPct = policy.walletCreditRule === 'NONE'
      ? 0
      : Math.max(0, Math.min(100, Number(policy.walletCreditPercentage ?? 100))) / 100;
    const unitWalletCredit = alsoConvertWallet ? round2(unitReleasedValue * creditPct) : 0;
    const totalWalletCredit = round2(unitWalletCredit * employees.length);

    let newCreditBalance = Number(tenant?.creditBalance || 0);
    let newLimit = tenant?.licenseLimit ?? 0;

    if (alsoConvertWallet) {
      newLimit = Math.max(0, newLimit - employees.length);
      newCreditBalance = round2(newCreditBalance + totalWalletCredit);
      await tx.tenant.update({
        where: { id: tenantId },
        data: { licenseLimit: newLimit, creditBalance: newCreditBalance },
      });
      const activeSub = tenant?.subscriptions?.[0];
      if (activeSub) {
        await tx.subscription.update({
          where: { id: activeSub.id },
          data: { seatCount: newLimit, packageName: `${newLimit} Licenses (Annual)` },
        });
      }
    }

    for (const emp of employees) {
      await tx.tenantUser.updateMany({
        where: { tenantId, managerId: emp.id, isDeleted: false },
        data: { managerId: emp.managerId || null },
      });
    }

    await tx.userSession.updateMany({
      where: { userId: { in: uniqueIds }, status: 'ACTIVE' },
      data: { status: 'TERMINATED', endedAt: now, logoutAt: now, endReason: 'LICENSE_RELEASED' },
    });

    await tx.tenantUser.updateMany({
      where: { id: { in: uniqueIds }, tenantId },
      data: {
        status: 'EXITED',
        isBlocked: true,
        blockedAt: now,
        blockedReason: reason?.trim() || 'License released by administrator',
        blockedBy: actor?.id || null,
      },
    });

    let walletTx = null;
    if (alsoConvertWallet && totalWalletCredit > 0) {
      walletTx = await tx.walletTransaction.create({
        data: {
          tenantId,
          type: 'RETRACTION_CREDIT',
          amount: totalWalletCredit,
          balanceAfter: newCreditBalance,
          seatsRetracted: employees.length,
          unitCredit: unitWalletCredit,
          remainingMonths,
          description: `Released ${employees.length} employee license(s) (${employees.map((e) => e.name).join(', ')}) — pro-rata wallet credit (${remainingMonths}/12 mo).`,
          createdById: actor?.id || null,
        },
      });
    }

    const createdReleases = [];
    for (let idx = 0; idx < employees.length; idx++) {
      const emp = employees[idx];
      const rec = await tx.licenseRelease.create({
        data: {
          tenantId,
          releaseType: alsoConvertWallet ? 'CAPACITY_WALLET_CREDIT' : 'EMPLOYEE_REASSIGNMENT',
          calendarYear,
          seatsReleased: 1,
          employeeId: emp.id,
          employeeName: emp.name,
          employeeEmail: emp.email,
          employeeCode: emp.employeeId || null,
          reason: reason?.trim() || 'Released license',
          releasedValue: unitReleasedValue,
          walletCredit: unitWalletCredit,
          status: alsoConvertWallet && unitWalletCredit > 0 ? 'CREDITED_TO_WALLET' : 'AVAILABLE_FOR_REASSIGNMENT',
          walletTransactionId: idx === 0 ? (walletTx?.id || null) : null,
          idempotencyKey: idx === 0 && idempotencyKey ? idempotencyKey : `rel_emp_${emp.id}_${now.getTime()}_${idx}`,
          performedById: actor?.id || null,
        },
      });
      createdReleases.push(rec);
    }

    return { employees, createdReleases, totalWalletCredit, newCreditBalance, newLimit, walletTx };
  });

  if (txResult.idempotentHit) {
    const stats = await getLicenseStats(tenantId);
    return {
      success: true,
      idempotent: true,
      message: 'This license release batch was already processed.',
      licenseStats: stats,
      release: txResult.existingRelease,
    };
  }

  const stats = await getLicenseStats(tenantId);
  emitToTenant(tenantId, 'LICENSE_CAPACITY_UPDATED', {
    licenseStats: stats,
    message: `Released ${txResult.employees.length} license(s).`,
  });
  for (const emp of txResult.employees) {
    emitToTenant(tenantId, 'employee_status_updated', { id: emp.id, status: 'EXITED' });
  }
  if (txResult.walletTx) {
    emitToTenant(tenantId, 'WALLET_BALANCE_UPDATED', {
      creditBalance: txResult.newCreditBalance,
      transaction: txResult.walletTx,
    });
  }

  return {
    success: true,
    message: alsoConvertWallet
      ? `Released ${txResult.employees.length} license(s) and credited ₹${txResult.totalWalletCredit.toLocaleString('en-IN')} to your Company Wallet.`
      : `Released ${txResult.employees.length} employee license(s) for reassignment.`,
    licenseStats: stats,
    releases: txResult.createdReleases,
    walletCredit: txResult.totalWalletCredit,
    walletBalance: txResult.newCreditBalance,
  };
}

/**
 * Lists tenant license release history along with annual release usage stats, policy & wallet transactions.
 */
export async function listTenantLicenseReleases(tenantId, { year, releaseType, search } = {}) {
  const calendarYear = year ? parseInt(year, 10) : null;
  const where = { tenantId };
  if (calendarYear && !isNaN(calendarYear)) {
    where.calendarYear = calendarYear;
  }
  if (releaseType) {
    where.releaseType = releaseType;
  }
  if (search && String(search).trim()) {
    const q = String(search).trim();
    where.OR = [
      { employeeName: { contains: q, mode: 'insensitive' } },
      { employeeEmail: { contains: q, mode: 'insensitive' } },
      { employeeCode: { contains: q, mode: 'insensitive' } },
      { reason: { contains: q, mode: 'insensitive' } },
    ];
  }

  const [items, stats, walletTransactions] = await Promise.all([
    prisma.licenseRelease.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        employee: { select: { id: true, name: true, email: true, employeeId: true, department: true, designation: true, status: true } },
        performedBy: { select: { id: true, name: true, email: true, role: true } },
      },
    }),
    getLicenseStats(tenantId),
    prisma.walletTransaction.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        createdBy: { select: { id: true, name: true, email: true, role: true } },
      },
    }),
  ]);

  const annualPrice = Number(stats.annualUnitPrice || 499);
  return {
    items: items.map((r) => {
      const originalAmount = round2((r.seatsReleased || 1) * annualPrice);
      const walletCredit = Number(r.walletCredit || 0);
      const releasedValue = Number(r.releasedValue || 0);
      const proRataAdjustment = round2(Math.max(0, originalAmount - (walletCredit > 0 ? walletCredit : releasedValue)));
      return {
        ...r,
        annualUnitPrice: annualPrice,
        originalAmount,
        proRataAdjustment,
        releasedValue,
        walletCredit,
      };
    }),
    walletTransactions: walletTransactions.map((wt) => ({
      ...wt,
      amount: Number(wt.amount || 0),
      balanceAfter: Number(wt.balanceAfter || 0),
      unitCredit: wt.unitCredit != null ? Number(wt.unitCredit) : null,
    })),
    licenseStats: stats,
  };
}

/**
 * Returns complete tenant wallet summary: current balance, recent ledger transactions, and retraction eligibility.
 *
 * @param {string} tenantId
 */
export async function getTenantWalletSummary(tenantId) {
  const [tenant, transactions, stats] = await Promise.all([
    prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        companyName: true,
        creditBalance: true,
        licenseLimit: true,
        planEndsAt: true,
      },
    }),
    prisma.walletTransaction.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        createdBy: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
    }),
    getLicenseStats(tenantId),
  ]);

  if (!tenant) {
    const err = new Error('Tenant not found');
    err.statusCode = 404;
    throw err;
  }

  const quote = await calculateLicenseRetractionQuote(tenantId);

  return {
    creditBalance: Number(tenant.creditBalance || 0),
    transactions,
    licenseStats: stats,
    retractionQuote: quote,
  };
}
