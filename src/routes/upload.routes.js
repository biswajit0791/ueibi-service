import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { requireAuth } from '../middleware/auth.js';
import { uploadRateLimiter } from '../middleware/rateLimit.js';
import { DISALLOWED_EXTENSIONS } from '../services/storage/storage.service.js';

const router = Router();

const uploadDir = path.resolve(process.env.UPLOAD_DIR || './uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.jpg', '.jpeg', '.png', '.webp', '.txt', '.csv',
]);

function resolveTenantDest(req) {
  const tid = req.user?.tenantId ? String(req.user.tenantId).replace(/[^a-zA-Z0-9_-]/g, '') : '';
  if (!tid) return { dir: uploadDir, prefix: '' };
  const tenantDir = path.join(uploadDir, 'tenants', tid);
  if (!fs.existsSync(tenantDir)) {
    fs.mkdirSync(tenantDir, { recursive: true });
  }
  return { dir: tenantDir, prefix: `tenants/${tid}/` };
}

const storage = multer.diskStorage({
  destination: (req, _file, cb) => {
    const { dir } = resolveTenantDest(req);
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const safeExt = path.extname(file.originalname).toLowerCase();
    cb(null, `${uniqueSuffix}${safeExt}`);
  },
});

const upload = multer({
  storage,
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

function formatUploadedFile(req, file) {
  const { prefix } = resolveTenantDest(req);
  const relPath = `/api/uploads/${prefix}${file.filename}`;
  return {
    fileName: file.filename,
    originalName: file.originalname,
    name: file.originalname,
    path: relPath,
    fileUrl: relPath,
    url: relPath,
    size: file.size,
    mimeType: file.mimetype,
  };
}

router.post('/upload', requireAuth, uploadRateLimiter, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File size exceeds 25MB limit' });
      }
      return res.status(400).json({ error: err.message || 'Invalid file upload' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    const meta = formatUploadedFile(req, req.file);
    res.json({
      message: 'File uploaded successfully',
      ...meta,
    });
  });
});

router.post('/upload/multiple', requireAuth, uploadRateLimiter, (req, res) => {
  upload.array('files', 10)(req, res, (err) => {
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
    const files = req.files.map((f) => formatUploadedFile(req, f));
    res.json({
      message: `${files.length} file(s) uploaded successfully`,
      files,
    });
  });
});

export default router;
