import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import { requireAuth } from '../middleware/auth.js';
import { uploadRateLimiter } from '../middleware/rateLimit.js';
import { DISALLOWED_EXTENSIONS, storageService } from '../services/storage/storage.service.js';
import { resolveUploadContextKey } from '../services/storage/storageKeys.js';

const router = Router();

const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.jpg', '.jpeg', '.png', '.webp', '.txt', '.csv',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB per file
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (DISALLOWED_EXTENSIONS.has(ext)) {
      return cb(new Error(`Executable or script file type "${ext}" is not permitted for upload`));
    }
    const ctx = String(req.query?.context || '').toLowerCase();
    const isDocContext =
      ctx === 'goal' ||
      ctx.includes('profile') ||
      ctx.includes('education') ||
      ctx.includes('cert') ||
      ctx.includes('employ') ||
      ctx.includes('exit') ||
      ctx.includes('document');
    if (isDocContext && !ALLOWED_DOCUMENT_EXTENSIONS.has(ext)) {
      return cb(
        new Error(
          `Unsupported file type "${ext}". Supported formats: PDF, Word (.doc, .docx), Excel (.xls, .xlsx), Images (JPG, JPEG, PNG, WEBP)`
        )
      );
    }
    cb(null, true);
  },
});

async function storeUploadedFile(req, file) {
  const key = resolveUploadContextKey({
    tenantId: req.user?.tenantId,
    context: req.query?.context,
    originalName: file.originalname,
  });

  const stored = await storageService.putObject({
    key,
    buffer: file.buffer,
    contentType: file.mimetype || 'application/octet-stream',
  });

  const fileName = path.posix.basename(stored.storageKey);
  return {
    fileName,
    originalName: file.originalname,
    name: file.originalname,
    path: stored.url,
    fileUrl: stored.url,
    url: stored.url,
    storageKey: stored.storageKey,
    storageProvider: stored.storageProvider,
    size: file.size,
    mimeType: file.mimetype,
  };
}

router.post('/upload', requireAuth, uploadRateLimiter, (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File size exceeds 25MB limit' });
      }
      return res.status(400).json({ error: err.message || 'Invalid file upload' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    try {
      const meta = await storeUploadedFile(req, req.file);
      return res.json({
        message: 'File uploaded successfully',
        ...meta,
      });
    } catch (uploadErr) {
      return next(uploadErr);
    }
  });
});

router.post('/upload/multiple', requireAuth, uploadRateLimiter, (req, res, next) => {
  upload.array('files', 10)(req, res, async (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'One or more files exceed the 25MB size limit' });
      }
      if (err instanceof multer.MulterError && err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ error: 'Maximum 10 files can be uploaded at once' });
      }
      return res.status(400).json({ error: err.message || 'Invalid file upload' });
    }
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files uploaded' });
    }
    try {
      const files = await Promise.all(req.files.map((f) => storeUploadedFile(req, f)));
      return res.json({
        message: `${files.length} file(s) uploaded successfully`,
        files,
      });
    } catch (uploadErr) {
      return next(uploadErr);
    }
  });
});

export default router;
