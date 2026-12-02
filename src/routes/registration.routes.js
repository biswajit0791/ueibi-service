import { Router } from 'express';
import {
  requestOtp,
  verifyOtp,
  createRegistration,
  validateCompanyDomain,
  validateSubdomain,
  validateOfficialEmail,
  getPublicPricingPreview,
  validateRegistrationCoupon,
  getPublicRegistrationSettings,
  uploadRegistrationLogo,
  uploadChequeProof,
  saveRegistrationDraft,
  getRegistrationDraft,
  resendRegistrationPaymentLink,
} from '../controllers/registration.controller.js';
import { otpRateLimit, mouValidationRateLimit } from '../middleware/rateLimit.js';
import { logoUploadMiddleware, chequeProofUploadMiddleware } from '../middleware/logoUpload.js';

const router = Router();

// Public Logo & Cheque Proof Uploads
router.post('/public/mou/upload-logo', mouValidationRateLimit, logoUploadMiddleware('logo'), uploadRegistrationLogo);
router.post('/registrations/upload-logo', mouValidationRateLimit, logoUploadMiddleware('logo'), uploadRegistrationLogo);
router.post('/public/mou/upload-cheque-proof', mouValidationRateLimit, chequeProofUploadMiddleware('proof'), uploadChequeProof);
router.post('/registrations/upload-cheque-proof', mouValidationRateLimit, chequeProofUploadMiddleware('proof'), uploadChequeProof);

// Public Configuration Settings for Registration & OTP Security
router.get('/public/mou/settings', mouValidationRateLimit, getPublicRegistrationSettings);
router.get('/registrations/settings', mouValidationRateLimit, getPublicRegistrationSettings);

// Real-time AJAX Validation Endpoints
router.post('/public/mou/validate-company-domain', mouValidationRateLimit, validateCompanyDomain);
router.post('/public/mou/validate-subdomain', mouValidationRateLimit, validateSubdomain);
router.post('/public/mou/validate-official-email', mouValidationRateLimit, validateOfficialEmail);
router.post('/registrations/validate-domain', mouValidationRateLimit, validateCompanyDomain);
router.post('/registrations/validate-subdomain', mouValidationRateLimit, validateSubdomain);
router.post('/registrations/validate-official-email', mouValidationRateLimit, validateOfficialEmail);

// Three-Step Draft Persistence
router.post('/public/mou/draft', mouValidationRateLimit, saveRegistrationDraft);
router.get('/public/mou/draft/:draftToken', mouValidationRateLimit, getRegistrationDraft);
router.post('/registrations/draft', mouValidationRateLimit, saveRegistrationDraft);
router.get('/registrations/draft/:draftToken', mouValidationRateLimit, getRegistrationDraft);

// Public Pricing Preview & Real-Time Coupon Validation
router.post('/public/mou/pricing-preview', mouValidationRateLimit, getPublicPricingPreview);
router.post('/registrations/pricing-preview', mouValidationRateLimit, getPublicPricingPreview);
router.post('/public/mou/validate-coupon', mouValidationRateLimit, validateRegistrationCoupon);
router.post('/registrations/validate-coupon', mouValidationRateLimit, validateRegistrationCoupon);

// OTP Verification Endpoints
router.post('/public/mou/send-email-otp', otpRateLimit, requestOtp);
router.post('/public/mou/verify-email-otp', otpRateLimit, verifyOtp);
router.post('/registrations/otp/request', otpRateLimit, requestOtp);
router.post('/registrations/otp/verify', otpRateLimit, verifyOtp);

// Final Registration Submission & Resend Payment Link
router.post('/registrations', createRegistration);
router.post('/public/mou/registrations/:id/resend-payment-link', otpRateLimit, resendRegistrationPaymentLink);
router.post('/registrations/:id/resend-payment-link', otpRateLimit, resendRegistrationPaymentLink);

export default router;
