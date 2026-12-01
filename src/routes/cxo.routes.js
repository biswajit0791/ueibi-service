import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import cxoController from '../controllers/cxo.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../middleware/tenantScope.js';
import { checkModuleVisibility } from '../middleware/moduleVisibility.js';
import { uploadRateLimiter } from '../middleware/rateLimit.js';

const router = Router();

const uploadsDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || './uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const CXO_ALLOWED_EXTS = new Set([
  '.pdf', '.ppt', '.pptx', '.doc', '.docx', '.xls', '.xlsx',
  '.png', '.jpg', '.jpeg', '.webp', '.txt', '.csv',
]);

const cxoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const suffix = `cxo-${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      cb(null, `${suffix}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 }, // Max 10 MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!CXO_ALLOWED_EXTS.has(ext)) {
      return cb(new Error('Unsupported file format. Allowed: PDF, PPT, PPTX, DOC, DOCX, XLS, XLSX, PNG, JPG, WEBP, TXT, CSV.'));
    }
    cb(null, true);
  },
});

const cxoAttachmentMiddleware = (req, res, next) => {
  cxoUpload.single('file')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ success: false, error: 'Attachment exceeds the maximum 10 MB size limit.' });
      }
      return res.status(400).json({ success: false, error: err.message || 'Invalid attachment upload.' });
    }
    next();
  });
};

// Everything here is authenticated and tenant-scoped. Leadership access is
// checked per-operation in the service via hasCapability, not by role alone.
router.use('/cxo', requireAuth, requireTenant, checkModuleVisibility('cxo_connect'));

router.get('/cxo/leaders', (req, res) => cxoController.listLeaders(req, res));
router.get('/cxo/stats', (req, res) => cxoController.getStats(req, res));

router.post('/cxo/attachments', uploadRateLimiter, cxoAttachmentMiddleware, (req, res) => cxoController.uploadAttachment(req, res));
router.get('/cxo/messages/:id/attachments/:attachmentId', (req, res) => cxoController.downloadAttachment(req, res));

router.get('/cxo/messages', (req, res) => cxoController.listMessages(req, res));
router.post('/cxo/messages', (req, res) => cxoController.createMessage(req, res));
router.get('/cxo/messages/:id', (req, res) => cxoController.getMessage(req, res));
router.patch('/cxo/messages/:id', (req, res) => cxoController.updateMessage(req, res));
router.delete('/cxo/messages/:id', (req, res) => cxoController.deleteMessage(req, res));
router.post('/cxo/messages/:id/replies', (req, res) => cxoController.addReply(req, res));
router.post('/cxo/messages/:id/delivered', (req, res) => cxoController.markDelivered(req, res));
router.post('/cxo/messages/:id/read', (req, res) => cxoController.markRead(req, res));

// Capability administration
router.get('/cxo/capabilities', (req, res) => cxoController.listCapabilityHolders(req, res));
router.post('/cxo/capabilities/grant', (req, res) => cxoController.grant(req, res));
router.post('/cxo/capabilities/revoke', (req, res) => cxoController.revoke(req, res));

export default router;
