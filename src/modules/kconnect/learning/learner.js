/**
 * K-Connect self-learning loop.
 *
 * The assistant watches how people actually use it and adjusts — no LLM, no
 * external service, every lesson explainable and resettable.
 *
 *  Signal                                   Lesson
 *  ───────────────────────────────────────  ───────────────────────────────────────────
 *  Unsure answer → user taps "Did you mean"  words of the first question → picked topic (strong)
 *  Miss/unsure → user rephrases → confident  words of the first question → new topic (medium)
 *  👍 on an answer                            words → that topic (reinforce)
 *  👎 on an answer                            words → that topic (weaken)
 *  "I didn't understand"                     unknown words logged for admins (never auto-used)
 *  Every answered question                   company "popular" topics + personal habits
 *  Rule-confident typed question             its unknown words → that topic (weak; self-training)
 *
 * Guardrails
 *  - Learning only chooses WHICH topic answers; resolvers still enforce
 *    permissions, so a lesson can never expose data.
 *  - A lesson is used only after `learnMinVoters` different people taught it,
 *    and each person can teach at most `learnDailyCapPerUser` lessons per day.
 *  - Rules win when they are confident; learning decides the uncertain cases.
 *  - Evidence fades (half-life) so the model follows current usage.
 *  - Stored: short tokens + hashed user keys. Never the question text,
 *    record names, colleague names or numbers.
 *  - Per tenant: one company's lessons never affect another's.
 *  - Hierarchical: each lesson remembers the most junior rank that taught it.
 *    Learned words are shown to a person only when someone at or below their
 *    rank taught them too, so a senior leader's vocabulary never leaks down.
 */
import { createHash } from 'node:crypto';
import { TtlCache } from '../lib/ttlCache.js';
import { kconnectConfig as cfg } from '../config.js';
import { INTENT_IDS } from '../nlu/classify.js';
import { buildModel, predict } from './model.js';
import { storage } from './storage.js';

export const UNKNOWN = '__unknown__';
const NOT_LEARNABLE = new Set(['entity.detail', 'person.summary', 'smalltalk.greeting', 'smalltalk.thanks', 'help', 'comingsoon']);
export const LEARNABLE = new Set(INTENT_IDS.filter((id) => !NOT_LEARNABLE.has(id)));

const CORRECTION_WINDOW_MS = 120_000;
const FLUSH_MS = 15_000;
const FLUSH_AT = 300;

const turns = new TtlCache({ ttlMs: 30 * 60_000, max: 10_000 }); // answerId → turn (for 👍/👎 and corrections)
const lastTurn = new TtlCache({ ttlMs: CORRECTION_WINDOW_MS, max: 10_000 }); // userKey → answerId
const models = new TtlCache({ ttlMs: cfg.learnModelTtlMs, max: 500 });
const popularCache = new TtlCache({ ttlMs: 10 * 60_000, max: 500 });
const habitCache = new TtlCache({ ttlMs: 2 * 60_000, max: 5_000 });
const dailyCap = new TtlCache({ ttlMs: 24 * 3_600_000, max: 50_000 });
let buffer = new Map();

const noop = () => {};
const active = () => cfg.learningEnabled && storage().online();
const warn = (what) => (err) => console.warn(`[kconnect] learning ${what} skipped`, err?.message);

export function userKey(user) {
  return createHash('sha256').update(`${user.tenantId}:${user.id}`).digest('hex').slice(0, 20);
}

/* ─────────────────────────── teaching ─────────────────────────── */

function teach(tenantId, features, intent, weight, voter, rank) {
  if (!features?.length || (!LEARNABLE.has(intent) && intent !== UNKNOWN)) return false;
  if (weight > 0) {
    const used = dailyCap.get(voter) || 0;
    if (used >= cfg.learnDailyCapPerUser) return false;
    dailyCap.set(voter, used + 1);
  }
  const list = intent === UNKNOWN ? features.filter((f) => f.startsWith('w:')) : features;
  for (const feature of list) {
    const key = `${tenantId}|${feature}|${intent}`;
    const row = buffer.get(key) || { tenantId, feature, intent, weight: 0, voters: new Set(), minRank: null };
    row.weight += weight;
    if (weight > 0) row.voters.add(voter);
    if (weight > 0 && Number.isFinite(rank)) row.minRank = row.minRank == null ? rank : Math.min(row.minRank, rank);
    buffer.set(key, row);
  }
  if (buffer.size >= FLUSH_AT) flush().catch(noop);
  return true;
}

export async function flush() {
  if (!buffer.size) return 0;
  const rows = [...buffer.values()];
  buffer = new Map();
  if (!storage().online()) return 0; // offline: drop rather than grow memory
  await storage().writeLessons(rows.map((r) => ({ ...r, voters: [...r.voters] })));
  for (const tenantId of new Set(rows.map((r) => r.tenantId))) models.delete(tenantId);
  return rows.length;
}

const timer = setInterval(() => { flush().catch(warn('flush')); }, FLUSH_MS);
timer.unref?.();

/* ─────────────────────────── predicting ─────────────────────────── */

export async function predictIntent(tenantId, features) {
  if (!features?.length || !active()) return null;
  try {
    const model = await models.getOrLoad(tenantId, async () => buildModel(await storage().loadLessons(tenantId), {
      halfLifeDays: cfg.learnHalfLifeDays,
      minVoters: cfg.learnMinVoters,
    }));
    return predict(model, features, LEARNABLE);
  } catch (err) {
    warn('predict')(err);
    return null;
  }
}

/* ─────────────────────────── observing ─────────────────────────── */

/**
 * Called after every answer (fire-and-forget).
 * @param {object} t  { user, rank, answerId, features, intent, confidence, ranked, source, replyTo, learned }
 */
export function observe(t) {
  if (!cfg.learningEnabled) return;
  const uk = userKey(t.user);
  const tenantId = t.user.tenantId;
  const now = Date.now();
  const turn = {
    answerId: t.answerId, tenantId, uk, rank: t.rank, features: t.features, intent: t.intent, confidence: t.confidence,
    alternatives: (t.ranked || []).slice(0, 4).map((r) => r.id), at: now,
  };
  turns.set(t.answerId, turn);

  const prevId = lastTurn.get(uk);
  lastTurn.set(uk, t.answerId);
  if (!storage().online()) return;

  const s = storage();
  s.bumpIntent(tenantId, t.intent, { asked: 1, ...(t.learned ? { learnedHits: 1 } : {}) }).catch(warn('stats'));
  if (LEARNABLE.has(t.intent)) s.bumpHabit(tenantId, uk, t.intent).then(() => habitCache.delete(uk)).catch(warn('habit'));
  if (t.intent === 'fallback') teach(tenantId, t.features, UNKNOWN, 1, uk, t.rank);

  // Self-training: when the rules are sure, the new words around them are probably
  // ways of saying the same thing. Taught weakly, so only repeated use counts.
  const unknownWords = (t.features || []).filter((f) => f.startsWith('w:'));
  if (cfg.selfTrainWeight > 0 && t.source === 'typed' && !t.learned && t.confidence >= 0.85 && LEARNABLE.has(t.intent) && unknownWords.length) {
    teach(tenantId, unknownWords, t.intent, cfg.selfTrainWeight, uk, t.rank);
  }

  // Corrections: what the user did right after an unsure answer.
  const prev = prevId && turns.get(prevId);
  if (!prev || prev.uk !== uk || now - prev.at > CORRECTION_WINDOW_MS || prev.intent === t.intent) return;
  const prevUnsure = prev.intent === 'fallback' || prev.confidence < 0.6;
  if (!prevUnsure || !LEARNABLE.has(t.intent)) return;

  if (t.source === 'chip' && t.replyTo === prev.answerId && prev.alternatives.includes(t.intent)) {
    teach(tenantId, prev.features, t.intent, 1, uk, t.rank);
  } else if (t.source === 'typed' && t.confidence >= 0.6 && !t.learned) {
    teach(tenantId, prev.features, t.intent, 0.5, uk, t.rank);
  }
}

/** 👍 / 👎 from the user who received the answer. */
export function feedback({ user, answerId, helpful }) {
  const turn = turns.get(answerId);
  const uk = userKey(user);
  if (!turn || turn.uk !== uk) return { ok: false, reason: 'expired' };
  if (turn.rated !== undefined) return { ok: true, already: true };
  turn.rated = helpful;
  if (storage().online()) {
    storage().bumpIntent(turn.tenantId, turn.intent, helpful ? { helpful: 1 } : { unhelpful: 1 }).catch(warn('stats'));
    if (cfg.learningEnabled && LEARNABLE.has(turn.intent)) teach(turn.tenantId, turn.features, turn.intent, helpful ? 0.5 : -0.75, uk, turn.rank);
  }
  return { ok: true };
}

/* ─────────────────────────── personalisation ─────────────────────────── */

/** Topics most asked in this company over the last 30 days. */
export async function popular(tenantId, limit = 4) {
  if (!active()) return [];
  try {
    return await popularCache.getOrLoad(tenantId, async () => {
      const rows = await storage().topIntents(tenantId, new Date(Date.now() - 30 * 86_400_000), 12);
      return rows.filter((r) => LEARNABLE.has(r.intent) && r.asked >= 3).slice(0, limit).map((r) => ({ intent: r.intent, asked: r.asked }));
    });
  } catch (err) { warn('popular')(err); return []; }
}

/** This person's most-used topics. */
export async function habits(user, limit = 3) {
  if (!active()) return [];
  const uk = userKey(user);
  try {
    return await habitCache.getOrLoad(uk, async () => {
      const rows = await storage().habits(user.tenantId, uk, 6);
      return rows.filter((r) => LEARNABLE.has(r.intent) && r.count >= 2).slice(0, limit).map((r) => ({ intent: r.intent, count: r.count }));
    });
  } catch (err) { warn('habits')(err); return []; }
}

/* ─────────────────────────── governance ─────────────────────────── */

/**
 * What K-Connect has learned, as this viewer may see it.
 * @param {object} viewer  { rank, isElevated }  learned words are limited to ones taught at or below their rank
 */
export async function insights(tenantId, viewer = { rank: Infinity, isElevated: true }) {
  if (!storage().online()) return { available: false };
  await flush().catch(noop);
  const { intents, lessons } = await storage().insights(tenantId);
  const sum = (k) => intents.reduce((n, r) => n + (r[k] || 0), 0);
  const asked = sum('asked');
  const misses = intents.find((r) => r.intent === 'fallback')?.asked || 0;
  const rated = sum('helpful') + sum('unhelpful');
  // Lessons from before ranks were recorded are shown to administrators only.
  const visibleToViewer = (l) => (l.minRank == null ? Boolean(viewer.isElevated) : l.minRank <= viewer.rank);
  const vocab = (rows) => rows.filter(visibleToViewer).map((l) => ({
    word: l.feature.slice(2),
    intent: l.intent,
    strength: Math.round(l.weight * 10) / 10,
    people: l.voters,
    active: l.voters >= cfg.learnMinVoters && l.weight > 0,
  }));
  return {
    available: true,
    enabled: cfg.learningEnabled,
    totals: {
      questions: asked,
      understoodPct: asked ? Math.round(((asked - misses) / asked) * 100) : null,
      satisfactionPct: rated ? Math.round((sum('helpful') / rated) * 100) : null,
      answeredByLearning: sum('learnedHits'),
    },
    topics: intents.filter((r) => r.intent !== 'fallback').slice(0, 12)
      .map((r) => ({ intent: r.intent, asked: r.asked, helpful: r.helpful || 0, unhelpful: r.unhelpful || 0 })),
    learnedWords: vocab(lessons.filter((l) => l.intent !== UNKNOWN && l.feature.startsWith('w:'))).slice(0, 40),
    unansweredWords: viewer.isElevated ? vocab(lessons.filter((l) => l.intent === UNKNOWN && l.voters >= 2)).slice(0, 25) : [],
    policy: { minPeople: cfg.learnMinVoters, halfLifeDays: cfg.learnHalfLifeDays, dailyCapPerUser: cfg.learnDailyCapPerUser, selfTraining: cfg.selfTrainWeight > 0 },
  };
}

export async function reset(tenantId) {
  for (const [k, v] of buffer) if (v.tenantId === tenantId) buffer.delete(k);
  models.delete(tenantId);
  popularCache.delete(tenantId);
  habitCache.clear();
  if (storage().online()) await storage().reset(tenantId);
}

/** Test helper. */
export function _resetLearner() {
  buffer = new Map();
  for (const c of [turns, lastTurn, models, popularCache, habitCache, dailyCap]) c.clear();
}
