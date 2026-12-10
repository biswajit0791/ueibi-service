import fs from 'node:fs';
import path from 'node:path';
import {
  buildUniqueFilename,
  normalizeStorageKey,
  sanitizeFilename,
  sanitizePathSegment,
} from './storageKeys.js';

export class LocalStorageProvider {
  constructor(baseDir = './uploads') {
    this.baseDir = path.resolve(baseDir);
    if (!fs.existsSync(this.baseDir)) {
      fs.mkdirSync(this.baseDir, { recursive: true });
    }
  }

  /**
   * Sanitizes original filename to prevent path traversal and unsafe characters.
   */
  sanitizeFilename(name) {
    return sanitizeFilename(name, 'attachment');
  }

  /**
   * Resolves storage key to absolute safe path and verifies boundary.
   */
  resolvePath(storageKey) {
    const safeKey = normalizeStorageKey(storageKey);
    const absolutePath = path.resolve(this.baseDir, safeKey);
    if (absolutePath !== this.baseDir && !absolutePath.startsWith(this.baseDir + path.sep)) {
      throw { status: 400, message: 'Invalid storage key path traversal' };
    }
    return absolutePath;
  }

  async putObject({ key, buffer, contentType = 'application/octet-stream' }) {
    const cleanKey = normalizeStorageKey(key);
    const absolutePath = this.resolvePath(cleanKey);
    const dir = path.dirname(absolutePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    await fs.promises.writeFile(absolutePath, buffer);
    return {
      storageKey: cleanKey,
      storageProvider: 'LOCAL',
      size: buffer?.length ?? 0,
      mimeType: contentType || 'application/octet-stream',
    };
  }

  /**
   * Saves a file into uploads/tenants/<tenantId>/<entityType>/<entityId>/<storedName>.
   * `taskId` is kept as a back-compat alias for the original task-only shape
   * (comment.service.js's existing callers) — it's equivalent to passing
   * entityType: 'tasks', entityId: taskId, and produces the exact same path.
   */
  async save({ tenantId, taskId, entityType, entityId, buffer, originalName, mimeType, size }) {
    const resolvedType = entityType || (taskId ? 'tasks' : null);
    const resolvedId = entityId || taskId;
    if (!tenantId || !resolvedType || !resolvedId) {
      throw { status: 400, message: 'Tenant ID, entity type, and entity ID are required for file storage' };
    }

    const cleanOriginal = originalName ? path.basename(originalName) : 'attachment';
    const storedName = buildUniqueFilename(cleanOriginal);
    const storageKey = [
      'tenants',
      sanitizePathSegment(tenantId),
      sanitizePathSegment(resolvedType),
      sanitizePathSegment(resolvedId),
      storedName,
    ].join('/');

    await this.putObject({
      key: storageKey,
      buffer,
      contentType: mimeType || 'application/octet-stream',
    });

    const actualSize = size || (buffer ? buffer.length : 0);
    return {
      originalName: cleanOriginal,
      storedName,
      mimeType: mimeType || 'application/octet-stream',
      size: actualSize,
      storageKey,
      storageProvider: 'LOCAL',
    };
  }

  async getObjectWithMeta(storageKey) {
    const absolutePath = this.resolvePath(storageKey);
    if (!fs.existsSync(absolutePath)) {
      throw { status: 404, message: 'Attachment file not found on server' };
    }
    const stat = await fs.promises.stat(absolutePath);
    if (!stat.isFile()) {
      throw { status: 404, message: 'Attachment file not found on server' };
    }
    return {
      stream: fs.createReadStream(absolutePath),
      contentType: undefined,
      contentLength: stat.size,
      lastModified: stat.mtime,
    };
  }

  /**
   * Returns a readable stream for the attachment.
   */
  async getDownloadStream(storageKey) {
    const { stream } = await this.getObjectWithMeta(storageKey);
    return stream;
  }

  async getBuffer(storageKey) {
    const absolutePath = this.resolvePath(storageKey);
    if (!fs.existsSync(absolutePath)) {
      throw { status: 404, message: 'Attachment file not found on server' };
    }
    return fs.promises.readFile(absolutePath);
  }

  async head(storageKey) {
    try {
      const absolutePath = this.resolvePath(storageKey);
      const stat = await fs.promises.stat(absolutePath);
      if (!stat.isFile()) return { exists: false };
      return {
        exists: true,
        contentLength: stat.size,
        lastModified: stat.mtime,
      };
    } catch {
      return { exists: false };
    }
  }

  /**
   * Deletes a stored file from disk.
   */
  async delete(storageKey) {
    try {
      const absolutePath = this.resolvePath(storageKey);
      if (fs.existsSync(absolutePath)) {
        await fs.promises.unlink(absolutePath);
        return true;
      }
      return false;
    } catch (err) {
      console.warn(`[LocalStorageProvider] Failed to delete file ${storageKey}:`, err.message);
      return false;
    }
  }

  /**
   * Checks if file exists on disk.
   */
  async exists(storageKey) {
    const meta = await this.head(storageKey);
    return meta.exists;
  }
}
