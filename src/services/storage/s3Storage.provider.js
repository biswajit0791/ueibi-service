import path from 'node:path';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl as presignS3Url } from '@aws-sdk/s3-request-presigner';
import {
  buildUniqueFilename,
  normalizeStorageKey,
  sanitizePathSegment,
} from './storageKeys.js';

function isS3NotFoundError(err) {
  const code = err?.name || err?.Code || '';
  const status = err?.$metadata?.httpStatusCode;
  return status === 404 || code === 'NoSuchKey' || code === 'NotFound';
}

export class S3StorageProvider {
  constructor({
    bucket,
    region = 'ap-south-1',
    accessKeyId = '',
    secretAccessKey = '',
    prefix = '',
    endpoint = '',
    forcePathStyle = false,
    defaultPresignExpiresSeconds = 900,
    client = null,
  }) {
    if (!bucket) {
      throw new Error('[S3StorageProvider] AWS_S3_BUCKET is required when STORAGE_PROVIDER=s3');
    }
    this.bucket = bucket;
    this.region = region;
    this.prefix = String(prefix || '').trim().replace(/^\/+|\/+$/g, '');
    this.defaultPresignExpiresSeconds = defaultPresignExpiresSeconds;

    if (client) {
      this.client = client;
    } else {
      const clientConfig = {
        region,
        ...(endpoint ? { endpoint } : {}),
        ...(forcePathStyle ? { forcePathStyle: true } : {}),
      };
      if (accessKeyId && secretAccessKey) {
        clientConfig.credentials = { accessKeyId, secretAccessKey };
      }
      this.client = new S3Client(clientConfig);
    }
  }

  async checkConnection() {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return { connected: true, bucket: this.bucket, region: this.region };
    } catch (err) {
      return { connected: false, bucket: this.bucket, region: this.region, error: err?.message || 'HeadBucket failed' };
    }
  }

  toBucketKey(storageKey) {
    const clean = normalizeStorageKey(storageKey);
    return this.prefix ? `${this.prefix}/${clean}` : clean;
  }

  async putObject({ key, buffer, contentType = 'application/octet-stream', cacheControl, metadata }) {
    const cleanKey = normalizeStorageKey(key);
    const bucketKey = this.toBucketKey(cleanKey);

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: bucketKey,
        Body: buffer,
        ContentType: contentType || 'application/octet-stream',
        ...(cacheControl ? { CacheControl: cacheControl } : {}),
        ...(metadata ? { Metadata: metadata } : {}),
      })
    );

    return {
      storageKey: cleanKey,
      bucketKey,
      storageProvider: 'S3',
      size: buffer?.length ?? 0,
      mimeType: contentType || 'application/octet-stream',
    };
  }

  /**
   * Saves a file into tenants/<tenantId>/<entityType>/<entityId>/<storedName>.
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

    const resolvedMime = mimeType || 'application/octet-stream';
    await this.putObject({
      key: storageKey,
      buffer,
      contentType: resolvedMime,
      metadata: {
        tenantid: sanitizePathSegment(tenantId),
        entitytype: sanitizePathSegment(resolvedType),
        entityid: sanitizePathSegment(resolvedId),
      },
    });

    const actualSize = size || (buffer ? buffer.length : 0);
    return {
      originalName: cleanOriginal,
      storedName,
      mimeType: resolvedMime,
      size: actualSize,
      storageKey,
      storageProvider: 'S3',
    };
  }

  async getObjectWithMeta(storageKey) {
    const bucketKey = this.toBucketKey(storageKey);
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: bucketKey,
        })
      );
      return {
        stream: response.Body,
        contentType: response.ContentType || 'application/octet-stream',
        contentLength: typeof response.ContentLength === 'number' ? response.ContentLength : undefined,
        etag: response.ETag,
        lastModified: response.LastModified,
      };
    } catch (err) {
      if (isS3NotFoundError(err)) {
        throw { status: 404, message: 'Attachment file not found on storage' };
      }
      throw err;
    }
  }

  async getDownloadStream(storageKey) {
    const { stream } = await this.getObjectWithMeta(storageKey);
    return stream;
  }

  async getBuffer(storageKey) {
    const { stream } = await this.getObjectWithMeta(storageKey);
    if (Buffer.isBuffer(stream)) return stream;
    if (typeof stream?.transformToByteArray === 'function') {
      const bytes = await stream.transformToByteArray();
      return Buffer.from(bytes);
    }
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async head(storageKey) {
    const bucketKey = this.toBucketKey(storageKey);
    try {
      const response = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: bucketKey,
        })
      );
      return {
        exists: true,
        contentType: response.ContentType || 'application/octet-stream',
        contentLength: typeof response.ContentLength === 'number' ? response.ContentLength : 0,
        etag: response.ETag,
        lastModified: response.LastModified,
      };
    } catch (err) {
      if (isS3NotFoundError(err)) {
        return { exists: false };
      }
      throw err;
    }
  }

  async exists(storageKey) {
    const meta = await this.head(storageKey);
    return meta.exists;
  }

  async delete(storageKey) {
    try {
      const bucketKey = this.toBucketKey(storageKey);
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: bucketKey,
        })
      );
      return true;
    } catch (err) {
      console.warn(`[S3StorageProvider] Failed to delete key ${storageKey}:`, err.message);
      return false;
    }
  }

  async getSignedUrl(storageKey, { expiresIn, downloadFilename } = {}) {
    const bucketKey = this.toBucketKey(storageKey);
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: bucketKey,
      ...(downloadFilename
        ? { ResponseContentDisposition: `attachment; filename="${encodeURIComponent(downloadFilename)}"` }
        : {}),
    });
    return presignS3Url(this.client, command, {
      expiresIn: expiresIn || this.defaultPresignExpiresSeconds,
    });
  }
}
