/**
 * K-Connect module configuration.
 *
 * Read straight from process.env so the module never needs an edit to the
 * shared config/env.js. Every value has a safe default.
 */
const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const kconnectConfig = Object.freeze({
  /** Kill switch. Set KCONNECT_ENABLED=false to remove every /kconnect route. */
  enabled: String(process.env.KCONNECT_ENABLED ?? 'true').toLowerCase() !== 'false',
  /** Questions per user per minute. */
  askLimitPerMinute: positive(process.env.KCONNECT_ASK_LIMIT_PER_MIN, 40),
  /** Typeahead + summary calls per user per minute. */
  lookupLimitPerMinute: positive(process.env.KCONNECT_LOOKUP_LIMIT_PER_MIN, 180),
  /** How long scope (who/what a user may see) is reused before being recomputed. */
  scopeTtlMs: positive(process.env.KCONNECT_SCOPE_TTL_MS, 60_000),
  /** How long the launcher badge / welcome counts are reused. */
  summaryTtlMs: positive(process.env.KCONNECT_SUMMARY_TTL_MS, 30_000),
  /** Requests slower than this are logged with their intent (never the text). */
  slowLogMs: positive(process.env.KCONNECT_SLOW_LOG_MS, 800),
  maxQuestionLength: 500,

  /* ── Self-learning (see learning/README.md) ── */
  /** Set KCONNECT_LEARNING=false to stop learning and ignore what was learned. */
  learningEnabled: String(process.env.KCONNECT_LEARNING ?? 'true').toLowerCase() !== 'false',
  /** A learned word→topic link is used only after this many different people taught it. */
  learnMinVoters: positive(process.env.KCONNECT_LEARN_MIN_VOTERS, 2),
  /** Old lessons fade: weight halves every N days without reinforcement. */
  learnHalfLifeDays: positive(process.env.KCONNECT_LEARN_HALF_LIFE_DAYS, 90),
  /** Max lessons one person can contribute per day (anti-poisoning). */
  learnDailyCapPerUser: positive(process.env.KCONNECT_LEARN_DAILY_CAP, 40),
  /** How long a tenant's learned model is reused before reloading. */
  learnModelTtlMs: positive(process.env.KCONNECT_LEARN_MODEL_TTL_MS, 5 * 60_000),
});
