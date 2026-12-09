import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../middleware/tenantScope.js';
import { authorize } from '../middleware/rbac.js';
import { checkModuleVisibility } from '../middleware/moduleVisibility.js';
import {
  getMyOnboarding,
  listOnboardings,
  getOnboardingDetail,
  updateOnboardingTask,
  addOnboardingDocument,
  reviewOnboardingDocument,
  signOffOnboardingPolicies,
  completeOnboarding,
  listOnboardingTaskTemplates,
  createOnboardingTaskTemplate,
  updateOnboardingTaskTemplate,
  reorderOnboardingTaskTemplates,
  deleteOnboardingTaskTemplate,
} from '../controllers/onboarding.controller.js';

const router = Router();

router.use(requireAuth, requireTenant);

// Task templates are tenant configuration. Existing onboarding rows are never
// rewritten when these settings change; only future onboarding records use the
// active template set.
const taskManagementAccess = [checkModuleVisibility('onboarding'), authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR')];
router.get('/onboarding/task-templates', ...taskManagementAccess, listOnboardingTaskTemplates);
router.post('/onboarding/task-templates', ...taskManagementAccess, createOnboardingTaskTemplate);
router.patch('/onboarding/task-templates/reorder', ...taskManagementAccess, reorderOnboardingTaskTemplates);
router.patch('/onboarding/task-templates/:taskKey', ...taskManagementAccess, updateOnboardingTaskTemplate);
router.delete('/onboarding/task-templates/:taskKey', ...taskManagementAccess, deleteOnboardingTaskTemplate);

router.get('/onboarding/me', getMyOnboarding);
router.get('/onboarding', listOnboardings);
router.get('/onboarding/:id', getOnboardingDetail);
router.patch('/onboarding/:onboardingId/tasks/:taskId', updateOnboardingTask);
router.post('/onboarding/:onboardingId/documents', addOnboardingDocument);
router.patch('/onboarding/:onboardingId/documents/:docId', reviewOnboardingDocument);
router.post('/onboarding/:onboardingId/sign-off', signOffOnboardingPolicies);
router.post('/onboarding/:onboardingId/complete', completeOnboarding);

export default router;
