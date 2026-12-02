import 'dotenv/config';
import { prisma } from '../src/lib/prisma.js';
import {
  resolveBillingMetadata,
  syncRegistrationMetadata,
  syncTenantMetadata,
  getTenantExtraMetadataMap,
  getRegistrationExtraMetadataMap,
} from '../src/lib/companyBillingMetadata.js';

async function main() {
  const stats = {
    registrationsUpdated: 0,
    tenantsUpdated: 0,
    invoicesUpdated: 0,
    redemptionsCreated: 0,
  };

  // 1. Backfill CompanyRegistration rows linked to a Coupon
  const regs = await prisma.companyRegistration.findMany({
    where: { couponId: { not: null } },
    include: {
      coupon: {
        include: {
          salesRep: { select: { id: true, name: true } },
          cityRef: { select: { id: true, name: true } },
        },
      },
    },
  });
  const regMetaMap = await getRegistrationExtraMetadataMap(regs.map((r) => r.id));

  for (const reg of regs) {
    if (!reg.coupon) continue;
    const existingMeta = regMetaMap[reg.id] || {};
    const resolved = resolveBillingMetadata({ registration: reg, registrationMeta: existingMeta, coupon: reg.coupon });

    const needsCity = !existingMeta.city && resolved.city;
    const needsCityId = !existingMeta.cityId && resolved.cityId;
    const needsBdm = !existingMeta.bdmName && resolved.bdmName;
    const needsRep = !existingMeta.salesRepId && resolved.salesRepId;
    const needsAddr = !reg.gstAddress && resolved.gstAddress;

    if (needsCity || needsCityId || needsBdm || needsRep || needsAddr) {
      await syncRegistrationMetadata(prisma, reg.id, {
        city: needsCity ? resolved.city : null,
        cityId: needsCityId ? resolved.cityId : null,
        bdmName: needsBdm ? resolved.bdmName : null,
        salesRepId: needsRep ? resolved.salesRepId : null,
      });
      if (needsAddr) {
        await prisma.companyRegistration.update({
          where: { id: reg.id },
          data: { gstAddress: resolved.gstAddress },
        });
      }
      stats.registrationsUpdated += 1;
    }
  }

  // Refresh registration meta after step 1
  const allRegs = await prisma.companyRegistration.findMany({ select: { id: true } });
  const freshRegMetaMap = await getRegistrationExtraMetadataMap(allRegs.map((r) => r.id));

  // 2. Backfill Tenant rows from Registration, Coupon, and unambiguous Tenant history
  const tenants = await prisma.tenant.findMany({
    where: { isPlatform: false },
    include: {
      registration: {
        include: {
          coupon: {
            include: {
              salesRep: { select: { id: true, name: true } },
              cityRef: { select: { id: true, name: true } },
            },
          },
        },
      },
      subscriptions: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        include: { salesRep: { select: { id: true, name: true } } },
      },
      invoices: {
        orderBy: { createdAt: 'asc' },
        select: { city: true, bdmName: true, billToAddress: true },
      },
    },
  });
  const tenantMetaMap = await getTenantExtraMetadataMap(tenants.map((t) => t.id));

  for (const t of tenants) {
    const tMeta = tenantMetaMap[t.id] || {};
    const rMeta = t.registration?.id ? freshRegMetaMap[t.registration.id] : null;
    const resolved = resolveBillingMetadata({
      registration: t.registration || null,
      registrationMeta: rMeta,
      coupon: t.registration?.coupon || null,
      subscription: t.subscriptions?.[0] || null,
      tenant: t,
      tenantMeta: tMeta,
    });

    const fallbackInvCity = t.invoices.map((i) => i.city).find(Boolean) || null;
    const fallbackInvBdm = t.invoices.map((i) => i.bdmName).find(Boolean) || null;
    const fallbackInvAddr = t.invoices.map((i) => i.billToAddress).find(Boolean) || null;

    const finalCity = !tMeta.city ? (resolved.city || fallbackInvCity) : null;
    const finalCityId = !tMeta.cityId ? resolved.cityId : null;
    const finalBdm = !tMeta.bdmName ? (resolved.bdmName || fallbackInvBdm) : null;
    const finalRepId = !tMeta.salesRepId ? resolved.salesRepId : null;
    const finalAddr = !t.gstAddress ? (resolved.gstAddress || fallbackInvAddr) : null;

    if (finalCity || finalCityId || finalBdm || finalRepId || finalAddr) {
      await syncTenantMetadata(prisma, t.id, {
        city: finalCity,
        cityId: finalCityId,
        bdmName: finalBdm,
        salesRepId: finalRepId,
        gstAddress: finalAddr,
      });
      stats.tenantsUpdated += 1;
    }
  }

  // Refresh tenant meta after step 2
  const freshTenantMetaMap = await getTenantExtraMetadataMap(tenants.map((t) => t.id));

  // 3. Backfill Invoices missing city, bdmName, or billToAddress + missing CouponRedemptions
  const allCoupons = await prisma.coupon.findMany({
    include: {
      salesRep: { select: { id: true, name: true } },
      cityRef: { select: { id: true, name: true } },
    },
  });
  const couponById = Object.fromEntries(allCoupons.map((c) => [c.id, c]));
  const couponByCode = Object.fromEntries(allCoupons.map((c) => [c.code.toUpperCase(), c]));

  const invoices = await prisma.invoice.findMany({
    include: {
      tenant: {
        include: {
          registration: {
            include: {
              coupon: {
                include: {
                  salesRep: { select: { id: true, name: true } },
                  cityRef: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      },
      subscription: {
        include: { salesRep: { select: { id: true, name: true } } },
      },
      redemptions: {
        include: {
          coupon: {
            include: {
              salesRep: { select: { id: true, name: true } },
              cityRef: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  });

  for (const inv of invoices) {
    const matchedCoupon =
      (inv.couponId ? couponById[inv.couponId] : null) ||
      (inv.couponCode ? couponByCode[inv.couponCode.toUpperCase()] : null) ||
      inv.redemptions?.[0]?.coupon ||
      inv.tenant?.registration?.coupon ||
      null;

    const resolved = resolveBillingMetadata({
      coupon: matchedCoupon,
      registration: inv.tenant?.registration || null,
      registrationMeta: inv.tenant?.registration?.id ? freshRegMetaMap[inv.tenant.registration.id] : null,
      subscription: inv.subscription || null,
      tenant: inv.tenant || null,
      tenantMeta: freshTenantMetaMap[inv.tenantId] || null,
    });

    const patch = {};
    if (!inv.city && resolved.city) patch.city = resolved.city;
    if (!inv.bdmName && resolved.bdmName) patch.bdmName = resolved.bdmName;
    if (!inv.billToAddress && resolved.gstAddress) patch.billToAddress = resolved.gstAddress;
    if (!inv.registrationId && inv.tenant?.registration?.id) patch.registrationId = inv.tenant.registration.id;

    if (Object.keys(patch).length > 0) {
      await prisma.invoice.update({
        where: { id: inv.id },
        data: patch,
      });
      stats.invoicesUpdated += 1;
    }

    // Ensure CouponRedemption row exists when invoice references an existing coupon
    if (matchedCoupon && inv.redemptions.length === 0 && inv.state !== 'DRAFT' && inv.state !== 'VOID') {
      await prisma.couponRedemption.create({
        data: {
          couponId: matchedCoupon.id,
          invoiceId: inv.id,
          tenantId: inv.tenantId,
          registrationId: inv.registrationId || inv.tenant?.registration?.id || null,
          discountAmount: inv.discountAmount || 0,
        },
      }).catch(() => {});
      stats.redemptionsCreated += 1;
    }
  }

  console.log('BACKFILL_COMPLETE:', JSON.stringify(stats));
}

main()
  .catch((err) => {
    console.error('BACKFILL_FAILED:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
