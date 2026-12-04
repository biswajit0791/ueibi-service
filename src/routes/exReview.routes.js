import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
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

const router = Router();

const uploadDir = path.resolve(process.env.UPLOAD_DIR || './uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const guestUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      cb(null, `exref-${uniqueSuffix}${path.extname(file.originalname).toLowerCase()}`);
    },
  }),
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
  (req, res) => {
    guestUpload.single('file')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || 'Upload failed.' });
      if (!req.file) return res.status(400).json({ error: 'No file selected.' });
      return res.json({
        url: `/api/uploads/${req.file.filename}`,
        path: `/uploads/${req.file.filename}`,
        fileName: req.file.originalname,
      });
    });
  }
);
router.post('/public/ex-employer-review/:token', submitExReview);

// Backward compat aliases
router.get('/public/reviews/:token', getExReviewByToken);
router.post('/public/reviews/:token', submitExReview);

export default router;
