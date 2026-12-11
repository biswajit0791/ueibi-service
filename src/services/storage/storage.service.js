import { env } from '../../config/env.js';
import { LocalStorageProvider } from './localStorage.provider.js';
import { S3StorageProvider } from './s3Storage.provider.js';
import { extractStorageKey, toApiUploadPath } from './storageKeys.js';

// Configuration & Security Constraints
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB limit

export const DISALLOWED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.sh', '.js', '.vbs', '.php', '.py',
  '.dll', '.com', '.scr', '.jar', '.vbe', '.jse', '.wsf', '.wsh',
  '.msi', '.pif', '.reg', '.hta', '.cpl', '.apk',
]);

export function createStorageProvider(config = env) {
  const localProvider = new LocalStorageProvider(config.uploadDir || './uploads');
  const providerType = (config.storageProvider || 'local').toLowerCase();

  if (providerType === 's3') {
    const s3Provider = new S3StorageProvider({
      bucket: config.awsS3Bucket,
      region: config.awsRegion,
      accessKeyId: config.awsAccessKeyId,
      secretAccessKey: config.awsSecretAccessKey,
      prefix: config.awsS3Prefix,
      endpoint: config.awsS3Endpoint,
      forcePathStyle: config.awsS3ForcePathStyle,
      defaultPresignExpiresSeconds: config.awsS3PresignExpiresSeconds,
    });
    return { type: 's3', provider: s3Provider, fallbackLocal: localProvider };
  }

  return { type: 'local', provider: localProvider, fallbackLocal: null };
}

export class StorageService {
  constructor(config = env) {
    const { type, provider, fallbackLocal } = createStorageProvider(config);
    this.providerType = type;
    this.provider = provider;
    // When running in S3 mode, keep a read/delete fallback to local ./uploads
    // so legacy or seeded local files continue working seamlessly.
    this.fallbackLocal = fallbackLocal;
  }

  isS3() {
    return this.providerType === 's3';
  }

  async checkConnection() {
    if (this.isS3() && typeof this.provider?.checkConnection === 'function') {
      return this.provider.checkConnection();
    }
    return { connected: false, provider: this.providerType };
  }

  /**
   * Validates file before passing to storage provider (used by task/entity attachments).
   */
  validateFile({ buffer, originalName, size, mimeType: _mimeType }) {
    const actualSize = size || (buffer ? buffer.length : 0);
    if (actualSize > MAX_FILE_SIZE) {
      throw {
        status: 400,
        message: `File size exceeds the 10MB limit (File size: ${(actualSize / 1024 / 1024).toFixed(2)} MB)`,
      };
    }

    if (originalName) {
      const extIndex = originalName.lastIndexOf('.');
      if (extIndex !== -1) {
        const ext = originalName.slice(extIndex).toLowerCase();
        if (DISALLOWED_EXTENSIONS.has(ext)) {
          throw {
            status: 400,
            message: `Executable or script file type "${ext}" is not permitted for upload`,
          };
        }
      }
    }
  }

  /**
   * Stores a file attachment with tenant & entity isolation. `taskId` is a
   * back-compat alias for `{ entityType: 'tasks', entityId: taskId }`.
   */
  async save({ tenantId, taskId, entityType, entityId, buffer, originalName, mimeType, size }) {
    this.validateFile({ buffer, originalName, size, mimeType });
    return this.provider.save({
      tenantId,
      taskId,
      entityType,
      entityId,
      buffer,
      originalName,
      mimeType,
      size,
    });
  }

  /**
   * Stores arbitrary file buffers under an explicit enterprise storage key.
   */
  async putObject({ key, buffer, contentType, cacheControl, metadata }) {
    const result = await this.provider.putObject({
      key,
      buffer,
      contentType,
      cacheControl,
      metadata,
    });
    return {
      ...result,
      url: toApiUploadPath(result.storageKey),
    };
  }

  /**
   * Returns { stream, contentType, contentLength, etag, lastModified } for streaming responses.
   */
  async getObjectWithMeta(storageKey) {
    if (!storageKey) {
      throw { status: 400, message: 'Storage key is required' };
    }
    try {
      return await this.provider.getObjectWithMeta(storageKey);
    } catch (err) {
      if (err?.status === 404 && this.fallbackLocal) {
        return this.fallbackLocal.getObjectWithMeta(storageKey);
      }
      throw err;
    }
  }

  /**
   * Returns a readable stream for file download.
   */
  async getDownloadStream(storageKey) {
    const { stream } = await this.getObjectWithMeta(storageKey);
    return stream;
  }

  /**
   * Returns full file contents as a Buffer (for email attachments, etc.).
   */
  async getBuffer(storageKey) {
    if (!storageKey) {
      throw { status: 400, message: 'Storage key is required' };
    }
    try {
      return await this.provider.getBuffer(storageKey);
    } catch (err) {
      if (err?.status === 404 && this.fallbackLocal) {
        return this.fallbackLocal.getBuffer(storageKey);
      }
      throw err;
    }
  }

  /**
   * Returns file metadata ({ exists, contentLength, contentType, ... }).
   */
  async head(storageKey) {
    if (!storageKey) return { exists: false };
    const meta = await this.provider.head(storageKey);
    if (!meta.exists && this.fallbackLocal) {
      return this.fallbackLocal.head(storageKey);
    }
    return meta;
  }

  /**
   * Deletes a stored file (from primary provider and local fallback if present).
   */
  async delete(storageKey) {
    if (!storageKey) return false;
    const key = extractStorageKey(storageKey) || storageKey;
    const deletedPrimary = await this.provider.delete(key);
    let deletedLocal = false;
    if (this.fallbackLocal) {
      deletedLocal = await this.fallbackLocal.delete(key);
    }
    return deletedPrimary || deletedLocal;
  }

  /**
   * Checks file existence.
   */
  async exists(storageKey) {
    const meta = await this.head(storageKey);
    return meta.exists;
  }

  /**
   * Generates a time-limited pre-signed URL when using S3 (or API upload path locally).
   */
  async getSignedUrl(storageKey, options = {}) {
    if (!storageKey) return null;
    if (typeof this.provider.getSignedUrl === 'function') {
      return this.provider.getSignedUrl(storageKey, options);
    }
    return toApiUploadPath(storageKey);
  }
}

export const storageService = new StorageService();
