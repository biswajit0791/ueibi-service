import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import {
  requestExReview,
  getExReviewByToken,
  sendExReviewGuestOtp,
  verifyExReviewGuestOtp,
  validateExReviewGuestUpload,
  submitExReview,
} from '../controllers/exReview.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../middleware/tenantScope.js';
import { authRateLimit } from '../middleware/rateLimit.js';
import { storageService } from '../services/storage/storage.service.js';
import { buildUniqueFilename } from '../services/storage/storageKeys.js';

const router = Router();

const guestUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!['.pdf', '.png', '.jpg', '.jpeg'].includes(ext)) {
      return cb(new Error('Only PDF, PNG, or JPG reference documents are permitted.'));
    }
    cb(null, true);
  },
});

// Internal endpoints (authenticated employee)
router.post('/ex-employer-reviews', requireAuth, requireTenant, requestExReview);
router.post('/reviews/request', requireAuth, requireTenant, requestExReview); // backward compat

// Public / Guest endpoints
router.get('/public/ex-employer-review/:token', getExReviewByToken);
router.post('/public/ex-employer-review/:token/send-otp', authRateLimit, sendExReviewGuestOtp);
router.post('/public/ex-employer-review/:token/verify-otp', authRateLimit, verifyExReviewGuestOtp);
router.post(
  '/public/ex-employer-review/:token/upload',
  validateExReviewGuestUpload,
  (req, res, next) => {
    guestUpload.single('file')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message || 'Upload failed.' });
      if (!req.file) return res.status(400).json({ error: 'No file selected.' });
      try {
        const storedName = buildUniqueFilename(req.file.originalname, 'exref');
        const key = `public/ex-employer-reviews/${storedName}`;
        const stored = await storageService.putObject({
          key,
          buffer: req.file.buffer,
          contentType: req.file.mimetype || 'application/octet-stream',
        });
        return res.json({
          url: stored.url,
          path: `/uploads/${stored.storageKey}`,
          fileName: req.file.originalname,
          storageKey: stored.storageKey,
        });
      } catch (uploadErr) {
        return next(uploadErr);
      }
    });
  }
);
router.post('/public/ex-employer-review/:token', submitExReview);

// Backward compat aliases
router.get('/public/reviews/:token', getExReviewByToken);
router.post('/public/reviews/:token', submitExReview);

export default router;
