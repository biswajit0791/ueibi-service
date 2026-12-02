import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma.js';
import { env } from '../config/env.js';
import { addMonths, num, nextInvoiceNumber } from './billing.service.js';
import {
  findEligiblePromotion,
  calculateSubscriptionExtension,
  recordPromotionRedemption,
} from './promotion.service.js';
import { issuePasswordResetLink } from './passwordReset.service.js';
import { notifyStakeholders } from '../lib/notify.js';
import { sendMail } from '../lib/mailer.js';
import { renderDepartmentSetupEmail } from '../lib/emailTemplates.js';
import { ensurePermissionsCatalogSeeded } from './permission.service.js';
import { defaultTemplateVersion } from '../controllers/invoiceTemplate.controller.js';
import {
  resolveBillingMetadata,
  syncTenantMetadata,
  getRegistrationExtraMetadataMap,
} from '../lib/companyBillingMetadata.js';

/**
 * Commits single coupon redemption with optimistic concurrency and audit tracking.
 */
async function commitCouponUsage(tx, coupon, registrationId = null, tenantId = null, invoiceId = null, discountAmount = 0) {
  if (!coupon) return;
  const isCompanyOffer = Boolean(coupon.companyName);
  const where = {
    id: coupon.id,
    active: true,
  };
  if (isCompanyOffer && coupon.usageLimit != null) {
    where.timesUsed = { lt: coupon.usageLimit };
  }
  const data = {
    timesUsed: { increment: 1 },
    usedAt: new Date(),
    usedCompanyId: tenantId || registrationId || null,
    paymentReference: invoiceId || null,
    activationReference: registrationId || tenantId || null,
  };
  if (isCompanyOffer) {
    data.status = 'USED';
  }
  const updated = await tx.coupon.updateMany({
    where,
    data,
  });

  if (updated.count === 0) {
    throw new Error(`Coupon "${coupon.code}" usage limit has already been reached.`);
  }

  try {
    await tx.couponRedemption.create({
      data: {
        couponId: coupon.id,
        invoiceId: invoiceId || null,
        tenantId: tenantId || null,
        registrationId: registrationId || null,
        discountAmount: discountAmount || 0,
      },
    });
  } catch (err) {
    console.warn('[COUPON] Failed to record coupon redemption audit entry:', err.message);
  }
}

async function provisionDepartmentUser(tx, { tenantId, email, name, role, designation }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return null;

  const existing = await tx.tenantUser.findFirst({
    where: { email: { equals: cleanEmail, mode: 'insensitive' } },
  });
  if (existing) {
    // Same tenant idempotency -> reuse; different tenant -> refuse overwrite/duplication
    return existing.tenantId === tenantId ? existing : null;
  }

  const dummyHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  return tx.tenantUser.create({
    data: {
      tenantId,
      email: cleanEmail,
      passwordHash: dummyHash,
      name: String(name || designation || 'Department Head').trim(),
      role,
      // Stays INVITED (pending activation) until the user sets their own password via the token link.
      status: 'INVITED',
      mustChangePassword: true,
      passwordChangedAt: null,
      designation,
    },
  });
}

/**
 * Dispatches one branded Set Password activation email unless one was already sent
 * for this registration + email + event, preventing duplicate activation emails on retries.
 */
async function sendDepartmentActivationEmail({
  registration,
  user,
  roleLabel,
  event,
  isFinance = false,
  isDualRole = false,
  licenseCount,
  paymentAmountText,
  expiresHours = 24,
}) {
  if (!user?.email) return { skipped: true, reason: 'NO_USER' };

  const alreadySent = await prisma.notificationLog.findFirst({
    where: {
      registrationId: registration.id,
      recipient: { equals: user.email, mode: 'insensitive' },
      event,
      status: 'SENT',
    },
    select: { id: true },
  }).catch(() => null);

  if (alreadySent) {
    return { skipped: true, reason: 'ALREADY_SENT' };
  }

  const { resetUrl } = await issuePasswordResetLink(user.id, {
    expiresMinutes: expiresHours * 60,
    path: '/set-password',
  });

  const { html, text } = renderDepartmentSetupEmail({
    setupUrl: resetUrl,
    expiresHours,
    name: user.name,
    email: user.email,
    companyName: registration.companyName,
    roleLabel,
    isFinance,
    isDualRole,
    licenseCount,
    paymentAmountText,
  });

  const subject = isDualRole
    ? `Activate Your HR & Finance Account — ${registration.companyName}`
    : isFinance
      ? `Activate Your Finance Account & Set Password — ${registration.companyName}`
      : `Activate Your HR Account & Set Password — ${registration.companyName}`;

  await sendMail({
    to: user.email,
    subject,
    text,
    html,
    event,
    registrationId: registration.id,
  });

  return { skipped: false, setupUrl: resetUrl };
}

/**
 * Idempotent, transaction-safe automatic tenant activation upon verified payment.
 *
 * Requirements:
 * 1. Activates Tenant with exact licenseLimit chosen by CMD.
 * 2. Creates Annual Subscription.
 * 3. Creates CMD User (SUPER_ADMIN) using their chosen password (ACTIVE).
 * 4. Creates HR and/or Finance users with status INVITED and independent Set Password links
 *    (or a single combined HR + FINANCE capability account if shared email; skipped if Not Required / CMD).
 * 5. Records audit logs and marks registration as ACTIVE.
 * 6. Dispatches confirmation & activation emails without duplication.
 */
export async function activateTenantFromRegistration({
  registrationId,
  paymentMethod = 'ONLINE',
  paymentReference = null,
  transactionId = null,
  performedBy = 'FINANCE',
}) {
  const registration = await prisma.companyRegistration.findUnique({
    where: { id: registrationId },
    include: {
      coupon: {
        include: {
          salesRep: { select: { id: true, name: true } },
          cityRef: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!registration) {
    throw new Error(`Registration ${registrationId} not found`);
  }

  const regMetaMap = await getRegistrationExtraMetadataMap([registration.id]);
  const billingMeta = resolveBillingMetadata({
    registration,
    registrationMeta: regMetaMap[registration.id] || null,
    coupon: registration.coupon,
  });

  // Idempotency: If tenant already exists, return existing without duplication
  const existingTenant = await prisma.tenant.findFirst({
    where: {
      OR: [
        { registrationId: registration.id },
        { domainName: registration.domainName },
      ],
    },
  });

  if (existingTenant) {
    return {
      tenant: existingTenant,
      alreadyActive: true,
      status: 'ACTIVE',
    };
  }

  const startsAt = new Date();
  let promo = null;
  if (registration.promotionId) {
    promo = await prisma.subscriptionPromotion.findUnique({
      where: { id: registration.promotionId },
    });
  }
  if (!promo) {
    promo = await findEligiblePromotion({
      packageId: null,
      termMonths: registration.paidDurationMonths || 12,
      seatCount: registration.licenseQuantity || 1,
      context: 'NEW_REGISTRATIONS',
      coupon: registration.coupon,
      code: registration.promoCode,
    });
  }

  const paidMonths = registration.paidDurationMonths || (promo ? promo.paidMonths : 12);
  const freeMonths = registration.freeDurationMonths != null ? registration.freeDurationMonths : (promo ? promo.freeMonths : 0);
  const totalMonths = registration.totalDurationMonths || (paidMonths + freeMonths);
  const paidEndsAt = addMonths(startsAt, paidMonths);
  const endsAt = addMonths(startsAt, totalMonths);
  const licenseLimit = registration.licenseQuantity && registration.licenseQuantity > 0
    ? registration.licenseQuantity
    : 10;

  await ensurePermissionsCatalogSeeded().catch(() => {});

  // Execute atomic activation transaction
  const { tenant, updatedRegistration, hrUser, financeUser, isDualRole } = await prisma.$transaction(
    async (tx) => {
      // 1. Update Registration Status
      const updatedReg = await tx.companyRegistration.update({
        where: { id: registration.id },
        data: {
          status: 'ACTIVE',
          paymentStatus: 'COMPLETED',
          paymentVerifiedAt: registration.paymentVerifiedAt || new Date(),
          activatedAt: new Date(),
          paymentMethod: paymentMethod,
          paymentReference: paymentReference || registration.paymentReference,
          transactionId: transactionId || registration.transactionId,
          financeApprovedAt: registration.financeApprovedAt || new Date(),
        },
      });

      // 2. Create Tenant Root Entity
      const createdTenant = await tx.tenant.create({
        data: {
          companyName: registration.companyName,
          domainName: registration.domainName,
          subdomain: registration.subdomain || null,
          tenantCode: registration.tenantCode,
          licenseLimit,
          planEndsAt: endsAt,
          registrationId: registration.id,
          status: 'ACTIVE',
          logoUrl: registration.logoUrl || null,
          gstAddress: billingMeta.gstAddress,
        },
      });
      await syncTenantMetadata(tx, createdTenant.id, billingMeta);

      // 2b. Initialize TenantSettings with registration company logo
      await tx.tenantSettings.create({
        data: {
          tenantId: createdTenant.id,
          logoUrl: registration.logoUrl || null,
          ...(registration.logoUrl ? { theme: { logoUrl: registration.logoUrl } } : {}),
        },
      });

      // 3. Create Subscription with Promotional Extension
      const createdSub = await tx.subscription.create({
        data: {
          tenantId: createdTenant.id,
          packageName: `${licenseLimit} Licenses (${totalMonths} Months${freeMonths ? ` incl. ${freeMonths} Mo Free` : ' Annual'})`,
          seatCount: licenseLimit,
          state: 'ACTIVE',
          startsAt,
          endsAt,
          registrationId: registration.id,
          promotionId: promo?.id || null,
          paidDurationMonths: paidMonths,
          freeDurationMonths: freeMonths,
          totalDurationMonths: totalMonths,
          paidEndsAt,
        },
      });

      if (promo) {
        await recordPromotionRedemption(tx, {
          promotionId: promo.id,
          subscriptionId: createdSub.id,
          tenantId: createdTenant.id,
          salesRepId: null,
          paidMonths,
          freeMonths,
          totalMonths,
          paidRevenue: num(registration.totalAmount) || 0,
        });
      }

      // 3b. Create Tax Invoice (PAID) and Payment Record
      const [invoiceNumber, activeTpl] = await Promise.all([
        nextInvoiceNumber(tx, startsAt),
        defaultTemplateVersion(tx),
      ]);
      const createdInvoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          tenantId: createdTenant.id,
          subscriptionId: createdSub.id,
          registrationId: registration.id,
          templateVersionId: activeTpl?.id || null,
          state: 'PAID',
          billToName: registration.companyName,
          billToGstin: registration.gstin || null,
          billToAddress: billingMeta.gstAddress,
          billToEmail: registration.email,
          city: billingMeta.city,
          bdmName: billingMeta.bdmName,
          paymentDate: startsAt,
          issuedAt: startsAt,
          currency: 'INR',
          quantity: licenseLimit,
          unitPrice: registration.unitPrice || env.licenseUnitPrice,
          subtotalAmount: registration.subtotalAmount || (licenseLimit * (registration.unitPrice || env.licenseUnitPrice)),
          couponId: registration.couponId || null,
          couponCode: registration.coupon?.code || null,
          discountAmount: registration.discountAmount != null ? registration.discountAmount : 0,
          gstRate: registration.gstRate != null ? registration.gstRate : (registration.gstEnabled === false ? 0 : env.gstRate),
          gstAmount: registration.gstAmount != null ? registration.gstAmount : 0,
          totalAmount: registration.totalAmount != null ? registration.totalAmount : 0,
          amountPaid: registration.totalAmount != null ? registration.totalAmount : 0,
          amountRefunded: 0,
          paidDurationMonths: paidMonths,
          freeDurationMonths: freeMonths,
          totalDurationMonths: totalMonths,
          periodStartsAt: startsAt,
          periodEndsAt: endsAt,
          notes: `Paid subscription activation for ${licenseLimit} licenses (${paidMonths} Months paid + ${freeMonths} Months promotional free). Reference: ${transactionId || paymentReference || 'ONLINE'}`,
        },
      });

      await tx.payment.create({
        data: {
          invoiceId: createdInvoice.id,
          tenantId: createdTenant.id,
          amount: registration.totalAmount || 0,
          method: ['ONLINE', 'CHEQUE', 'BANK_TRANSFER', 'UPI', 'CASH', 'ADJUSTMENT', 'LEGACY'].includes(paymentMethod)
            ? paymentMethod
            : 'ONLINE',
          reference: transactionId || paymentReference || (paymentMethod === 'CASH' ? null : 'ONLINE'),
          receivedAt: startsAt,
          recordedById: performedBy,
          notes: `Automatic payment recording upon ${paymentMethod} confirmation for registration ${registration.id}`,
        },
      });

      // 4. Create CMD User (SUPER_ADMIN — already has password chosen during registration)
      const cmdEmailClean = String(registration.email || '').trim().toLowerCase();
      const existingCmd = await tx.tenantUser.findFirst({
        where: { email: { equals: cmdEmailClean, mode: 'insensitive' } },
      });
      if (!existingCmd) {
        await tx.tenantUser.create({
          data: {
            tenantId: createdTenant.id,
            email: cmdEmailClean,
            passwordHash: registration.passwordHash,
            name: registration.fullName,
            role: 'SUPER_ADMIN',
            status: 'ACTIVE',
            mustChangePassword: false,
            passwordChangedAt: startsAt,
            designation: registration.designation || 'CMD',
          },
        });
      }

      // 5. Create HR & Finance accounts (respecting Not Required / CMD and shared-email deduplication)
      const hrEmailClean = (!registration.hrNotRequired && registration.hrEmail)
        ? registration.hrEmail.trim().toLowerCase()
        : null;
      const finEmailClean = (!registration.financeNotRequired && registration.financeEmail)
        ? registration.financeEmail.trim().toLowerCase()
        : null;

      const hrEligible = Boolean(hrEmailClean && hrEmailClean !== cmdEmailClean);
      const finEligible = Boolean(finEmailClean && finEmailClean !== cmdEmailClean);
      const sharedHrFinance = Boolean(hrEligible && finEligible && hrEmailClean === finEmailClean);

      let createdHr = null;
      let createdFinance = null;

      if (sharedHrFinance) {
        // Single account holding BOTH HR role permissions AND explicit Finance permissions (consumes 1 license)
        createdHr = await provisionDepartmentUser(tx, {
          tenantId: createdTenant.id,
          email: hrEmailClean,
          name: registration.hrName || registration.financeName || 'HR & Finance Head',
          role: 'HR',
          designation: 'HR & Finance Head',
        });
        if (createdHr) {
          const financePermKeys = [
            'financial.invoices.view',
            'financial.invoices.manage',
            'reports.analytics.view',
            'reports.analytics.export',
          ];
          for (const permissionKey of financePermKeys) {
            await tx.userPermission.upsert({
              where: {
                tenantId_userId_permissionKey: {
                  tenantId: createdTenant.id,
                  userId: createdHr.id,
                  permissionKey,
                },
              },
              update: {
                accessType: 'ALLOW',
                source: 'MANUAL_OVERRIDE',
                reason: 'Shared HR & Finance Head provisioning',
              },
              create: {
                tenantId: createdTenant.id,
                userId: createdHr.id,
                permissionKey,
                accessType: 'ALLOW',
                source: 'MANUAL_OVERRIDE',
                reason: 'Shared HR & Finance Head provisioning',
              },
            });
          }
        }
      } else {
        if (hrEligible) {
          createdHr = await provisionDepartmentUser(tx, {
            tenantId: createdTenant.id,
            email: hrEmailClean,
            name: registration.hrName || 'HR Head',
            role: 'HR',
            designation: 'HR Head',
          });
        }
        if (finEligible) {
          createdFinance = await provisionDepartmentUser(tx, {
            tenantId: createdTenant.id,
            email: finEmailClean,
            name: registration.financeName || 'Finance Head',
            role: 'FINANCE',
            designation: 'Finance Head',
          });
        }
      }

      // 7. Consume Coupon if applied
      if (registration.coupon) {
        await commitCouponUsage(
          tx,
          registration.coupon,
          registration.id,
          createdTenant.id,
          createdInvoice.id,
          Number(registration.discountAmount || 0)
        );
      }

      // 8. Record Platform Audit Log
      await tx.platformAuditLog.create({
        data: {
          actorId: performedBy,
          action: 'AUTOMATIC_TENANT_ACTIVATION',
          targetType: 'TENANT',
          targetId: createdTenant.id,
          tenantId: createdTenant.id,
          reason: `Automatic activation after verified ${paymentMethod} payment for ${licenseLimit} licenses.`,
          afterValue: {
            companyName: registration.companyName,
            domainName: registration.domainName,
            licenseLimit,
            paymentMethod,
            transactionId: transactionId || registration.transactionId,
            totalAmount: Number(registration.totalAmount || 0),
          },
        },
      });

      // Mark linked RegistrationDraft as COMPLETED if any
      await tx.registrationDraft.updateMany({
        where: { registrationId: registration.id },
        data: { status: 'COMPLETED' },
      });

      return {
        tenant: createdTenant,
        updatedRegistration: updatedReg,
        hrUser: createdHr,
        financeUser: createdFinance,
        isDualRole: sharedHrFinance,
      };
    },
    { timeout: 30000 }
  );

  // Send stakeholder notifications (CMD + Ops get workspace summary; HR / Finance get Set Password links)
  let hrSetupResult = null;
  let financeSetupResult = null;

  try {
    const paymentAmountStr = registration.totalAmount
      ? `₹${Number(registration.totalAmount).toLocaleString('en-IN')}`
      : 'Paid';

    // 1. CMD & UEIBI Ops workspace activation confirmation
    await notifyStakeholders({
      registration: updatedRegistration,
      event: 'HR_ACTIVATED',
      subject: `Account Activated: ${registration.companyName} is now live on Karyam!`,
      message: `Tenant ${registration.companyName} has been automatically activated following verified payment of ${paymentAmountStr} for ${licenseLimit} licenses.`,
    });

    // 2. Branded Set Password activation links (idempotent — skipped automatically if already sent)
    if (isDualRole && hrUser) {
      hrSetupResult = await sendDepartmentActivationEmail({
        registration: updatedRegistration,
        user: hrUser,
        roleLabel: 'HR & Finance Head',
        event: 'HR_FINANCE_INVITATION',
        isFinance: true,
        isDualRole: true,
        licenseCount: licenseLimit,
        paymentAmountText: paymentAmountStr,
        expiresHours: 24,
      });
    } else {
      if (hrUser) {
        hrSetupResult = await sendDepartmentActivationEmail({
          registration: updatedRegistration,
          user: hrUser,
          roleLabel: 'HR Head',
          event: 'HR_INVITATION',
          isFinance: false,
          isDualRole: false,
          licenseCount: licenseLimit,
          expiresHours: 24,
        });
      }
      if (financeUser) {
        financeSetupResult = await sendDepartmentActivationEmail({
          registration: updatedRegistration,
          user: financeUser,
          roleLabel: 'Finance Head',
          event: 'FINANCE_INVITATION',
          isFinance: true,
          isDualRole: false,
          licenseCount: licenseLimit,
          paymentAmountText: paymentAmountStr,
          expiresHours: 24,
        });
      }
    }
  } catch (err) {
    console.error('[ACTIVATION] Error sending activation emails:', err);
  }

  return {
    tenant,
    status: 'ACTIVE',
    licenseLimit,
    isDualRole,
    accounts: {
      hrUserId: hrUser?.id || null,
      financeUserId: financeUser?.id || null,
      hrEmailDispatched: Boolean(hrSetupResult && !hrSetupResult.skipped),
      financeEmailDispatched: Boolean(financeSetupResult && !financeSetupResult.skipped),
    },
  };
}

