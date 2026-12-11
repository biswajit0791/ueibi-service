/**
 * @file companyProfile.service.js
 * @description Database-driven Company Profile service unifying Tenant, TenantSettings,
 * and CompanyRegistration onboarding records without duplicating fields.
 */
import { prisma } from '../lib/prisma.js';

const EDIT_ALLOWED_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'CMD', 'HR']);

function cleanOptional(val) {
  if (val === undefined) return undefined;
  if (val === null) return null;
  const s = String(val).trim();
  return s === '' ? null : s;
}

export function canEditCompanyProfile(role) {
  return EDIT_ALLOWED_ROLES.has(String(role || '').toUpperCase());
}

/**
 * Retrieves the complete tenant-isolated Company Profile from Tenant, TenantSettings,
 * and linked CompanyRegistration onboarding data.
 */
export async function getCompanyProfile(tenantId, callerRole) {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      id: true,
      companyName: true,
      tenantCode: true,
      status: true,
      domainName: true,
      subdomain: true,
      logoUrl: true,
      city: true,
      gstAddress: true,
      registrationId: true,
      createdAt: true,
      settings: true,
      registration: {
        select: {
          id: true,
          companyName: true,
          companyType: true,
          domainName: true,
          subdomain: true,
          logoUrl: true,
          gstin: true,
          gstAddress: true,
          city: true,
          fullName: true,
          designation: true,
          email: true,
          hrEmail: true,
          hrName: true,
        },
      },
    },
  });

  if (!tenant) {
    const err = new Error('Organization not found');
    err.status = 404;
    throw err;
  }

  const s = tenant.settings || {};
  const reg = tenant.registration || null;
  const themeObj = s.theme && typeof s.theme === 'object' ? s.theme : {};

  return {
    tenantId: tenant.id,
    tenantCode: tenant.tenantCode,
    status: tenant.status,
    canEdit: canEditCompanyProfile(callerRole),

    // Hero / Overview
    companyName: tenant.companyName || reg?.companyName || '',
    logoUrl: s.logoUrl || tenant.logoUrl || themeObj.logoUrl || reg?.logoUrl || null,
    industry: s.industry || null,
    establishmentDate: s.establishmentDate || null,

    // Basic Information
    companyType: s.companyType || reg?.companyType || null,
    cin: s.cin || null,
    pan: s.pan || null,
    gstin: s.gstin || reg?.gstin || null,

    // Registered Address (reuses Tenant.gstAddress & Tenant.city / CompanyRegistration)
    registeredAddress: tenant.gstAddress || reg?.gstAddress || null,
    registeredCity: tenant.city || reg?.city || null,
    registeredState: s.registeredState || null,
    registeredPostalCode: s.registeredPostalCode || null,
    registeredCountry: s.registeredCountry || null,

    // Corporate Office Address & Authorized Contact Person
    corporateAddress: s.corporateAddress || null,
    corporateCity: s.corporateCity || null,
    corporateState: s.corporateState || null,
    corporatePostalCode: s.corporatePostalCode || null,
    corporateCountry: s.corporateCountry || null,
    authorizedPersonName: s.authorizedPersonName || reg?.fullName || null,
    authorizedPersonDesignation: s.authorizedPersonDesignation || reg?.designation || null,

    // Contact Details & Domains (reuses existing Tenant.domainName, Tenant.subdomain & milestoneWatcherDomains)
    officialEmail: s.officialEmail || reg?.email || null,
    officialPhone: s.officialPhone || null,
    supportEmail: s.supportEmail || null,
    website: s.website || tenant.domainName || null,
    primaryDomain: tenant.domainName || reg?.domainName || null,
    subdomain: tenant.subdomain || reg?.subdomain || null,
    secondaryDomains: Array.isArray(s.milestoneWatcherDomains) ? s.milestoneWatcherDomains : [],
  };
}

/**
 * Updates Company Profile fields transactionally across Tenant, TenantSettings,
 * and linked CompanyRegistration (preserving onboarding data when fields are omitted).
 */
export async function updateCompanyProfile(tenantId, payload, actor) {
  const existing = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      id: true,
      companyName: true,
      city: true,
      gstAddress: true,
      registrationId: true,
    },
  });

  if (!existing) {
    const err = new Error('Organization not found');
    err.status = 404;
    throw err;
  }

  await prisma.$transaction(async (tx) => {
    const tenantUpdate = {};
    if (payload.companyName !== undefined && payload.companyName.trim()) {
      tenantUpdate.companyName = payload.companyName.trim();
    }
    if (payload.registeredCity !== undefined) {
      tenantUpdate.city = cleanOptional(payload.registeredCity);
    }
    if (payload.registeredAddress !== undefined) {
      tenantUpdate.gstAddress = cleanOptional(payload.registeredAddress);
    }
    if (Object.keys(tenantUpdate).length > 0) {
      await tx.tenant.update({
        where: { id: tenantId },
        data: tenantUpdate,
      });
    }

    if (existing.registrationId) {
      const regUpdate = {};
      if (tenantUpdate.companyName) regUpdate.companyName = tenantUpdate.companyName;
      if (payload.companyType !== undefined) regUpdate.companyType = cleanOptional(payload.companyType);
      if (payload.gstin !== undefined) regUpdate.gstin = cleanOptional(payload.gstin);
      if (payload.registeredAddress !== undefined) regUpdate.gstAddress = cleanOptional(payload.registeredAddress);
      if (payload.registeredCity !== undefined) regUpdate.city = cleanOptional(payload.registeredCity);
      if (Object.keys(regUpdate).length > 0) {
        await tx.companyRegistration.update({
          where: { id: existing.registrationId },
          data: regUpdate,
        });
      }
    }

    const settingsData = {};
    const textFields = [
      'industry',
      'companyType',
      'cin',
      'pan',
      'gstin',
      'website',
      'officialEmail',
      'officialPhone',
      'supportEmail',
      'registeredState',
      'registeredPostalCode',
      'registeredCountry',
      'corporateAddress',
      'corporateCity',
      'corporateState',
      'corporatePostalCode',
      'corporateCountry',
      'authorizedPersonName',
      'authorizedPersonDesignation',
    ];
    for (const key of textFields) {
      if (payload[key] !== undefined) {
        settingsData[key] = cleanOptional(payload[key]);
      }
    }
    if (payload.establishmentDate !== undefined) {
      settingsData.establishmentDate = payload.establishmentDate
        ? new Date(payload.establishmentDate)
        : null;
    }

    if (Object.keys(settingsData).length > 0) {
      await tx.tenantSettings.upsert({
        where: { tenantId },
        create: { tenantId, ...settingsData },
        update: settingsData,
      });
    }

    if (actor?.id) {
      await tx.permissionAuditLog.create({
        data: {
          tenantId,
          actorId: actor.id,
          actorRole: String(actor.role || 'HR').toUpperCase(),
          action: 'COMPANY_PROFILE_UPDATED',
          targetRole: 'TENANT',
          details: `${actor.name || actor.email || 'Authorized user'} updated Company Profile details.`,
          changes: { updatedFields: Object.keys(payload) },
        },
      });
    }
  });

  return getCompanyProfile(tenantId, actor?.role);
}
