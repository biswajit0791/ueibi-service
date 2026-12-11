/**
 * Small in-process LRU cache with per-entry TTL and request coalescing.
 *
 * `getOrLoad` makes concurrent callers for the same key share one loader
 * promise, so a burst of questions from one user (or a tenant-wide directory
 * refresh) triggers a single database round-trip instead of N.
 *
 * Per-instance by design: entries are short-lived (seconds) and only ever
 * derived from the database, so a multi-node deployment stays correct — each
 * node just warms its own copy.
 */
export class TtlCache {
  constructor({ ttlMs, max = 1000 }) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.entries = new Map();
    this.inflight = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh recency (Map keeps insertion order → oldest first).
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.entries.size > this.max) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  async getOrLoad(key, loader, ttlMs) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const value = await loader();
        this.set(key, value, ttlMs);
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, promise);
    return promise;
  }

  delete(key) {
    this.entries.delete(key);
  }

  /** Drop every entry whose key starts with `prefix` (e.g. one tenant's). */
  deletePrefix(prefix) {
    for (const key of [...this.entries.keys()]) if (String(key).startsWith(prefix)) this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
  }

  get size() {
    return this.entries.size;
  }
}
