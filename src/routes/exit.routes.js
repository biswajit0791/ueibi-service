import { Router } from 'express';
import {
  saveExitInterview,
  approveClearance,
  getExitStatus,
  getMyExitStatus,
  listPendingExits,
  listMyClearanceInbox,
  generateCertificate,
  sendExitDocuments,
  getExitDispatchHistory,
} from '../controllers/exit.controller.js';
import {
  getExitHierarchyOptions,
  listOffboardingDirectory,
  getOffboardingDetail,
  initiate12StepExit,
  decideUnplannedExit,
  updateExitTask,
  reassignExitTask,
  addHandoverItem,
  updateHandoverItem,
  confirmRelievingDateAndPlan,
  saveExitInterview12Step,
  submitExitFeedback,
  updateItClearance,
  blockAccessAndReleaseLicense12Step,
  getExitSettlement,
  updateExitSettlement,
  sendRelievingLetter12Step,
  sendFinalDocuments12Step,
  closeExitProcess12Step,
} from '../controllers/exit12Step.controller.js';
import {
  getWorkflowConfig,
  createWorkflowTask,
  updateWorkflowTask,
  reorderWorkflowTasks,
  deleteWorkflowTask,
} from '../controllers/exitWorkflowConfig.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../middleware/tenantScope.js';
import { authorize } from '../middleware/rbac.js';
import { checkModuleVisibility } from '../middleware/moduleVisibility.js';

import { requirePermission } from '../middleware/permission.middleware.js';
import { prisma } from '../lib/prisma.js';

const router = Router();
const offboardEmployee = requirePermission('exit.execute', {
  resolveTarget: req => ({ targetUserId: req.params.employeeId }),
});
const deprovisionEmployee = requirePermission('exit.execute', {
  async resolveTarget(req) {
    const exit = await prisma.exitDetails.findFirst({
      where: { id: req.params.exitId, tenantId: req.tenantId },
      select: { userId: true },
    });
    return exit && { targetUserId: exit.userId };
  },
});
const legacyExitEmployee = requirePermission('exit.execute', {
  async resolveTarget(req) {
    const exit = await prisma.exitDetails.findFirst({
      where: { id: req.params.id, tenantId: req.tenantId },
      select: { userId: true },
    });
    return exit && { targetUserId: exit.userId };
  },
});

// ── 12-Step Offboarding & Exit Directory ──────────────────────────────────────

router.get('/exit', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'FINANCE', 'EMPLOYEE'), listOffboardingDirectory);
router.get('/exit/hierarchy-options/:employeeId', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), getExitHierarchyOptions);

// Dynamic Offboarding Workflow Configuration (HR / Admin / Leadership only)
router.get('/exit/config/tasks', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), getWorkflowConfig);
router.post('/exit/config/tasks', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), createWorkflowTask);
router.put('/exit/config/tasks/reorder', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), reorderWorkflowTasks);
router.patch('/exit/config/tasks/:templateId', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), updateWorkflowTask);
router.delete('/exit/config/tasks/:templateId', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), deleteWorkflowTask);

// Legacy & Inbox endpoints (kept compatible)
router.get('/exit/pending', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE'), listPendingExits);
router.get('/exit/clearances/inbox', requireAuth, requireTenant, checkModuleVisibility('exit_clearances'), listMyClearanceInbox);
router.get('/exit/my-status', requireAuth, requireTenant, getMyExitStatus);

// Initiation (Planned & Unplanned)
router.post('/exit/:employeeId/initiate', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), offboardEmployee, initiate12StepExit);
router.post('/exit/:exitId/unplanned-approval', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), decideUnplannedExit);

// Detail & Status
router.get('/exit/:exitId/detail', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'FINANCE', 'EMPLOYEE'), getOffboardingDetail);
router.get('/exit/:employeeId/status', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'FINANCE', 'EMPLOYEE'), requirePermission('exit.view', { resolveTarget: req => ({ targetUserId: req.params.employeeId }) }), getExitStatus);

// 12-Step Tasks & Dynamic Reassignment
router.patch('/exit/:exitId/tasks/:taskId', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'FINANCE', 'EMPLOYEE'), updateExitTask);
router.patch('/exit/:exitId/tasks/:taskId/reassign', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'EMPLOYEE'), reassignExitTask);

// Steps 1 & 2: KT / Handover Plan & Relieving Date Confirmation
router.post('/exit/:exitId/handover/items', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'EMPLOYEE'), addHandoverItem);
router.patch('/exit/:exitId/handover/items/:itemId', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'EMPLOYEE'), updateHandoverItem);
router.post('/exit/:exitId/handover/confirm-relieving-date', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'EMPLOYEE'), confirmRelievingDateAndPlan);

// Step 5: Structured Exit Interview
router.put('/exit/:exitId/interview', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'EMPLOYEE'), saveExitInterview12Step);
router.patch('/exit/:id/interview', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), saveExitInterview);

// Steps 6 & 7: Independent Manager & HR Feedback
router.put('/exit/:exitId/feedback/:feedbackType', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'EMPLOYEE'), submitExitFeedback);

// Step 3: IT Clearance Checklist
router.put('/exit/:exitId/it-clearance', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'EMPLOYEE'), updateItClearance);

// Step 9: Lock Access, Terminate Sessions/Sockets & Release License
router.post('/exit/:exitId/block-access', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'EMPLOYEE'), deprovisionEmployee, blockAccessAndReleaseLicense12Step);

// Step 10: Finance Clearance & F&F Settlement
router.get('/exit/:exitId/settlement', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE'), getExitSettlement);
router.put('/exit/:exitId/settlement', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE'), updateExitSettlement);

// Steps 8 & 11: Relieving Letter + Experience Letter & F&F Dispatch
router.post('/exit/:exitId/relieving-letter/send', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), sendRelievingLetter12Step);
router.post('/exit/:exitId/final-documents/send', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE'), sendFinalDocuments12Step);

// Step 12: Strict Final Exit Closure
router.post('/exit/:exitId/complete', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE'), deprovisionEmployee, closeExitProcess12Step);

// Legacy Clearances & Certificates
router.patch('/exit/:id/clearance', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'MANAGER', 'FINANCE', 'EMPLOYEE'), legacyExitEmployee, approveClearance);
router.post('/exit/:id/certificate/:type', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE'), legacyExitEmployee, generateCertificate);
router.post('/exit/:id/send-documents', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE'), legacyExitEmployee, sendExitDocuments);
router.get('/exit/:id/dispatch-history', requireAuth, requireTenant, authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE'), getExitDispatchHistory);

export default router;
