import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { prisma } from '../lib/prisma.js';
import { env } from '../config/env.js';
import { findActionToken } from '../lib/actionTokens.js';
import { computePricing, couponValidationError } from '../lib/pricing.js';
import { notifyStakeholders } from '../lib/notify.js';
import { reissueAndSendPaymentLink } from '../lib/paymentActivationMail.js';
import { activateTenantFromRegistration } from '../services/tenantActivation.service.js';
import { getRegistrationConfig } from '../services/registrationConfig.service.js';
import {
  pricingPreviewSchema,
  approveSchema,
  confirmChequeSchema,
  createOrderSchema,
  verifyPaymentSchema,
} from '../validations/finance.schema.js';
import { tokenParamSchema } from '../validations/publicToken.schema.js';

/**
 * Whether online payment can actually complete.
 */
export function onlinePaymentConfigured() {
  return Boolean(env.razorpayKeyId && env.razorpayKeySecret);
}

// Lazily initialised Razorpay instance
let _razorpay = null;
function getRazorpay() {
  if (_razorpay) return _razorpay;
  if (!onlinePaymentConfigured()) {
    throw Object.assign(
      new Error('Online payment is not available. Pay by cheque or bank transfer instead, and Finance will confirm it.'),
      { statusCode: 503, code: 'ONLINE_PAYMENT_UNAVAILABLE' },
    );
  }
  _razorpay = new Razorpay({ key_id: env.razorpayKeyId, key_secret: env.razorpayKeySecret });
  return _razorpay;
}

async function resolveFinanceToken(req, res, { allowActive = false } = {}) {
  const parsedParams = tokenParamSchema.safeParse(req.params);
  if (!parsedParams.success) {
    res.status(400).json({ error: 'Invalid parameters', details: parsedParams.error.issues });
    return null;
  }
  const actionToken = await findActionToken(parsedParams.data.token, 'FINANCE');
  if (!actionToken) {
    res.status(404).json({ error: 'Invalid link' });
    return null;
  }
  if (actionToken.expiresAt.getTime() < Date.now()) {
    res.status(410).json({
      error: 'This payment and activation link has expired.',
      code: 'TOKEN_EXPIRED',
      canResend: true,
    });
    return null;
  }
  const { status, paymentStatus } = actionToken.registration;
  if (status === 'ACTIVE' && allowActive) {
    return actionToken;
  }
  if (status === 'ACTIVE' || paymentStatus === 'PAID') {
    res.status(409).json({
      error: 'Payment has already been completed and this workspace is already active.',
      code: 'ALREADY_PAID',
    });
    return null;
  }
  if (status !== 'PENDING_FINANCE_REVIEW' && status !== 'PENDING_CHEQUE_CONFIRMATION') {
    res.status(410).json({ error: 'This registration has already been processed by Finance' });
    return null;
  }
  return actionToken;
}

async function lookupCoupon(couponCode) {
  if (!couponCode) return { coupon: null, error: null };
  const cleanCode = String(couponCode).trim();
  if (!cleanCode) return { coupon: null, error: null };
  const coupon = await prisma.coupon.findFirst({
    where: {
      OR: [
        { code: { equals: cleanCode, mode: 'insensitive' } },
        { offerReference: { equals: cleanCode, mode: 'insensitive' } },
      ],
    },
    include: {
      salesRep: {
        select: { id: true, name: true, email: true, designation: true },
      },
    },
  });
  const error = couponValidationError(coupon);
  return { coupon: error ? null : coupon, error };
}

export async function getFinanceSummary(req, res, next) {
  try {
    const actionToken = await resolveFinanceToken(req, res, { allowActive: true });
    if (!actionToken) return;
    const { registration } = actionToken;

    const defaultUnitPrice = await getRegistrationConfig('LICENSE_UNIT_PRICE', env.licenseUnitPrice || 5000);
    const defaultGstRate = await getRegistrationConfig('GST_RATE', env.gstRate || 0.18);

    const licenseQuantity = registration.licenseQuantity && registration.licenseQuantity > 0 ? registration.licenseQuantity : 10;
    const years = registration.paidDurationMonths ? Math.max(1, Math.round(registration.paidDurationMonths / 12)) : 1;
    const unitPrice = registration.unitPrice != null ? Number(registration.unitPrice) : defaultUnitPrice;
    const subtotal = registration.subtotalAmount != null ? Number(registration.subtotalAmount) : licenseQuantity * unitPrice * years;
    const discountAmount = registration.discountAmount != null ? Number(registration.discountAmount) : 0;
    const gstRate = registration.gstRate != null ? Number(registration.gstRate) : (registration.gstEnabled === false ? 0 : defaultGstRate);
    const gstAmount = registration.gstAmount != null ? Number(registration.gstAmount) : Math.round((subtotal - discountAmount) * gstRate * 100) / 100;
    const totalAmount = registration.totalAmount != null ? Number(registration.totalAmount) : (subtotal - discountAmount + gstAmount);
    const onlinePaymentMode = env.razorpayKeyId.startsWith('rzp_test_') ? 'test' : 'live';

    const paidDurationMonths = registration.paidDurationMonths || 12;
    const freeDurationMonths = registration.freeDurationMonths || 0;
    const totalDurationMonths = registration.totalDurationMonths || (paidDurationMonths + freeDurationMonths);
    const subscriptionStartsAt = registration.subscriptionStartsAt || registration.createdAt;
    const subscriptionEndsAt = registration.subscriptionEndsAt || (totalDurationMonths ? new Date(new Date(subscriptionStartsAt).setMonth(new Date(subscriptionStartsAt).getMonth() + totalDurationMonths)) : null);

    if (registration.status === 'ACTIVE') {
      return res.json({
        status: 'ACTIVE',
        alreadyActive: true,
        companyName: registration.companyName,
        companyType: registration.companyType,
        domainName: registration.domainName,
        fullName: registration.fullName,
        designation: registration.designation,
        email: registration.email,
        licenseQuantity,
        totalAmount,
        total: totalAmount,
        paidDurationMonths,
        freeDurationMonths,
        totalDurationMonths,
        subscriptionStartsAt,
        subscriptionEndsAt,
        expectedExpiryDate: subscriptionEndsAt,
        promotionName: registration.promotionName || null,
        promoCode: registration.promoCode || null,
        paymentMethod: registration.paymentMethod || 'ONLINE',
        paymentReference: registration.paymentReference,
        transactionId: registration.transactionId,
        razorpayOrderId: registration.razorpayOrderId,
        razorpayPaymentId: registration.razorpayPaymentId,
        onlinePaymentAvailable: onlinePaymentConfigured(),
        onlinePaymentMode,
      });
    }

    res.json({
      status: registration.status,
      pendingCheque: registration.status === 'PENDING_CHEQUE_CONFIRMATION',
      companyName: registration.companyName,
      companyType: registration.companyType,
      domainName: registration.domainName,
      fullName: registration.fullName,
      designation: registration.designation,
      email: registration.email,
      hrName: registration.hrName,
      hrEmail: registration.hrEmail,
      hrNotRequired: Boolean(registration.hrNotRequired),
      financeName: registration.financeName,
      financeEmail: registration.financeEmail,
      financeNotRequired: Boolean(registration.financeNotRequired),
      additionalLicenses: registration.additionalLicenses || 0,
      licenseQuantity,
      gstin: registration.gstin || null,
      gstAddress: registration.gstAddress || registration.coupon?.gstAddress || null,
      couponCode: registration.coupon?.code || null,
      couponDiscount: discountAmount,
      subtotal,
      unitPrice,
      gstRate,
      gstAmount,
      totalAmount,
      total: totalAmount,
      paidDurationMonths,
      freeDurationMonths,
      totalDurationMonths,
      subscriptionStartsAt,
      subscriptionEndsAt,
      expectedExpiryDate: subscriptionEndsAt,
      promotionName: registration.promotionName || null,
      promoCode: registration.promoCode || null,
      onlinePaymentAvailable: onlinePaymentConfigured(),
      onlinePaymentMode,
      onlinePaymentKeyId: env.razorpayKeyId || null,
    });
  } catch (err) {
    next(err);
  }
}

async function revalidateRegistrationCouponAndPricing(registration) {
  const quantity = registration.licenseQuantity && registration.licenseQuantity > 0 ? registration.licenseQuantity : 10;
  const years = registration.paidDurationMonths ? Math.max(1, Math.round(registration.paidDurationMonths / 12)) : 1;

  if (!registration.couponId || !registration.coupon) {
    return { error: 'A valid coupon code is required before payment or workspace activation.' };
  }

  const couponErr = couponValidationError(registration.coupon, {
    companyName: registration.companyName,
    totalLicenses: quantity,
    requireCompanyMatch: true,
  });
  if (couponErr) {
    return { error: couponErr };
  }

  if (registration.coupon.companyName || registration.coupon.usageLimit === 1) {
    const activeClaim = await prisma.companyRegistration.findFirst({
      where: {
        couponId: registration.coupon.id,
        id: { not: registration.id },
        status: 'ACTIVE',
      },
      select: { id: true },
    });
    if (activeClaim) {
      return { error: 'This coupon has already been redeemed by an active organization.' };
    }
  }

  const defaultUnitPrice = await getRegistrationConfig('LICENSE_UNIT_PRICE', env.licenseUnitPrice || 5000);
  const defaultGstRate = await getRegistrationConfig('GST_RATE', env.gstRate || 0.18);
  const pricing = computePricing({
    quantity,
    unitPrice: registration.unitPrice != null ? Number(registration.unitPrice) : defaultUnitPrice,
    coupon: registration.coupon,
    gstRate: registration.gstRate != null ? Number(registration.gstRate) : (registration.gstEnabled === false ? 0 : defaultGstRate),
    years,
  });

  return { error: null, pricing, quantity, years };
}

export async function pricingPreview(req, res, next) {
  try {
    const actionToken = await resolveFinanceToken(req, res);
    if (!actionToken) return;
    const { registration } = actionToken;

    const { error: couponErr, pricing } = await revalidateRegistrationCouponAndPricing(registration);
    if (pricing) {
      return res.json({
        ...pricing,
        couponValid: !couponErr,
        couponCode: registration.coupon?.code || null,
        couponError: couponErr,
      });
    }

    const quantity = registration.licenseQuantity && registration.licenseQuantity > 0 ? registration.licenseQuantity : 10;
    const years = registration.paidDurationMonths ? Math.max(1, Math.round(registration.paidDurationMonths / 12)) : 1;
    const fallbackPricing = computePricing({
      quantity,
      unitPrice: registration.unitPrice != null ? Number(registration.unitPrice) : env.licenseUnitPrice,
      coupon: null,
      gstRate: registration.gstRate != null ? Number(registration.gstRate) : (registration.gstEnabled === false ? 0 : env.gstRate),
      years,
    });

    res.json({
      ...fallbackPricing,
      couponValid: false,
      couponCode: registration.coupon?.code || null,
      couponError: couponErr,
    });
  } catch (err) {
    next(err);
  }
}

async function commitCouponUsage(tx, coupon) {
  if (!coupon) return;
  await tx.coupon.updateMany({
    where: { id: coupon.id, timesUsed: coupon.timesUsed },
    data: { timesUsed: { increment: 1 } },
  });
}

export async function approve(req, res, next) {
  try {
    const actionToken = await resolveFinanceToken(req, res);
    if (!actionToken) return;
    const { registration } = actionToken;

    if (registration.status !== 'PENDING_FINANCE_REVIEW') {
      return res.status(409).json({ error: 'Registration is not pending Finance review' });
    }

    const preCheck = approveSchema.safeParse(req.body);
    if (preCheck.success && preCheck.data.paymentMethod === 'ONLINE') {
      return res.status(400).json({
        error: 'Online payments must be completed via Razorpay checkout. '
             + 'Use POST …/create-order followed by POST …/verify-payment instead.',
      });
    }

    const parsed = approveSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }

    const reval = await revalidateRegistrationCouponAndPricing(registration);
    if (reval.error) {
      return res.status(400).json({ error: reval.error });
    }

    // Only CHEQUE payments reach this code path now
    const paymentReference = `CHQ-PENDING-${Date.now().toString(36).toUpperCase()}`;

    await prisma.companyRegistration.update({
      where: { id: registration.id },
      data: {
        paymentMethod: 'CHEQUE',
        paymentReference,
        discountAmount: reval.pricing.discountAmount,
        subtotalAmount: reval.pricing.subtotal,
        gstAmount: reval.pricing.gstAmount,
        totalAmount: reval.pricing.total,
        status: 'PENDING_CHEQUE_CONFIRMATION',
        financeApprovedAt: new Date(),
      },
    });

    const updated = await prisma.companyRegistration.findUnique({ where: { id: registration.id } });
    await notifyStakeholders({
      registration: updated,
      event: 'FINANCE_APPROVED_CHEQUE',
      subject: `Finance Awaiting Cheque: ${registration.companyName}`,
      message: `Finance has reviewed pricing for ${registration.companyName} and marked it pending cheque confirmation.`,
      actionRole: 'FINANCE',
      actionUrl: `${env.frontendOrigin}/finance/registrations/${req.params.token}`,
    });

    return res.json({ status: 'PENDING_CHEQUE_CONFIRMATION', paymentReference });
  } catch (err) {
    next(err);
  }
}

export async function confirmCheque(req, res, next) {
  try {
    const actionToken = await resolveFinanceToken(req, res);
    if (!actionToken) return;
    const { registration } = actionToken;
    if (registration.status !== 'PENDING_CHEQUE_CONFIRMATION') {
      return res.status(409).json({ error: 'Registration is not awaiting cheque confirmation' });
    }

    const parsed = confirmChequeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const data = parsed.data;

    // Independently revalidate coupon before activating workspace via cheque
    const reval = await revalidateRegistrationCouponAndPricing(registration);
    if (reval.error) {
      return res.status(400).json({ error: reval.error });
    }

    // Ensure registration totals match server-verified coupon calculation
    await prisma.companyRegistration.update({
      where: { id: registration.id },
      data: {
        discountAmount: reval.pricing.discountAmount,
        subtotalAmount: reval.pricing.subtotal,
        gstAmount: reval.pricing.gstAmount,
        totalAmount: reval.pricing.total,
      },
    });

    // Automatic Tenant Activation upon Cheque Confirmation
    const activationResult = await activateTenantFromRegistration({
      registrationId: registration.id,
      paymentMethod: 'CHEQUE',
      paymentReference: data.transactionId,
      transactionId: data.transactionId,
      performedBy: 'FINANCE',
    });

    await prisma.companyRegistration.update({
      where: { id: registration.id },
      data: {
        chequeNumber: data.chequeNumber,
        chequeDate: data.chequeDate,
      },
    });

    res.json({
      status: 'ACTIVE',
      tenantId: activationResult.tenant?.id,
      message: 'Cheque payment confirmed and tenant activated successfully!',
    });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Razorpay — Create Order
// POST /api/finance/registrations/:token/create-order
// ─────────────────────────────────────────────────────────────────────────────

export async function createOrder(req, res, next) {
  try {
    const actionToken = await resolveFinanceToken(req, res);
    if (!actionToken) return;
    const { registration } = actionToken;

    if (registration.status !== 'PENDING_FINANCE_REVIEW') {
      return res.status(409).json({ error: 'Registration is not pending Finance review' });
    }

    // Server-authoritative coupon revalidation & pricing calculation
    const reval = await revalidateRegistrationCouponAndPricing(registration);
    if (reval.error) {
      return res.status(400).json({ error: reval.error });
    }
    const { pricing, quantity } = reval;

    // Keep persisted amounts aligned with server-verified coupon pricing
    await prisma.companyRegistration.update({
      where: { id: registration.id },
      data: {
        discountAmount: pricing.discountAmount,
        subtotalAmount: pricing.subtotal,
        gstAmount: pricing.gstAmount,
        totalAmount: pricing.total,
      },
    });

    const amountInPaise = Math.round(pricing.total * 100);
    const receipt = `reg-${registration.id.slice(-8)}-${Date.now().toString(36)}`;
    const razorpay = getRazorpay();

    let order = null;
    // Check if an uncaptured order already exists for this registration with identical amount
    if (registration.razorpayOrderId) {
      try {
        const existingOrder = await razorpay.orders.fetch(registration.razorpayOrderId);
        if (existingOrder && existingOrder.status === 'created' && existingOrder.amount === amountInPaise) {
          order = existingOrder;
        }
      } catch (_) {
        // Fallback to creating a new order
      }
    }

    if (!order) {
      order = await razorpay.orders.create({
        amount: amountInPaise,
        currency: 'INR',
        receipt,
        notes: {
          registrationId: registration.id,
          companyName: registration.companyName,
          licenseQuantity: String(quantity),
        },
      });

      await prisma.companyRegistration.update({
        where: { id: registration.id },
        data: {
          razorpayOrderId: order.id,
          paymentReference: order.id,
        },
      });
    }

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: env.razorpayKeyId,
      mode: env.razorpayKeyId.startsWith('rzp_test_') ? 'test' : 'live',
    });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Razorpay — Verify Payment & Automatically Activate Tenant
// POST /api/finance/registrations/:token/verify-payment
// ─────────────────────────────────────────────────────────────────────────────

export async function verifyPayment(req, res, next) {
  try {
    const actionToken = await resolveFinanceToken(req, res, { allowActive: true });
    if (!actionToken) return;
    const { registration } = actionToken;

    const parsed = verifyPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const data = parsed.data;

    // Idempotent return if already activated with this payment
    if (registration.status === 'ACTIVE') {
      if (
        registration.razorpayPaymentId === data.razorpay_payment_id ||
        registration.transactionId === data.razorpay_payment_id ||
        registration.paymentReference === data.razorpay_order_id
      ) {
        return res.json({
          status: 'ACTIVE',
          alreadyActive: true,
          paymentReference: data.razorpay_order_id,
          transactionId: data.razorpay_payment_id,
          message: 'Payment already verified and tenant active!',
        });
      }
      return res.status(409).json({ error: 'This registration has already been activated' });
    }

    if (registration.status !== 'PENDING_FINANCE_REVIEW') {
      return res.status(409).json({ error: 'Registration is not pending Finance review' });
    }

    // ── 1. Cryptographic signature verification ──
    const expectedSig = crypto
      .createHmac('sha256', env.razorpayKeySecret)
      .update(`${data.razorpay_order_id}|${data.razorpay_payment_id}`)
      .digest('hex');

    if (expectedSig !== data.razorpay_signature) {
      return res.status(400).json({ error: 'Payment verification failed — signature mismatch' });
    }

    // ── 2. Independently revalidate coupon & recompute server-authoritative pricing ──
    const reval = await revalidateRegistrationCouponAndPricing(registration);
    if (reval.error) {
      return res.status(400).json({ error: reval.error });
    }
    const { pricing } = reval;

    // ── 3. Cross-check Razorpay order amount & registration ownership ──
    const razorpay = getRazorpay();
    const order = await razorpay.orders.fetch(data.razorpay_order_id);
    const expectedPaise = Math.round(pricing.total * 100);

    if (order.amount !== expectedPaise) {
      return res.status(400).json({
        error: `Amount mismatch: Razorpay order is ₹${(order.amount / 100).toFixed(2)} but server pricing is ₹${pricing.total.toFixed(2)}`,
      });
    }

    if (order.notes?.registrationId && order.notes.registrationId !== registration.id) {
      return res.status(400).json({
        error: 'Order does not belong to this company registration',
      });
    }

    if (registration.razorpayOrderId && registration.razorpayOrderId !== data.razorpay_order_id) {
      return res.status(400).json({
        error: `Order ID mismatch: expected ${registration.razorpayOrderId} but received ${data.razorpay_order_id}`,
      });
    }

    // ── 4. Atomic duplicate-payment guard & update registration ──
    const paymentLock = await prisma.companyRegistration.updateMany({
      where: {
        id: registration.id,
        status: { not: 'ACTIVE' },
        paymentStatus: { not: 'PAID' },
      },
      data: {
        paymentMethod: 'ONLINE',
        paymentReference: data.razorpay_order_id,
        transactionId: data.razorpay_payment_id,
        razorpayOrderId: data.razorpay_order_id,
        razorpayPaymentId: data.razorpay_payment_id,
        razorpaySignature: data.razorpay_signature,
        discountAmount: pricing.discountAmount,
        subtotalAmount: pricing.subtotal,
        gstAmount: pricing.gstAmount,
        totalAmount: pricing.total,
        paymentVerifiedAt: new Date(),
        financeApprovedAt: new Date(),
      },
    });
    if (paymentLock.count === 0) {
      return res.status(409).json({
        error: 'Payment has already been processed for this registration.',
        code: 'ALREADY_PAID',
      });
    }

    // ── 5. Automatic Tenant Activation upon Verified Payment ──
    const activationResult = await activateTenantFromRegistration({
      registrationId: registration.id,
      paymentMethod: 'ONLINE',
      paymentReference: data.razorpay_order_id,
      transactionId: data.razorpay_payment_id,
      performedBy: 'FINANCE',
    });

    res.json({
      status: 'ACTIVE',
      tenantId: activationResult.tenant?.id,
      paymentReference: data.razorpay_order_id,
      transactionId: data.razorpay_payment_id,
      message: 'Payment verified and tenant activated successfully!',
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/finance/registrations/:token/resend-link
 * Issues a fresh payment/activation token for an expired or uncompleted token
 * and dispatches the email to the authorized recipient (Finance or CMD).
 */
export async function resendTokenPaymentLink(req, res, next) {
  try {
    const parsedParams = tokenParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid link parameter', details: parsedParams.error.issues });
    }
    const existingToken = await findActionToken(parsedParams.data.token, 'FINANCE');
    if (!existingToken) {
      return res.status(404).json({ error: 'Invalid payment link.' });
    }

    const reg = existingToken.registration;
    if (reg.status === 'ACTIVE' || reg.paymentStatus === 'PAID') {
      return res.status(409).json({
        error: 'This workspace is already active and payment has already been completed.',
        code: 'ALREADY_PAID',
      });
    }

    const result = await reissueAndSendPaymentLink(reg);

    return res.json({
      sent: result.mail.status !== 'FAILED',
      recipientMasked: result.recipientMasked,
      expiresAt: result.expiresAt,
      message: `A fresh payment and activation link has been sent to ${result.recipientMasked}.`,
    });
  } catch (err) {
    next(err);
  }
}
