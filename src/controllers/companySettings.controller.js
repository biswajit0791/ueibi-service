import { Prisma } from '@prisma/client';
import { DEFAULT_WORK_SCHEDULE } from '../services/workSchedule.service.js';
import { prisma } from '../lib/prisma.js';
import { getCompanySettings, updateCompanySettings, normaliseDomain } from '../services/companySettings.service.js';
import { updateCompanySettingsSchema } from '../validations/companySettings.schema.js';
import { getTenantFinancialYear } from '../lib/financialYear.js';
import { storageService } from '../services/storage/storage.service.js';
import { buildUniqueFilename, extractStorageKey, sanitizePathSegment } from '../services/storage/storageKeys.js';

// Appearance is narrower than the rest of Company Settings: CMD may change
// milestone rules but not the company's look.
const THEME_EDITOR_ROLES = ['SUPER_ADMIN', 'ADMIN', 'HR'];

function presentSettings(settings, tenant) {
  const fy = getTenantFinancialYear(settings);
  const logoUrl = settings.logoUrl || tenant?.logoUrl || settings.theme?.logoUrl || null;
  const rawWh = settings.workingHours && typeof settings.workingHours === 'object'
    ? { ...DEFAULT_WORK_SCHEDULE, ...settings.workingHours }
    : { ...DEFAULT_WORK_SCHEDULE };
  if ((!Array.isArray(rawWh.holidayItems) || rawWh.holidayItems.length === 0) && Array.isArray(rawWh.holidays) && rawWh.holidays.length > 0) {
    rawWh.holidayItems = rawWh.holidays.map((date, idx) => ({
      id: `hol-${date}-${idx}`,
      name: 'Company Holiday',
      date,
      description: '',
      isActive: true,
    }));
  }
  return {
    milestoneWatcherDomains: settings.milestoneWatcherDomains,
    milestoneRequireApproval: settings.milestoneRequireApproval,
    milestoneAlertEnabled: settings.milestoneAlertEnabled,
    milestoneAlertDaysBefore: settings.milestoneAlertDaysBefore,
    milestoneAlertFrequencyDays: settings.milestoneAlertFrequencyDays,
    milestoneAlertOnlyNoProgress: settings.milestoneAlertOnlyNoProgress,
    milestoneAlertSubject: settings.milestoneAlertSubject,
    milestoneAlertBody: settings.milestoneAlertBody,
    theme: settings.theme ? { ...settings.theme, logoUrl: settings.theme.logoUrl || logoUrl } : (logoUrl ? { logoUrl } : null),
    logoUrl,
    workingHours: rawWh,
    financialYearStartMonth: settings.financialYearStartMonth || 4,
    financialYearStartDay: settings.financialYearStartDay || 1,
    annualReleaseLimit: settings.annualReleaseLimit ?? 10,
    allowEmployeeLicenseRelease: settings.allowEmployeeLicenseRelease ?? true,
    allowPurchasedLicenseRelease: settings.allowPurchasedLicenseRelease ?? true,
    walletCreditRule: settings.walletCreditRule || 'PRO_RATA_REMAINING_MONTHS',
    walletCreditPercentage: Number(settings.walletCreditPercentage ?? 100),
    allowWalletRenewalRedemption: settings.allowWalletRenewalRedemption ?? true,
    licenseReleasePolicyNotes: Array.isArray(settings.licenseReleasePolicyNotes) ? settings.licenseReleasePolicyNotes : null,
    currentFinancialYear: {
      label: fy.label,
      startDate: fy.startDateStr,
      endDate: fy.endDateStr,
      startMonth: fy.startMonth,
      startDay: fy.startDay,
    },
    updatedAt: settings.updatedAt,
  };
}

// ─── GET /api/company/settings ─────────────────────────────────────────────
// Any authenticated tenant user may read it — the milestone controller needs
// it to validate watcher emails regardless of who's adding them.
export async function getSettings(req, res, next) {
  try {
    // Platform operators manage the SaaS platform, not a tenant's Company
    // Settings. Keep tenant configuration isolated even on the read endpoint.
    const callerRole = String(req.user?.role || '').toUpperCase();
    if (callerRole === 'PLATFORM_OWNER' || callerRole === 'PLATFORM_SALES') {
      return res.status(403).json({ error: 'Platform operators do not have tenant Company Settings access.' });
    }
    const tenantId = req.tenantId;
    const [tenant, settings] = await Promise.all([
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { domainName: true, logoUrl: true } }),
      getCompanySettings(tenantId),
    ]);

    res.json({
      settings: presentSettings(settings, tenant),
      canEditTheme: THEME_EDITOR_ROLES.includes(String(req.user?.role || '').toUpperCase()),
      // The tenant's own registered domain is always an allowed watcher
      // domain too, even though it isn't stored in milestoneWatcherDomains.
      tenantDomain: tenant?.domainName || null,
      logoUrl: settings.logoUrl || tenant?.logoUrl || null,
    });
  } catch (err) {
    next(err);
  }
}

// ─── PATCH /api/company/settings ───────────────────────────────────────────
// HR / ADMIN / SUPER_ADMIN / CMD only (enforced by the route's `authorize`);
// the `theme` field additionally excludes CMD.
export async function patchSettings(req, res, next) {
  try {
    const parsed = updateCompanySettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }

    const {
      milestoneWatcherDomains,
      milestoneRequireApproval,
      milestoneAlertEnabled,
      milestoneAlertDaysBefore,
      milestoneAlertFrequencyDays,
      milestoneAlertOnlyNoProgress,
      milestoneAlertSubject,
      milestoneAlertBody,
      theme,
      logoUrl,
      financialYearStartMonth,
      financialYearStartDay,
      workingHours,
      annualReleaseLimit,
      allowEmployeeLicenseRelease,
      allowPurchasedLicenseRelease,
      walletCreditRule,
      walletCreditPercentage,
      allowWalletRenewalRedemption,
      licenseReleasePolicyNotes,
    } = parsed.data;

    if ((theme !== undefined || logoUrl !== undefined) && !THEME_EDITOR_ROLES.includes(String(req.user?.role || '').toUpperCase())) {
      return res.status(403).json({ error: 'Only Super Admin, Admin or HR can change the company appearance.' });
    }

    let mergedWorkingHours = workingHours;
    if (workingHours && typeof workingHours === 'object') {
      const currentSettings = await getCompanySettings(req.tenantId);
      const existingWh = (currentSettings.workingHours && typeof currentSettings.workingHours === 'object')
        ? currentSettings.workingHours
        : {};
      mergedWorkingHours = { ...DEFAULT_WORK_SCHEDULE, ...existingWh, ...workingHours };
      if (Array.isArray(workingHours.holidayItems)) {
        mergedWorkingHours.holidays = Array.from(
          new Set(
            workingHours.holidayItems
              .filter((h) => h && h.isActive !== false && h.date)
              .map((h) => h.date)
          )
        );
      }
    }

    const updated = await updateCompanySettings(req.tenantId, {
      milestoneWatcherDomains: milestoneWatcherDomains?.map(normaliseDomain),
      milestoneRequireApproval,
      milestoneAlertEnabled,
      milestoneAlertDaysBefore,
      milestoneAlertFrequencyDays,
      milestoneAlertOnlyNoProgress,
      milestoneAlertSubject,
      milestoneAlertBody,
      financialYearStartMonth,
      financialYearStartDay,
      workingHours: mergedWorkingHours,
      logoUrl,
      annualReleaseLimit,
      allowEmployeeLicenseRelease,
      allowPurchasedLicenseRelease,
      walletCreditRule,
      walletCreditPercentage,
      allowWalletRenewalRedemption,
      licenseReleasePolicyNotes,
      theme: theme === undefined || theme === null
        ? theme
        : { ...theme, updatedBy: { id: req.user.id, name: req.user.name || req.user.email }, updatedAt: new Date().toISOString() },
    });

    res.json({ settings: presentSettings(updated) });
  } catch (err) {
    next(err);
  }
}

// ─── POST /api/company/logo ────────────────────────────────────────────────
// Upload or update the tenant's company logo
export async function uploadCompanyLogo(req, res, next) {
  try {
    const tenantId = req.tenantId;
    if (!tenantId) {
      return res.status(403).json({ error: 'Tenant context required' });
    }

    let logoUrl = req.body?.logoUrl;
    let uploadedKey = null;
    if (req.file) {
      const storedName = buildUniqueFilename(req.file.originalname, 'logo');
      const key = `tenants/${sanitizePathSegment(tenantId)}/branding/logo/${storedName}`;
      const stored = await storageService.putObject({
        key,
        buffer: req.file.buffer,
        contentType: req.file.mimetype || 'application/octet-stream',
      });
      logoUrl = stored.url;
      uploadedKey = stored.storageKey;
    }
    if (!logoUrl) {
      return res.status(400).json({ error: 'No logo file or logoUrl provided' });
    }

    // Tenant isolation: read and update strictly for current tenant
    const currentTenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { logoUrl: true },
    });

    if (currentTenant?.logoUrl && currentTenant.logoUrl !== logoUrl) {
      const oldKey = extractStorageKey(currentTenant.logoUrl);
      if (oldKey) {
        await storageService.delete(oldKey).catch(() => {});
      }
    }

    try {
      await prisma.tenant.update({
        where: { id: tenantId },
        data: { logoUrl },
      });
    } catch (dbErr) {
      if (uploadedKey) {
        await storageService.delete(uploadedKey).catch(() => {});
      }
      throw dbErr;
    }

    const settings = await getCompanySettings(tenantId);
    const existingTheme = settings.theme && typeof settings.theme === 'object' ? settings.theme : {};
    await prisma.tenantSettings.upsert({
      where: { tenantId },
      update: {
        logoUrl,
        theme: {
          ...existingTheme,
          logoUrl,
          updatedBy: { id: req.user.id, name: req.user.name || req.user.email },
          updatedAt: new Date().toISOString(),
        },
      },
      create: {
        tenantId,
        logoUrl,
        theme: {
          logoUrl,
          updatedBy: { id: req.user.id, name: req.user.name || req.user.email },
          updatedAt: new Date().toISOString(),
        },
      },
    });

    res.json({
      message: 'Company logo uploaded successfully',
      logoUrl,
    });
  } catch (err) {
    next(err);
  }
}

// ─── DELETE /api/company/logo ──────────────────────────────────────────────
// Remove the tenant's company logo and restore default branding
export async function deleteCompanyLogo(req, res, next) {
  try {
    const tenantId = req.tenantId;
    if (!tenantId) {
      return res.status(403).json({ error: 'Tenant context required' });
    }

    const currentTenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { logoUrl: true },
    });

    if (currentTenant?.logoUrl) {
      const oldKey = extractStorageKey(currentTenant.logoUrl);
      if (oldKey) {
        await storageService.delete(oldKey).catch(() => {});
      }
    }

    await prisma.tenant.update({
      where: { id: tenantId },
      data: { logoUrl: null },
    });

    const settings = await getCompanySettings(tenantId);
    let updatedTheme = null;
    if (settings.theme && typeof settings.theme === 'object') {
      const { logoUrl, ...rest } = settings.theme;
      updatedTheme = Object.keys(rest).length > 0 ? rest : null;
    }

    await prisma.tenantSettings.upsert({
      where: { tenantId },
      update: {
        logoUrl: null,
        theme: updatedTheme === null ? Prisma.DbNull : updatedTheme,
      },
      create: {
        tenantId,
        logoUrl: null,
      },
    });

    res.json({
      message: 'Company logo removed successfully',
      logoUrl: null,
    });
  } catch (err) {
    next(err);
  }
}

// ─── GET /api/company/watcher-candidates ───────────────────────────────────
// Returns every active member (with designation) so any of them can be picked as a milestone watcher.
export async function getWatcherCandidates(req, res, next) {
  try {
    const employees = await prisma.tenantUser.findMany({
      where: {
        tenantId: req.tenantId,
        status: 'ACTIVE',
        isDeleted: false,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true,
        designation: true,
        managerId: true,
      },
      orderBy: { name: 'asc' },
    });

    res.json({ employees });
  } catch (err) {
    next(err);
  }
}

// ─── GET /api/company/top-level-employees ──────────────────────────────────
// Returns top-level employees (Leadership, CMD, Admin, HR, Directors) for Watcher selection.
export async function getTopLevelEmployees(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const TOP_ROLES = ['SUPER_ADMIN', 'ADMIN', 'CMD', 'DIRECTOR', 'HR', 'LEADERSHIP'];

    const employees = await prisma.tenantUser.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        isDeleted: false,
        role: { in: TOP_ROLES },
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true,
        designation: true,
      },
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
    });

    res.json({ employees });
  } catch (err) {
    next(err);
  }
}
