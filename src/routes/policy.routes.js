import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import {
  getMyPolicies,
  getMyPolicyById,
  signPolicy,
  listPolicies,
  getPolicyById,
  createPolicy,
  updatePolicy,
  publishPolicy,
  archivePolicy,
  restorePolicy,
  bulkArchivePolicies,
  deletePolicy,
  assignPolicy,
  uploadPolicyAttachment,
  downloadPolicyAttachment,
  getVersionHistory,
  getComplianceRegistry,
  getComplianceOverview,
  getPendingCompliance,
  sendReminders,
  sendPolicyMessages,
  getNotificationHistory,
  exportComplianceCSV,
  getPolicyVersions,
  getPolicyVersionById,
  createPolicyVersion,
  publishPolicyVersion,
  restorePolicyVersion,
} from '../controllers/policy.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant, requireTenantForSelfService } from '../middleware/tenantScope.js';
import { authorize } from '../middleware/rbac.js';
import { checkModuleVisibility } from '../middleware/moduleVisibility.js';
import { uploadRateLimiter } from '../middleware/rateLimit.js';

const router = Router();

const uploadsDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || './uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const POLICY_ALLOWED_EXTS = new Set(['.pdf', '.docx']);

const policyAttachmentUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const suffix = `policy-${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      cb(null, `${suffix}${ext}`);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024 }, // Max 25 MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!POLICY_ALLOWED_EXTS.has(ext)) {
      return cb(new Error('Unsupported file format. Only PDF (.pdf) and Word (.docx) documents are allowed.'));
    }
    cb(null, true);
  },
});

const policyUploadMiddleware = (req, res, next) => {
  policyAttachmentUpload.single('file')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Attachment exceeds maximum 25 MB size limit.' });
      }
      return res.status(400).json({ error: err.message || 'Invalid attachment upload.' });
    }
    next();
  });
};

const policyTenantGuard = (req, res, next) => {
  const originalPath = req.originalUrl || '';
  const isSelfServicePath = /\/policies\/my(?:\/|\?|$)/.test(originalPath)
    || /\/policies\/[^/]+\/sign(?:\?|$)/.test(originalPath);
  return (isSelfServicePath ? requireTenantForSelfService : requireTenant)(req, res, next);
};

router.use('/policies', requireAuth, policyTenantGuard, checkModuleVisibility('policies'));

const hrRoles = ['SUPER_ADMIN', 'ADMIN', 'HR', 'LEADERSHIP', 'OWNER', 'CMD', 'DIRECTOR'];

// ── Employee Personal Policy Actions ─────────────────────────────────────────
router.get('/policies/my', requireAuth, requireTenantForSelfService, getMyPolicies);
router.get('/policies/my/:id', requireAuth, requireTenantForSelfService, getMyPolicyById);
router.post('/policies/:id/sign', requireAuth, requireTenantForSelfService, signPolicy);

// ── HR Compliance, Messaging & Reporting Endpoints ──────────────────────────
router.get('/policies/compliance/overview', requireAuth, requireTenant, authorize(...hrRoles), getComplianceOverview);
router.get('/policies/compliance/registry', requireAuth, requireTenant, authorize(...hrRoles), getComplianceRegistry);
router.get('/policies/compliance/pending', requireAuth, requireTenant, authorize(...hrRoles), getPendingCompliance);
router.get('/policies/compliance/export', requireAuth, requireTenant, authorize(...hrRoles), exportComplianceCSV);
router.post('/policies/messages', requireAuth, requireTenant, authorize(...hrRoles), sendPolicyMessages);
router.get('/policies/notifications', requireAuth, requireTenant, authorize(...hrRoles), getNotificationHistory);

// ── HR Policy Attachment & Cross-Policy Version History ─────────────────────
router.post('/policies/attachments', requireAuth, requireTenant, authorize(...hrRoles), uploadRateLimiter, policyUploadMiddleware, uploadPolicyAttachment);
router.get('/policies/versions/history', requireAuth, requireTenant, authorize(...hrRoles), getVersionHistory);
router.post('/policies/bulk-archive', requireAuth, requireTenant, authorize(...hrRoles), bulkArchivePolicies);

// ── HR Policy Management & Lifecycle Endpoints ──────────────────────────────
router.get('/policies', requireAuth, requireTenant, authorize(...hrRoles), listPolicies);
router.post('/policies', requireAuth, requireTenant, authorize(...hrRoles), createPolicy);
router.get('/policies/:id', requireAuth, requireTenant, authorize(...hrRoles), getPolicyById);
router.get('/policies/:id/attachment', requireAuth, requireTenant, downloadPolicyAttachment);
router.put('/policies/:id', requireAuth, requireTenant, authorize(...hrRoles), updatePolicy);
router.delete('/policies/:id', requireAuth, requireTenant, authorize(...hrRoles), deletePolicy);
router.post('/policies/:id/publish', requireAuth, requireTenant, authorize(...hrRoles), publishPolicy);
router.post('/policies/:id/archive', requireAuth, requireTenant, authorize(...hrRoles), archivePolicy);
router.post('/policies/:id/restore', requireAuth, requireTenant, authorize(...hrRoles), restorePolicy);
router.post('/policies/:id/assign', requireAuth, requireTenant, authorize(...hrRoles), assignPolicy);
router.post('/policies/:id/reminders', requireAuth, requireTenant, authorize(...hrRoles), sendReminders);
router.post('/policies/:id/remind', requireAuth, requireTenant, authorize(...hrRoles), sendReminders);

// ── Policy Versions & Archives Endpoints ────────────────────────────────────
router.get('/policies/:id/versions', requireAuth, requireTenant, getPolicyVersions);
router.get('/policies/:id/versions/:versionId', requireAuth, requireTenant, getPolicyVersionById);
router.post('/policies/:id/versions', requireAuth, requireTenant, authorize(...hrRoles), createPolicyVersion);
router.post('/policies/:id/versions/:versionId/publish', requireAuth, requireTenant, authorize(...hrRoles), publishPolicyVersion);
router.post('/policies/:id/versions/:versionId/restore', requireAuth, requireTenant, authorize(...hrRoles), restorePolicyVersion);

export default router;
