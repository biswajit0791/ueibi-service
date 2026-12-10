import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  buildUniqueFilename,
  extractStorageKey,
  normalizeStorageKey,
  resolveUploadContextKey,
  sanitizeFilename,
  sanitizePathSegment,
  toApiUploadPath,
} from '../../src/services/storage/storageKeys.js';
import { S3StorageProvider } from '../../src/services/storage/s3Storage.provider.js';
import { LocalStorageProvider } from '../../src/services/storage/localStorage.provider.js';
import { StorageService, createStorageProvider } from '../../src/services/storage/storage.service.js';

test('storageKeys: resolveUploadContextKey builds enterprise tenant directory hierarchy', () => {
  const cases = [
    ['goal', 'tenants/t_123/goals/'],
    ['onboarding', 'tenants/t_123/employees/onboarding/'],
    ['exit', 'tenants/t_123/employees/exit/'],
    ['leave', 'tenants/t_123/leaves/'],
    ['chat', 'tenants/t_123/chat/'],
    ['office', 'tenants/t_123/branding/office/'],
    ['logo', 'tenants/t_123/branding/logo/'],
    ['invoice', 'tenants/t_123/invoices/'],
    ['policy', 'tenants/t_123/policies/'],
    ['cxo', 'tenants/t_123/cxo/'],
    ['gallery', 'tenants/t_123/gallery/'],
    ['profile', 'tenants/t_123/employees/profiles/profile/'],
    ['education', 'tenants/t_123/employees/profiles/education/'],
    ['cert', 'tenants/t_123/employees/profiles/cert/'],
    ['', 'tenants/t_123/general/'],
  ];

  for (const [context, expectedPrefix] of cases) {
    const key = resolveUploadContextKey({
      tenantId: 't_123',
      context,
      originalName: 'My Report (Final).pdf',
    });
    assert.ok(key.startsWith(expectedPrefix), `Expected ${key} to start with ${expectedPrefix}`);
    assert.ok(key.endsWith('My_Report__Final_.pdf'));
  }
});

test('storageKeys: resolveUploadContextKey builds platform hierarchy when tenantId is absent', () => {
  assert.ok(
    resolveUploadContextKey({ tenantId: null, context: 'branding', originalName: 'brand.png' })
      .startsWith('platform/branding/')
  );
  assert.ok(
    resolveUploadContextKey({ tenantId: null, context: 'invoice', originalName: 'seal.png' })
      .startsWith('platform/invoices/')
  );
  assert.ok(
    resolveUploadContextKey({ tenantId: null, context: '', originalName: 'misc.txt' })
      .startsWith('platform/general/')
  );
});

test('storageKeys: extractStorageKey, normalizeStorageKey, sanitizeFilename & traversal safety', () => {
  assert.equal(
    extractStorageKey('/api/uploads/tenants/t1/branding/logo/logo-1.png'),
    'tenants/t1/branding/logo/logo-1.png'
  );
  assert.equal(
    extractStorageKey('/uploads/certificates/relieving.pdf?download=1'),
    'certificates/relieving.pdf'
  );
  assert.equal(
    extractStorageKey('https://api.ekaryam.io/api/uploads/public/registrations/logos/a.svg'),
    'public/registrations/logos/a.svg'
  );
  assert.equal(extractStorageKey('data:image/png;base64,AAA'), null);
  assert.equal(extractStorageKey('javascript:alert(1)'), null);
  assert.equal(extractStorageKey('/api/uploads/../../etc/passwd'), null);

  assert.throws(() => normalizeStorageKey('../secret.txt'), { status: 400 });
  assert.equal(sanitizePathSegment('../../evil/seg!'), 'evilseg');
  assert.equal(sanitizeFilename('../../my file@2026.PDF'), 'my_file_2026.pdf');
  assert.match(buildUniqueFilename('doc.pdf', 'cxo'), /^cxo-\d+-[0-9a-f]{12}-doc\.pdf$/);
  assert.equal(toApiUploadPath('/tenants/t1/goals/a.pdf'), '/api/uploads/tenants/t1/goals/a.pdf');
});

test('S3StorageProvider: dispatches PutObject, GetObject, HeadObject, DeleteObject with prefix', async () => {
  const calls = [];
  const store = new Map();

  const mockClient = {
    async send(command) {
      const name = command.constructor.name;
      calls.push({ name, input: command.input });

      if (name === 'PutObjectCommand') {
        store.set(command.input.Key, {
          body: command.input.Body,
          contentType: command.input.ContentType,
        });
        return { ETag: '"etag-1"' };
      }
      if (name === 'HeadObjectCommand') {
        const item = store.get(command.input.Key);
        if (!item) {
          const err = new Error('NotFound');
          err.name = 'NotFound';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          ContentType: item.contentType,
          ContentLength: item.body.length,
          ETag: '"etag-1"',
        };
      }
      if (name === 'GetObjectCommand') {
        const item = store.get(command.input.Key);
        if (!item) {
          const err = new Error('NoSuchKey');
          err.name = 'NoSuchKey';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          Body: Readable.from([item.body]),
          ContentType: item.contentType,
          ContentLength: item.body.length,
          ETag: '"etag-1"',
        };
      }
      if (name === 'DeleteObjectCommand') {
        store.delete(command.input.Key);
        return {};
      }
      throw new Error(`Unexpected command ${name}`);
    },
  };

  const s3 = new S3StorageProvider({
    bucket: 'ekaryam-storage',
    region: 'ap-south-1',
    prefix: 'prod',
    client: mockClient,
  });

  const saved = await s3.save({
    tenantId: 't_abc',
    entityType: 'tasks',
    entityId: 'task_99',
    buffer: Buffer.from('hello-s3'),
    originalName: 'spec.txt',
    mimeType: 'text/plain',
    size: 8,
  });

  assert.equal(saved.storageProvider, 'S3');
  assert.ok(saved.storageKey.startsWith('tenants/t_abc/tasks/task_99/'));
  assert.ok(store.has(`prod/${saved.storageKey}`));

  const headRes = await s3.head(saved.storageKey);
  assert.equal(headRes.exists, true);
  assert.equal(headRes.contentLength, 8);

  const buf = await s3.getBuffer(saved.storageKey);
  assert.equal(buf.toString('utf8'), 'hello-s3');

  const deleted = await s3.delete(saved.storageKey);
  assert.equal(deleted, true);
  assert.equal(await s3.exists(saved.storageKey), false);
  await assert.rejects(() => s3.getObjectWithMeta(saved.storageKey), { status: 404 });
});

test('StorageService: provider selection, validation, and LocalStorageProvider round-trip', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ekaryam-storage-test-'));
  try {
    const localCfg = createStorageProvider({ storageProvider: 'local', uploadDir: tmpDir });
    assert.equal(localCfg.type, 'local');
    assert.ok(localCfg.provider instanceof LocalStorageProvider);

    const svc = new StorageService({ storageProvider: 'local', uploadDir: tmpDir });
    assert.equal(svc.isS3(), false);

    assert.throws(
      () => svc.validateFile({ buffer: Buffer.from('x'), originalName: 'virus.exe', size: 1 }),
      { status: 400 }
    );
    assert.throws(
      () => svc.validateFile({ buffer: Buffer.alloc(1), originalName: 'big.pdf', size: 11 * 1024 * 1024 }),
      { status: 400 }
    );

    const putRes = await svc.putObject({
      key: 'tenants/t1/gallery/sample.png',
      buffer: Buffer.from('png-bytes'),
      contentType: 'image/png',
    });
    assert.equal(putRes.storageKey, 'tenants/t1/gallery/sample.png');
    assert.equal(putRes.url, '/api/uploads/tenants/t1/gallery/sample.png');
    assert.equal(await svc.exists(putRes.storageKey), true);
    assert.equal((await svc.getBuffer(putRes.storageKey)).toString(), 'png-bytes');
    assert.equal(await svc.delete(putRes.storageKey), true);
    assert.equal(await svc.exists(putRes.storageKey), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
