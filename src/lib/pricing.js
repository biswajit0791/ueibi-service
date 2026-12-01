function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function computeDiscount(subtotal, coupon) {
  if (!coupon) return 0;
  if (coupon.discountType === 'PERCENT') {
    return round2((subtotal * Number(coupon.discountValue)) / 100);
  }
  return round2(Math.min(Number(coupon.discountValue), subtotal));
}

export function computePricing({ quantity, unitPrice, coupon, gstRate, years = 1 }) {
  const effectiveYears = (Number(coupon?.subscriptionYears) > 0)
    ? Number(coupon.subscriptionYears)
    : (Number(years) > 0 ? Number(years) : 1);
  const subtotal = round2(quantity * unitPrice * effectiveYears);
  const discountAmount = computeDiscount(subtotal, coupon);
  const discountedSubtotal = round2(subtotal - discountAmount);
  const gstAmount = round2(discountedSubtotal * gstRate);
  const total = round2(discountedSubtotal + gstAmount);

  return {
    unitPrice: round2(unitPrice),
    years: effectiveYears,
    subtotal,
    discountAmount,
    discountedSubtotal,
    gstRate,
    gstAmount,
    total,
  };
}

export function normalizeCompanyName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function couponValidationError(coupon, context = {}) {
  if (!coupon) return 'Coupon code not found';
  if (!coupon.active) return 'Coupon is inactive';

  const statusUpper = coupon.status ? String(coupon.status).trim().toUpperCase() : '';
  if (['EXPIRED', 'REVOKED', 'CANCELLED', 'INACTIVE'].includes(statusUpper)) {
    return statusUpper === 'EXPIRED' ? 'Coupon has expired' : 'Coupon is no longer active';
  }
  if (coupon.companyName && statusUpper === 'USED') {
    return 'Coupon has already been used';
  }
  if (coupon.companyName && (coupon.usedAt || coupon.usedCompanyId)) {
    if (!context.tenantId || coupon.usedCompanyId !== context.tenantId) {
      return 'Coupon has already been used';
    }
  }
  if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() < Date.now()) {
    return 'Coupon has expired';
  }
  if (coupon.usageLimit != null && coupon.timesUsed >= coupon.usageLimit) {
    return 'Coupon usage limit reached';
  }

  // Assigned BDM / Sales Rep integrity check
  if (coupon.salesRepId && coupon.salesRep) {
    if (coupon.salesRep.isDeleted || coupon.salesRep.status !== 'ACTIVE' || coupon.salesRep.role !== 'PLATFORM_SALES') {
      return 'The BDM assigned to this coupon is inactive or no longer authorized.';
    }
  }

  // Company-Specific Offer Validations
  if (coupon.companyName && (context.companyName !== undefined || context.requireCompanyMatch)) {
    const inputCompany = String(context.companyName || '').trim();
    if (!inputCompany) {
      return `This offer is exclusively reserved for "${coupon.companyName}". Please enter your registered company legal name to proceed.`;
    }
    const normCouponCo = normalizeCompanyName(coupon.companyName);
    const normInputCo = normalizeCompanyName(inputCompany);
    if (normCouponCo !== normInputCo) {
      return `This coupon was issued exclusively for "${coupon.companyName}" and cannot be used for "${inputCompany}".`;
    }
  }

  if (coupon.companyName && coupon.totalLicenses != null && context.totalLicenses !== undefined && context.totalLicenses !== null) {
    const requiredSeats = Number(coupon.totalLicenses);
    const requestedSeats = Number(context.totalLicenses);
    if (requiredSeats && requestedSeats && requestedSeats !== requiredSeats) {
      return `This coupon requires exactly ${requiredSeats} licence(s). Your current selection is for ${requestedSeats} licence(s). Please adjust your employee seats to match the offer.`;
    }
  }

  if (
    context.subscriptionYears !== undefined &&
    context.subscriptionYears !== null &&
    coupon.companyName &&
    coupon.subscriptionYears != null &&
    Number(context.subscriptionYears) !== Number(coupon.subscriptionYears)
  ) {
    return `This coupon requires a ${coupon.subscriptionYears}-year subscription plan.`;
  }

  return null;
}
