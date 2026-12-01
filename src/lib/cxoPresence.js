// Shared in-memory CXO presence & ephemeral typing-state tracker (per-node).
// Kept as a leaf module so both cxo.service.js and cxoSocket.service.js can
// read/update presence without circular dependencies.

const userSockets = new Map(); // tenantId -> Map<userId, Set<socketId>>
const typingTimers = new Map(); // `${tenantId}:${submissionId}:${userId}` -> { timeout, peers, payload }

export function addCxoPresence(tenantId, userId, socketId) {
  if (!tenantId || !userId || !socketId) return false;
  if (!userSockets.has(tenantId)) {
    userSockets.set(tenantId, new Map());
  }
  const tenantMap = userSockets.get(tenantId);
  if (!tenantMap.has(userId)) {
    tenantMap.set(userId, new Set());
  }
  const set = tenantMap.get(userId);
  const wasOffline = set.size === 0;
  set.add(socketId);
  return wasOffline;
}

export function removeCxoPresence(tenantId, userId, socketId) {
  const tenantMap = userSockets.get(tenantId);
  if (!tenantMap) return false;
  const set = tenantMap.get(userId);
  if (!set) return false;
  set.delete(socketId);
  if (set.size === 0) {
    tenantMap.delete(userId);
    if (tenantMap.size === 0) userSockets.delete(tenantId);
    return true;
  }
  return false;
}

export function isCxoUserOnline(tenantId, userId) {
  if (!tenantId || !userId) return false;
  const set = userSockets.get(tenantId)?.get(String(userId));
  return Boolean(set && set.size > 0);
}

export function getOnlineCxoUsers(tenantId) {
  const tenantMap = userSockets.get(tenantId);
  return tenantMap ? [...tenantMap.keys()] : [];
}

export function setCxoTypingTimer(key, timeout, meta) {
  const existing = typingTimers.get(key);
  if (existing?.timeout) clearTimeout(existing.timeout);
  typingTimers.set(key, { timeout, ...meta });
}

export function clearCxoTypingTimer(key) {
  const existing = typingTimers.get(key);
  if (!existing) return null;
  if (existing.timeout) clearTimeout(existing.timeout);
  typingTimers.delete(key);
  return existing;
}

export function drainUserTypingTimers(tenantId, userId) {
  const prefix = `${tenantId}:`;
  const suffix = `:${userId}`;
  const cleared = [];
  for (const [key, value] of typingTimers.entries()) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) {
      if (value?.timeout) clearTimeout(value.timeout);
      typingTimers.delete(key);
      cleared.push(value);
    }
  }
  return cleared;
}
