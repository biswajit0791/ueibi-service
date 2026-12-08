import { Router } from 'express';
import {
  inviteEmployee,
  bulkInviteEmployees,
  validateEmployeeField,
  getEligibleManagers,
  resendInvite,
  sendWelcomeEmails,
  onboardEmployee,
  listEmployees,
  exportEmployeesCsv,
  getEmployee,
  listExEmployees,
  addExEmployee,
  bulkAddExEmployees,
  listNonJoiners,
  addNonJoiner,
  bulkAddNonJoiners,
  updateEmployee,
  updateExEmployee,
  updateNonJoiner,
  deleteEmployee,
  deleteExEmployee,
  deleteNonJoiner,
  getEmployeeStats,
  exitEmployee,
  reactivateEmployee,
  restoreExEmployee,
  getEmployeeHandoverStatus,
  verifyEmployee,
  generateExEmployeeRefCheckPdf,
  addTenantLicenses,
  createTenantLicenseOrder,
  listLicenseRequests,
  requestTenantLicenses,
  payAndAddLicenses,
  approveLicenseRequest,
  rejectLicenseRequest,
  returnLicenseRequest,
  resubmitLicenseRequest,
  getRetractionQuote,
  retractLicenses,
  releaseLicenseHandler,
  listReleasedLicensesHandler,
  getWalletSummary,
  createTenantRenewalOrder,
  renewTenantSubscription,
} from '../controllers/employee.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../middleware/tenantScope.js';
import { authorize, authorizeRoleOrCapability } from '../middleware/rbac.js';
import { checkModuleVisibility } from '../middleware/moduleVisibility.js';
import { requirePermission } from '../middleware/permission.middleware.js';

const router = Router();

// ── Active Employees ─────────────────────────────────────────────────────────
const employeeTarget = { resolveTarget: req => ({ targetUserId: req.params.id }) };

router.post('/employees', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'CMD'), inviteEmployee);
router.post('/employees/validate-field', requireAuth, requireTenant, validateEmployeeField);
router.post('/employees/bulk-invite', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'CMD'), bulkInviteEmployees);
router.post('/employees/send-welcome-emails', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'CMD'), sendWelcomeEmails);
router.get('/employees/managers', requireAuth, requireTenant, getEligibleManagers);
router.get('/employees/export', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR', 'FINANCE', 'CMD'], ['REGISTRY_EXPORT', 'REGISTRY_SEARCH']), exportEmployeesCsv);
router.patch('/employees/onboard', requireAuth, requireTenant, onboardEmployee);
router.get('/employees', requireAuth, requireTenant, checkModuleVisibility('employee_records'), listEmployees);

// License capacity management & request workflow (accessible via Employee Records or Payment Management)
router.get('/employees/license-requests', requireAuth, requireTenant, checkModuleVisibility(['employee_records', 'payment_management']), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR', 'FINANCE', 'CMD'], ['FINANCE']), listLicenseRequests);
router.post('/employees/request-license', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR', 'CMD'), requestTenantLicenses);
router.post('/employees/license-order', requireAuth, requireTenant, checkModuleVisibility(['employee_records', 'payment_management']), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'], ['FINANCE']), createTenantLicenseOrder);
router.post('/employees/pay-license', requireAuth, requireTenant, checkModuleVisibility(['employee_records', 'payment_management']), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'], ['FINANCE']), payAndAddLicenses);
router.post('/employees/approve-license-request', requireAuth, requireTenant, checkModuleVisibility(['employee_records', 'payment_management']), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'], ['FINANCE']), approveLicenseRequest);
router.post('/employees/reject-license-request', requireAuth, requireTenant, checkModuleVisibility(['employee_records', 'payment_management']), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'], ['FINANCE']), rejectLicenseRequest);
router.post('/employees/return-license-request', requireAuth, requireTenant, checkModuleVisibility(['employee_records', 'payment_management']), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'], ['FINANCE']), returnLicenseRequest);
router.post('/employees/resubmit-license-request', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR', 'CMD'), resubmitLicenseRequest);
router.post('/employees/add-license', requireAuth, requireTenant, checkModuleVisibility(['employee_records', 'payment_management']), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'], ['FINANCE']), addTenantLicenses);
// License Retraction, License Release Audit, Wallet Credit & Renewal Redemption
router.get('/employees/license-retraction-quote', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'), getRetractionQuote);
router.post('/employees/retract-licenses', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'), retractLicenses);
router.get('/employees/released-licenses', requireAuth, requireTenant, checkModuleVisibility(['employee_records', 'payment_management']), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR', 'FINANCE', 'CMD'], ['FINANCE']), listReleasedLicensesHandler);
router.post('/employees/release-license', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR', 'FINANCE', 'CMD'), releaseLicenseHandler);
router.get('/employees/wallet', requireAuth, requireTenant, authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR', 'FINANCE', 'CMD'], ['FINANCE']), getWalletSummary);
router.post('/employees/renew-order', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'), createTenantRenewalOrder);
router.post('/employees/renew-subscription', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'FINANCE', 'CMD'), renewTenantSubscription);


// Stats & Handover Status — must be registered BEFORE /:id to avoid route collision
router.get('/employees/stats', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'FINANCE'), getEmployeeStats);
router.get('/employees/:id/handover-status', requireAuth, requireTenant, getEmployeeHandoverStatus);

// Verification workflow for HR / Admins
router.post('/employees/:id/verify', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), verifyEmployee);
router.patch('/employees/:id/verify', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), verifyEmployee);

router.patch('/employees/:id', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), requirePermission('employee.records.edit', employeeTarget), updateEmployee);
router.delete('/employees/:id', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), requirePermission('employee.records.delete', employeeTarget), deleteEmployee);

// Invitation resend & Exit/Reactivation workflows
router.post('/employees/:id/resend-invite', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER'), resendInvite);
router.post('/employees/:id/exit', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), requirePermission('employee.records.delete', employeeTarget), exitEmployee);
router.post('/employees/:id/reactivate', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), reactivateEmployee);
router.post('/employees/:id/restore', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), restoreExEmployee);

// ── Ex-Employees ─────────────────────────────────────────────────────────────
router.get('/employees/ex', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR', 'FINANCE'], ['REGISTRY_SEARCH', 'REGISTRY_WRITE']), listExEmployees);
router.post('/employees/ex', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR'], ['REGISTRY_WRITE']), addExEmployee);
router.post('/employees/ex/bulk', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR'], ['REGISTRY_WRITE']), bulkAddExEmployees);
router.patch('/employees/ex/:id', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR'], ['REGISTRY_WRITE']), updateExEmployee);
router.get('/employees/ex/:id/refcheck-pdf', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR', 'FINANCE'], ['REGISTRY_SEARCH', 'REGISTRY_WRITE']), generateExEmployeeRefCheckPdf);
router.post('/employees/ex/:id/restore', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), restoreExEmployee);
console.log('[ROUTES] POST /employees/ex/:id/restore → restoreExEmployee registered');
router.delete('/employees/ex/:id', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), deleteExEmployee);

// ── Non-Joiners / Offers ─────────────────────────────────────────────────────
router.get('/employees/offers', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR', 'FINANCE'], ['REGISTRY_SEARCH', 'REGISTRY_WRITE']), listNonJoiners);
router.post('/employees/offers', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR'], ['REGISTRY_WRITE']), addNonJoiner);
router.post('/employees/offers/bulk', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR'], ['REGISTRY_WRITE']), bulkAddNonJoiners);
router.patch('/employees/offers/:id', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorizeRoleOrCapability(['SUPER_ADMIN', 'ADMIN', 'HR'], ['REGISTRY_WRITE']), updateNonJoiner);
router.delete('/employees/offers/:id', requireAuth, requireTenant, checkModuleVisibility('employee_records'), authorize('SUPER_ADMIN', 'ADMIN', 'HR'), deleteNonJoiner);

// Single-employee detail — registered LAST among /employees GET routes so it
// never shadows the more specific /employees/ex, /employees/offers, /employees/stats, /employees/managers.
router.get('/employees/:id', requireAuth, requireTenant, getEmployee);

export default router;

