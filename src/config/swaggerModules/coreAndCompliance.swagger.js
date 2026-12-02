import {
  AUTH_SECURITY,
  PUBLIC_SECURITY,
  idPathParam,
  queryParam,
  jsonBody,
  multipartBody,
  jsonResp,
  binaryResp,
  stdErrors,
  paginationQueryParams,
} from './_helpers.js';

/**
 * OpenAPI paths & Socket.IO metadata for Core, Auth 2FA, Coupons,
 * Company Settings, CXO Connect, Policies & Compliance, and Webhooks.
 */
export const coreAndComplianceSwagger = {
  tags: [
    { name: 'Webhooks', description: 'External payment gateway webhook receivers (signature-verified)' },
  ],
  schemas: {
    CxoAttachmentInput: {
      type: 'object',
      required: ['id', 'fileName', 'originalName', 'fileUrl'],
      properties: {
        id: { type: 'string' },
        fileName: { type: 'string' },
        originalName: { type: 'string' },
        fileUrl: { type: 'string' },
        mimeType: { type: 'string', nullable: true },
        size: { type: 'integer', minimum: 0 },
      },
    },
    PolicyVersionRestoreBody: {
      type: 'object',
      properties: {
        changeNotes: { type: 'string', nullable: true },
        effectiveDate: { type: 'string', format: 'date', nullable: true, description: 'Cannot be in the past' },
        expiryDate: { type: 'string', format: 'date', nullable: true },
        dueDate: { type: 'string', format: 'date', nullable: true },
        assignees: {
          oneOf: [
            { type: 'array', items: { type: 'string' } },
            { type: 'string', enum: ['ALL'] },
          ],
        },
      },
    },
  },
  socketEvents: {
    cxoConnect: {
      namespace: '/',
      description: 'Real-time tenant-isolated CXO Connect chat, receipts, typing, presence, and notifications',
      clientToServer: [
        { event: 'cxo:join', payload: '{ submissionId }', description: 'Join conversation room for a CXO submission' },
        { event: 'cxo:leave', payload: '{ submissionId }', description: 'Leave conversation room' },
        { event: 'cxo:message:send', payload: '{ submissionId, body, clientId? }', description: 'Send reply message via WebSocket with acknowledgement' },
        { event: 'cxo:typing:start', payload: '{ submissionId }', description: 'Broadcast typing started indicator' },
        { event: 'cxo:typing:stop', payload: '{ submissionId }', description: 'Broadcast typing stopped indicator' },
        { event: 'cxo:message:delivered', payload: '{ submissionId, replyIds? }', description: 'Acknowledge message delivery' },
        { event: 'cxo:message:read', payload: '{ submissionId, replyIds? }', description: 'Mark submission/replies as read' },
        { event: 'cxo:presence:sync', payload: '{ userIds? }', description: 'Query online status for target users' },
      ],
      serverToClient: [
        { event: 'cxo:submission:new', description: 'New CXO submission pushed to targeted leader(s)' },
        { event: 'cxo:submission:updated', description: 'Submission status or assignee updated' },
        { event: 'cxo:submission:deleted', description: 'Submission soft/hard deleted' },
        { event: 'cxo:message:new', description: 'New reply appended to submission conversation' },
        { event: 'cxo:message:delivered', description: 'Delivery receipt broadcast' },
        { event: 'cxo:message:read', description: 'Read receipt broadcast' },
        { event: 'cxo:typing:start', description: 'Peer typing started' },
        { event: 'cxo:typing:stop', description: 'Peer typing stopped' },
        { event: 'cxo:user:online', description: 'User came online' },
        { event: 'cxo:user:offline', description: 'User went offline' },
        { event: 'cxo:notification:new', description: 'Unread notification pushed to user/leader room' },
      ],
    },
    policiesCompliance: {
      namespace: '/',
      description: 'Real-time HR Policy Compliance lifecycle, sign-off, and reminder events',
      serverToClient: [
        { event: 'policy:published', description: 'Policy or new version published' },
        { event: 'policy:updated', description: 'Policy metadata updated' },
        { event: 'policy:archived', description: 'Policy archived' },
        { event: 'policy:restored', description: 'Archived policy or version restored' },
        { event: 'policy:assigned', description: 'Policy assigned to employees' },
        { event: 'policy:signed', description: 'Employee completed digital sign-off' },
        { event: 'compliance:updated', description: 'Tenant compliance counters refreshed' },
        { event: 'message:new', description: 'HR compliance reminder/direct message sent' },
      ],
    },
  },
  paths: {
    // ── Auth: Login OTP & 2FA Management ────────────────────────────────────
    '/auth/verify-login-otp': {
      post: {
        tags: ['Auth'],
        summary: 'Verify Login 2FA OTP',
        description: 'Verifies the 6-digit email OTP challenge returned during login and issues the session JWT + cookie.',
        operationId: 'verifyLoginOtp',
        security: PUBLIC_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['challengeId', 'otp'],
          properties: {
            challengeId: { type: 'string', description: '2FA login challenge identifier' },
            otp: { type: 'string', description: '6-digit verification code' },
          },
        }),
        responses: {
          200: jsonResp('Authenticated user session and JWT token'),
          400: jsonResp('Invalid or expired OTP (includes remainingAttempts / isLocked)'),
          429: { description: 'Too many authentication attempts' },
        },
      },
    },
    '/auth/resend-login-otp': {
      post: {
        tags: ['Auth'],
        summary: 'Resend Login 2FA OTP',
        description: 'Re-dispatches a fresh verification OTP for an active login challenge subject to cooldown limits.',
        operationId: 'resendLoginOtp',
        security: PUBLIC_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['challengeId'],
          properties: {
            challengeId: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('OTP resent with cooldown metadata'),
          400: jsonResp('Cooldown active, challenge expired, or max attempts exceeded'),
        },
      },
    },
    '/auth/2fa/status': {
      get: {
        tags: ['Auth'],
        summary: 'Get Current User 2FA Status',
        description: 'Returns whether 2FA is enabled for the authenticated user and whether global 2FA is allowed.',
        operationId: 'get2FAStatus',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('2FA status summary'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/auth/2fa/enable/request': {
      post: {
        tags: ['Auth'],
        summary: 'Request 2FA Activation OTP',
        description: 'Sends a verification OTP to the authenticated user email to initiate 2FA enrollment.',
        operationId: 'requestEnable2FA',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Activation challenge created and email OTP sent'),
          400: jsonResp('Unable to initiate 2FA activation'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/auth/2fa/enable/verify': {
      post: {
        tags: ['Auth'],
        summary: 'Verify and Enable 2FA',
        description: 'Confirms the activation OTP challenge and enables 2FA for the authenticated user.',
        operationId: 'verifyEnable2FA',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['challengeId', 'otp'],
          properties: {
            challengeId: { type: 'string' },
            otp: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('2FA successfully enabled'),
          400: jsonResp('Invalid OTP (returns remainingAttempts)'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/auth/2fa/disable': {
      post: {
        tags: ['Auth'],
        summary: 'Disable User 2FA',
        description: 'Disables 2FA for the authenticated user after confirming their current password.',
        operationId: 'disable2FA',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['password'],
          properties: {
            password: { type: 'string', format: 'password' },
          },
        }),
        responses: {
          200: jsonResp('2FA disabled successfully'),
          400: jsonResp('Incorrect password or unable to disable'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },

    // ── Admin Coupons ───────────────────────────────────────────────────────
    '/admin/coupons/pricing-settings': {
      get: {
        tags: ['Admin Coupons'],
        summary: 'Get Coupon Pricing Settings',
        description: 'Returns global license unit price, currency, GST rate, tax toggle, and min/max license limits for coupon offer previews.',
        operationId: 'getCouponPricingSettings',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Pricing configuration values', {
            type: 'object',
            properties: {
              unitPrice: { type: 'number' },
              currency: { type: 'string' },
              gstRate: { type: 'number' },
              taxEnabled: { type: 'boolean' },
              minQuantity: { type: 'integer' },
              maxQuantity: { type: 'integer' },
            },
          }),
          ...stdErrors(true),
        },
      },
    },
    '/admin/coupons/{id}/mark-used': {
      post: {
        tags: ['Admin Coupons'],
        summary: 'Manually Mark Coupon as Used',
        description: 'Records manual coupon redemption with optional company, payment, and activation references for finance/BDM auditing.',
        operationId: 'markCouponUsed',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Coupon ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            companyId: { type: 'string', nullable: true },
            paymentReference: { type: 'string', nullable: true },
            activationReference: { type: 'string', nullable: true },
          },
        }, false),
        responses: {
          200: jsonResp('Updated coupon with computedStatus'),
          ...stdErrors(true),
        },
      },
    },

    // ── Company Settings & Branding ─────────────────────────────────────────
    '/company/settings': {
      get: {
        tags: ['Company Hub'],
        summary: 'Get Company Settings',
        description: 'Returns milestone watcher domains, approval/alert toggles, working hours, financial year, theme preset, and company logo URL.',
        operationId: 'getCompanySettings',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Tenant company settings, theme permission flag, and domain'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
      patch: {
        tags: ['Company Hub'],
        summary: 'Update Company Settings',
        description: 'Updates milestone settings, working hours, financial year start, and/or company theme branding (HR/ADMIN/SUPER_ADMIN/CMD).',
        operationId: 'updateCompanySettings',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          properties: {
            milestoneWatcherDomains: { type: 'array', items: { type: 'string' }, maxItems: 25 },
            milestoneRequireApproval: { type: 'boolean' },
            milestoneAlertEnabled: { type: 'boolean' },
            milestoneAlertDaysBefore: { type: 'integer', minimum: 0, maximum: 30 },
            milestoneAlertFrequencyDays: { type: 'integer', minimum: 1, maximum: 30 },
            milestoneAlertOnlyNoProgress: { type: 'boolean' },
            milestoneAlertSubject: { type: 'string' },
            milestoneAlertBody: { type: 'string' },
            theme: { type: 'object', nullable: true, description: 'Theme preset/palette object (null resets to default)' },
            logoUrl: { type: 'string', nullable: true },
            financialYearStartMonth: { type: 'integer', minimum: 1, maximum: 12 },
            financialYearStartDay: { type: 'integer', minimum: 1, maximum: 31 },
            workingHours: { type: 'object', nullable: true },
          },
        }),
        responses: {
          200: jsonResp('Updated company settings'),
          ...stdErrors(true),
        },
      },
    },
    '/company/logo': {
      post: {
        tags: ['Company Hub'],
        summary: 'Upload Company Logo',
        description: 'Uploads a tenant logo image (PNG/JPG/JPEG/WEBP/SVG) and persists it on tenant & theme branding.',
        operationId: 'uploadCompanyLogo',
        security: AUTH_SECURITY,
        requestBody: multipartBody({
          logo: { type: 'string', format: 'binary', description: 'Company logo image file' },
        }, ['logo']),
        responses: {
          200: jsonResp('Uploaded logo URL'),
          ...stdErrors(true),
        },
      },
      delete: {
        tags: ['Company Hub'],
        summary: 'Delete Company Logo',
        description: 'Removes the custom company logo file and resets branding logo to null.',
        operationId: 'deleteCompanyLogo',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Company logo removed'),
          ...stdErrors(true),
        },
      },
    },
    '/company/top-level-employees': {
      get: {
        tags: ['Company Hub'],
        summary: 'List Top-Level Employees',
        description: 'Returns top-level organization leaders/employees within the tenant.',
        operationId: 'getCompanyTopLevelEmployees',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Top-level employee list'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/company/watcher-candidates': {
      get: {
        tags: ['Company Hub'],
        summary: 'List Milestone Watcher Candidates',
        description: 'Returns all active tenant members with designations eligible to be assigned as milestone watchers.',
        operationId: 'getCompanyWatcherCandidates',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Active tenant users list'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },

    // ── CXO Connect (Attachments, Receipts, Delete) ─────────────────────────
    '/cxo/attachments': {
      post: {
        tags: ['CXO Connect'],
        summary: 'Upload CXO Submission Attachment',
        description: 'Uploads an attachment file (PDF, PPT, PPTX, DOC, DOCX, XLS, XLSX, PNG, JPG, WEBP, TXT, CSV up to 10 MB) for a CXO submission.',
        operationId: 'uploadCxoAttachment',
        security: AUTH_SECURITY,
        requestBody: multipartBody({
          file: { type: 'string', format: 'binary', description: 'Attachment file (max 10 MB)' },
        }),
        responses: {
          201: jsonResp('Attachment metadata descriptor'),
          ...stdErrors(true),
        },
      },
    },
    '/cxo/messages/{id}': {
      delete: {
        tags: ['CXO Connect'],
        summary: 'Delete CXO Submission',
        description: 'Deletes a CXO submission for authorized creator or leadership capability holder and broadcasts cxo:submission:deleted.',
        operationId: 'deleteCxoMessage',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'CXO submission ID')],
        responses: {
          200: jsonResp('Deletion confirmation'),
          ...stdErrors(true),
        },
      },
    },
    '/cxo/messages/{id}/attachments/{attachmentId}': {
      get: {
        tags: ['CXO Connect'],
        summary: 'Download CXO Submission Attachment',
        description: 'Streams a verified tenant-isolated attachment belonging to a CXO submission.',
        operationId: 'downloadCxoAttachment',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'CXO submission ID'),
          idPathParam('attachmentId', 'Attachment ID'),
        ],
        responses: {
          200: binaryResp('Requested attachment file'),
          ...stdErrors(true),
        },
      },
    },
    '/cxo/messages/{id}/delivered': {
      post: {
        tags: ['CXO Connect'],
        summary: 'Mark CXO Replies Delivered',
        description: 'Records delivery receipt for CXO conversation messages and emits cxo:message:delivered.',
        operationId: 'markCxoMessageDelivered',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'CXO submission ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            replyIds: { type: 'array', items: { type: 'string' }, maxItems: 200 },
          },
        }, false),
        responses: {
          200: jsonResp('Delivery receipt recorded'),
          ...stdErrors(true),
        },
      },
    },
    '/cxo/messages/{id}/read': {
      post: {
        tags: ['CXO Connect'],
        summary: 'Mark CXO Conversation Read',
        description: 'Records read receipt for a CXO submission and its replies and emits cxo:message:read.',
        operationId: 'markCxoMessageRead',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'CXO submission ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            replyIds: { type: 'array', items: { type: 'string' }, maxItems: 200 },
          },
        }, false),
        responses: {
          200: jsonResp('Read receipt recorded'),
          ...stdErrors(true),
        },
      },
    },

    // ── Policies & Digital Compliance ───────────────────────────────────────
    '/policies/compliance/overview': {
      get: {
        tags: ['Policies & Compliance'],
        summary: 'Get HR Compliance Overview Metrics',
        description: 'Returns real-time KPI counts (Total Employees, Compliant, Non-Compliant, Pending Sign-Off) plus filter metadata.',
        operationId: 'getPolicyComplianceOverview',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('policyId', 'string', 'Filter by Policy ID'),
          queryParam('employeeId', 'string', 'Filter by Employee ID'),
          queryParam('managerId', 'string', 'Filter by Reporting Manager ID'),
          queryParam('version', 'string', 'Filter by Version label'),
          queryParam('status', 'string', 'Filter status', { enum: ['ALL', 'SIGNED', 'PENDING', 'OVERDUE'] }),
          queryParam('search', 'string', 'Search term'),
        ],
        responses: {
          200: jsonResp('Compliance overview KPI metrics'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/messages': {
      post: {
        tags: ['Policies & Compliance'],
        summary: 'Send Policy Compliance Messages / Reminders',
        description: 'Dispatches compliance reminders or escalations to selected employees or reporting managers and logs PolicyNotification entries.',
        operationId: 'sendPolicyComplianceMessages',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['recipientMode', 'recipientIds', 'customMessage'],
          properties: {
            recipientMode: { type: 'string', enum: ['EMPLOYEES', 'REPORTING_MANAGERS'] },
            recipientIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
            policyId: { type: 'string', nullable: true },
            policyIds: { type: 'array', items: { type: 'string' } },
            assignmentIds: { type: 'array', items: { type: 'string' } },
            affectedEmployeeIds: { type: 'array', items: { type: 'string' } },
            messageType: {
              type: 'string',
              enum: ['Compliance Reminder', 'Sign-Off Reminder', 'Reporting Manager Escalation', 'Direct Message'],
            },
            customMessage: { type: 'string', minLength: 1, maxLength: 1000 },
          },
        }),
        responses: {
          200: jsonResp('Messages dispatched and logged'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/notifications': {
      get: {
        tags: ['Policies & Compliance'],
        summary: 'Get Policy Notification History',
        description: 'Returns sent compliance messages/reminders filterable by messageType, policyId, date window, or search query.',
        operationId: 'getPolicyNotificationHistory',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('messageType', 'string', 'Notification type filter'),
          queryParam('policyId', 'string', 'Filter by Policy ID'),
          queryParam('days', 'integer', 'Trailing day window (e.g. 90)', { minimum: 1, maximum: 3650 }),
          queryParam('startDate', 'string', 'Start date (ISO/YYYY-MM-DD)'),
          queryParam('endDate', 'string', 'End date (ISO/YYYY-MM-DD)'),
          ...paginationQueryParams,
        ],
        responses: {
          200: jsonResp('Paginated notification history records'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/attachments': {
      post: {
        tags: ['Policies & Compliance'],
        summary: 'Upload Policy PDF / DOCX Attachment',
        description: 'Uploads a PDF (.pdf) or Word (.docx) policy document (max 25 MB) and returns the stored file URL.',
        operationId: 'uploadPolicyAttachment',
        security: AUTH_SECURITY,
        requestBody: multipartBody({
          file: { type: 'string', format: 'binary', description: 'PDF or DOCX policy document (max 25 MB)' },
        }),
        responses: {
          201: jsonResp('Uploaded attachment metadata'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/versions/history': {
      get: {
        tags: ['Policies & Compliance'],
        summary: 'Get Cross-Policy Version & Archive History',
        description: 'Lists version and archive history across all tenant policies with filter & sort support.',
        operationId: 'getPolicyVersionsHistory',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('policyId', 'string', 'Filter by Policy ID'),
          queryParam('policyName', 'string', 'Filter by Policy name'),
          queryParam('version', 'string', 'Filter by Version string'),
          queryParam('status', 'string', 'Filter by Version status'),
          queryParam('sortBy', 'string', 'Sort column', { enum: ['policyName', 'version', 'publishedAt', 'archivedAt', 'status'] }),
          queryParam('sortOrder', 'string', 'Sort direction', { enum: ['asc', 'desc'] }),
          ...paginationQueryParams,
        ],
        responses: {
          200: jsonResp('Paginated version & archive history'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/bulk-archive': {
      post: {
        tags: ['Policies & Compliance'],
        summary: 'Bulk Archive Policies',
        description: 'Archives multiple selected policies atomically and emits real-time policy:archived updates.',
        operationId: 'bulkArchivePolicies',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['policyIds'],
          properties: {
            policyIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
          },
        }),
        responses: {
          200: jsonResp('Bulk archive summary'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/{id}/attachment': {
      get: {
        tags: ['Policies & Compliance'],
        summary: 'Download / Preview Policy Attachment',
        description: 'Streams the attached PDF or DOCX file for a policy (or specific versionId query param).',
        operationId: 'downloadPolicyAttachment',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'Policy ID'),
          queryParam('versionId', 'string', 'Optional specific policy version ID'),
        ],
        responses: {
          200: binaryResp('Policy PDF or DOCX attachment'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/{id}/restore': {
      post: {
        tags: ['Policies & Compliance'],
        summary: 'Restore Archived Policy',
        description: 'Restores an archived policy back into active management.',
        operationId: 'restorePolicy',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Policy ID')],
        responses: {
          200: jsonResp('Restored policy object'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/{id}/versions': {
      get: {
        tags: ['Policies & Compliance'],
        summary: 'List Versions of a Policy',
        description: 'Returns all versions created for a given policy.',
        operationId: 'listPolicyVersions',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Policy ID')],
        responses: {
          200: jsonResp('Array of policy version objects'),
          ...stdErrors(true),
        },
      },
      post: {
        tags: ['Policies & Compliance'],
        summary: 'Create New Policy Version',
        description: 'Creates a new DRAFT or PUBLISHED version for an existing policy with optional attachment and assignees.',
        operationId: 'createPolicyVersion',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Policy ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            name: { type: 'string' },
            version: { type: 'string', example: 'v1.2' },
            content: { type: 'string' },
            description: { type: 'string', nullable: true },
            changeNotes: { type: 'string', nullable: true },
            pdfUrl: { type: 'string', nullable: true },
            pdfOriginalName: { type: 'string', nullable: true },
            effectiveDate: { type: 'string', format: 'date', nullable: true },
            expiryDate: { type: 'string', format: 'date', nullable: true },
            status: { type: 'string', enum: ['DRAFT', 'PUBLISHED'], default: 'PUBLISHED' },
            assignees: {
              oneOf: [
                { type: 'array', items: { type: 'string' } },
                { type: 'string', enum: ['ALL'] },
              ],
            },
          },
        }),
        responses: {
          201: jsonResp('Created policy version'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/{id}/versions/{versionId}': {
      get: {
        tags: ['Policies & Compliance'],
        summary: 'Get Single Policy Version Details',
        description: 'Returns full content, metadata, and attachment info for a specific policy version.',
        operationId: 'getPolicyVersionById',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'Policy ID'),
          idPathParam('versionId', 'Policy Version ID'),
        ],
        responses: {
          200: jsonResp('Policy version record'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/{id}/versions/{versionId}/publish': {
      post: {
        tags: ['Policies & Compliance'],
        summary: 'Publish Policy Version',
        description: 'Promotes a draft policy version to PUBLISHED and optionally assigns it to employees.',
        operationId: 'publishPolicyVersion',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'Policy ID'),
          idPathParam('versionId', 'Policy Version ID'),
        ],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            assignees: {
              oneOf: [
                { type: 'array', items: { type: 'string' } },
                { type: 'string', enum: ['ALL'] },
              ],
            },
          },
        }, false),
        responses: {
          200: jsonResp('Published policy version'),
          ...stdErrors(true),
        },
      },
    },
    '/policies/{id}/versions/{versionId}/restore': {
      post: {
        tags: ['Policies & Compliance'],
        summary: 'Restore Archived Policy Version',
        description: 'Restores an archived version as a new active version with optional future effective date.',
        operationId: 'restorePolicyVersion',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'Policy ID'),
          idPathParam('versionId', 'Policy Version ID'),
        ],
        requestBody: jsonBody({ $ref: '#/components/schemas/PolicyVersionRestoreBody' }, false),
        responses: {
          201: jsonResp('Restored policy version'),
          ...stdErrors(true),
        },
      },
    },

    // ── Payment Gateway Webhooks ────────────────────────────────────────────
    '/webhooks/razorpay': {
      post: {
        tags: ['Webhooks'],
        summary: 'Razorpay Payment Webhook Receiver',
        description: 'Verifies HMAC SHA256 x-razorpay-signature, deduplicates via WebhookEvent, and atomically activates tenant registrations or settles invoices.',
        operationId: 'handleRazorpayWebhook',
        security: PUBLIC_SECURITY,
        parameters: [
          {
            name: 'x-razorpay-signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'HMAC-SHA256 hex signature of raw request body',
          },
          {
            name: 'x-razorpay-event-id',
            in: 'header',
            required: false,
            schema: { type: 'string' },
            description: 'Unique Razorpay event ID for idempotency',
          },
        ],
        requestBody: jsonBody({
          type: 'object',
          required: ['event', 'payload'],
          properties: {
            event: { type: 'string', example: 'payment.captured' },
            payload: { type: 'object' },
          },
        }),
        responses: {
          200: jsonResp('Webhook acknowledged or already processed'),
          400: jsonResp('Missing or invalid webhook signature'),
        },
      },
    },
  },
};
