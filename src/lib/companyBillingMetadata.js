import { prisma } from './prisma.js';

/**
 * Resolves authoritative City, BDM Name, Sales Rep ID, and GST Address
 * from coupon, registration, subscription, and tenant snapshots.
 */
export function resolveBillingMetadata({
  coupon = null,
  registration = null,
  registrationMeta = null,
  subscription = null,
  tenant = null,
  tenantMeta = null,
} = {}) {
  const regCoupon = registration?.coupon || null;
  const city =
    coupon?.cityRef?.name ||
    coupon?.city ||
    registration?.city ||
    registrationMeta?.city ||
    tenant?.city ||
    tenantMeta?.city ||
    regCoupon?.cityRef?.name ||
    regCoupon?.city ||
    null;

  const cityId =
    coupon?.cityId ||
    registration?.cityId ||
    registrationMeta?.cityId ||
    tenant?.cityId ||
    tenantMeta?.cityId ||
    regCoupon?.cityId ||
    null;

  const bdmName =
    coupon?.salesRep?.name ||
    coupon?.bdmName ||
    subscription?.salesRep?.name ||
    registration?.bdmName ||
    registrationMeta?.bdmName ||
    tenant?.bdmName ||
    tenantMeta?.bdmName ||
    regCoupon?.salesRep?.name ||
    regCoupon?.bdmName ||
    null;

  const salesRepId =
    coupon?.salesRepId ||
    subscription?.salesRepId ||
    registration?.salesRepId ||
    registrationMeta?.salesRepId ||
    tenant?.salesRepId ||
    tenantMeta?.salesRepId ||
    regCoupon?.salesRepId ||
    null;

  const gstAddress =
    registration?.gstAddress ||
    coupon?.gstAddress ||
    tenant?.gstAddress ||
    regCoupon?.gstAddress ||
    null;

  return {
    city: city ? String(city).trim() : null,
    cityId: cityId || null,
    bdmName: bdmName ? String(bdmName).trim() : null,
    salesRepId: salesRepId || null,
    gstAddress: gstAddress ? String(gstAddress).trim() : null,
  };
}

/**
 * Safely writes city/bdm columns added in migration 20261202171500 using parameterized SQL
 * so writes succeed regardless of whether Prisma Client DLL was regenerated while dev server runs.
 */
export async function syncRegistrationMetadata(client, registrationId, { city, cityId, bdmName, salesRepId }) {
  if (!registrationId) return;
  await client.$executeRaw`
    UPDATE "company_registrations"
    SET
      "city" = COALESCE(${city ?? null}, "city"),
      "cityId" = COALESCE(${cityId ?? null}, "cityId"),
      "bdmName" = COALESCE(${bdmName ?? null}, "bdmName"),
      "salesRepId" = COALESCE(${salesRepId ?? null}, "salesRepId")
    WHERE "id" = ${registrationId}
  `;
}

export async function syncTenantMetadata(client, tenantId, { city, cityId, bdmName, salesRepId, gstAddress }) {
  if (!tenantId) return;
  await client.$executeRaw`
    UPDATE "tenants"
    SET
      "city" = COALESCE(${city ?? null}, "city"),
      "cityId" = COALESCE(${cityId ?? null}, "cityId"),
      "bdmName" = COALESCE(${bdmName ?? null}, "bdmName"),
      "salesRepId" = COALESCE(${salesRepId ?? null}, "salesRepId"),
      "gstAddress" = COALESCE(${gstAddress ?? null}, "gstAddress")
    WHERE "id" = ${tenantId}
  `;
}

export async function getTenantExtraMetadataMap(tenantIds = []) {
  const ids = [...new Set((tenantIds || []).filter(Boolean))];
  if (ids.length === 0) return {};
  const rows = await prisma.$queryRaw`
    SELECT "id", "city", "cityId", "bdmName", "salesRepId", "gstAddress"
    FROM "tenants"
    WHERE "id" = ANY(${ids}::text[])
  `;
  return Object.fromEntries(rows.map((r) => [r.id, r]));
}

export async function getRegistrationExtraMetadataMap(registrationIds = []) {
  const ids = [...new Set((registrationIds || []).filter(Boolean))];
  if (ids.length === 0) return {};
  const rows = await prisma.$queryRaw`
    SELECT "id", "city", "cityId", "bdmName", "salesRepId", "gstAddress"
    FROM "company_registrations"
    WHERE "id" = ANY(${ids}::text[])
  `;
  return Object.fromEntries(rows.map((r) => [r.id, r]));
}

/**
 * Resolves missing city / bdmName / billToAddress on one or more invoice rows
 * from linked coupon, registration, subscription, or tenant snapshots.
 */
export async function hydrateInvoiceMetadata(invoices) {
  const list = Array.isArray(invoices) ? invoices : [invoices];
  if (list.length === 0) return list;

  const couponIds = [...new Set(list.map((inv) => inv.couponId).filter(Boolean))];
  const tenantIds = [...new Set(list.map((inv) => inv.tenantId).filter(Boolean))];
  const regIds = [...new Set([
    ...list.map((inv) => inv.registrationId),
    ...list.map((inv) => inv.tenant?.registration?.id),
  ].filter(Boolean))];

  const [coupons, tenantMetaMap, regMetaMap] = await Promise.all([
    couponIds.length > 0
      ? prisma.coupon.findMany({
          where: { id: { in: couponIds } },
          select: {
            id: true, code: true, city: true, bdmName: true, gstAddress: true,
            salesRep: { select: { id: true, name: true } },
            cityRef: { select: { id: true, name: true } },
          },
        })
      : [],
    getTenantExtraMetadataMap(tenantIds),
    getRegistrationExtraMetadataMap(regIds),
  ]);

  const couponById = Object.fromEntries(coupons.map((c) => [c.id, c]));

  return list.map((inv) => {
    const redemptionCoupon = inv.redemptions?.[0]?.coupon || null;
    const directCoupon = (inv.couponId ? couponById[inv.couponId] : null) || redemptionCoupon;
    const reg = inv.tenant?.registration || null;
    const resolved = resolveBillingMetadata({
      coupon: directCoupon,
      registration: reg,
      registrationMeta: reg?.id ? regMetaMap[reg.id] : (inv.registrationId ? regMetaMap[inv.registrationId] : null),
      subscription: inv.subscription || null,
      tenant: inv.tenant || null,
      tenantMeta: inv.tenantId ? tenantMetaMap[inv.tenantId] : null,
    });

    return {
      ...inv,
      city: inv.city || resolved.city || null,
      bdmName: inv.bdmName || resolved.bdmName || null,
      billToAddress: inv.billToAddress || resolved.gstAddress || null,
    };
  });
}
