import { Router } from 'express';
import {
  getFinanceSummary,
  pricingPreview,
  approve,
  confirmCheque,
  createOrder,
  verifyPayment,
  resendTokenPaymentLink,
} from '../controllers/finance.controller.js';
import { mouValidationRateLimit } from '../middleware/rateLimit.js';

const router = Router();

router.get('/finance/registrations/:token', getFinanceSummary);
router.post('/finance/registrations/:token/pricing-preview', pricingPreview);
router.post('/finance/registrations/:token/approve', approve);
router.post('/finance/registrations/:token/confirm-cheque', confirmCheque);
router.post('/finance/registrations/:token/create-order', createOrder);
router.post('/finance/registrations/:token/verify-payment', verifyPayment);
router.post('/finance/registrations/:token/resend-link', mouValidationRateLimit, resendTokenPaymentLink);

export default router;
