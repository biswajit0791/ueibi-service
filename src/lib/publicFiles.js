/**
 * @file publicFiles.js
 * @description Turning stored upload paths into things that work outside the
 * web app: absolute URLs for emails, and attachment buffers/paths for mailers.
 *
 * Upload paths are stored relative ("/uploads/certificates/x.pdf",
 * "/uploads/123.jpg", "/api/uploads/tenants/t1/...", or a bare file name). In
 * the browser the frontend resolves them (resolveUploadUrl); an email has no
 * such context, so a relative href is unusable there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { storageService } from '../services/storage/storage.service.js';
import { extractStorageKey } from '../services/storage/storageKeys.js';

const uploadsDir = path.resolve(env.uploadDir || './uploads');

/** "/uploads/certificates/x.pdf" -> "certificates/x.pdf" (null if not an upload). */
function uploadRelativePath(stored) {
  return extractStorageKey(stored);
}

/**
 * Absolute URL for an uploaded file, served through /api/uploads like the
 * frontend does (the public domain routes /api/* to this server).
 * With `download`, the server sends it as an attachment named `filename`.
 */
export function publicUploadUrl(stored, { download = false, filename } = {}) {
  if (!stored) return null;
  // Already absolute on a real host — leave it alone.
  if (/^https?:\/\//i.test(stored) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(stored)) return stored;
  const rel = uploadRelativePath(stored);
  if (!rel) return null;
  const encoded = rel.split('/').map(encodeURIComponent).join('/');
  const url = `${env.backendUrl}/api/uploads/${encoded}`;
  if (!download) return url;
  const name = filename || path.basename(rel);
  return `${url}?download=1&filename=${encodeURIComponent(name)}`;
}

/**
 * Local path of an uploaded file, only if it exists inside the uploads
 * directory (no traversal outside it).
 */
export function localUploadPath(stored) {
  const rel = uploadRelativePath(stored);
  if (!rel) return null;
  const full = path.resolve(uploadsDir, rel);
  if (!full.startsWith(uploadsDir + path.sep)) return null;
  try {
    return fs.statSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

/**
 * Email attachments for the given files, fetching from local disk or S3 storage
 * and stopping before the total passes `maxBytes` (links still cover whatever is not attached).
 * @param {{ url: string, filename: string }[]} files
 */
export async function buildAttachments(files, maxBytes = 15 * 1024 * 1024) {
  const attachments = [];
  let total = 0;
  for (const f of files) {
    if (!f?.url) continue;
    const local = localUploadPath(f.url);
    if (local) {
      const size = fs.statSync(local).size;
      if (total + size > maxBytes) continue;
      total += size;
      attachments.push({ filename: f.filename, path: local });
      continue;
    }

    const key = uploadRelativePath(f.url);
    if (!key) continue;
    try {
      const meta = await storageService.head(key);
      if (!meta.exists) continue;
      const estimatedSize = meta.contentLength || 0;
      if (estimatedSize > 0 && total + estimatedSize > maxBytes) continue;
      const buffer = await storageService.getBuffer(key);
      if (!buffer || buffer.length === 0) continue;
      if (total + buffer.length > maxBytes) continue;
      total += buffer.length;
      attachments.push({ filename: f.filename || path.basename(key), content: buffer });
    } catch {
      // skip missing/unreadable files cleanly
    }
  }
  return attachments;
}
