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

const DOCUMENT_TYPES_ENUM = [
  'TERMINATION_LETTER',
  'RELIEVING_LETTER',
  'SERVICE_CERTIFICATE',
  'REFERENCE_CHECK',
  'OFFER_LETTER',
  'EXPERIENCE_LETTER',
  'APPOINTMENT_LETTER',
  'SALARY_REVISION',
  'WARNING_LETTER',
  'APPRECIATION_LETTER',
  'INTERNSHIP_CERTIFICATE',
  'CUSTOM',
];

const mouPricingBodySchema = {
  type: 'object',
  properties: {
    draftToken: { type: 'string', nullable: true },
    couponCode: { type: 'string', nullable: true },
    promoCode: { type: 'string', nullable: true },
    companyName: { type: 'string', nullable: true },
    domainName: { type: 'string', nullable: true },
    cmdEmail: { type: 'string', format: 'email', nullable: true },
    hrEmail: { type: 'string', format: 'email', nullable: true },
    hrNotRequired: { type: 'boolean', default: false },
    financeEmail: { type: 'string', format: 'email', nullable: true },
    financeNotRequired: { type: 'boolean', default: false },
    licenseQuantity: { type: 'integer', minimum: 1, default: 10 },
    subscriptionYears: { type: 'integer', minimum: 1, maximum: 10, default: 1 },
    gstEnabled: { type: 'boolean', default: true },
    autoPopulateFromCoupon: { type: 'boolean', default: false },
  },
};

const makePublicPostOp = (summary, operationId, description, schema, respDesc = 'Success') => ({
  tags: ['Registration'],
  summary,
  description,
  operationId,
  security: PUBLIC_SECURITY,
  requestBody: jsonBody(schema),
  responses: {
    200: jsonResp(respDesc),
    400: { $ref: '#/components/responses/ValidationError' },
    409: jsonResp('Conflict (duplicate domain, subdomain, or email)'),
  },
});

const makeDraftSaveOp = (operationId) =>
  makePublicPostOp(
    'Save Multi-Step MOU Registration Draft',
    operationId,
    'Persists progress across steps 1-3 using a persistent draftToken with uniqueness validation for domain and subdomain.',
    {
      type: 'object',
      required: ['companyName', 'domainName'],
      properties: {
        draftToken: { type: 'string', nullable: true },
        currentStep: { type: 'integer', minimum: 1, maximum: 3, default: 1 },
        companyName: { type: 'string', minLength: 2, maxLength: 120 },
        companyType: { type: 'string', nullable: true },
        organizationStructureId: { type: 'string', nullable: true },
        domainName: { type: 'string' },
        subdomain: { type: 'string', nullable: true },
        logoUrl: { type: 'string', nullable: true },
        fullName: { type: 'string', nullable: true },
        designationId: { type: 'string', nullable: true },
        designation: { type: 'string', nullable: true },
        email: { type: 'string', format: 'email', nullable: true },
        licenseQuantity: { type: 'integer', minimum: 1, nullable: true },
        subscriptionYears: { type: 'integer', minimum: 1, maximum: 10, default: 1 },
        couponCode: { type: 'string', nullable: true },
        gstEnabled: { type: 'boolean', default: true },
        gstin: { type: 'string', nullable: true },
        gstAddress: { type: 'string', maxLength: 500, nullable: true },
        paymentMethod: { type: 'string', nullable: true },
      },
    },
    'Saved draft with draftToken',
  );

const makeDraftGetOp = (operationId) => ({
  tags: ['Registration'],
  summary: 'Restore Saved MOU Registration Draft',
  description: 'Retrieves saved form state and verification flags for a draftToken.',
  operationId,
  security: PUBLIC_SECURITY,
  parameters: [idPathParam('draftToken', 'Draft persistence token')],
  responses: {
    200: jsonResp('Restored draft payload'),
    404: { $ref: '#/components/responses/NotFound' },
  },
});

/**
 * OpenAPI definitions for Document Templates, Employees & Licensing/Wallet,
 * Exit Management, Role/User Hierarchy Permissions, and Public/Registration MOU flows.
 */
export const hrLifecycleAndOnboardingSwagger = {
  tags: [
    { name: 'Document Templates', description: 'Dynamic HTML/PDF HR document template editor, versioning, tokens & PDF generation' },
    { name: 'Exit Management', description: 'Employee separation workflow: initiate, exit interview, clearances, access block, certificates & dispatch' },
  ],
  schemas: {},
  paths: {
    // ── Document Templates ──────────────────────────────────────────────────
    '/doc-templates': {
      get: {
        tags: ['Document Templates'],
        summary: 'List Document Templates',
        description: 'Lists custom and system HR document templates for the tenant, optionally filtered by documentType or active status.',
        operationId: 'listDocumentTemplates',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('documentType', 'string', 'Filter by document type', { enum: DOCUMENT_TYPES_ENUM }),
          queryParam('isActive', 'boolean', 'Filter by active flag'),
        ],
        responses: {
          200: jsonResp('List of document templates'),
          ...stdErrors(true),
        },
      },
      post: {
        tags: ['Document Templates'],
        summary: 'Create Document Template',
        description: 'Creates a new HR document template with HTML content, CSS styles, layout settings, and token placeholders.',
        operationId: 'createDocumentTemplate',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['name', 'documentType', 'htmlTemplate'],
          properties: {
            name: { type: 'string', minLength: 2, maxLength: 120 },
            slug: { type: 'string', pattern: '^[a-z0-9-]+$' },
            documentType: { type: 'string', enum: DOCUMENT_TYPES_ENUM },
            description: { type: 'string', nullable: true },
            htmlTemplate: { type: 'string', minLength: 10 },
            cssStyles: { type: 'string', nullable: true },
            headerHtml: { type: 'string', nullable: true },
            footerHtml: { type: 'string', nullable: true },
            layoutSettings: { type: 'object' },
            logoUrl: { type: 'string', nullable: true },
            watermarkUrl: { type: 'string', nullable: true },
            signatureUrl: { type: 'string', nullable: true },
            isDefault: { type: 'boolean', default: false },
          },
        }),
        responses: {
          201: jsonResp('Created document template'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/{id}': {
      get: {
        tags: ['Document Templates'],
        summary: 'Get Document Template Details',
        description: 'Retrieves full template HTML/CSS/layout configuration by ID.',
        operationId: 'getDocumentTemplate',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Document Template ID')],
        responses: {
          200: jsonResp('Document template object'),
          ...stdErrors(true),
        },
      },
      put: {
        tags: ['Document Templates'],
        summary: 'Update Document Template',
        description: 'Updates template markup, styles, metadata, or active/default flags.',
        operationId: 'updateDocumentTemplate',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Document Template ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            name: { type: 'string' },
            slug: { type: 'string' },
            description: { type: 'string', nullable: true },
            htmlTemplate: { type: 'string' },
            cssStyles: { type: 'string', nullable: true },
            headerHtml: { type: 'string', nullable: true },
            footerHtml: { type: 'string', nullable: true },
            layoutSettings: { type: 'object', nullable: true },
            isDefault: { type: 'boolean' },
            isActive: { type: 'boolean' },
          },
        }),
        responses: {
          200: jsonResp('Updated document template'),
          ...stdErrors(true),
        },
      },
      delete: {
        tags: ['Document Templates'],
        summary: 'Delete Document Template',
        description: 'Deletes a tenant document template (SUPER_ADMIN only).',
        operationId: 'deleteDocumentTemplate',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Document Template ID')],
        responses: {
          200: jsonResp('Template deleted'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/{id}/publish': {
      post: {
        tags: ['Document Templates'],
        summary: 'Publish New Template Version',
        description: 'Creates an immutable version snapshot of the current template draft.',
        operationId: 'publishDocumentTemplate',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Document Template ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: { changeNote: { type: 'string', maxLength: 250 } },
        }, false),
        responses: {
          200: jsonResp('Published version snapshot'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/{id}/clone': {
      post: {
        tags: ['Document Templates'],
        summary: 'Clone Document Template',
        description: 'Duplicates an existing document template into a new editable copy.',
        operationId: 'cloneDocumentTemplate',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Source Template ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: { newName: { type: 'string', minLength: 2, maxLength: 120 } },
        }, false),
        responses: {
          201: jsonResp('Cloned document template'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/{id}/set-default': {
      patch: {
        tags: ['Document Templates'],
        summary: 'Set Default Template for Document Type',
        description: 'Marks this template as the tenant default for its documentType.',
        operationId: 'setDefaultDocumentTemplate',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Document Template ID')],
        responses: {
          200: jsonResp('Updated default template status'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/{id}/versions': {
      get: {
        tags: ['Document Templates'],
        summary: 'List Document Template Version History',
        description: 'Lists published version snapshots for a template.',
        operationId: 'listDocumentTemplateVersions',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Document Template ID')],
        responses: {
          200: jsonResp('Array of template version snapshots'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/{id}/rollback/{version}': {
      post: {
        tags: ['Document Templates'],
        summary: 'Rollback Template to Historical Version',
        description: 'Restores template HTML/CSS/layout from a historical version number.',
        operationId: 'rollbackDocumentTemplateVersion',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'Document Template ID'),
          { name: 'version', in: 'path', required: true, schema: { type: 'integer' }, description: 'Target version number' },
        ],
        responses: {
          200: jsonResp('Template rolled back to target version'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/tokens/list': {
      get: {
        tags: ['Document Templates'],
        summary: 'List Available System & Custom Tokens',
        description: 'Returns merge tokens grouped by Employee, Company, Exit, Date, and tenant custom tokens.',
        operationId: 'listDocumentTokens',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Token dictionary & metadata'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/doc-templates/tokens/custom': {
      post: {
        tags: ['Document Templates'],
        summary: 'Create Custom Template Merge Token',
        description: 'Registers a custom alphanumeric merge token mapped to an employee/tenant data source path.',
        operationId: 'createCustomDocumentToken',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['token', 'label', 'dataSource'],
          properties: {
            token: { type: 'string', pattern: '^[a-zA-Z0-9_]+$' },
            label: { type: 'string', minLength: 2, maxLength: 60 },
            group: { type: 'string', default: 'Custom' },
            description: { type: 'string' },
            dataSource: { type: 'string' },
            formatter: { type: 'string', enum: ['date', 'shortDate', 'currency', 'maskedPan', 'tenure', 'uppercase', 'lowercase', 'capitalize'], nullable: true },
            sampleValue: { type: 'string' },
          },
        }),
        responses: {
          201: jsonResp('Custom token created'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/resolve-tokens': {
      post: {
        tags: ['Document Templates'],
        summary: 'Resolve Token Values for Employee / Exit Context',
        description: 'Evaluates live token values for a specific employeeId and/or exitDetailsId before previewing/generating.',
        operationId: 'resolveDocumentTokens',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          properties: {
            documentType: { type: 'string', nullable: true },
            employeeId: { type: 'string', nullable: true },
            exitDetailsId: { type: 'string', nullable: true },
          },
        }, false),
        responses: {
          200: jsonResp('Key-value map of resolved token values'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/preview': {
      post: {
        tags: ['Document Templates'],
        summary: 'Preview Rendered Document HTML / PDF',
        description: 'Renders template HTML or templateId with live employee/exit tokens and manualOverrides without persisting a record.',
        operationId: 'previewDocumentTemplate',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          properties: {
            templateId: { type: 'string', nullable: true },
            htmlTemplate: { type: 'string', nullable: true },
            headerHtml: { type: 'string', nullable: true },
            footerHtml: { type: 'string', nullable: true },
            cssStyles: { type: 'string', nullable: true },
            layoutSettings: { type: 'object', nullable: true },
            documentType: { type: 'string', nullable: true },
            employeeId: { type: 'string', nullable: true },
            exitDetailsId: { type: 'string', nullable: true },
            manualOverrides: { type: 'object', nullable: true },
          },
        }),
        responses: {
          200: jsonResp('Rendered HTML preview'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/generate': {
      post: {
        tags: ['Document Templates'],
        summary: 'Generate Official HR Document PDF',
        description: 'Renders a formal PDF document from a template, stores generation history, and optionally emails it to the employee.',
        operationId: 'generateDocumentFromTemplate',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['documentType'],
          properties: {
            templateId: { type: 'string', nullable: true },
            documentType: { type: 'string', enum: DOCUMENT_TYPES_ENUM },
            employeeId: { type: 'string', nullable: true },
            exitDetailsId: { type: 'string', nullable: true },
            manualOverrides: { type: 'object', nullable: true },
            sendEmail: { type: 'boolean', default: false },
          },
        }),
        responses: {
          201: jsonResp('Generated document record and file URL'),
          ...stdErrors(true),
        },
      },
    },
    '/doc-templates/history/generated': {
      get: {
        tags: ['Document Templates'],
        summary: 'List Generated Documents Audit History',
        description: 'Returns generated HR documents for the tenant with employee & dispatch metadata.',
        operationId: 'listGeneratedDocumentsHistory',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('employeeId', 'string', 'Filter by employee ID'),
          queryParam('documentType', 'string', 'Filter by document type'),
        ],
        responses: {
          200: jsonResp('Generated documents list'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },

    // ── Employees, Verification & License/Wallet ────────────────────────────
    '/employees/validate-field': {
      post: {
        tags: ['Employees'],
        summary: 'Validate Employee Field Uniqueness & Format',
        description: 'Performs real-time validation (email domain match, uniqueness, PAN, Aadhaar, employeeId) prior to employee invite/update.',
        operationId: 'validateEmployeeField',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['field', 'value'],
          properties: {
            field: { type: 'string', example: 'email' },
            value: { description: 'Field value to validate' },
            employeeIdToExclude: { type: 'string', nullable: true },
          },
        }),
        responses: {
          200: jsonResp('Validation status ({ valid, normalizedValue?, error? })'),
          400: { $ref: '#/components/responses/ValidationError' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/employees/{id}/verify': {
      post: {
        tags: ['Employees'],
        summary: 'Verify Employee Record (POST)',
        description: 'Marks an invited/pending employee record as VERIFIED & ACTIVE and emits socket notification.',
        operationId: 'verifyEmployeePost',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Employee User ID')],
        responses: {
          200: jsonResp('Verified employee record'),
          ...stdErrors(true),
        },
      },
      patch: {
        tags: ['Employees'],
        summary: 'Verify Employee Record (PATCH)',
        description: 'Marks an invited/pending employee record as VERIFIED & ACTIVE and emits socket notification.',
        operationId: 'verifyEmployeePatch',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Employee User ID')],
        responses: {
          200: jsonResp('Verified employee record'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/ex/{id}/refcheck-pdf': {
      get: {
        tags: ['Employees'],
        summary: 'Download Ex-Employee Reference Check PDF',
        description: 'Generates and streams an official Reference Check & Verified Profile Dossier PDF for an ex-employee record.',
        operationId: 'downloadExEmployeeRefCheckPdf',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Ex-Employee Record ID')],
        responses: {
          200: binaryResp('Reference Check PDF document', 'application/pdf'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/license-requests': {
      get: {
        tags: ['Employees'],
        summary: 'List Tenant License Requests & Capacity',
        description: 'Returns license capacity requests submitted by HR along with live seat statistics.',
        operationId: 'listLicenseRequests',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('License requests and licenseStats'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/request-license': {
      post: {
        tags: ['Employees'],
        summary: 'Request Additional Employee Licenses',
        description: 'Submits a pro-rated license expansion request from HR to Finance for approval and payment.',
        operationId: 'requestTenantLicenses',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['seats'],
          properties: {
            seats: { type: 'integer', minimum: 1 },
            reason: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Created license request with pro-rata pricing breakdown'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/pay-license': {
      post: {
        tags: ['Employees'],
        summary: 'Approve & Pay for Additional Licenses',
        description: 'Processes payment for a pending license request or direct seat top-up and increments tenant licenseLimit.',
        operationId: 'payAndAddLicenses',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          properties: {
            requestId: { type: 'string', description: 'Optional pending LicenseRequest ID' },
            seats: { type: 'integer', minimum: 1, description: 'Seat count if adding directly' },
            paymentMethod: { type: 'string', default: 'UPI' },
            paymentRef: { type: 'string' },
            notes: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Updated license quota and invoice/receipt'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/add-license': {
      post: {
        tags: ['Employees'],
        summary: 'Add Tenant Licenses (Compatibility Alias)',
        description: 'Backward-compatible alias for /employees/pay-license.',
        operationId: 'addTenantLicensesAlias',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          properties: {
            requestId: { type: 'string' },
            seats: { type: 'integer', minimum: 1 },
            paymentMethod: { type: 'string' },
            paymentRef: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Updated license quota'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/reject-license-request': {
      post: {
        tags: ['Employees'],
        summary: 'Reject License Expansion Request',
        description: 'Declines a pending HR license purchase request with reason.',
        operationId: 'rejectLicenseRequest',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['requestId'],
          properties: {
            requestId: { type: 'string' },
            rejectionReason: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Rejected license request'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/license-retraction-quote': {
      get: {
        tags: ['Employees'],
        summary: 'Get License Retraction & Wallet Credit Quote',
        description: 'Calculates maximum retractable unused seats and pro-rata wallet credit estimate for remaining term.',
        operationId: 'getLicenseRetractionQuote',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Retraction quote breakdown'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/retract-licenses': {
      post: {
        tags: ['Employees'],
        summary: 'Retract Unused Licenses to Wallet Credit',
        description: 'Reduces unused tenant license capacity and credits pro-rated unused amount into the tenant wallet.',
        operationId: 'retractTenantLicenses',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['seats'],
          properties: {
            seats: { type: 'integer', minimum: 1 },
            reason: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Updated quota and credited wallet transaction'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/wallet': {
      get: {
        tags: ['Employees'],
        summary: 'Get Tenant License Wallet Summary',
        description: 'Returns company wallet credit balance and transaction ledger history.',
        operationId: 'getTenantWalletSummary',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Wallet balance and ledger history'),
          ...stdErrors(true),
        },
      },
    },
    '/employees/renew-subscription': {
      post: {
        tags: ['Employees'],
        summary: 'Renew Tenant Annual Subscription',
        description: 'Processes annual subscription renewal for current seat count, automatically deducting available wallet credit.',
        operationId: 'renewTenantSubscription',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          properties: {
            paymentMethod: { type: 'string', default: 'ONLINE' },
            paymentRef: { type: 'string' },
            notes: { type: 'string' },
          },
        }, false),
        responses: {
          200: jsonResp('Renewed subscription and net payable breakdown'),
          ...stdErrors(true),
        },
      },
    },

    // ── Exit Management ─────────────────────────────────────────────────────
    '/exit/pending': {
      get: {
        tags: ['Exit Management'],
        summary: 'List Pending Exits (HR/Admin/Finance)',
        description: 'Returns all in-progress and pending exits for the tenant along with clearance progress.',
        operationId: 'listPendingExits',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Pending exits list'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/clearances/inbox': {
      get: {
        tags: ['Exit Management'],
        summary: 'List Exit Clearances Awaiting My Approval',
        description: 'Returns exit clearance steps actionable by the authenticated approver (manager, IT, HR, finance, etc.).',
        operationId: 'listMyExitClearanceInbox',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Clearances awaiting caller sign-off'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/exit/my-status': {
      get: {
        tags: ['Exit Management'],
        summary: 'Get My Own Exit Status',
        description: 'Returns separation workflow progress, clearances, and downloadable letters for the authenticated exiting employee.',
        operationId: 'getMyExitStatus',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Self-service exit workflow state'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/exit/{employeeId}/initiate': {
      post: {
        tags: ['Exit Management'],
        summary: 'Initiate Employee Exit Workflow',
        description: 'Creates an ExitDetails workflow and initializes sequential department clearance rows.',
        operationId: 'initiateEmployeeExit',
        security: AUTH_SECURITY,
        parameters: [idPathParam('employeeId', 'Employee User ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['resignationDate', 'lastWorkingDay'],
          properties: {
            resignationDate: { type: 'string', format: 'date', example: '2026-12-01' },
            lastWorkingDay: { type: 'string', format: 'date', example: '2026-12-31' },
            exitReason: { type: 'string', enum: ['Resigned', 'Terminated', 'Contract Ended', 'Retired', 'Absconded', 'Other'], default: 'Resigned' },
            feedbackRemarks: { type: 'string' },
            noticePeriodDays: { type: 'integer', minimum: 0, maximum: 365, nullable: true },
          },
        }),
        responses: {
          201: jsonResp('Initiated exit record'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/{employeeId}/status': {
      get: {
        tags: ['Exit Management'],
        summary: 'Get Exit Status for an Employee',
        description: 'Returns exit details, clearance statuses, and generated certificate state for employeeId.',
        operationId: 'getEmployeeExitStatus',
        security: AUTH_SECURITY,
        parameters: [idPathParam('employeeId', 'Employee User ID')],
        responses: {
          200: jsonResp('Exit details and clearances'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/{id}/interview': {
      patch: {
        tags: ['Exit Management'],
        summary: 'Record Exit Interview Notes',
        description: 'Saves HR exit interview notes, date, and interviewer name for an active exit.',
        operationId: 'saveExitInterview',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'ExitDetails ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['exitInterviewNotes', 'exitInterviewDate', 'exitInterviewConductedBy'],
          properties: {
            exitInterviewNotes: { type: 'string' },
            exitInterviewDate: { type: 'string', format: 'date' },
            exitInterviewConductedBy: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Updated exit details'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/{id}/clearance': {
      patch: {
        tags: ['Exit Management'],
        summary: 'Approve / Update Department Clearance',
        description: 'Records clearance approval/rejection for a department (it, hr, finance, manager, product, dept_head) or manager handover sub-step.',
        operationId: 'approveExitClearance',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'ExitDetails ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['department'],
          properties: {
            department: { type: 'string', enum: ['it', 'hr', 'finance', 'manager', 'product', 'dept_head'] },
            subStep: { type: 'string', enum: ['pre_handover', 'post_handover', 'preHandover', 'postHandover'], nullable: true },
            cleared: { type: 'boolean', default: true },
            remarks: { type: 'string' },
            fileUrl: { type: 'string', nullable: true },
            fileName: { type: 'string', nullable: true },
            reason: { type: 'string', maxLength: 1000, description: 'Required when HR/Admin overrides a department head' },
          },
        }),
        responses: {
          200: jsonResp('Updated clearance status'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/{id}/block-access': {
      post: {
        tags: ['Exit Management'],
        summary: 'Block Employee Login & Release Seat License Early',
        description: 'Blocks user login (status EXITED) and releases one license seat once non-Finance clearances are done.',
        operationId: 'blockExitAccess',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'ExitDetails ID')],
        responses: {
          200: jsonResp('Access blocked and seat released'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/{id}/complete': {
      post: {
        tags: ['Exit Management'],
        summary: 'Complete Exit & Archive Ex-Employee',
        description: 'Finalizes the exit lifecycle, creates ExEmployeeRecord, reassigns reports, and frees license capacity.',
        operationId: 'completeEmployeeExit',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'ExitDetails ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['serviceStart', 'serviceEnd'],
          properties: {
            serviceStart: { type: 'string', format: 'date' },
            serviceEnd: { type: 'string', format: 'date' },
            techRating: { type: 'integer', minimum: 1, maximum: 10, default: 8 },
            attitudeRating: { type: 'integer', minimum: 1, maximum: 10, default: 8 },
            conductValue: { type: 'string', enum: ['Excellent', 'Good', 'Average', 'Poor'], default: 'Good' },
            feedback: { type: 'string' },
            docs: { type: 'array', items: { type: 'object' } },
            overrideClearances: { type: 'boolean', default: false },
            overrideReason: { type: 'string', maxLength: 1000 },
          },
        }),
        responses: {
          200: jsonResp('Completed exit and archived ExEmployeeRecord'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/{id}/certificate/{type}': {
      post: {
        tags: ['Exit Management'],
        summary: 'Generate Exit Certificate PDF',
        description: 'Renders relieving, service, refcheck, or termination letter PDF for the exited employee.',
        operationId: 'generateExitCertificate',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'ExitDetails ID'),
          { name: 'type', in: 'path', required: true, schema: { type: 'string', enum: ['relieving', 'service', 'refcheck', 'termination'] } },
        ],
        responses: {
          200: jsonResp('Generated certificate URL and metadata'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/{id}/send-documents': {
      post: {
        tags: ['Exit Management'],
        summary: 'Email Separation & Clearance Documents to Ex-Employee',
        description: 'Sends selected relieving, service, reference-check, and termination documents to the employee personal/official email with idempotency tracking.',
        operationId: 'sendExitDocumentsEmail',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'ExitDetails ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            recipientEmail: { type: 'string', format: 'email' },
            includeRelieving: { type: 'boolean', default: true },
            includeService: { type: 'boolean', default: true },
            includeRefCheck: { type: 'boolean', default: true },
            includeTermination: { type: 'boolean', default: false },
            customMessage: { type: 'string' },
            idempotencyKey: { type: 'string' },
            confirmedResendDocs: { type: 'array', items: { type: 'string' } },
          },
        }, false),
        responses: {
          200: jsonResp('Document dispatch result'),
          ...stdErrors(true),
        },
      },
    },
    '/exit/{id}/dispatch-history': {
      get: {
        tags: ['Exit Management'],
        summary: 'Get Exit Document Dispatch History',
        description: 'Returns document generation and email delivery audit trail for an exit record.',
        operationId: 'getExitDispatchHistory',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'ExitDetails ID')],
        responses: {
          200: jsonResp('Document dispatch statuses & email logs'),
          ...stdErrors(true),
        },
      },
    },

    // ── Role Hierarchy & Granular User Access Control ───────────────────────
    '/role-hierarchy/employee/{employeeId}/chain': {
      get: {
        tags: ['Role Hierarchy'],
        summary: 'Get Employee Reporting Chain (Alias)',
        description: 'Returns upward and downward reporting hierarchy chain for the given employeeId.',
        operationId: 'getRoleHierarchyEmployeeChain',
        security: AUTH_SECURITY,
        parameters: [idPathParam('employeeId', 'Employee User ID')],
        responses: {
          200: jsonResp('Reporting chain details'),
          ...stdErrors(true),
        },
      },
    },
    '/hierarchy/visibility/reset': {
      post: {
        tags: ['Role Hierarchy'],
        summary: 'Reset Module & Sidebar Visibility Defaults',
        description: 'Restores role-based module and sidebar visibility configuration to enterprise defaults.',
        operationId: 'resetHierarchyVisibility',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Default visibility restored'),
          ...stdErrors(true),
        },
      },
    },
    '/hierarchy/permissions-catalog': {
      get: {
        tags: ['Role Hierarchy'],
        summary: 'Get Enterprise Permissions Catalog',
        description: 'Returns the 8-module permissions catalog, action descriptions, and role ceilings.',
        operationId: 'getHierarchyPermissionsCatalog',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Permissions catalog, modules, and roleCeilings'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/hierarchy/user-permissions': {
      get: {
        tags: ['Role Hierarchy'],
        summary: 'List Users for User-Level Access Control',
        description: 'Returns searchable, filterable tenant users with their assigned access profile & override counts.',
        operationId: 'listHierarchyUserPermissions',
        security: AUTH_SECURITY,
        parameters: [
          ...paginationQueryParams,
          queryParam('department', 'string', 'Filter by department'),
          queryParam('role', 'string', 'Filter by role'),
          queryParam('managerId', 'string', 'Filter by reporting manager ID'),
          queryParam('profileId', 'string', 'Filter by access profile ID'),
          queryParam('status', 'string', 'Filter by status'),
        ],
        responses: {
          200: jsonResp('Paginated users with access metadata'),
          ...stdErrors(true),
        },
      },
    },
    '/hierarchy/user-permissions/{userId}': {
      get: {
        tags: ['Role Hierarchy'],
        summary: 'Get User Effective Permissions & Overrides',
        description: 'Returns detailed role defaults, access profile, custom permission overrides, and data scope for a user.',
        operationId: 'getUserAccessDetails',
        security: AUTH_SECURITY,
        parameters: [idPathParam('userId', 'Target User ID')],
        responses: {
          200: jsonResp('User effective permissions and overrides'),
          ...stdErrors(true),
        },
      },
      post: {
        tags: ['Role Hierarchy'],
        summary: 'Update User Access Profile & Permission Overrides',
        description: 'Assigns an access profile, permission overrides, and data scope with role ceiling enforcement and audit logging.',
        operationId: 'updateUserAccessDetails',
        security: AUTH_SECURITY,
        parameters: [idPathParam('userId', 'Target User ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            profileId: { type: 'string', nullable: true },
            overrides: { type: 'object', additionalProperties: { type: 'boolean' } },
            dataScope: { type: 'string', enum: ['OWN', 'TEAM', 'DEPARTMENT', 'TENANT'] },
            reason: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Updated user access configuration'),
          ...stdErrors(true),
        },
      },
    },
    '/hierarchy/user-permissions/{userId}/reset': {
      post: {
        tags: ['Role Hierarchy'],
        summary: 'Reset User Permissions to Role Defaults',
        description: 'Clears user access profile and custom permission overrides, restoring baseline role permissions.',
        operationId: 'resetUserAccessDetails',
        security: AUTH_SECURITY,
        parameters: [idPathParam('userId', 'Target User ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: { reason: { type: 'string' } },
        }, false),
        responses: {
          200: jsonResp('Reset confirmation and effective defaults'),
          ...stdErrors(true),
        },
      },
    },
    '/hierarchy/user-permissions/{userId}/audit': {
      get: {
        tags: ['Role Hierarchy'],
        summary: 'Get User Permission Audit History',
        description: 'Returns chronological permission change audit logs for a specific userId (or "all" for tenant-wide).',
        operationId: 'getUserPermissionAudit',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('userId', 'Target User ID or "all"'),
          queryParam('page', 'integer', 'Page number', { minimum: 1, default: 1 }),
          queryParam('limit', 'integer', 'Page size', { minimum: 1, maximum: 200, default: 20 }),
        ],
        responses: {
          200: jsonResp('Paginated permission audit trail'),
          ...stdErrors(true),
        },
      },
    },
    '/hierarchy/access-profiles': {
      get: {
        tags: ['Role Hierarchy'],
        summary: 'List Tenant Access Profile Templates',
        description: 'Lists reusable permission profile templates, optionally filtered by target role.',
        operationId: 'listHierarchyAccessProfiles',
        security: AUTH_SECURITY,
        parameters: [queryParam('role', 'string', 'Filter by role')],
        responses: {
          200: jsonResp('Array of access profiles'),
          ...stdErrors(true),
        },
      },
      post: {
        tags: ['Role Hierarchy'],
        summary: 'Create or Update Access Profile Template',
        description: 'Saves a named reusable access profile defining granular module permissions.',
        operationId: 'saveHierarchyAccessProfile',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['name', 'permissions'],
          properties: {
            profileId: { type: 'string', nullable: true },
            name: { type: 'string' },
            role: { type: 'string' },
            description: { type: 'string' },
            permissions: { type: 'object' },
          },
        }),
        responses: {
          200: jsonResp('Saved access profile'),
          ...stdErrors(true),
        },
      },
    },
    '/hierarchy/access-profiles/{profileId}': {
      delete: {
        tags: ['Role Hierarchy'],
        summary: 'Delete Access Profile Template',
        description: 'Removes a custom access profile template from the tenant.',
        operationId: 'deleteHierarchyAccessProfile',
        security: AUTH_SECURITY,
        parameters: [idPathParam('profileId', 'Access Profile ID')],
        responses: {
          200: jsonResp('Profile deleted'),
          ...stdErrors(true),
        },
      },
    },

    // ── Public Lists & MOU Onboarding Endpoints ─────────────────────────────
    '/public/designations': {
      get: {
        tags: ['Registration'],
        summary: 'List Public Active Designations',
        description: 'Unauthenticated endpoint returning active signatory designations for MOU registration dropdowns.',
        operationId: 'listPublicDesignations',
        security: PUBLIC_SECURITY,
        responses: { 200: jsonResp('Active designations list') },
      },
    },
    '/registrations/designations': {
      get: {
        tags: ['Registration'],
        summary: 'List Active Designations for Registration',
        description: 'Alias of /public/designations returning active designations.',
        operationId: 'listRegistrationDesignations',
        security: PUBLIC_SECURITY,
        responses: { 200: jsonResp('Active designations list') },
      },
    },
    '/public/organization-structures': {
      get: {
        tags: ['Registration'],
        summary: 'List Public Organization Legal Structures',
        description: 'Unauthenticated endpoint returning active legal entity structures (Private Limited, LLP, etc.).',
        operationId: 'listPublicOrganizationStructures',
        security: PUBLIC_SECURITY,
        responses: { 200: jsonResp('Active organization structures list') },
      },
    },
    '/public/reviews': {
      get: {
        tags: ['Registration'],
        summary: 'List Published Customer Testimonials & Reviews',
        description: 'Unauthenticated endpoint serving approved customer reviews for landing and marketing pages.',
        operationId: 'listPublicCustomerReviews',
        security: PUBLIC_SECURITY,
        responses: { 200: jsonResp('Published reviews list') },
      },
    },
    '/public/mou/settings': {
      get: {
        tags: ['Registration'],
        summary: 'Get Public MOU Registration Settings',
        description: 'Returns pricing defaults, GST toggle, license bounds, and OTP security settings.',
        operationId: 'getPublicMouSettings',
        security: PUBLIC_SECURITY,
        responses: { 200: jsonResp('Public registration settings') },
      },
    },
    '/registrations/settings': {
      get: {
        tags: ['Registration'],
        summary: 'Get Public Registration Settings (Alias)',
        description: 'Alias of /public/mou/settings returning onboarding configuration defaults.',
        operationId: 'getRegistrationSettingsAlias',
        security: PUBLIC_SECURITY,
        responses: { 200: jsonResp('Public registration settings') },
      },
    },
    '/public/mou/upload-logo': {
      post: {
        tags: ['Registration'],
        summary: 'Upload Company Logo (Public MOU Flow)',
        description: 'Uploads organization logo during Step 1 of MOU registration.',
        operationId: 'uploadPublicMouLogo',
        security: PUBLIC_SECURITY,
        requestBody: multipartBody({ logo: { type: 'string', format: 'binary' } }, ['logo']),
        responses: { 200: jsonResp('Uploaded logo URL'), 400: { $ref: '#/components/responses/ValidationError' } },
      },
    },
    '/registrations/upload-logo': {
      post: {
        tags: ['Registration'],
        summary: 'Upload Registration Logo (Alias)',
        description: 'Alias of /public/mou/upload-logo.',
        operationId: 'uploadRegistrationLogoAlias',
        security: PUBLIC_SECURITY,
        requestBody: multipartBody({ logo: { type: 'string', format: 'binary' } }, ['logo']),
        responses: { 200: jsonResp('Uploaded logo URL'), 400: { $ref: '#/components/responses/ValidationError' } },
      },
    },
    '/public/mou/upload-cheque-proof': {
      post: {
        tags: ['Registration'],
        summary: 'Upload Cheque Payment Proof (Public MOU Flow)',
        description: 'Uploads cheque image/PDF proof when paying offline during Step 3.',
        operationId: 'uploadPublicMouChequeProof',
        security: PUBLIC_SECURITY,
        requestBody: multipartBody({ proof: { type: 'string', format: 'binary' } }, ['proof']),
        responses: { 200: jsonResp('Uploaded cheque proof URL'), 400: { $ref: '#/components/responses/ValidationError' } },
      },
    },
    '/registrations/upload-cheque-proof': {
      post: {
        tags: ['Registration'],
        summary: 'Upload Registration Cheque Proof (Alias)',
        description: 'Alias of /public/mou/upload-cheque-proof.',
        operationId: 'uploadRegistrationChequeProofAlias',
        security: PUBLIC_SECURITY,
        requestBody: multipartBody({ proof: { type: 'string', format: 'binary' } }, ['proof']),
        responses: { 200: jsonResp('Uploaded cheque proof URL'), 400: { $ref: '#/components/responses/ValidationError' } },
      },
    },
    '/public/mou/validate-company-domain': {
      post: makePublicPostOp(
        'Validate Organization Domain Availability & MX',
        'validatePublicMouCompanyDomain',
        'Real-time AJAX validation checking domain syntax, DNS/MX validity, and existing tenant/registration uniqueness.',
        {
          type: 'object',
          required: ['domainName'],
          properties: {
            domainName: { type: 'string' },
            companyName: { type: 'string' },
            draftToken: { type: 'string', nullable: true },
          },
        },
        'Domain validation result',
      ),
    },
    '/registrations/validate-domain': {
      post: makePublicPostOp(
        'Validate Organization Domain (Alias)',
        'validateRegistrationDomainAlias',
        'Alias of /public/mou/validate-company-domain.',
        {
          type: 'object',
          required: ['domainName'],
          properties: {
            domainName: { type: 'string' },
            companyName: { type: 'string' },
            draftToken: { type: 'string', nullable: true },
          },
        },
        'Domain validation result',
      ),
    },
    '/public/mou/validate-subdomain': {
      post: makePublicPostOp(
        'Validate Workspace Subdomain Availability',
        'validatePublicMouSubdomain',
        'Real-time AJAX check validating subdomain syntax, reserved names, and cross-tenant uniqueness.',
        {
          type: 'object',
          properties: {
            subdomain: { type: 'string', nullable: true },
            draftToken: { type: 'string', nullable: true },
          },
        },
        'Subdomain validation result',
      ),
    },
    '/registrations/validate-subdomain': {
      post: makePublicPostOp(
        'Validate Workspace Subdomain (Alias)',
        'validateRegistrationSubdomainAlias',
        'Alias of /public/mou/validate-subdomain.',
        {
          type: 'object',
          properties: {
            subdomain: { type: 'string', nullable: true },
            draftToken: { type: 'string', nullable: true },
          },
        },
        'Subdomain validation result',
      ),
    },
    '/public/mou/validate-official-email': {
      post: makePublicPostOp(
        'Validate Representative Official Email Against Domain',
        'validatePublicMouOfficialEmail',
        'Checks that representative email matches the declared company domain and is not already registered.',
        {
          type: 'object',
          required: ['email', 'domainName'],
          properties: {
            email: { type: 'string', format: 'email' },
            domainName: { type: 'string' },
            draftToken: { type: 'string', nullable: true },
          },
        },
        'Official email validation result',
      ),
    },
    '/registrations/validate-official-email': {
      post: makePublicPostOp(
        'Validate Representative Official Email (Alias)',
        'validateRegistrationOfficialEmailAlias',
        'Alias of /public/mou/validate-official-email.',
        {
          type: 'object',
          required: ['email', 'domainName'],
          properties: {
            email: { type: 'string', format: 'email' },
            domainName: { type: 'string' },
            draftToken: { type: 'string', nullable: true },
          },
        },
        'Official email validation result',
      ),
    },
    '/public/mou/draft': { post: makeDraftSaveOp('savePublicMouDraft') },
    '/public/mou/draft/{draftToken}': { get: makeDraftGetOp('getPublicMouDraft') },
    '/registrations/draft': { post: makeDraftSaveOp('saveRegistrationDraftAlias') },
    '/registrations/draft/{draftToken}': { get: makeDraftGetOp('getRegistrationDraftAlias') },
    '/public/mou/pricing-preview': {
      post: makePublicPostOp(
        'Calculate Public Registration Pricing Preview',
        'getPublicMouPricingPreview',
        'Server-side recalculation of base subtotal, mandatory coupon discount, free promo months, GST, and final total payable.',
        mouPricingBodySchema,
        'Server-calculated pricing breakdown',
      ),
    },
    '/registrations/pricing-preview': {
      post: makePublicPostOp(
        'Calculate Registration Pricing Preview (Alias)',
        'getRegistrationPricingPreviewAlias',
        'Alias of /public/mou/pricing-preview.',
        mouPricingBodySchema,
        'Server-calculated pricing breakdown',
      ),
    },
    '/public/mou/validate-coupon': {
      post: makePublicPostOp(
        'Validate Mandatory Registration Coupon Code',
        'validatePublicMouCoupon',
        'Validates coupon existence, expiry, active status, tenant/BDM assignment, and returns recalculated discount/GST summary.',
        {
          ...mouPricingBodySchema,
          required: ['couponCode'],
        },
        'Coupon validation and server pricing breakdown',
      ),
    },
    '/registrations/validate-coupon': {
      post: makePublicPostOp(
        'Validate Mandatory Registration Coupon Code (Alias)',
        'validateRegistrationCouponAlias',
        'Alias of /public/mou/validate-coupon.',
        {
          ...mouPricingBodySchema,
          required: ['couponCode'],
        },
        'Coupon validation and server pricing breakdown',
      ),
    },
    '/public/mou/send-email-otp': {
      post: makePublicPostOp(
        'Send MOU Email Verification OTP',
        'sendPublicMouEmailOtp',
        'Sends a verification OTP to the authorized representative email address matching the company domain.',
        {
          type: 'object',
          required: ['email', 'domainName'],
          properties: {
            email: { type: 'string', format: 'email' },
            domainName: { type: 'string' },
          },
        },
        'OTP sent confirmation',
      ),
    },
    '/public/mou/verify-email-otp': {
      post: makePublicPostOp(
        'Verify MOU Email Verification OTP',
        'verifyPublicMouEmailOtp',
        'Verifies the representative email OTP prior to advancing to billing and workspace activation.',
        {
          type: 'object',
          required: ['email', 'otp'],
          properties: {
            email: { type: 'string', format: 'email' },
            otp: { type: 'string', minLength: 4, maxLength: 10 },
          },
        },
        'Verification token and confirmation',
      ),
    },
    '/public/mou/registrations/{id}/resend-payment-link': {
      post: {
        tags: ['Registration'],
        operationId: 'resendPublicMouPaymentLink',
        summary: 'Resend Payment & Workspace Activation Link (MOU Registration)',
        description: 'Rotates any prior unconsumed payment action token and emails a fresh secure payment/activation link to the authorized Finance or CMD recipient.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  draftToken: { type: 'string' },
                  email: { type: 'string', format: 'email' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Fresh payment link sent successfully' },
          403: { description: 'Unauthorized resend request' },
          404: { description: 'Registration not found' },
          409: { description: 'Workspace already active / payment completed' },
        },
      },
    },
    '/registrations/{id}/resend-payment-link': {
      post: {
        tags: ['Registration'],
        operationId: 'resendRegistrationPaymentLink',
        summary: 'Resend Payment & Workspace Activation Link (Alias)',
        description: 'Alias of /public/mou/registrations/{id}/resend-payment-link.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  draftToken: { type: 'string' },
                  email: { type: 'string', format: 'email' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Fresh payment link sent successfully' },
          403: { description: 'Unauthorized resend request' },
          404: { description: 'Registration not found' },
          409: { description: 'Workspace already active / payment completed' },
        },
      },
    },
  },
};
