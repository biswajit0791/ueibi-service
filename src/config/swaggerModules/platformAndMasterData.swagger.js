import {
  AUTH_SECURITY,
  PUBLIC_SECURITY,
  idPathParam,
  queryParam,
  jsonBody,
  jsonResp,
  stdErrors,
  paginationQueryParams,
} from './_helpers.js';

/**
 * Generates CRUD + status toggle OpenAPI path entries for Master Data entities
 * mounted at both /admin/master-data and /platform/master-data.
 */
function buildMasterDataPaths(prefix, opPrefix) {
  const paths = {};
  const listParams = (extraParams = []) => [
    queryParam('search', 'string', 'Search query'),
    queryParam('status', 'string', 'Active status filter', { enum: ['all', 'active', 'inactive'], default: 'all' }),
    queryParam('page', 'integer', 'Page number', { minimum: 1, default: 1 }),
    queryParam('limit', 'integer', 'Page size', { minimum: 1, maximum: 100, default: 50 }),
    ...extraParams,
  ];

  paths[`${prefix}/active`] = {
    get: {
      tags: ['Master Data'],
      summary: `Get Active Master Data Lists (${prefix})`,
      description: 'Returns active cities, industries, and subscription durations for BDM coupons & registration forms.',
      operationId: `${opPrefix}GetActiveMasterData`,
      security: AUTH_SECURITY,
      responses: {
        200: jsonResp('Active master data collections'),
        401: { $ref: '#/components/responses/Unauthorized' },
      },
    },
  };

  const specs = [
    {
      segment: 'cities',
      singular: 'City',
      plural: 'Cities',
      extraListParams: [queryParam('state', 'string', 'Filter by state name')],
      createSchema: {
        type: 'object',
        required: ['name', 'state'],
        properties: {
          name: { type: 'string', maxLength: 100 },
          state: { type: 'string', maxLength: 100 },
          country: { type: 'string', maxLength: 100, default: 'India' },
          isActive: { type: 'boolean', default: true },
        },
      },
      updateSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', maxLength: 100 },
          state: { type: 'string', maxLength: 100 },
          country: { type: 'string', maxLength: 100 },
          isActive: { type: 'boolean' },
        },
      },
    },
    {
      segment: 'industries',
      singular: 'Industry',
      plural: 'Industries',
      extraListParams: [],
      createSchema: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string', maxLength: 100 },
          description: { type: 'string', maxLength: 500, nullable: true },
          isActive: { type: 'boolean', default: true },
        },
      },
      updateSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', maxLength: 100 },
          description: { type: 'string', maxLength: 500, nullable: true },
          isActive: { type: 'boolean' },
        },
      },
    },
    {
      segment: 'subscription-durations',
      singular: 'SubscriptionDuration',
      plural: 'Subscription Durations',
      extraListParams: [],
      createSchema: {
        type: 'object',
        required: ['name', 'years'],
        properties: {
          name: { type: 'string', maxLength: 50 },
          years: { type: 'integer', minimum: 1, maximum: 10 },
          months: { type: 'integer' },
          displayOrder: { type: 'integer', default: 0 },
          isActive: { type: 'boolean', default: true },
        },
      },
      updateSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', maxLength: 50 },
          years: { type: 'integer', minimum: 1, maximum: 10 },
          months: { type: 'integer' },
          displayOrder: { type: 'integer' },
          isActive: { type: 'boolean' },
        },
      },
    },
  ];

  for (const s of specs) {
    const base = `${prefix}/${s.segment}`;
    paths[base] = {
      get: {
        tags: ['Master Data'],
        summary: `List Master ${s.plural} (${prefix})`,
        description: `Paginated listing of master ${s.plural.toLowerCase()} with status filter and coupon usage counts.`,
        operationId: `${opPrefix}List${s.singular}`,
        security: AUTH_SECURITY,
        parameters: listParams(s.extraListParams),
        responses: { 200: jsonResp(`Paginated ${s.plural}`), ...stdErrors(true) },
      },
      post: {
        tags: ['Master Data'],
        summary: `Create Master ${s.singular} (${prefix})`,
        description: `Creates a new master ${s.singular.toLowerCase()} entry (Platform Owner only).`,
        operationId: `${opPrefix}Create${s.singular}`,
        security: AUTH_SECURITY,
        requestBody: jsonBody(s.createSchema),
        responses: { 201: jsonResp(`Created ${s.singular}`), ...stdErrors(true) },
      },
    };
    paths[`${base}/{id}`] = {
      get: {
        tags: ['Master Data'],
        summary: `Get Master ${s.singular} by ID (${prefix})`,
        description: `Retrieves a single ${s.singular.toLowerCase()} record.`,
        operationId: `${opPrefix}Get${s.singular}`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', `${s.singular} ID`)],
        responses: { 200: jsonResp(`${s.singular} record`), ...stdErrors(true) },
      },
      put: {
        tags: ['Master Data'],
        summary: `Update Master ${s.singular} (${prefix})`,
        description: `Updates master ${s.singular.toLowerCase()} attributes (Platform Owner only).`,
        operationId: `${opPrefix}Update${s.singular}`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', `${s.singular} ID`)],
        requestBody: jsonBody(s.updateSchema),
        responses: { 200: jsonResp(`Updated ${s.singular}`), ...stdErrors(true) },
      },
      delete: {
        tags: ['Master Data'],
        summary: `Delete Master ${s.singular} (${prefix})`,
        description: `Deletes or soft-removes a master ${s.singular.toLowerCase()} entry.`,
        operationId: `${opPrefix}Delete${s.singular}`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', `${s.singular} ID`)],
        responses: { 200: jsonResp(`${s.singular} deleted`), ...stdErrors(true) },
      },
    };
    paths[`${base}/{id}/status`] = {
      patch: {
        tags: ['Master Data'],
        summary: `Toggle Master ${s.singular} Active Status (${prefix})`,
        description: `Activates or deactivates a master ${s.singular.toLowerCase()} record.`,
        operationId: `${opPrefix}Toggle${s.singular}Status`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', `${s.singular} ID`)],
        requestBody: jsonBody({
          type: 'object',
          required: ['isActive'],
          properties: { isActive: { type: 'boolean' } },
        }),
        responses: { 200: jsonResp(`Updated ${s.singular} status`), ...stdErrors(true) },
      },
    };
  }

  return paths;
}

/**
 * Generates shared Designations or Organization Structures CRUD endpoints across
 * /platform/... and /platform-admin/... mounts.
 */
function buildLookupCrudPaths(basePath, opPrefix, entityLabel, includeDefaultFlag = false) {
  const inputProps = {
    name: { type: 'string', maxLength: 100 },
    code: { type: 'string', maxLength: 50, pattern: '^[A-Z0-9_-]+$' },
    description: { type: 'string', maxLength: 500, nullable: true },
    isActive: { type: 'boolean', default: true },
    displayOrder: { type: 'integer', minimum: 0, default: 0 },
    ...(includeDefaultFlag ? { isDefault: { type: 'boolean', default: false } } : {}),
  };

  return {
    [basePath]: {
      get: {
        tags: ['Platform Admin'],
        summary: `List ${entityLabel} (${basePath})`,
        description: `Admin listing of ${entityLabel.toLowerCase()} with search, status filter, and registered company usage counts.`,
        operationId: `${opPrefix}List`,
        security: AUTH_SECURITY,
        parameters: [
          queryParam('search', 'string', 'Search query'),
          queryParam('status', 'string', 'Status filter', { enum: ['all', 'active', 'inactive'], default: 'all' }),
          ...paginationQueryParams.slice(0, 2),
        ],
        responses: { 200: jsonResp(`${entityLabel} list`), ...stdErrors(true) },
      },
      post: {
        tags: ['Platform Admin'],
        summary: `Create ${entityLabel} (${basePath})`,
        description: `Creates a new platform ${entityLabel.toLowerCase()} record.`,
        operationId: `${opPrefix}Create`,
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['name', 'code'],
          properties: inputProps,
        }),
        responses: { 201: jsonResp(`Created ${entityLabel}`), ...stdErrors(true) },
      },
    },
    [`${basePath}/{id}`]: {
      get: {
        tags: ['Platform Admin'],
        summary: `Get ${entityLabel} by ID (${basePath})`,
        description: `Fetches details for a single ${entityLabel.toLowerCase()} entry.`,
        operationId: `${opPrefix}Get`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', `${entityLabel} ID`)],
        responses: { 200: jsonResp(`${entityLabel} record`), ...stdErrors(true) },
      },
      put: {
        tags: ['Platform Admin'],
        summary: `Update ${entityLabel} (${basePath})`,
        description: `Updates an existing ${entityLabel.toLowerCase()} record.`,
        operationId: `${opPrefix}Update`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', `${entityLabel} ID`)],
        requestBody: jsonBody({
          type: 'object',
          required: ['name', 'code'],
          properties: inputProps,
        }),
        responses: { 200: jsonResp(`Updated ${entityLabel}`), ...stdErrors(true) },
      },
      delete: {
        tags: ['Platform Admin'],
        summary: `Delete ${entityLabel} (${basePath})`,
        description: `Deletes an unused ${entityLabel.toLowerCase()} record.`,
        operationId: `${opPrefix}Delete`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', `${entityLabel} ID`)],
        responses: { 200: jsonResp(`${entityLabel} deleted`), ...stdErrors(true) },
      },
    },
    [`${basePath}/{id}/status`]: {
      patch: {
        tags: ['Platform Admin'],
        summary: `Toggle ${entityLabel} Status (${basePath})`,
        description: `Enables or disables a ${entityLabel.toLowerCase()} item.`,
        operationId: `${opPrefix}ToggleStatus`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', `${entityLabel} ID`)],
        requestBody: jsonBody({
          type: 'object',
          required: ['isActive'],
          properties: { isActive: { type: 'boolean' } },
        }),
        responses: { 200: jsonResp(`Updated ${entityLabel} status`), ...stdErrors(true) },
      },
    },
  };
}

/**
 * Generates registration-configurations endpoints mounted on both /platform and /platform-admin.
 */
function buildRegistrationConfigPaths(basePath, opPrefix) {
  return {
    [basePath]: {
      get: {
        tags: ['Platform Admin'],
        summary: `List All Registration Configurations (${basePath})`,
        description: 'Lists system registration, OTP, and billing configuration keys.',
        operationId: `${opPrefix}List`,
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Configuration items array'), ...stdErrors(true) },
      },
    },
    [`${basePath}/history`]: {
      get: {
        tags: ['Platform Admin'],
        summary: `Get Configuration Change Audit History (${basePath})`,
        description: 'Returns recent changes made to registration configurations.',
        operationId: `${opPrefix}History`,
        security: AUTH_SECURITY,
        parameters: [
          queryParam('limit', 'integer', 'Maximum records', { default: 50 }),
          queryParam('key', 'string', 'Filter by configuration key'),
          queryParam('category', 'string', 'Filter by configuration category'),
        ],
        responses: { 200: jsonResp('Audit history entries'), ...stdErrors(true) },
      },
    },
    [`${basePath}/restore-defaults`]: {
      post: {
        tags: ['Platform Admin'],
        summary: `Restore Default Registration Configurations (${basePath})`,
        description: 'Resets all registration configuration keys back to baseline defaults.',
        operationId: `${opPrefix}RestoreDefaults`,
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          properties: { reason: { type: 'string' } },
        }, false),
        responses: { 200: jsonResp('Restored default configurations'), ...stdErrors(true) },
      },
    },
    [`${basePath}/bulk`]: {
      put: {
        tags: ['Platform Admin'],
        summary: `Bulk Update Registration Configurations (${basePath})`,
        description: 'Atomically updates multiple registration settings with audit trail logging.',
        operationId: `${opPrefix}BulkUpdate`,
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['configs'],
          properties: {
            configs: {
              type: 'array',
              items: {
                type: 'object',
                required: ['key', 'value'],
                properties: {
                  key: { type: 'string' },
                  value: {},
                  isActive: { type: 'boolean' },
                },
              },
            },
            reason: { type: 'string' },
          },
        }),
        responses: { 200: jsonResp('Updated configurations summary'), ...stdErrors(true) },
      },
    },
    [`${basePath}/{key}`]: {
      get: {
        tags: ['Platform Admin'],
        summary: `Get Registration Configuration by Key (${basePath})`,
        description: 'Retrieves a single registration configuration key and its typed value.',
        operationId: `${opPrefix}GetByKey`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('key', 'Configuration key (e.g. GST_RATE, LOGIN_2FA_ENABLED)')],
        responses: { 200: jsonResp('Configuration item'), ...stdErrors(true) },
      },
      put: {
        tags: ['Platform Admin'],
        summary: `Update Registration Configuration by Key (${basePath})`,
        description: 'Updates a single registration setting and logs operator IP/user-agent.',
        operationId: `${opPrefix}UpdateByKey`,
        security: AUTH_SECURITY,
        parameters: [idPathParam('key', 'Configuration key')],
        requestBody: jsonBody({
          type: 'object',
          required: ['value'],
          properties: {
            value: { description: 'New configuration value' },
            isActive: { type: 'boolean' },
            reason: { type: 'string' },
          },
        }),
        responses: { 200: jsonResp('Updated configuration item'), ...stdErrors(true) },
      },
    },
  };
}

/**
 * OpenAPI definitions for Master Data, Platform Admin, Internal Team, Branding,
 * Login History & Analytics, Promotions, Subscriptions, Revenue Export, Tickets, Leads, and Health.
 */
export const platformAndMasterDataSwagger = {
  tags: [
    { name: 'Platform Admin', description: 'Platform Owner configuration: designations, legal structures & registration settings' },
    { name: 'Billing', description: 'Subscription packages, invoices, payments, promotions, and renewals' },
    { name: 'Legal', description: 'Public legal policies & agreement documents' },
  ],
  schemas: {
    PromotionOfferInput: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', minLength: 2 },
        description: { type: 'string', nullable: true },
        badgeText: { type: 'string', maxLength: 100, nullable: true },
        code: { type: 'string', pattern: '^[A-Za-z0-9_-]+$', nullable: true },
        paidMonths: { type: 'integer', minimum: 1, default: 12 },
        freeMonths: { type: 'integer', minimum: 1, default: 2 },
        minSeats: { type: 'integer', minimum: 1, default: 1 },
        priority: { type: 'integer', minimum: 0, default: 0 },
        allowCoupons: { type: 'boolean', default: true },
        allowNoCoupon: { type: 'boolean', default: false },
        couponIds: { type: 'array', items: { type: 'string' }, default: [] },
        active: { type: 'boolean', default: true },
        isArchived: { type: 'boolean', default: false },
        startsAt: { type: 'string', format: 'date-time' },
        expiresAt: { type: 'string', format: 'date-time', nullable: true },
        applyToAllPackages: { type: 'boolean', default: true },
        packageIds: { type: 'array', items: { type: 'string' }, default: [] },
        eligibility: { type: 'string', enum: ['ALL', 'NEW_REGISTRATIONS', 'RENEWALS'], default: 'ALL' },
        usageLimit: { type: 'integer', minimum: 1, nullable: true },
      },
    },
  },
  paths: {
    ...buildMasterDataPaths('/admin/master-data', 'adminMaster'),
    ...buildMasterDataPaths('/platform/master-data', 'platformMaster'),
    ...buildLookupCrudPaths('/platform/designations', 'platformDesig', 'Designations', true),
    ...buildLookupCrudPaths('/platform-admin/designations', 'platformAdminDesig', 'Designations (Platform Admin Alias)', true),
    ...buildLookupCrudPaths('/platform/organization-structures', 'platformOrgStruct', 'Organization Structures', false),
    ...buildLookupCrudPaths('/platform-admin/organization-structures', 'platformAdminOrgStruct', 'Organization Structures (Platform Admin)', false),
    ...buildRegistrationConfigPaths('/platform/registration-configurations', 'platformRegCfg'),
    ...buildRegistrationConfigPaths('/platform-admin/registration-configurations', 'platformAdminRegCfg'),

    // ── Platform Branding & System Health / Announcements ───────────────────
    '/platform/branding': {
      get: {
        tags: ['Platform'],
        summary: 'Get Platform Branding Configuration',
        description: 'Public endpoint returning white-label platform name, tagline, logos, favicon, and theme palette.',
        operationId: 'getPlatformBranding',
        security: PUBLIC_SECURITY,
        responses: { 200: jsonResp('Platform branding settings') },
      },
      put: {
        tags: ['Platform'],
        summary: 'Update Platform Branding Configuration',
        description: 'Updates platform logos, name, colors, gradients, and legal copyright text (Platform Owner only).',
        operationId: 'updatePlatformBranding',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['platformName'],
          properties: {
            platformName: { type: 'string', maxLength: 80 },
            tagline: { type: 'string', maxLength: 160 },
            badgeText: { type: 'string', maxLength: 60 },
            logoUrl: { type: 'string', nullable: true },
            logoDarkUrl: { type: 'string', nullable: true },
            iconUrl: { type: 'string', nullable: true },
            faviconUrl: { type: 'string', nullable: true },
            primaryColor: { type: 'string', example: '#4f46e5' },
            gradientStart: { type: 'string', example: '#4f46e5' },
            gradientEnd: { type: 'string', example: '#3b82f6' },
            copyrightText: { type: 'string', maxLength: 200 },
          },
        }),
        responses: { 200: jsonResp('Updated branding'), ...stdErrors(true) },
      },
    },
    '/platform/branding/reset': {
      post: {
        tags: ['Platform'],
        summary: 'Reset Platform Branding to Defaults',
        description: 'Restores system default platform branding assets and palette.',
        operationId: 'resetPlatformBranding',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Reset branding'), ...stdErrors(true) },
      },
    },
    '/platform/system-health': {
      get: {
        tags: ['Platform'],
        summary: 'Get Real-Time Infrastructure & System Health',
        description: 'Returns PostgreSQL latency, Mongo/Kafka status, process memory, CPU info, and active announcement.',
        operationId: 'getPlatformSystemHealth',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Infrastructure health telemetry'), ...stdErrors(true) },
      },
    },
    '/platform/announcements': {
      post: {
        tags: ['Platform'],
        summary: 'Publish Platform Maintenance Announcement',
        description: 'Creates a platform-wide announcement banner visible across tenant dashboards.',
        operationId: 'createPlatformAnnouncement',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          properties: {
            title: { type: 'string', default: 'System Notice' },
            message: { type: 'string' },
            type: { type: 'string', enum: ['INFO', 'WARNING', 'MAINTENANCE', 'CRITICAL'], default: 'INFO' },
            isActive: { type: 'boolean', default: true },
            endsAt: { type: 'string', format: 'date-time', nullable: true },
          },
        }),
        responses: { 201: jsonResp('Created announcement'), ...stdErrors(true) },
      },
    },

    // ── Platform Registrations Management Extensions ────────────────────────
    '/platform/registrations/{id}/send-link': {
      post: {
        tags: ['Platform'],
        summary: 'Send Onboarding Verification / Action Link to HR or Finance',
        description: 'Issues a fresh time-limited RegistrationActionToken and emails the action link to HR or Finance.',
        operationId: 'sendPlatformRegistrationRoleLink',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Registration ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: { target: { type: 'string', enum: ['HR', 'FINANCE'], default: 'FINANCE' } },
        }, false),
        responses: { 200: jsonResp('Action link dispatched'), ...stdErrors(true) },
      },
    },
    '/platform/registrations/{id}/recipient-email': {
      patch: {
        tags: ['Platform'],
        summary: 'Correct HR / Finance Recipient Email on Registration',
        description: 'Updates HR or Finance email address for a pending registration and optionally sends a fresh action link immediately.',
        operationId: 'updateRegistrationRecipientEmail',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Registration ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['role', 'email'],
          properties: {
            role: { type: 'string', enum: ['HR', 'FINANCE'] },
            email: { type: 'string', format: 'email' },
            sendLinkImmediately: { type: 'boolean', default: true },
            reason: { type: 'string' },
          },
        }),
        responses: { 200: jsonResp('Updated recipient email'), ...stdErrors(true) },
      },
    },
    '/platform/registrations/{id}/re-signup': {
      delete: {
        tags: ['Platform'],
        summary: 'Allow Company Re-Signup (Release Domain/Registration)',
        description: 'Cancels/clears a failed or stalled registration so the organization can re-register cleanly.',
        operationId: 'reSignupPlatformRegistration',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Registration ID')],
        responses: { 200: jsonResp('Registration cleared for re-signup'), ...stdErrors(true) },
      },
    },
    '/platform/registrations/{id}/verification': {
      get: {
        tags: ['Platform'],
        summary: 'Get Registration Verification History',
        description: 'Returns KYC/verification review decisions for a company registration (newest first).',
        operationId: 'getPlatformRegistrationVerification',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Registration ID')],
        responses: { 200: jsonResp('Verification history entries'), ...stdErrors(true) },
      },
    },
    '/platform/registrations/{id}/verify': {
      post: {
        tags: ['Platform'],
        summary: 'Record Registration Verification Decision',
        description: 'Marks a registration verification decision (e.g. VERIFIED or REJECTED) with audit logging.',
        operationId: 'verifyPlatformRegistration',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Registration ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['VERIFIED', 'REJECTED', 'PENDING'] },
            notes: { type: 'string', description: 'Required when rejecting' },
          },
        }),
        responses: { 200: jsonResp('Recorded verification decision'), 409: jsonResp('Already in requested state'), ...stdErrors(true) },
      },
    },
    '/platform/registrations/{id}/manual-cheque-verify': {
      post: {
        tags: ['Platform'],
        summary: 'Manually Verify Cheque Payment & Activate Tenant',
        description: 'Marks an offline cheque registration as COMPLETED/ACTIVE and triggers workspace provisioning.',
        operationId: 'manualChequeVerifyRegistration',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Registration ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            chequeNumber: { type: 'string' },
            chequeDate: { type: 'string', format: 'date' },
            transactionId: { type: 'string' },
          },
        }, false),
        responses: { 200: jsonResp('Cheque verified and tenant activated'), ...stdErrors(true) },
      },
    },
    '/platform/registrations/{id}/confirm-payment': {
      post: {
        tags: ['Platform'],
        summary: 'Confirm Registration Payment Receipt',
        description: 'Records manual payment confirmation across supported payment modes (ONLINE, CHEQUE, BANK_TRANSFER, UPI, CASH, ADJUSTMENT, LEGACY) and completes activation.',
        operationId: 'confirmPlatformRegistrationPayment',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Registration ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['paymentMethod'],
          properties: {
            paymentMethod: { type: 'string', enum: ['ONLINE', 'CHEQUE', 'BANK_TRANSFER', 'UPI', 'CASH', 'ADJUSTMENT', 'LEGACY'] },
            transactionReference: { type: 'string', description: 'UTR / cheque / bank reference number' },
            paymentDate: { type: 'string', format: 'date-time' },
            amount: { type: 'number', minimum: 0 },
            remarks: { type: 'string' },
          },
        }),
        responses: { 200: jsonResp('Payment confirmed'), ...stdErrors(true) },
      },
    },
    '/platform/registrations/{id}/refund': {
      post: {
        tags: ['Platform'],
        summary: 'Mark Registration Payment as Refunded',
        description: 'Updates registration paymentStatus to REFUND and suspends provisioned tenant access if active.',
        operationId: 'refundPlatformRegistration',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Registration ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            reason: { type: 'string' },
            reference: { type: 'string' },
          },
        }, false),
        responses: { 200: jsonResp('Payment marked refunded'), ...stdErrors(true) },
      },
    },

    // ── Platform Internal Team / Staff & Permissions ────────────────────────
    '/platform/my-permissions': {
      get: {
        tags: ['Platform'],
        summary: 'Get Logged-in Platform Staff Effective Menu Permissions',
        description: 'Returns effective menu permissions and full platform menus catalog for the signed-in platform staff/owner.',
        operationId: 'getMyPlatformPermissions',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Effective platform menu permissions'), 401: { $ref: '#/components/responses/Unauthorized' } },
      },
    },
    '/platform/staff': {
      get: {
        tags: ['Platform'],
        summary: 'List Platform Internal / Sales Team Members',
        description: 'Lists PLATFORM_SALES staff accounts enriched with menu permissions, renewals, and BDM metrics.',
        operationId: 'listPlatformStaff',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Internal staff members and summary'), ...stdErrors(true) },
      },
      post: {
        tags: ['Platform'],
        summary: 'Invite Platform Internal / Sales Team Member',
        description: 'Creates a PLATFORM_SALES staff account and emails a set-password setup link.',
        operationId: 'createPlatformStaff',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['name', 'email'],
          properties: {
            name: { type: 'string', minLength: 2, maxLength: 120 },
            email: { type: 'string', format: 'email' },
            designation: { type: 'string', maxLength: 120 },
          },
        }),
        responses: { 201: jsonResp('Created staff account'), 409: jsonResp('Email already exists'), ...stdErrors(true) },
      },
    },
    '/platform/staff/performance': {
      get: {
        tags: ['Platform'],
        summary: 'Get Sales Team Leaderboard & Renewal Performance Summary',
        description: 'Returns aggregated renewals, seats, revenue, discounts, and leaderboard rankings for platform sales staff.',
        operationId: 'getPlatformStaffPerformance',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Sales team performance leaderboard'), ...stdErrors(true) },
      },
    },
    '/platform/internal-team': {
      get: {
        tags: ['Platform'],
        summary: 'List Internal Team Members (Alias)',
        description: 'Alias of /platform/staff listing internal sales/operations team members with renewal & coupon metrics.',
        operationId: 'listPlatformInternalTeam',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Internal team members list'), ...stdErrors(true) },
      },
      post: {
        tags: ['Platform'],
        summary: 'Invite Internal Team Member (Alias)',
        description: 'Alias of POST /platform/staff creating a PLATFORM_SALES staff user and sending setup email.',
        operationId: 'createPlatformInternalTeamMember',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['name', 'email'],
          properties: {
            name: { type: 'string' },
            email: { type: 'string', format: 'email' },
            designation: { type: 'string' },
          },
        }),
        responses: { 201: jsonResp('Created staff account'), ...stdErrors(true) },
      },
    },
    '/platform/staff/{id}': {
      patch: {
        tags: ['Platform'],
        summary: 'Update Platform Staff Profile / Status / Credentials',
        description: 'Updates name, email, designation, ACTIVE/SUSPENDED status, or password for an internal team member.',
        operationId: 'updatePlatformStaffMember',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Platform Staff User ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 2, maxLength: 120 },
            email: { type: 'string', format: 'email' },
            designation: { type: 'string', maxLength: 120 },
            status: { type: 'string', enum: ['ACTIVE', 'INACTIVE', 'SUSPENDED', 'INVITED', 'EXITED'] },
            password: { type: 'string', minLength: 6, maxLength: 100 },
            mustChangePassword: { type: 'boolean' },
          },
        }),
        responses: { 200: jsonResp('Updated staff member'), 409: jsonResp('Email conflict'), ...stdErrors(true) },
      },
    },
    '/platform/staff/{id}/direct-reset': {
      post: {
        tags: ['Platform'],
        summary: 'Direct Reset Staff Temporary Password',
        description: 'Generates or applies a temporary password for a platform staff account and forces password rotation on next login.',
        operationId: 'directResetPlatformStaffPassword',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Platform Staff User ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: { customPassword: { type: 'string' } },
        }, false),
        responses: { 200: jsonResp('Temporary password issued'), ...stdErrors(true) },
      },
    },
    '/platform/staff/{id}/permissions': {
      get: {
        tags: ['Platform'],
        summary: 'Get Platform Staff Menu Permissions',
        description: 'Retrieves menu-level visibility/access permissions assigned to a specific staff user.',
        operationId: 'getPlatformStaffPermissions',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Platform Staff User ID')],
        responses: { 200: jsonResp('Staff permissions and platform menu catalog'), ...stdErrors(true) },
      },
      put: {
        tags: ['Platform'],
        summary: 'Update Platform Staff Menu Permissions',
        description: 'Replaces menu-level access flags for a specific platform staff member.',
        operationId: 'updatePlatformStaffPermissions',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Platform Staff User ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['permissions'],
          properties: { permissions: { type: 'object', additionalProperties: { type: 'boolean' } } },
        }),
        responses: { 200: jsonResp('Updated menu permissions'), ...stdErrors(true) },
      },
    },
    '/platform/staff/{id}/renewals': {
      get: {
        tags: ['Platform'],
        summary: 'Get Staff Member Renewal & Coupon Ledger',
        description: 'Returns detailed subscription renewals, coupon attribution, and revenue influenced by a staff member.',
        operationId: 'getPlatformStaffRenewalHistory',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Platform Staff User ID')],
        responses: { 200: jsonResp('Staff renewal and coupon performance ledger'), ...stdErrors(true) },
      },
    },

    // ── Login History, Monitoring & Session Control ─────────────────────────
    '/platform/login-history': {
      get: {
        tags: ['Platform'],
        summary: 'List Cross-Tenant Login History & Session Usage',
        description: 'Paginated cross-tenant user login and active session summary.',
        operationId: 'getPlatformLoginHistory',
        security: AUTH_SECURITY,
        parameters: [
          ...paginationQueryParams,
          queryParam('fromDate', 'string', 'Filter start date (ISO/YYYY-MM-DD)'),
          queryParam('toDate', 'string', 'Filter end date (ISO/YYYY-MM-DD)'),
          queryParam('companyId', 'string', 'Filter by Tenant ID'),
          queryParam('userId', 'string', 'Filter by User ID'),
          queryParam('sortBy', 'string', 'Sort column'),
          queryParam('sortOrder', 'string', 'Sort order', { enum: ['asc', 'desc'] }),
        ],
        responses: { 200: jsonResp('Paginated login history rows'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/metrics': {
      get: {
        tags: ['Platform'],
        summary: 'Get Live Server & Database Monitoring Metrics',
        description: 'Returns concurrent sessions, CPU/RAM load, and DB health telemetry.',
        operationId: 'getPlatformLoginHistoryMetrics',
        security: AUTH_SECURITY,
        parameters: [queryParam('companyId', 'string', 'Optional Tenant ID filter')],
        responses: { 200: jsonResp('Live monitoring metrics'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/analytics': {
      get: {
        tags: ['Platform'],
        summary: 'Get Login Activity & Peak Usage Matrix',
        description: 'Returns hourly/daily activity heatmaps and login trends.',
        operationId: 'getPlatformLoginAnalytics',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('range', 'string', 'Range preset (e.g. 7d, 30d)', { default: '7d' }),
          queryParam('fromDate', 'string', 'Custom range start'),
          queryParam('toDate', 'string', 'Custom range end'),
          queryParam('companyId', 'string', 'Tenant filter'),
          queryParam('userId', 'string', 'User filter'),
        ],
        responses: { 200: jsonResp('Login analytics matrix'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/companies': {
      get: {
        tags: ['Platform'],
        summary: 'List Companies for Login History Filter',
        description: 'Returns tenant list ordered alphabetically for monitoring filter dropdowns.',
        operationId: 'getLoginHistoryCompanies',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Companies dropdown items'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/users': {
      get: {
        tags: ['Platform'],
        summary: 'List Users for Login History Filter',
        description: 'Returns users (optionally scoped to companyId) for monitoring filter dropdowns.',
        operationId: 'getLoginHistoryUsers',
        security: AUTH_SECURITY,
        parameters: [queryParam('companyId', 'string', 'Optional Tenant ID')],
        responses: { 200: jsonResp('Users dropdown items'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/users/{userId}': {
      get: {
        tags: ['Platform'],
        summary: 'Get Detailed User Sessions & Devices',
        description: 'Returns full device, IP, browser, and session history for a single user.',
        operationId: 'getPlatformUserSessionsDetail',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('userId', 'User ID'),
          ...paginationQueryParams.slice(0, 2),
        ],
        responses: { 200: jsonResp('User session & device breakdown'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/sessions/{sessionId}/terminate': {
      post: {
        tags: ['Platform'],
        summary: 'Force Terminate Active User Session',
        description: 'Revokes an individual active session token immediately.',
        operationId: 'terminatePlatformUserSession',
        security: AUTH_SECURITY,
        parameters: [idPathParam('sessionId', 'Session ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: { reason: { type: 'string' } },
        }, false),
        responses: { 200: jsonResp('Session terminated'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/users/{userId}/block': {
      post: {
        tags: ['Platform'],
        summary: 'Block User & Revoke All Sessions',
        description: 'Blocks account login across the platform and terminates all active sessions with required reason.',
        operationId: 'blockPlatformLoginUser',
        security: AUTH_SECURITY,
        parameters: [idPathParam('userId', 'User ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['reason'],
          properties: { reason: { type: 'string' } },
        }),
        responses: { 200: jsonResp('User blocked'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/users/{userId}/unblock': {
      post: {
        tags: ['Platform'],
        summary: 'Unblock User Account',
        description: 'Restores login capability for a previously blocked user.',
        operationId: 'unblockPlatformLoginUser',
        security: AUTH_SECURITY,
        parameters: [idPathParam('userId', 'User ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: { reason: { type: 'string' } },
        }, false),
        responses: { 200: jsonResp('User unblocked'), ...stdErrors(true) },
      },
    },
    '/platform/login-history/export': {
      get: {
        tags: ['Platform'],
        summary: 'Export Login History as CSV',
        description: 'Downloads up to 5,000 filtered login history entries as a CSV report.',
        operationId: 'exportPlatformLoginHistoryCsv',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('fromDate', 'string', 'Filter start date'),
          queryParam('toDate', 'string', 'Filter end date'),
          queryParam('companyId', 'string', 'Tenant filter'),
          queryParam('userId', 'string', 'User filter'),
          queryParam('search', 'string', 'Search query'),
        ],
        responses: {
          200: {
            description: 'CSV export file',
            content: { 'text/csv': { schema: { type: 'string' } } },
          },
          ...stdErrors(true),
        },
      },
    },

    // ── Promotional Offers & Subscriptions / Revenue Extensions ─────────────
    '/platform/promotions': {
      get: {
        tags: ['Platform'],
        summary: 'List Promotional Extension Offers',
        description: 'Lists promotional free-month extension campaigns with live computed status, coupon assignments, and redemption counts.',
        operationId: 'listPlatformPromotions',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('status', 'string', 'Status filter (ALL, ACTIVE, SCHEDULED, EXPIRED, INACTIVE, ARCHIVED)'),
          queryParam('eligibility', 'string', 'Eligibility filter (ALL, NEW_REGISTRATIONS, RENEWALS)'),
          queryParam('includeArchived', 'string', 'Set true to include archived offers'),
        ],
        responses: { 200: jsonResp('Promotional offers list'), ...stdErrors(true) },
      },
      post: {
        tags: ['Platform'],
        summary: 'Create Promotional Extension Offer',
        description: 'Creates a new promotional free-month campaign optionally bound to packages and BDM coupons.',
        operationId: 'createPlatformPromotion',
        security: AUTH_SECURITY,
        requestBody: jsonBody({ $ref: '#/components/schemas/PromotionOfferInput' }),
        responses: { 201: jsonResp('Created promotion offer'), 409: jsonResp('Promo code conflict'), ...stdErrors(true) },
      },
    },
    '/platform/promotions/analytics': {
      get: {
        tags: ['Platform'],
        summary: 'Get Promotional Offers Analytics & BDM Attribution',
        description: 'Returns overall promotion performance, BDM attribution stats, and recent redemption history.',
        operationId: 'getPlatformPromotionAnalytics',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Promotion analytics summary'), ...stdErrors(true) },
      },
    },
    '/platform/promotions/{id}': {
      get: {
        tags: ['Platform'],
        summary: 'Get Promotional Offer Details',
        description: 'Retrieves a promotion campaign with linked coupons and recent redemptions.',
        operationId: 'getPlatformPromotion',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Promotion ID')],
        responses: { 200: jsonResp('Promotion offer detail'), ...stdErrors(true) },
      },
      patch: {
        tags: ['Platform'],
        summary: 'Update Promotional Offer',
        description: 'Updates campaign parameters, coupon associations, eligibility rules, or active toggle.',
        operationId: 'updatePlatformPromotion',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Promotion ID')],
        requestBody: jsonBody({ $ref: '#/components/schemas/PromotionOfferInput' }),
        responses: { 200: jsonResp('Updated promotion offer'), 409: jsonResp('Promo code conflict'), ...stdErrors(true) },
      },
      delete: {
        tags: ['Platform'],
        summary: 'Delete or Archive Promotional Offer',
        description: 'Deletes a promotion if unused, or archives/disables it if historical redemptions exist.',
        operationId: 'deletePlatformPromotion',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Promotion ID')],
        responses: { 200: jsonResp('Promotion deleted or archived'), ...stdErrors(true) },
      },
    },
    '/platform/promotions/eligible': {
      get: {
        tags: ['Platform'],
        summary: 'Resolve Single Best Eligible Promotion',
        description: 'Resolves the matching active promotional free-month extension for a package/term/context.',
        operationId: 'getEligiblePromotion',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('packageId', 'string', 'Package ID'),
          queryParam('termMonths', 'integer', 'Term duration in months'),
          queryParam('context', 'string', 'Application context (NEW_REGISTRATIONS / RENEWALS / ALL)'),
          queryParam('code', 'string', 'Promo code'),
          queryParam('promotionId', 'string', 'Specific Promotion ID'),
        ],
        responses: { 200: jsonResp('Promotion eligibility result'), ...stdErrors(true) },
      },
    },
    '/platform/promotions/eligible-offers': {
      get: {
        tags: ['Platform'],
        summary: 'List All Matching Promotional Offers',
        description: 'Returns all active promotions applicable to package, seat count, context, and coupon filters.',
        operationId: 'listEligiblePromotionOffers',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('packageId', 'string', 'Package ID'),
          queryParam('termMonths', 'integer', 'Term months'),
          queryParam('seatCount', 'integer', 'Seat count'),
          queryParam('context', 'string', 'Offer context', { default: 'ALL' }),
          queryParam('couponId', 'string', 'Coupon ID'),
          queryParam('couponCode', 'string', 'Coupon Code'),
        ],
        responses: { 200: jsonResp('Eligible promotional offers list'), ...stdErrors(true) },
      },
    },
    '/platform/promotions/{id}/duplicate': {
      post: {
        tags: ['Platform'],
        summary: 'Duplicate Promotional Offer',
        description: 'Clones an existing promotional offer with a unique name and code.',
        operationId: 'duplicatePlatformPromotion',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Promotion ID')],
        responses: { 201: jsonResp('Duplicated promotion'), ...stdErrors(true) },
      },
    },
    '/platform/promotions/{id}/archive': {
      patch: {
        tags: ['Platform'],
        summary: 'Archive Promotional Offer',
        description: 'Marks a promotional offer inactive/archived.',
        operationId: 'archivePlatformPromotion',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Promotion ID')],
        responses: { 200: jsonResp('Archived promotion'), ...stdErrors(true) },
      },
    },
    '/platform/subscriptions/run-lifecycle-check': {
      post: {
        tags: ['Platform'],
        summary: 'Trigger Manual Subscription Lifecycle Check',
        description: 'Executes immediate renewal reminder, grace-period, and expiry sweep across tenant subscriptions.',
        operationId: 'runSubscriptionLifecycleCheck',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Lifecycle check execution summary'), ...stdErrors(true) },
      },
    },
    '/platform/subscriptions/renewal-experience': {
      get: {
        tags: ['Platform'],
        summary: 'Get Subscription Renewal Experience & BDM Pipeline Dashboard',
        description: 'Returns renewal pipeline counts (60/90 days), retention rate, BDM coupon impact, and active BDM offers.',
        operationId: 'getSubscriptionRenewalExperience',
        security: AUTH_SECURITY,
        responses: { 200: jsonResp('Renewal experience KPIs and BDM summary'), ...stdErrors(true) },
      },
    },
    '/platform/subscriptions/{id}/calculate-renewal': {
      post: {
        tags: ['Platform'],
        summary: 'Calculate Renewal Pricing, Discounts & Extension Dates',
        description: 'Live renewal quote calculator applying package rates, BDM coupon validation, wallet credits, GST, and free promo months.',
        operationId: 'calculateSubscriptionRenewal',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Subscription ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            packageId: { type: 'string' },
            seatCount: { type: 'integer', minimum: 1 },
            unitPrice: { type: 'number' },
            couponCode: { type: 'string' },
            promoCode: { type: 'string' },
            promotionId: { type: 'string' },
          },
        }, false),
        responses: { 200: jsonResp('Renewal calculation & schedule preview'), ...stdErrors(true) },
      },
    },
    '/platform/revenue/export': {
      get: {
        tags: ['Platform'],
        summary: 'Export Revenue & Invoice Ledger as CSV',
        description: 'Streams CSV report of all non-void invoices, payment totals, outstanding balances, and sales reps.',
        operationId: 'exportPlatformRevenueCsv',
        security: AUTH_SECURITY,
        responses: {
          200: {
            description: 'CSV revenue audit report',
            content: { 'text/csv': { schema: { type: 'string' } } },
          },
          ...stdErrors(true),
        },
      },
    },

    // ── Customer Reviews CRUD ───────────────────────────────────────────────
    '/platform/reviews': {
      get: {
        tags: ['Platform'],
        summary: 'List Admin Customer Reviews & Testimonials',
        description: 'Lists published, draft, and featured customer testimonials with search & rating filters.',
        operationId: 'listAdminCustomerReviews',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('search', 'string', 'Search company, client, headline, or text'),
          queryParam('status', 'string', 'Filter status', { enum: ['published', 'draft', 'featured'] }),
          queryParam('rating', 'integer', 'Filter star rating (1-5)', { minimum: 1, maximum: 5 }),
        ],
        responses: { 200: jsonResp('Customer reviews list'), ...stdErrors(true) },
      },
      post: {
        tags: ['Platform'],
        summary: 'Create Customer Review Testimonial',
        description: 'Creates a new customer testimonial entry for the marketing landing page.',
        operationId: 'createCustomerReview',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['companyName', 'clientName', 'reviewText'],
          properties: {
            companyName: { type: 'string', minLength: 2, maxLength: 150 },
            clientName: { type: 'string', minLength: 2, maxLength: 120 },
            designation: { type: 'string', maxLength: 120, nullable: true },
            avatarUrl: { type: 'string', format: 'uri', nullable: true },
            rating: { type: 'integer', minimum: 1, maximum: 5, default: 5 },
            headline: { type: 'string', maxLength: 200, nullable: true },
            reviewText: { type: 'string', minLength: 5, maxLength: 2000 },
            isFeatured: { type: 'boolean', default: false },
            isPublished: { type: 'boolean', default: true },
            orderIndex: { type: 'integer', default: 0 },
          },
        }),
        responses: { 201: jsonResp('Created customer review'), ...stdErrors(true) },
      },
    },
    '/platform/reviews/{id}': {
      patch: {
        tags: ['Platform'],
        summary: 'Update Customer Review',
        description: 'Updates testimonial copy, featured/published toggles, or sort order.',
        operationId: 'updateCustomerReview',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Customer Review ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            companyName: { type: 'string' },
            clientName: { type: 'string' },
            designation: { type: 'string', nullable: true },
            avatarUrl: { type: 'string', nullable: true },
            rating: { type: 'integer', minimum: 1, maximum: 5 },
            headline: { type: 'string', nullable: true },
            reviewText: { type: 'string' },
            isFeatured: { type: 'boolean' },
            isPublished: { type: 'boolean' },
            orderIndex: { type: 'integer' },
          },
        }),
        responses: { 200: jsonResp('Updated review'), ...stdErrors(true) },
      },
      delete: {
        tags: ['Platform'],
        summary: 'Delete Customer Review',
        description: 'Removes a customer testimonial permanently.',
        operationId: 'deleteCustomerReview',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Customer Review ID')],
        responses: { 200: jsonResp('Review deleted'), ...stdErrors(true) },
      },
    },

    // ── Sales CRM Pipeline ──────────────────────────────────────────────────
    '/platform/sales/leads': {
      get: {
        tags: ['Platform'],
        summary: 'List Sales Pipeline Leads & Summary',
        description: 'Lists CRM leads across stages with pipeline valuation and won revenue summary.',
        operationId: 'listPlatformSalesLeads',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('stage', 'string', 'Pipeline stage filter (ALL, NEW, CONTACTED, DEMO_SCHEDULED, PROPOSAL, WON, LOST)'),
          queryParam('assignedToId', 'string', 'Filter by assigned sales rep ID'),
          queryParam('search', 'string', 'Search company, contact name, or email'),
        ],
        responses: { 200: jsonResp('Sales leads list and stage summary'), ...stdErrors(true) },
      },
      post: {
        tags: ['Platform'],
        summary: 'Create Sales Pipeline Lead',
        description: 'Adds a prospective customer organization lead into the platform sales CRM pipeline.',
        operationId: 'createPlatformSalesLead',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['companyName', 'contactName', 'email'],
          properties: {
            companyName: { type: 'string' },
            contactName: { type: 'string' },
            email: { type: 'string', format: 'email' },
            phone: { type: 'string', nullable: true },
            source: { type: 'string', default: 'INBOUND' },
            dealValue: { type: 'number', default: 0 },
            estimatedSeats: { type: 'integer', default: 0 },
            notes: { type: 'string', nullable: true },
            assignedToId: { type: 'string', nullable: true },
          },
        }),
        responses: { 201: jsonResp('Created sales lead'), ...stdErrors(true) },
      },
    },
    '/platform/sales/leads/{id}': {
      patch: {
        tags: ['Platform'],
        summary: 'Update Sales Lead Stage / Deal Details',
        description: 'Updates lead stage (stamping closedAt when WON/LOST), dealValue, seats, assignment, or notes.',
        operationId: 'updatePlatformSalesLead',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Sales Lead ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            stage: { type: 'string', enum: ['NEW', 'CONTACTED', 'DEMO_SCHEDULED', 'PROPOSAL', 'WON', 'LOST'] },
            dealValue: { type: 'number' },
            estimatedSeats: { type: 'integer' },
            notes: { type: 'string' },
            lostReason: { type: 'string' },
            assignedToId: { type: 'string', nullable: true },
          },
        }),
        responses: { 200: jsonResp('Updated sales lead'), ...stdErrors(true) },
      },
    },

    // ── Cross-Tenant Support Tickets ────────────────────────────────────────
    '/platform/tickets': {
      get: {
        tags: ['Platform'],
        summary: 'List Cross-Tenant Support Tickets',
        description: 'Lists platform support tickets with status counts and tenant context.',
        operationId: 'listPlatformSupportTickets',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('status', 'string', 'Status filter (ALL, OPEN, IN_PROGRESS, RESOLVED, CLOSED)'),
          queryParam('priority', 'string', 'Priority filter (ALL, LOW, MEDIUM, HIGH, URGENT)'),
          queryParam('search', 'string', 'Search ticketNumber, subject, or companyName'),
        ],
        responses: { 200: jsonResp('Support tickets and status summary'), ...stdErrors(true) },
      },
    },
    '/platform/tickets/{id}': {
      get: {
        tags: ['Platform'],
        summary: 'Get Platform Support Ticket & Thread',
        description: 'Returns full support ticket details and chronological message replies.',
        operationId: 'getPlatformSupportTicket',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Ticket ID')],
        responses: { 200: jsonResp('Ticket detail with message thread'), ...stdErrors(true) },
      },
    },
    '/platform/tickets/{id}/messages': {
      post: {
        tags: ['Platform'],
        summary: 'Reply to Platform Support Ticket',
        description: 'Posts a staff reply message onto a support ticket (auto-transitions OPEN to IN_PROGRESS).',
        operationId: 'replyToPlatformTicket',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Ticket ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['message'],
          properties: {
            message: { type: 'string' },
            attachment: { type: 'string', nullable: true },
          },
        }),
        responses: { 201: jsonResp('Created ticket reply message'), ...stdErrors(true) },
      },
    },
    '/platform/tickets/{id}/status': {
      patch: {
        tags: ['Platform'],
        summary: 'Update Support Ticket Status / Priority / Assignee',
        description: 'Updates ticket lifecycle state (stamps resolvedAt/closedAt) and assignment.',
        operationId: 'updatePlatformTicketStatus',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Ticket ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] },
            priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] },
            assignedToId: { type: 'string', nullable: true },
          },
        }),
        responses: { 200: jsonResp('Updated ticket'), ...stdErrors(true) },
      },
    },
  },
};
