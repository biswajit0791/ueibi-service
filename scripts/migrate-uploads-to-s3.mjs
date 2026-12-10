/**
 * One-time migration script: sync existing local ./uploads files to AWS S3.
 *
 * Preserves the exact relative key under UPLOAD_DIR so existing database URLs
 * (/uploads/<relKey> and /api/uploads/<relKey>) continue resolving seamlessly
 * through app.js and StorageService without rewriting database rows.
 *
 * Usage:
 *   node scripts/migrate-uploads-to-s3.mjs --dry-run
 *   node scripts/migrate-uploads-to-s3.mjs
 *   node scripts/migrate-uploads-to-s3.mjs --concurrency=8 --overwrite
 *   node scripts/migrate-uploads-to-s3.mjs --delete-local
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { env } from '../src/config/env.js';
import { S3StorageProvider } from '../src/services/storage/s3Storage.provider.js';
import { normalizeStorageKey } from '../src/services/storage/storageKeys.js';

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.json': 'application/json',
};

export function detectContentType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

export function parseMigrationArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: false,
    overwrite: false,
    deleteLocal: false,
    concurrency: 5,
    dir: null,
  };

  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--overwrite') opts.overwrite = true;
    else if (arg === '--delete-local') opts.deleteLocal = true;
    else if (arg.startsWith('--concurrency=')) {
      const n = parseInt(arg.slice('--concurrency='.length), 10);
      if (Number.isFinite(n) && n >= 1 && n <= 32) opts.concurrency = n;
    } else if (arg.startsWith('--dir=')) {
      opts.dir = arg.slice('--dir='.length).trim() || null;
    }
  }

  return opts;
}

export async function collectUploadFiles(baseDir) {
  const resolvedBase = path.resolve(baseDir);
  if (!fs.existsSync(resolvedBase)) return [];

  const results = [];
  async function walk(currentDir) {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue; // skip .DS_Store, .gitkeep, etc.
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.promises.stat(fullPath);
        const relPath = path.relative(resolvedBase, fullPath).split(path.sep).join('/');
        const storageKey = normalizeStorageKey(relPath);
        results.push({
          fullPath,
          storageKey,
          size: stat.size,
          contentType: detectContentType(fullPath),
        });
      }
    }
  }

  await walk(resolvedBase);
  return results;
}

export async function migrateUploadsToS3(options = {}, providerOverride = null) {
  const sourceDir = path.resolve(options.dir || env.uploadDir || './uploads');
  const dryRun = Boolean(options.dryRun);
  const overwrite = Boolean(options.overwrite);
  const deleteLocal = Boolean(options.deleteLocal);
  const concurrency = options.concurrency || 5;

  const provider =
    providerOverride ||
    new S3StorageProvider({
      bucket: env.awsS3Bucket,
      region: env.awsRegion,
      accessKeyId: env.awsAccessKeyId,
      secretAccessKey: env.awsSecretAccessKey,
      prefix: env.awsS3Prefix,
      endpoint: env.awsS3Endpoint,
      forcePathStyle: env.awsS3ForcePathStyle,
    });

  const files = await collectUploadFiles(sourceDir);
  const summary = {
    sourceDir,
    bucket: provider.bucket,
    region: provider.region,
    prefix: provider.prefix || '',
    dryRun,
    total: files.length,
    uploaded: 0,
    skipped: 0,
    deletedLocal: 0,
    failed: 0,
    bytesUploaded: 0,
    errors: [],
  };

  if (files.length === 0) {
    return summary;
  }

  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= files.length) break;
      const item = files[idx];

      try {
        if (!overwrite) {
          const remote = await provider.head(item.storageKey);
          if (remote.exists && remote.contentLength === item.size) {
            summary.skipped += 1;
            if (deleteLocal && !dryRun) {
              await fs.promises.unlink(item.fullPath);
              summary.deletedLocal += 1;
            }
            continue;
          }
        }

        if (dryRun) {
          console.log(`[dry-run] WOULD UPLOAD: ${item.storageKey} (${item.size} bytes, ${item.contentType})`);
          summary.uploaded += 1;
          summary.bytesUploaded += item.size;
          continue;
        }

        const buffer = await fs.promises.readFile(item.fullPath);
        const cacheControl = item.storageKey.startsWith('tenants/')
          ? 'private, max-age=300'
          : 'public, max-age=3600';

        await provider.putObject({
          key: item.storageKey,
          buffer,
          contentType: item.contentType,
          cacheControl,
        });

        summary.uploaded += 1;
        summary.bytesUploaded += item.size;

        if (deleteLocal) {
          await fs.promises.unlink(item.fullPath);
          summary.deletedLocal += 1;
        }
      } catch (err) {
        summary.failed += 1;
        summary.errors.push({ storageKey: item.storageKey, error: err?.message || String(err) });
      }
    }
  }

  const workerCount = Math.min(concurrency, files.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return summary;
}

async function main() {
  const opts = parseMigrationArgs(process.argv.slice(2));
  console.log('[migrate-uploads-to-s3] Starting migration...', {
    bucket: env.awsS3Bucket || '(missing)',
    region: env.awsRegion,
    prefix: env.awsS3Prefix || '(none)',
    dir: path.resolve(opts.dir || env.uploadDir || './uploads'),
    dryRun: opts.dryRun,
    overwrite: opts.overwrite,
    deleteLocal: opts.deleteLocal,
    concurrency: opts.concurrency,
  });

  const summary = await migrateUploadsToS3(opts);
  console.log('[migrate-uploads-to-s3] Summary:', summary);

  if (summary.failed > 0) {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((err) => {
    console.error('[migrate-uploads-to-s3] Fatal error:', err?.message || err);
    process.exit(1);
  });
}
