import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Enterprise-grade object storage directory taxonomy for eKaryam / UEIBI.
 *
 * Every stored asset is routed into a deterministic namespace:
 *  - tenants/<tenantId>/tasks/<taskId>/...
 *  - tenants/<tenantId>/<ENTITY_TYPE>/<entityId>/...
 *  - tenants/<tenantId>/goals/...
 *  - tenants/<tenantId>/employees/profiles/<subContext>/...
 *  - tenants/<tenantId>/employees/onboarding/...
 *  - tenants/<tenantId>/employees/exit/...
 *  - tenants/<tenantId>/leaves/...
 *  - tenants/<tenantId>/chat/...
 *  - tenants/<tenantId>/cxo/...
 *  - tenants/<tenantId>/policies/...
 *  - tenants/<tenantId>/gallery/...
 *  - tenants/<tenantId>/branding/logo/...
 *  - tenants/<tenantId>/branding/office/...
 *  - tenants/<tenantId>/invoices/...
 *  - tenants/<tenantId>/documents/certificates/...
 *  - tenants/<tenantId>/general/...
 *  - platform/branding/...
 *  - platform/invoices/...
 *  - platform/general/...
 *  - public/registrations/logos/...
 *  - public/registrations/cheques/...
 *  - public/ex-employer-reviews/...
 */

export function sanitizePathSegment(value, fallback = 'default') {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned || fallback;
}

export function sanitizeFilename(name, fallback = 'attachment') {
  const baseName = path.basename(String(name || fallback));
  const parsed = path.parse(baseName);
  const safeBase = (parsed.name || fallback).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  const safeExt = (parsed.ext || '').replace(/[^a-zA-Z0-9.]/g, '').toLowerCase().slice(0, 12);
  return `${safeBase || fallback}${safeExt}`;
}

export function buildUniqueFilename(originalName, prefixTag = '') {
  const sanitized = sanitizeFilename(originalName, 'file');
  const unique = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  return prefixTag ? `${sanitizePathSegment(prefixTag, 'file')}-${unique}-${sanitized}` : `${unique}-${sanitized}`;
}

export function normalizeStorageKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') {
    throw { status: 400, message: 'Storage key is required' };
  }
  const normalized = path.posix.normalize(rawKey.replace(/\\/g, '/')).replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.includes('/../')) {
    throw { status: 400, message: 'Invalid storage key path traversal' };
  }
  return normalized;
}

/**
 * Extracts a logical storage key from an upload URL or relative path.
 * Returns null for external/non-upload URLs or invalid paths.
 */
export function extractStorageKey(storedOrUrl) {
  if (!storedOrUrl || typeof storedOrUrl !== 'string') return null;
  let trimmed = storedOrUrl.trim();
  if (!trimmed || /^data:/i.test(trimmed) || /^javascript:/i.test(trimmed) || /^blob:/i.test(trimmed)) {
    return null;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      trimmed = parsed.pathname;
    } catch {
      return null;
    }
  }

  trimmed = trimmed.split(/[?#]/)[0].replace(/\\/g, '/').replace(/^\/+/, '');

  if (trimmed.startsWith('api/uploads/')) {
    trimmed = trimmed.slice('api/uploads/'.length);
  } else if (trimmed.startsWith('uploads/')) {
    trimmed = trimmed.slice('uploads/'.length);
  } else if (trimmed.includes('/')) {
    // Only treat bare relative paths that don't start with an unrelated API path as storage keys
    if (trimmed.startsWith('api/')) return null;
  }

  if (!trimmed || trimmed === '.' || trimmed.includes('..')) return null;
  return trimmed;
}

export function toApiUploadPath(storageKey) {
  const key = normalizeStorageKey(storageKey);
  return `/api/uploads/${key}`;
}

export function resolveUploadContextKey({ tenantId, context, originalName }) {
  const ctx = String(context || '').trim().toLowerCase();
  const storedName = buildUniqueFilename(originalName);

  if (tenantId) {
    const tid = sanitizePathSegment(tenantId);
    if (ctx === 'goal' || ctx === 'goals') {
      return `tenants/${tid}/goals/${storedName}`;
    }
    if (ctx === 'onboarding') {
      return `tenants/${tid}/employees/onboarding/${storedName}`;
    }
    if (ctx === 'exit' || ctx.includes('exit')) {
      return `tenants/${tid}/employees/exit/${storedName}`;
    }
    if (ctx === 'leave' || ctx === 'leaves') {
      return `tenants/${tid}/leaves/${storedName}`;
    }
    if (ctx === 'chat' || ctx === 'media') {
      return `tenants/${tid}/chat/${storedName}`;
    }
    if (ctx === 'office' || ctx === 'team') {
      return `tenants/${tid}/branding/office/${storedName}`;
    }
    if (ctx === 'logo') {
      return `tenants/${tid}/branding/logo/${storedName}`;
    }
    if (ctx === 'invoice' || ctx === 'signature' || ctx === 'seal') {
      return `tenants/${tid}/invoices/${storedName}`;
    }
    if (ctx === 'policy' || ctx === 'policies') {
      return `tenants/${tid}/policies/${storedName}`;
    }
    if (ctx === 'cxo') {
      return `tenants/${tid}/cxo/${storedName}`;
    }
    if (ctx === 'gallery') {
      return `tenants/${tid}/gallery/${storedName}`;
    }
    if (
      ctx.includes('profile') ||
      ctx.includes('education') ||
      ctx.includes('cert') ||
      ctx.includes('employ') ||
      ctx.includes('document') ||
      ctx === 'avatar'
    ) {
      const sub = sanitizePathSegment(ctx, 'general');
      return `tenants/${tid}/employees/profiles/${sub}/${storedName}`;
    }
    return `tenants/${tid}/general/${storedName}`;
  }

  // Platform-level / non-tenant uploads (e.g., PLATFORM_OWNER)
  if (ctx === 'invoice' || ctx === 'signature' || ctx === 'seal') {
    return `platform/invoices/${storedName}`;
  }
  if (ctx === 'branding' || ctx === 'platform' || ctx === 'logo' || ctx === 'favicon') {
    return `platform/branding/${storedName}`;
  }
  return `platform/general/${storedName}`;
}
