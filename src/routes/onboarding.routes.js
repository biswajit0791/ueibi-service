import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../middleware/tenantScope.js';
import {
  getMyOnboarding,
  listOnboardings,
  getOnboardingDetail,
  updateOnboardingTask,
  addOnboardingDocument,
  reviewOnboardingDocument,
  signOffOnboardingPolicies,
  completeOnboarding,
} from '../controllers/onboarding.controller.js';

const router = Router();

router.use(requireAuth, requireTenant);

router.get('/onboarding/me', getMyOnboarding);
router.get('/onboarding', listOnboardings);
router.get('/onboarding/:id', getOnboardingDetail);
router.patch('/onboarding/:onboardingId/tasks/:taskId', updateOnboardingTask);
router.post('/onboarding/:onboardingId/documents', addOnboardingDocument);
router.patch('/onboarding/:onboardingId/documents/:docId', reviewOnboardingDocument);
router.post('/onboarding/:onboardingId/sign-off', signOffOnboardingPolicies);
router.post('/onboarding/:onboardingId/complete', completeOnboarding);

export default router;
