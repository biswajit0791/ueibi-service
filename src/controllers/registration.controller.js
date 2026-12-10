import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma.js';

/** The caller's address, honouring the proxy header app.js already trusts. */
function ipOfRequest(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || null;
}
import { env } from '../config/env.js';
import { domainMatchesEmail, normalizeDomain } from '../lib/domain.js';
import { generateOtp, hashOtp, verifyOtpHash } from '../lib/otp.js';
import { generateRawToken, hashToken } from '../lib/tokens.js';
import { generateTenantCode } from '../lib/slug.js';
import { notifyStakeholders } from '../lib/notify.js';
import { sendMail } from '../lib/mailer.js';
import { renderOtpEmail } from '../lib/emailTemplates.js';
import { sendRegistrationPaymentEmail, reissueAndSendPaymentLink } from '../lib/paymentActivationMail.js';
import { syncRegistrationMetadata } from '../lib/companyBillingMetadata.js';
import { computePricing, couponValidationError } from '../lib/pricing.js';
import { storageService } from '../services/storage/storage.service.js';
import { buildUniqueFilename } from '../services/storage/storageKeys.js';
import { getRegistrationConfig } from '../services/registrationConfig.service.js';
import { computeRegistrationPricing, calculateLicenceBreakdown } from '../services/licenceCalculation.service.js';
import {
  validateDomainSyntax,
  validateSubdomainSyntax,
  validateCompanyName,
  checkDomainMxRecords,
  validateOfficialEmailMatch,
} from '../lib/mouValidation.js';
import {
  otpRequestSchema,
  otpVerifySchema,
  registrationSchema,
  validateDomainSchema,
  validateSubdomainSchema,
  validateOfficialEmailSchema,
  publicPricingPreviewSchema,
  validateCouponSchema,
  saveDraftSchema,
  resendPaymentLinkSchema,
} from '../validations/registration.schema.js';

async function resolveDraftRegistrationId(draftToken) {
  if (!draftToken) return undefined;
  const draft = await prisma.registrationDraft.findUnique({
    where: { draftToken },
    select: { registrationId: true },
  });
  return draft?.registrationId || undefined;
}

async function lookupCoupon(couponCode, context = {}) {
  if (!couponCode || !String(couponCode).trim()) {
    return { coupon: null, error: 'Coupon code is required.' };
  }
  const cleanCode = String(couponCode).trim();

  const coupon = await prisma.coupon.findFirst({
    where: {
      OR: [
        { code: { equals: cleanCode, mode: 'insensitive' } },
        { offerReference: { equals: cleanCode, mode: 'insensitive' } },
      ],
    },
    include: {
      salesRep: {
        select: { id: true, name: true, email: true, designation: true, role: true, status: true, isDeleted: true },
      },
    },
  });

  const error = couponValidationError(coupon, {
    ...context,
    requireCompanyMatch: true,
  });
  if (error) {
    return { coupon: null, error };
  }

  // Prevent cross-tenant / cross-registration replay of single-use / company-specific coupons
  if (coupon.companyName || coupon.usageLimit === 1) {
    const existingClaim = await prisma.companyRegistration.findFirst({
      where: {
        couponId: coupon.id,
        status: { in: ['ACTIVE', 'PENDING_FINANCE_REVIEW', 'PENDING_CHEQUE_CONFIRMATION'] },
        ...(context.excludeRegistrationId ? { id: { not: context.excludeRegistrationId } } : {}),
      },
      select: { id: true, status: true, companyName: true },
    });
    if (existingClaim) {
      return {
        coupon: null,
        error:
          existingClaim.status === 'ACTIVE'
            ? 'This coupon has already been redeemed by an active organization.'
            : 'This coupon is already reserved for another pending organization registration.',
      };
    }
  }

  return { coupon, error: null };
}

async function evaluateCouponAndPricing(payload) {
  const {
    draftToken,
    companyName,
    cmdEmail,
    hrEmail,
    hrNotRequired,
    financeEmail,
    financeNotRequired,
    additionalLicenses,
    licenseQuantity,
    subscriptionYears,
    gstEnabled,
    autoPopulateFromCoupon,
    couponCode,
    promoCode,
  } = payload;

  const excludeRegistrationId = await resolveDraftRegistrationId(draftToken);
  const preBreakdown = calculateLicenceBreakdown({
    cmdEmail,
    hrEmail,
    hrNotRequired,
    financeEmail,
    financeNotRequired,
    additionalLicenses,
    licenseQuantity,
  });

  let effectiveLicenseQty = licenseQuantity;
  let effectiveAdditionalLicenses = additionalLicenses;
  let effectiveYears = subscriptionYears || 1;
  let coupon = null;
  let couponError = null;
  let appliedOverrides = null;

  if (couponCode && String(couponCode).trim()) {
    const lookupCtx = autoPopulateFromCoupon
      ? { companyName, excludeRegistrationId }
      : { companyName, totalLicenses: preBreakdown.totalLicenses, excludeRegistrationId };

    const resLookup = await lookupCoupon(couponCode, lookupCtx);
    coupon = resLookup.coupon;
    couponError = resLookup.error;

    if (coupon) {
      if (autoPopulateFromCoupon && coupon.totalLicenses && coupon.totalLicenses > 0) {
        if (coupon.totalLicenses < preBreakdown.stakeholdersCount) {
          couponError = `This coupon is for ${coupon.totalLicenses} license(s), but you registered ${preBreakdown.stakeholdersCount} unique stakeholder accounts.`;
          coupon = null;
        } else {
          effectiveLicenseQty = coupon.totalLicenses;
          effectiveAdditionalLicenses = undefined;
        }
      }
      if (coupon && coupon.subscriptionYears && coupon.subscriptionYears > 0) {
        effectiveYears = coupon.subscriptionYears;
      }
      if (coupon && autoPopulateFromCoupon) {
        appliedOverrides = {
          licenseQuantity: coupon.totalLicenses || null,
          subscriptionYears: coupon.subscriptionYears || null,
          gstAddress: coupon.gstAddress || null,
        };
      }
    }
  } else {
    couponError = 'Coupon code is required before workspace activation.';
  }

  const [minQty, maxQty] = await Promise.all([
    getRegistrationConfig('MIN_LICENSE_QUANTITY', 1),
    getRegistrationConfig('MAX_LICENSE_QUANTITY', 10000),
  ]);

  const pricing = await computeRegistrationPricing(
    {
      cmdEmail,
      hrEmail,
      hrNotRequired,
      financeEmail,
      financeNotRequired,
      additionalLicenses: effectiveAdditionalLicenses,
      licenseQuantity: effectiveLicenseQty,
    },
    {
      coupon,
      promoCode,
      subscriptionYears: effectiveYears,
      gstEnabled,
    }
  );

  return {
    ...pricing,
    appliedOverrides,
    valid: Boolean(coupon),
    couponValid: Boolean(coupon),
    couponRequired: true,
    couponCode: coupon?.code || (couponCode ? String(couponCode).trim().toUpperCase() : null),
    coupon: coupon
      ? {
          id: coupon.id,
          code: coupon.code,
          discountType: coupon.discountType,
          discountValue: Number(coupon.discountValue),
          bdmName: coupon.salesRep?.name || coupon.bdmName || null,
          salesRepId: coupon.salesRepId || null,
          companyName: coupon.companyName || null,
          city: coupon.city || null,
          cityId: coupon.cityId || null,
          totalLicenses: coupon.totalLicenses || null,
          subscriptionYears: coupon.subscriptionYears || null,
          promoMonths: coupon.promoMonths || 0,
          gstAddress: coupon.gstAddress || null,
        }
      : null,
    error: couponError,
    couponError,
    minQuantity: minQty,
    maxQuantity: maxQty,
  };
}

/**
 * Public pricing and coupon preview for CMD during MOU registration (Step 3).
 */
export async function getPublicPricingPreview(req, res, next) {
  try {
    const parsed = publicPricingPreviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const result = await evaluateCouponAndPricing(parsed.data);

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.json(result);
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

/**
 * Real-time AJAX coupon validation for MOU registration (Step 3).
 */
export async function validateRegistrationCoupon(req, res, next) {
  try {
    const parsed = validateCouponSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        valid: false,
        couponValid: false,
        error: parsed.error.issues?.[0]?.message || 'Coupon code is required.',
      });
    }
    const result = await evaluateCouponAndPricing({
      ...parsed.data,
      autoPopulateFromCoupon: parsed.data.autoPopulateFromCoupon !== false,
    });

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.json(result);
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

/**
 * Real-time AJAX validation for company domain.
 * Validates syntax, normalization, MX records, and checks existing registrations.
 */
export async function validateCompanyDomain(req, res, next) {
  try {
    const parsed = validateDomainSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        valid: false,
        error: 'Validation failed',
        details: parsed.error.issues,
      });
    }

    const { domainName, companyName, draftToken } = parsed.data;

    // Validate domain syntax, reserved TLDs, and public webmail providers
    const domainCheck = validateDomainSyntax(domainName);
    if (!domainCheck.valid) {
      return res.status(400).json({
        valid: false,
        status: 'INVALID',
        field: 'domainName',
        error: domainCheck.message,
      });
    }

    const normalizedDomain = domainCheck.normalizedDomain;

    // If companyName is provided, also validate company name rules
    if (companyName) {
      const companyCheck = validateCompanyName(companyName);
      if (!companyCheck.valid) {
        return res.status(400).json({
          valid: false,
          status: 'INVALID',
          field: 'companyName',
          error: companyCheck.message,
        });
      }
    }

    let ownDraftRegId = null;
    if (draftToken) {
      const d = await prisma.registrationDraft.findUnique({ where: { draftToken } }).catch(() => null);
      if (d?.registrationId) ownDraftRegId = d.registrationId;
    }

    // Check if domain is already registered in CompanyRegistration or active Tenant
    const [existingReg, existingTenant] = await Promise.all([
      prisma.companyRegistration.findFirst({
        where: {
          domainName: { equals: normalizedDomain, mode: 'insensitive' },
          ...(ownDraftRegId ? { id: { not: ownDraftRegId } } : {}),
        },
        select: { id: true },
      }),
      prisma.tenant.findFirst({
        where: { domainName: { equals: normalizedDomain, mode: 'insensitive' } },
        select: { id: true },
      }),
    ]);

    if (existingReg || existingTenant) {
      return res.status(409).json({
        valid: false,
        status: 'ALREADY_EXISTS',
        field: 'domainName',
        error: `Already Exists — Domain "${normalizedDomain}" is already registered.`,
      });
    }

    // Check DNS MX / A / AAAA records
    const dnsResult = await checkDomainMxRecords(normalizedDomain);
    if (!dnsResult.valid) {
      return res.status(400).json({
        valid: false,
        status: 'INVALID',
        field: 'domainName',
        error: dnsResult.message,
      });
    }

    return res.json({
      valid: true,
      status: 'AVAILABLE',
      domainName: normalizedDomain,
      mxVerified: dnsResult.hasMx,
      message: 'Available',
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

/**
 * Real-time AJAX validation for workspace subdomain uniqueness across all tenants.
 */
export async function validateSubdomain(req, res, next) {
  try {
    const parsed = validateSubdomainSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        valid: false,
        status: 'INVALID',
        error: 'Validation failed',
        details: parsed.error.issues,
      });
    }

    const { subdomain, draftToken } = parsed.data;
    if (!subdomain || !String(subdomain).trim()) {
      return res.json({
        valid: true,
        status: 'IDLE',
        subdomain: null,
        message: '',
      });
    }

    const check = validateSubdomainSyntax(subdomain);
    if (!check.valid) {
      return res.status(400).json({
        valid: false,
        status: 'INVALID',
        field: 'subdomain',
        error: check.message,
      });
    }

    const cleanSub = check.normalizedSubdomain;
    let ownDraftRegId = null;
    if (draftToken) {
      const d = await prisma.registrationDraft.findUnique({ where: { draftToken } }).catch(() => null);
      if (d?.registrationId) ownDraftRegId = d.registrationId;
    }

    const [existingTenant, existingReg] = await Promise.all([
      prisma.tenant.findFirst({
        where: {
          OR: [
            { subdomain: { equals: cleanSub, mode: 'insensitive' } },
            { tenantCode: { equals: cleanSub, mode: 'insensitive' } },
          ],
        },
        select: { id: true },
      }),
      prisma.companyRegistration.findFirst({
        where: {
          subdomain: { equals: cleanSub, mode: 'insensitive' },
          ...(ownDraftRegId ? { id: { not: ownDraftRegId } } : {}),
        },
        select: { id: true },
      }),
    ]);

    if (existingTenant || existingReg) {
      return res.status(409).json({
        valid: false,
        status: 'ALREADY_EXISTS',
        field: 'subdomain',
        error: `Already Exists — Subdomain "${cleanSub}" is already taken.`,
      });
    }

    return res.json({
      valid: true,
      status: 'AVAILABLE',
      subdomain: cleanSub,
      message: `Available — "${cleanSub}" is available.`,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

/**
 * Real-time AJAX validation for official CMD / HR / Finance email.
 * Strictly verifies domain match with the Step 1 company domain and checks existing accounts.
 */
export async function validateOfficialEmail(req, res, next) {
  try {
    const parsed = validateOfficialEmailSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        valid: false,
        error: 'Validation failed',
        details: parsed.error.issues,
      });
    }

    const { email, domainName, draftToken } = parsed.data;

    const emailCheck = validateOfficialEmailMatch(email, domainName);
    if (!emailCheck.valid) {
      return res.status(400).json({
        valid: false,
        field: 'email',
        error: emailCheck.message,
      });
    }

    const normalizedEmail = emailCheck.email;

    let ownDraftRegId = null;
    if (draftToken) {
      const d = await prisma.registrationDraft.findUnique({ where: { draftToken } }).catch(() => null);
      if (d?.registrationId) ownDraftRegId = d.registrationId;
    }

    // Check existing registration or existing active tenant user
    const [existingReg, existingUser] = await Promise.all([
      prisma.companyRegistration.findFirst({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          ...(ownDraftRegId ? { id: { not: ownDraftRegId } } : {}),
        },
      }),
      prisma.tenantUser.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      }),
    ]);

    if (existingReg || existingUser) {
      return res.status(409).json({
        valid: false,
        field: 'email',
        error: 'An account with this email address already exists in Karyam. Please sign in or use another company email.',
      });
    }

    return res.json({
      valid: true,
      email: normalizedEmail,
      message: 'Valid company email address.',
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

/**
 * Public registration & OTP security settings for signup flow.
 */
export async function getPublicRegistrationSettings(req, res, next) {
  try {
    const [
      otpTtlMinutes,
      otpLength,
      otpMaxAttempts,
      otpCooldownSecs,
      otpMaxResendAttempts,
      unitPrice,
      currency,
      gstRate,
      taxEnabled,
      taxDisplayName,
      taxCalculationMethod,
      minQty,
      maxQty,
      durations,
    ] = await Promise.all([
      getRegistrationConfig('OTP_TTL_MINUTES', 10),
      getRegistrationConfig('OTP_LENGTH', 6),
      getRegistrationConfig('OTP_MAX_ATTEMPTS', 5),
      getRegistrationConfig('OTP_RESEND_COOLDOWN_SECONDS', 60),
      getRegistrationConfig('OTP_MAX_RESEND_ATTEMPTS', 3),
      getRegistrationConfig('LICENSE_UNIT_PRICE', 3999),
      getRegistrationConfig('CURRENCY', 'INR'),
      getRegistrationConfig('GST_RATE', 0.18),
      getRegistrationConfig('TAX_ENABLED', true),
      getRegistrationConfig('TAX_DISPLAY_NAME', 'GST'),
      getRegistrationConfig('TAX_CALCULATION_METHOD', 'EXCLUSIVE'),
      getRegistrationConfig('MIN_LICENSE_QUANTITY', 1),
      getRegistrationConfig('MAX_LICENSE_QUANTITY', 10000),
      prisma.subscriptionDurationMaster.findMany({
        where: { isActive: true },
        orderBy: { displayOrder: 'asc' },
        select: { id: true, name: true, years: true, months: true, displayOrder: true },
      }),
    ]);

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    res.json({
      otpTtlMinutes: Number(otpTtlMinutes) || 10,
      otpLength: Number(otpLength) || 6,
      otpMaxAttempts: Number(otpMaxAttempts) || 5,
      otpResendCooldownSeconds: Number(otpCooldownSecs) || 60,
      otpMaxResendAttempts: Number(otpMaxResendAttempts) || 3,
      unitPrice: Number(unitPrice),
      licenseUnitPrice: Number(unitPrice),
      currency: currency || 'INR',
      gstRate: Number(gstRate) || 0.18,
      taxEnabled: Boolean(taxEnabled),
      taxDisplayName: taxDisplayName || 'GST',
      taxCalculationMethod: taxCalculationMethod || 'EXCLUSIVE',
      minQuantity: Number(minQty) || 1,
      maxQuantity: Number(maxQty) || 10000,
      durations,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

export async function requestOtp(req, res, next) {
  try {
    const parsed = otpRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { email, domainName } = parsed.data;

    const domainSyntax = validateDomainSyntax(domainName);
    if (!domainSyntax.valid) {
      return res.status(400).json({ error: domainSyntax.message, field: 'domainName' });
    }
    const cleanDomain = domainSyntax.normalizedDomain;

    const emailMatch = validateOfficialEmailMatch(email, cleanDomain);
    if (!emailMatch.valid) {
      return res.status(400).json({
        error: emailMatch.message,
      });
    }

    const [existingReg, existingUser, existingTenantDomain, existingRegDomain] = await Promise.all([
      prisma.companyRegistration.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
      }),
      prisma.tenantUser.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
      }),
      prisma.tenant.findFirst({
        where: { domainName: { equals: cleanDomain, mode: 'insensitive' } },
        select: { id: true },
      }),
      prisma.companyRegistration.findFirst({
        where: { domainName: { equals: cleanDomain, mode: 'insensitive' } },
        select: { id: true },
      }),
    ]);

    if (existingTenantDomain || existingRegDomain) {
      return res.status(409).json({
        error: `Already Exists — Domain "${cleanDomain}" is already registered.`,
        field: 'domainName',
      });
    }
    if (existingReg || existingUser) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    // Dynamic OTP security parameters from Platform Owner configuration
    const [otpTtlMinutes, otpLength, otpMaxAttempts, otpCooldownSecs, otpMaxResendAttempts] = await Promise.all([
      getRegistrationConfig('OTP_TTL_MINUTES', 10),
      getRegistrationConfig('OTP_LENGTH', 6),
      getRegistrationConfig('OTP_MAX_ATTEMPTS', 5),
      getRegistrationConfig('OTP_RESEND_COOLDOWN_SECONDS', 60),
      getRegistrationConfig('OTP_MAX_RESEND_ATTEMPTS', 3),
    ]);

    // Check existing pending challenge
    const latestChallenge = await prisma.emailVerification.findFirst({
      where: {
        email: { equals: email, mode: 'insensitive' },
        consumedAt: null,
        verifiedAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    let resendCount = 0;
    if (latestChallenge) {
      const isStillActive = latestChallenge.otpExpiresAt.getTime() > Date.now();
      if (isStillActive) {
        // Enforce resend cooldown
        const referenceTime = latestChallenge.lastResentAt || latestChallenge.createdAt;
        const elapsedSecs = Math.floor((Date.now() - referenceTime.getTime()) / 1000);
        if (elapsedSecs < otpCooldownSecs) {
          const remaining = otpCooldownSecs - elapsedSecs;
          return res.status(429).json({
            error: `Please wait ${remaining} second${remaining === 1 ? '' : 's'} before requesting another OTP.`,
            remainingSeconds: remaining,
            cooldownSeconds: otpCooldownSecs,
          });
        }

        // Enforce max resend attempts
        if ((latestChallenge.resendAttempts || 0) >= otpMaxResendAttempts) {
          return res.status(429).json({
            error: `Maximum OTP resend limit (${otpMaxResendAttempts}) reached for this verification session. Please wait for the OTP to expire.`,
            maxResendReached: true,
            maxResendAttempts: otpMaxResendAttempts,
          });
        }
        resendCount = (latestChallenge.resendAttempts || 0) + 1;
      }

      // Invalidate the previous active challenge so old code cannot be used
      await prisma.emailVerification.update({
        where: { id: latestChallenge.id },
        data: { consumedAt: new Date() },
      });
    }

    // Generate dynamic OTP of configured length
    const otp = generateOtp(otpLength);
    const otpExpiresAt = new Date(Date.now() + otpTtlMinutes * 60 * 1000);

    await prisma.emailVerification.create({
      data: {
        email,
        domainName: normalizeDomain(domainName),
        otpHash: hashOtp(otp),
        otpExpiresAt,
        resendAttempts: resendCount,
        lastResentAt: new Date(),
      },
    });

    // Prominently print OTP to console so developers and admins can view it in terminal / PM2 logs
    console.log('\n======================================================');
    console.log(`🔑 [AUTH/OTP] Generated Registration OTP`);
    console.log(`📧 Recipient  : ${email}`);
    console.log(`🔐 OTP Code   : >>> ${otp} <<< (${otpLength} digits)`);
    console.log(`⏱️  Expires    : In ${otpTtlMinutes} minutes (${otpExpiresAt.toISOString()})`);
    console.log(`🔄 Resend #   : ${resendCount} of ${otpMaxResendAttempts}`);
    console.log('======================================================\n');

    const mailResult = await sendMail({
      to: email,
      subject: 'Your UEIBI verification code',
      text: `Your verification code is ${otp}. It expires in ${otpTtlMinutes} minutes.`,
      html: renderOtpEmail({ code: otp, expiresMinutes: otpTtlMinutes }),
      event: 'OTP_REQUESTED',
    });

    if (mailResult?.status === 'FAILED') {
      console.warn(`[AUTH/OTP] ⚠️ Email delivery failed for ${email}. OTP is printed above in console: ${otp}`);
    }

    res.json({
      message: `OTP sent. Code expires in ${otpTtlMinutes} minutes.`,
      expiresInSeconds: otpTtlMinutes * 60,
      otpTtlMinutes,
      otpLength,
      cooldownSeconds: otpCooldownSecs,
      resendAttempts: resendCount,
      maxResendAttempts: otpMaxResendAttempts,
      ...(process.env.NODE_ENV !== 'production' || process.env.EXPOSE_OTP === 'true' || mailResult?.status === 'FAILED' ? { otp } : {}),
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

export async function verifyOtp(req, res, next) {
  try {
    const parsed = otpVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { email, otp } = parsed.data;

    const challenge = await prisma.emailVerification.findFirst({
      where: {
        email: { equals: email, mode: 'insensitive' },
        consumedAt: null,
        verifiedAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!challenge) {
      return res.status(400).json({ error: 'No pending OTP verification found for this email. Please request an OTP first.' });
    }

    if (challenge.otpExpiresAt.getTime() < Date.now()) {
      await prisma.emailVerification.update({
        where: { id: challenge.id },
        data: { consumedAt: new Date() },
      });
      return res.status(400).json({ error: 'OTP has expired. Please request a new verification code.', expired: true });
    }

    const otpMaxAttempts = await getRegistrationConfig('OTP_MAX_ATTEMPTS', 5);

    if (challenge.attempts >= otpMaxAttempts) {
      await prisma.emailVerification.update({
        where: { id: challenge.id },
        data: { consumedAt: new Date() },
      });
      return res.status(429).json({
        error: `Too many incorrect attempts (${otpMaxAttempts}). This verification code has been locked. Please request a new OTP.`,
        locked: true,
      });
    }

    if (!verifyOtpHash(otp, challenge.otpHash)) {
      const newAttempts = challenge.attempts + 1;
      const isLocked = newAttempts >= otpMaxAttempts;
      await prisma.emailVerification.update({
        where: { id: challenge.id },
        data: {
          attempts: { increment: 1 },
          ...(isLocked ? { consumedAt: new Date() } : {}),
        },
      });

      if (isLocked) {
        return res.status(429).json({
          error: `Incorrect OTP. Maximum attempts (${otpMaxAttempts}) reached. This code is now locked. Please request a new OTP.`,
          locked: true,
          attemptsLeft: 0,
        });
      }

      const remaining = otpMaxAttempts - newAttempts;
      return res.status(400).json({
        error: `Incorrect OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
        attemptsLeft: remaining,
      });
    }

    // Successful verification
    const verificationToken = generateRawToken();
    await prisma.emailVerification.update({
      where: { id: challenge.id },
      data: {
        verifiedAt: new Date(),
        verificationToken,
        verificationTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour validity
      },
    });

    res.json({
      valid: true,
      message: 'Email verified successfully.',
      verificationToken,
      expiresInSeconds: 60 * 60,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

async function resolveValidEmailVerification(email, verificationToken, allowConsumed = false) {
  if (!email || !verificationToken) {
    return { valid: false, challenge: null };
  }
  const challenge = await prisma.emailVerification.findFirst({
    where: {
      email: { equals: email.trim().toLowerCase(), mode: 'insensitive' },
      verificationToken,
      verifiedAt: { not: null },
    },
  });
  const valid = Boolean(
    challenge &&
    challenge.verificationTokenExpiresAt &&
    challenge.verificationTokenExpiresAt.getTime() > Date.now() &&
    (!challenge.consumedAt || allowConsumed)
  );
  return { valid, challenge };
}

export async function saveRegistrationDraft(req, res, next) {
  try {
    const parsed = saveDraftSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const d = parsed.data;
    const domainCheck = validateDomainSyntax(d.domainName);
    if (!domainCheck.valid) {
      return res.status(400).json({ error: domainCheck.message, field: 'domainName' });
    }
    const normalizedDomain = domainCheck.normalizedDomain;

    const subCheck = validateSubdomainSyntax(d.subdomain);
    if (!subCheck.valid) {
      return res.status(400).json({ error: subCheck.message, field: 'subdomain' });
    }
    const cleanSub = subCheck.normalizedSubdomain;

    let existingDraft = null;
    if (d.draftToken) {
      existingDraft = await prisma.registrationDraft.findUnique({ where: { draftToken: d.draftToken } });
    }
    const ownRegId = existingDraft?.registrationId || null;

    const [domainTenant, domainReg] = await Promise.all([
      prisma.tenant.findFirst({
        where: { domainName: { equals: normalizedDomain, mode: 'insensitive' } },
        select: { id: true },
      }),
      prisma.companyRegistration.findFirst({
        where: {
          domainName: { equals: normalizedDomain, mode: 'insensitive' },
          ...(ownRegId ? { id: { not: ownRegId } } : {}),
        },
        select: { id: true },
      }),
    ]);
    if (domainTenant || domainReg) {
      return res.status(409).json({
        error: `Already Exists — Domain "${normalizedDomain}" is already registered.`,
        field: 'domainName',
      });
    }

    if (cleanSub) {
      const [subTenant, subReg] = await Promise.all([
        prisma.tenant.findFirst({
          where: {
            OR: [
              { subdomain: { equals: cleanSub, mode: 'insensitive' } },
              { tenantCode: { equals: cleanSub, mode: 'insensitive' } },
            ],
          },
          select: { id: true },
        }),
        prisma.companyRegistration.findFirst({
          where: {
            subdomain: { equals: cleanSub, mode: 'insensitive' },
            ...(ownRegId ? { id: { not: ownRegId } } : {}),
          },
          select: { id: true },
        }),
      ]);
      if (subTenant || subReg) {
        return res.status(409).json({
          error: `Already Exists — Subdomain "${cleanSub}" is already taken.`,
          field: 'subdomain',
        });
      }
    }

    // Validate HR & Finance department contacts if Step >= 2
    if (d.currentStep >= 2) {
      const cmdEmailClean = (d.email || '').trim().toLowerCase();
      if (!d.hrNotRequired && d.hrEmail) {
        const hrMatch = validateOfficialEmailMatch(d.hrEmail, normalizedDomain);
        if (!hrMatch.valid) {
          return res.status(400).json({ error: `HR Email: ${hrMatch.message}`, field: 'hrEmail' });
        }
        if (hrMatch.email === cmdEmailClean) {
          return res.status(400).json({ error: 'HR email cannot be the same as CMD official email. Select "Not Required / CMD" instead.', field: 'hrEmail' });
        }
        const existingHrUser = await prisma.tenantUser.findFirst({
          where: { email: { equals: hrMatch.email, mode: 'insensitive' } },
          select: { id: true },
        });
        if (existingHrUser) {
          return res.status(409).json({ error: `HR email "${hrMatch.email}" is already registered to an existing user.`, field: 'hrEmail' });
        }
      }
      if (!d.financeNotRequired && d.financeEmail) {
        const finMatch = validateOfficialEmailMatch(d.financeEmail, normalizedDomain);
        if (!finMatch.valid) {
          return res.status(400).json({ error: `Finance Email: ${finMatch.message}`, field: 'financeEmail' });
        }
        if (finMatch.email === cmdEmailClean) {
          return res.status(400).json({ error: 'Finance email cannot be the same as CMD official email. Select "Not Required / CMD" instead.', field: 'financeEmail' });
        }
        const existingFinUser = await prisma.tenantUser.findFirst({
          where: { email: { equals: finMatch.email, mode: 'insensitive' } },
          select: { id: true },
        });
        if (existingFinUser) {
          return res.status(409).json({ error: `Finance email "${finMatch.email}" is already registered to an existing user.`, field: 'financeEmail' });
        }
      }
    }

    const draftToken = existingDraft?.draftToken || generateRawToken();
    const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const passwordHash = d.password ? await bcrypt.hash(d.password, 10) : (existingDraft?.passwordHash || null);
    const candidateEmail = d.email ? d.email.trim().toLowerCase() : existingDraft?.email || null;
    const candidateToken = d.verificationToken || existingDraft?.verificationToken || null;
    const verifCheck = await resolveValidEmailVerification(candidateEmail, candidateToken, Boolean(ownRegId));

    const payload = {
      currentStep: d.currentStep || 1,
      companyName: d.companyName,
      companyType: d.companyType || null,
      organizationStructureId: d.organizationStructureId || null,
      domainName: normalizedDomain,
      subdomain: cleanSub,
      logoUrl: d.logoUrl || null,
      fullName: d.fullName || null,
      designationId: d.designationId || null,
      designation: d.designation || null,
      email: d.email ? d.email.trim().toLowerCase() : null,
      passwordHash,
      emailVerified: verifCheck.valid,
      verificationToken: verifCheck.valid ? candidateToken : null,
      hrNotRequired: Boolean(d.hrNotRequired),
      hrEmail: d.hrNotRequired ? null : (d.hrEmail ? d.hrEmail.trim().toLowerCase() : null),
      hrName: d.hrNotRequired ? null : (d.hrName ? d.hrName.trim() : null),
      financeNotRequired: Boolean(d.financeNotRequired),
      financeEmail: d.financeNotRequired ? null : (d.financeEmail ? d.financeEmail.trim().toLowerCase() : null),
      financeName: d.financeNotRequired ? null : (d.financeName ? d.financeName.trim() : null),
      licenseQuantity: d.licenseQuantity || existingDraft?.licenseQuantity || null,
      subscriptionYears: d.subscriptionYears || existingDraft?.subscriptionYears || 1,
      couponCode: d.couponCode !== undefined ? (d.couponCode || null) : (existingDraft?.couponCode || null),
      gstEnabled: d.gstEnabled !== undefined ? Boolean(d.gstEnabled) : (existingDraft?.gstEnabled ?? true),
      gstin: d.gstEnabled === false ? null : (d.gstin || null),
      gstAddress: d.gstAddress !== undefined ? (d.gstAddress ? String(d.gstAddress).trim() : null) : (existingDraft?.gstAddress || null),
      paymentMethod: d.paymentMethod || existingDraft?.paymentMethod || 'ONLINE',
      expiresAt,
    };

    const saved = existingDraft
      ? await prisma.registrationDraft.update({ where: { id: existingDraft.id }, data: payload })
      : await prisma.registrationDraft.create({ data: { draftToken, ...payload } });

    return res.json({
      draftToken: saved.draftToken,
      currentStep: saved.currentStep,
      email: saved.email,
      hasPassword: Boolean(saved.passwordHash),
      emailVerified: saved.emailVerified,
      verificationToken: saved.verificationToken,
      subdomain: saved.subdomain,
      hrEmail: saved.hrEmail,
      hrNotRequired: saved.hrNotRequired,
      financeEmail: saved.financeEmail,
      financeNotRequired: saved.financeNotRequired,
      expiresAt: saved.expiresAt,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

export async function getRegistrationDraft(req, res, next) {
  try {
    const { draftToken } = req.params;
    if (!draftToken) return res.status(400).json({ error: 'Draft token is required' });

    const draft = await prisma.registrationDraft.findUnique({ where: { draftToken } });
    if (!draft || draft.status === 'COMPLETED' || draft.expiresAt.getTime() < Date.now()) {
      return res.status(404).json({ error: 'Draft not found or expired' });
    }

    let linkedReg = null;
    if (draft.registrationId) {
      linkedReg = await prisma.companyRegistration.findUnique({
        where: { id: draft.registrationId },
        select: { id: true, status: true, paymentMethod: true, paymentStatus: true, chequeNumber: true, chequeProofUrl: true },
      });
      if (linkedReg?.status === 'ACTIVE') {
        return res.status(410).json({ error: 'Registration is already active', status: 'ACTIVE' });
      }
    }

    // Check if verification token is still valid
    const verifCheck = await resolveValidEmailVerification(draft.email, draft.verificationToken, Boolean(linkedReg));
    const verificationValid = verifCheck.valid || Boolean(linkedReg);

    return res.json({
      draftToken: draft.draftToken,
      currentStep: draft.currentStep,
      companyName: draft.companyName,
      companyType: draft.companyType,
      organizationStructureId: draft.organizationStructureId,
      domainName: draft.domainName,
      subdomain: draft.subdomain,
      logoUrl: draft.logoUrl,
      fullName: draft.fullName,
      designationId: draft.designationId,
      designation: draft.designation,
      email: draft.email,
      hasPassword: Boolean(draft.passwordHash),
      emailVerified: Boolean(draft.emailVerified && verificationValid),
      verificationToken: verificationValid ? draft.verificationToken : null,
      hrNotRequired: draft.hrNotRequired,
      hrEmail: draft.hrEmail,
      hrName: draft.hrName,
      financeNotRequired: draft.financeNotRequired,
      financeEmail: draft.financeEmail,
      financeName: draft.financeName,
      licenseQuantity: draft.licenseQuantity,
      subscriptionYears: draft.subscriptionYears,
      couponCode: draft.couponCode,
      gstEnabled: draft.gstEnabled,
      gstin: draft.gstin,
      gstAddress: draft.gstAddress || null,
      paymentMethod: draft.paymentMethod,
      registrationId: draft.registrationId,
      linkedRegistrationStatus: linkedReg?.status || null,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

export async function createRegistration(req, res, next) {
  try {
    const parsed = registrationSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const data = parsed.data;
    const domainCheck = validateDomainSyntax(data.domainName);
    if (!domainCheck.valid) {
      return res.status(400).json({ error: domainCheck.message, field: 'domainName' });
    }
    const normalizedDomain = domainCheck.normalizedDomain;

    const dnsCheck = await checkDomainMxRecords(normalizedDomain);
    if (!dnsCheck.valid) {
      return res.status(400).json({ error: dnsCheck.message, field: 'domainName' });
    }

    const subCheck = validateSubdomainSyntax(data.subdomain);
    if (!subCheck.valid) {
      return res.status(400).json({ error: subCheck.message, field: 'subdomain' });
    }
    const cleanSubdomain = subCheck.normalizedSubdomain;

    // Check if retrying via draftToken for an unactivated registration
    let draftRecord = null;
    let existingDraftReg = null;
    if (data.draftToken) {
      draftRecord = await prisma.registrationDraft.findUnique({ where: { draftToken: data.draftToken } });
      if (draftRecord?.registrationId) {
        existingDraftReg = await prisma.companyRegistration.findUnique({
          where: { id: draftRecord.registrationId },
        });
        if (existingDraftReg?.status === 'ACTIVE') {
          return res.status(409).json({ error: 'This organization workspace is already activated. Please sign in.' });
        }
      }
    }

    let challenge = await prisma.emailVerification.findFirst({
      where: {
        email: { equals: data.email, mode: 'insensitive' },
        verificationToken: data.verificationToken,
        consumedAt: null,
      },
    });

    const isRetryOnSameEmail =
      existingDraftReg &&
      existingDraftReg.status === 'PENDING_FINANCE_REVIEW' &&
      existingDraftReg.email.toLowerCase() === data.email.trim().toLowerCase();

    if (!isRetryOnSameEmail) {
      if (!challenge) {
        return res.status(400).json({ error: 'Invalid or already-used verification token' });
      }
      if (!challenge.verifiedAt) {
        return res.status(400).json({ error: 'Email is not verified' });
      }
      if (challenge.verificationTokenExpiresAt.getTime() < Date.now()) {
        return res.status(400).json({ error: 'Verification token has expired, please request a new OTP' });
      }
    }

    const excludeRegId = isRetryOnSameEmail ? existingDraftReg.id : undefined;

    const [existingEmail, existingDomainReg, existingDomainTenant, existingSubTenant, existingSubReg] = await Promise.all([
      prisma.companyRegistration.findFirst({
        where: { email: { equals: data.email, mode: 'insensitive' }, ...(excludeRegId ? { id: { not: excludeRegId } } : {}) },
      }),
      prisma.companyRegistration.findFirst({
        where: { domainName: { equals: normalizedDomain, mode: 'insensitive' }, ...(excludeRegId ? { id: { not: excludeRegId } } : {}) },
        select: { id: true },
      }),
      prisma.tenant.findFirst({
        where: { domainName: { equals: normalizedDomain, mode: 'insensitive' } },
        select: { id: true },
      }),
      cleanSubdomain
        ? prisma.tenant.findFirst({
            where: {
              OR: [
                { subdomain: { equals: cleanSubdomain, mode: 'insensitive' } },
                { tenantCode: { equals: cleanSubdomain, mode: 'insensitive' } },
              ],
            },
            select: { id: true },
          })
        : Promise.resolve(null),
      cleanSubdomain
        ? prisma.companyRegistration.findFirst({
            where: { subdomain: { equals: cleanSubdomain, mode: 'insensitive' }, ...(excludeRegId ? { id: { not: excludeRegId } } : {}) },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);
    if (existingEmail) {
      return res.status(409).json({ error: 'A registration with this email already exists', field: 'email' });
    }
    if (existingDomainReg || existingDomainTenant) {
      return res.status(409).json({ error: `Already Exists — Domain "${normalizedDomain}" is already registered.`, field: 'domainName' });
    }
    if (existingSubTenant || existingSubReg) {
      return res.status(409).json({ error: `Already Exists — Subdomain "${cleanSubdomain}" is already taken.`, field: 'subdomain' });
    }

    // Validate organization structure: must exist and be actively enabled
    let orgStructure = null;
    if (data.organizationStructureId) {
      orgStructure = await prisma.organizationStructure.findFirst({
        where: { id: data.organizationStructureId, isActive: true },
      });
    }
    if (!orgStructure && data.companyType) {
      orgStructure = await prisma.organizationStructure.findFirst({
        where: {
          OR: [
            { id: data.companyType },
            { code: { equals: data.companyType, mode: 'insensitive' } },
            { name: { equals: data.companyType, mode: 'insensitive' } },
          ],
          isActive: true,
        },
      });
    }

    if (!orgStructure) {
      return res.status(400).json({
        error: 'Invalid or inactive organization structure selected. Please refresh and select an active structure.',
      });
    }

    // Resolve dynamic designation from database
    let designationRecord = null;
    if (data.designationId) {
      designationRecord = await prisma.designation.findFirst({
        where: { id: data.designationId, isActive: true },
      });
    }
    if (!designationRecord && data.designation) {
      designationRecord = await prisma.designation.findFirst({
        where: {
          OR: [
            { id: data.designation },
            { code: { equals: data.designation, mode: 'insensitive' } },
            { name: { equals: data.designation, mode: 'insensitive' } },
            ...(data.designation.toUpperCase() === 'CMD' ? [{ code: 'CHAIRMAN_MANAGING_DIRECTOR' }] : []),
          ],
          isActive: true,
        },
      });
    }

    if (!designationRecord) {
      designationRecord = await prisma.designation.findFirst({
        where: { isDefault: true, isActive: true },
      });
    }

    if (!designationRecord) {
      return res.status(400).json({
        error: 'Invalid or inactive designation selected. Please refresh and select an active designation.',
      });
    }

    // Purchase Configuration (CMD Controlled)
    const actionTokenTtlDays = await getRegistrationConfig('ACTION_TOKEN_TTL_DAYS', env.actionTokenTtlDays || 14);

    const breakdown = calculateLicenceBreakdown({
      cmdEmail: data.email,
      hrEmail: data.hrEmail,
      hrNotRequired: data.hrNotRequired,
      financeEmail: data.financeEmail,
      financeNotRequired: data.financeNotRequired,
      additionalLicenses: data.additionalLicenses,
      licenseQuantity: data.licenseQuantity,
    });

    const [minQty, maxQty] = await Promise.all([
      getRegistrationConfig('MIN_LICENSE_QUANTITY', 1),
      getRegistrationConfig('MAX_LICENSE_QUANTITY', 10000),
    ]);

    const { coupon, error: couponError } = await lookupCoupon(data.couponCode, {
      companyName: data.companyName,
      totalLicenses: breakdown.totalLicenses,
      excludeRegistrationId: excludeRegId,
    });
    if (!coupon || couponError) {
      return res.status(400).json({ error: couponError || 'A valid coupon code is required before workspace activation.', field: 'couponCode' });
    }

    if (breakdown.totalLicenses < minQty || breakdown.totalLicenses > maxQty) {
      return res.status(400).json({
        error: `License quantity must be between ${minQty} and ${maxQty}.`,
        field: 'licenseQuantity',
      });
    }

    const pricing = await computeRegistrationPricing(
      {
        cmdEmail: data.email,
        hrEmail: data.hrEmail,
        hrNotRequired: data.hrNotRequired,
        financeEmail: data.financeEmail,
        financeNotRequired: data.financeNotRequired,
        additionalLicenses: data.additionalLicenses,
        licenseQuantity: data.licenseQuantity,
      },
      {
        coupon,
        promoCode: data.promoCode,
        subscriptionYears: data.subscriptionYears,
        gstEnabled: data.gstEnabled,
      }
    );

    let passwordHash = null;
    if (data.password && data.password.length >= 8) {
      passwordHash = await bcrypt.hash(data.password, 10);
    } else if (draftRecord?.passwordHash) {
      passwordHash = draftRecord.passwordHash;
    } else {
      return res.status(400).json({ error: 'Password is required. Please set a password in Step 1.' });
    }
    const tenantCode = isRetryOnSameEmail ? existingDraftReg.tenantCode : generateTenantCode(data.companyName);
    const rawFinanceToken = generateRawToken();
    const isChequeMode = data.paymentMode === 'CHEQUE';
    const chequeRef = isChequeMode
      ? (data.chequeNumber?.trim()
          ? `CHQ-${data.chequeNumber.trim()}`
          : `CHQ-PENDING-${Date.now().toString(36).toUpperCase()}`)
      : null;

    const registration = await prisma.$transaction(async (tx) => {
      // Atomic race-condition recheck inside transaction before committing
      const [txDomainReg, txDomainTenant, txSubReg, txSubTenant] = await Promise.all([
        tx.companyRegistration.findFirst({
          where: { domainName: { equals: normalizedDomain, mode: 'insensitive' }, ...(excludeRegId ? { id: { not: excludeRegId } } : {}) },
          select: { id: true },
        }),
        tx.tenant.findFirst({
          where: { domainName: { equals: normalizedDomain, mode: 'insensitive' } },
          select: { id: true },
        }),
        cleanSubdomain
          ? tx.companyRegistration.findFirst({
              where: { subdomain: { equals: cleanSubdomain, mode: 'insensitive' }, ...(excludeRegId ? { id: { not: excludeRegId } } : {}) },
              select: { id: true },
            })
          : Promise.resolve(null),
        cleanSubdomain
          ? tx.tenant.findFirst({
              where: {
                OR: [
                  { subdomain: { equals: cleanSubdomain, mode: 'insensitive' } },
                  { tenantCode: { equals: cleanSubdomain, mode: 'insensitive' } },
                ],
              },
              select: { id: true },
            })
          : Promise.resolve(null),
      ]);

      if (txDomainReg || txDomainTenant) {
        const err = new Error(`Already Exists — Domain "${normalizedDomain}" is already registered.`);
        err.statusCode = 409;
        err.field = 'domainName';
        throw err;
      }
      if (txSubReg || txSubTenant) {
        const err = new Error(`Already Exists — Subdomain "${cleanSubdomain}" is already taken.`);
        err.statusCode = 409;
        err.field = 'subdomain';
        throw err;
      }

      const freshCoupon = await tx.coupon.findUnique({
        where: { id: coupon.id },
        include: {
          salesRep: {
            select: { id: true, name: true, email: true, role: true, status: true, isDeleted: true },
          },
        },
      });
      const concurrentError = couponValidationError(freshCoupon, {
        companyName: data.companyName,
        totalLicenses: breakdown.totalLicenses,
        requireCompanyMatch: true,
      });
      if (concurrentError) {
        const err = new Error(concurrentError);
        err.statusCode = 400;
        throw err;
      }
      if (freshCoupon.companyName || freshCoupon.usageLimit === 1) {
        const concurrentClaim = await tx.companyRegistration.findFirst({
          where: {
            couponId: freshCoupon.id,
            status: { in: ['ACTIVE', 'PENDING_FINANCE_REVIEW', 'PENDING_CHEQUE_CONFIRMATION'] },
            ...(excludeRegId ? { id: { not: excludeRegId } } : {}),
          },
          select: { id: true },
        });
        if (concurrentClaim) {
          const err = new Error('This coupon is already reserved for another organization registration.');
          err.statusCode = 400;
          throw err;
        }
      }

      const regPayload = {
        companyName: data.companyName,
        companyType: orgStructure.name,
        organizationStructureId: orgStructure.id,
        domainName: normalizedDomain,
        subdomain: cleanSubdomain,
        tenantCode,
        fullName: data.fullName,
        designation: designationRecord.name,
        designationId: designationRecord.id,
        email: data.email.trim(),
        passwordHash,
        logoUrl: data.logoUrl ? data.logoUrl.trim() : null,
        financeEmail: data.financeNotRequired ? null : (data.financeEmail ? data.financeEmail.trim() : null),
        financeName: data.financeNotRequired ? null : (data.financeName ? data.financeName.trim() : null),
        financeNotRequired: Boolean(data.financeNotRequired),
        hrEmail: data.hrNotRequired ? null : (data.hrEmail ? data.hrEmail.trim() : null),
        hrName: data.hrNotRequired ? null : (data.hrName ? data.hrName.trim() : null),
        hrNotRequired: Boolean(data.hrNotRequired),
        additionalLicenses: pricing.additionalLicenses,
        licenseQuantity: pricing.totalLicenses,
        gstEnabled: Boolean(pricing.gstEnabled),
        gstin: pricing.gstEnabled ? (data.gstin || null) : null,
        // Authoritative GST / billing address comes from the server-verified company coupon when present
        gstAddress: freshCoupon.gstAddress
          ? String(freshCoupon.gstAddress).trim()
          : (data.gstAddress ? String(data.gstAddress).trim() : null),
        unitPrice: pricing.unitPrice,
        couponId: coupon?.id || null,
        discountAmount: pricing.discountAmount,
        subtotalAmount: pricing.subtotalAmount,
        gstRate: pricing.gstRate,
        gstAmount: pricing.gstAmount,
        totalAmount: pricing.totalAmount,
        paidDurationMonths: pricing.paidDurationMonths || 12,
        freeDurationMonths: pricing.freeDurationMonths || 0,
        totalDurationMonths: pricing.totalDurationMonths || 12,
        subscriptionStartsAt: pricing.startsAt || new Date(),
        subscriptionEndsAt: pricing.endsAt,
        promotionId: pricing.promotion?.id || null,
        promoCode: pricing.promoCode || data.promoCode || null,
        promotionName: pricing.promotionName || null,
        paymentMethod: isChequeMode ? 'CHEQUE' : 'ONLINE',
        paymentStatus: 'PENDING',
        status: isChequeMode ? 'PENDING_CHEQUE_CONFIRMATION' : 'PENDING_FINANCE_REVIEW',
        ...(isChequeMode
          ? {
              paymentReference: chequeRef,
              chequeNumber: data.chequeNumber?.trim() || null,
              chequeDate: data.chequeDate ? new Date(data.chequeDate) : null,
              chequeBankName: data.chequeBankName?.trim() || null,
              chequeProofUrl: data.chequeProofUrl?.trim() || null,
              financeApprovedAt: new Date(),
            }
          : {}),
        acceptedTermsAt: new Date(),
      };

      const savedReg = isRetryOnSameEmail
        ? await tx.companyRegistration.update({
            where: { id: existingDraftReg.id },
            data: {
              ...regPayload,
              razorpayOrderId: Number(existingDraftReg.totalAmount) !== Number(pricing.totalAmount)
                ? null
                : existingDraftReg.razorpayOrderId,
            },
          })
        : await tx.companyRegistration.create({ data: regPayload });

      await syncRegistrationMetadata(tx, savedReg.id, {
        city: freshCoupon.city || null,
        cityId: freshCoupon.cityId || null,
        bdmName: freshCoupon.salesRep?.name || freshCoupon.bdmName || null,
        salesRepId: freshCoupon.salesRepId || null,
      });

      if (!isRetryOnSameEmail) {
        const liveVersions = await tx.legalDocumentVersion.findMany({
          where: { publishedAt: { not: null } },
          orderBy: { version: 'desc' },
          select: { id: true, documentSlug: true, version: true },
        });
        const seen = new Set();
        for (const v of liveVersions) {
          if (seen.has(v.documentSlug)) continue;
          seen.add(v.documentSlug);
          await tx.legalAcceptance.create({
            data: {
              versionId: v.id,
              registrationId: savedReg.id,
              ipAddress: ipOfRequest(req),
              userAgent: String(req.headers?.['user-agent'] || '').slice(0, 1000) || null,
            },
          });
        }
      }

      // Expire prior unconsumed FINANCE tokens on retry so latest token is clean
      if (isRetryOnSameEmail) {
        await tx.registrationActionToken.updateMany({
          where: { registrationId: savedReg.id, role: 'FINANCE', expiresAt: { gt: new Date() } },
          data: { expiresAt: new Date() },
        });
      }

      await tx.registrationActionToken.create({
        data: {
          registrationId: savedReg.id,
          role: 'FINANCE',
          tokenHash: hashToken(rawFinanceToken),
          expiresAt: new Date(Date.now() + actionTokenTtlDays * 24 * 60 * 60 * 1000),
        },
      });

      if (challenge) {
        await tx.emailVerification.update({
          where: { id: challenge.id },
          data: { consumedAt: new Date() },
        });
      }

      if (draftRecord) {
        await tx.registrationDraft.update({
          where: { id: draftRecord.id },
          data: {
            registrationId: savedReg.id,
            currentStep: 3,
            status: isChequeMode ? 'COMPLETED' : 'IN_PROGRESS',
          },
        });
      }

      return savedReg;
    });

    if (isChequeMode) {
      await notifyStakeholders({
        registration,
        event: 'FINANCE_APPROVED_CHEQUE',
        subject: `Cheque payment submitted for verification: ${registration.companyName}`,
        message: `${registration.fullName} submitted cheque payment details (${chequeRef}) for ${registration.companyName}. Workspace activation is pending Finance verification.`,
        actionRole: 'FINANCE',
        actionUrl: `${env.frontendOrigin}/finance/registrations/${rawFinanceToken}`,
      }).catch(() => {});
    } else if (!data.financeNotRequired) {
      await notifyStakeholders({
        registration,
        event: 'LEVEL1_SUBMITTED',
        subject: `Action Required: Finance Payment & Workspace Activation for ${registration.companyName}`,
        message: `${registration.fullName} (${registration.designation}) completed organization registration for ${registration.companyName}. Please complete payment and activate the workspace using your secure Finance link.`,
        actionRole: 'FINANCE',
        actionUrl: `${env.frontendOrigin}/finance/registrations/${rawFinanceToken}`,
      }).catch(() => {});
    } else {
      // Scenario B: Finance Not Required — send secure payment/activation link to authorized CMD email
      await sendRegistrationPaymentEmail({
        registration,
        rawToken: rawFinanceToken,
        ttlDays: actionTokenTtlDays,
      }).catch(() => {});
    }

    const tokenExpiresAt = new Date(Date.now() + actionTokenTtlDays * 24 * 60 * 60 * 1000);
    const scenario = isChequeMode
      ? 'CHEQUE'
      : !data.financeNotRequired
        ? 'FINANCE_HANDOFF'
        : 'DIRECT_PAYMENT';

    res.status(isRetryOnSameEmail ? 200 : 201).json({
      id: registration.id,
      status: registration.status,
      paymentStatus: registration.paymentStatus,
      paymentMethod: registration.paymentMethod,
      paymentReference: registration.paymentReference,
      scenario,
      directPayment: Boolean(data.financeNotRequired && !isChequeMode),
      paymentToken: rawFinanceToken,
      paymentUrl: `/finance/registrations/${rawFinanceToken}`,
      tokenExpiresAt,
      recipientEmail: !data.financeNotRequired && registration.financeEmail ? registration.financeEmail : registration.email,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

// ─── POST /api/public/mou/upload-logo ──────────────────────────────────────
export async function uploadRegistrationLogo(req, res, next) {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No logo file provided' });
    }

    const storedName = buildUniqueFilename(req.file.originalname, 'logo');
    const key = `public/registrations/logos/${storedName}`;
    const stored = await storageService.putObject({
      key,
      buffer: req.file.buffer,
      contentType: req.file.mimetype || 'application/octet-stream',
    });

    res.json({
      message: 'Logo uploaded successfully',
      url: stored.url,
      fileName: storedName,
      storageKey: stored.storageKey,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

// ─── POST /api/public/mou/upload-cheque-proof ──────────────────────────────
export async function uploadChequeProof(req, res, next) {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No cheque document file provided' });
    }

    const storedName = buildUniqueFilename(req.file.originalname, 'cheque');
    const key = `public/registrations/cheques/${storedName}`;
    const stored = await storageService.putObject({
      key,
      buffer: req.file.buffer,
      contentType: req.file.mimetype || 'application/octet-stream',
    });

    res.json({
      message: 'Cheque document uploaded successfully',
      url: stored.url,
      fileName: storedName,
      storageKey: stored.storageKey,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('domainName')) {
        return res.status(409).json({ error: 'Already Exists — This organization domain is already registered.', field: 'domainName' });
      }
      if (target.includes('subdomain')) {
        return res.status(409).json({ error: 'Already Exists — This workspace subdomain is already taken.', field: 'subdomain' });
      }
      if (target.includes('email')) {
        return res.status(409).json({ error: 'A registration with this email already exists.', field: 'email' });
      }
    }
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    }
    next(err);
  }
}

// ─── POST /api/public/mou/registrations/:id/resend-payment-link ─────────────
export async function resendRegistrationPaymentLink(req, res, next) {
  try {
    const registrationId = String(req.params?.id || '').trim();
    if (!registrationId) {
      return res.status(400).json({ error: 'Registration ID is required.' });
    }
    const parsed = resendPaymentLinkSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { draftToken, email } = parsed.data;
    if (!draftToken && !email) {
      return res.status(400).json({ error: 'Verification email or draft session token is required to resend link.' });
    }

    const registration = await prisma.companyRegistration.findUnique({
      where: { id: registrationId },
    });
    if (!registration) {
      return res.status(404).json({ error: 'Registration not found.' });
    }

    if (registration.status === 'ACTIVE' || registration.paymentStatus === 'PAID') {
      return res.status(409).json({
        error: 'This workspace is already active and payment has already been completed.',
        code: 'ALREADY_PAID',
      });
    }

    let authorized = false;
    let matchedDraft = false;
    if (email) {
      const cleanEmail = email.trim().toLowerCase();
      if (
        (registration.email && registration.email.toLowerCase() === cleanEmail) ||
        (registration.financeEmail && registration.financeEmail.toLowerCase() === cleanEmail)
      ) {
        authorized = true;
      }
    }
    if (draftToken) {
      const matchingDraft = await prisma.registrationDraft.findFirst({
        where: { draftToken, registrationId: registration.id },
        select: { id: true },
      });
      if (matchingDraft) {
        authorized = true;
        matchedDraft = true;
      }
    }
    if (!authorized) {
      return res.status(403).json({ error: 'You are not authorized to resend the payment link for this registration.' });
    }

    const result = await reissueAndSendPaymentLink(registration);
    return res.json({
      sent: result.mail.status !== 'FAILED',
      recipientMasked: result.recipientMasked,
      recipientRole: result.recipientRole,
      expiresAt: result.expiresAt,
      ...(matchedDraft && registration.financeNotRequired
        ? {
            paymentToken: result.rawToken,
            paymentUrl: `/finance/registrations/${result.rawToken}`,
          }
        : {}),
      message: `A fresh payment and activation link has been emailed to ${result.recipientMasked}.`,
    });
  } catch (err) {
    next(err);
  }
}
