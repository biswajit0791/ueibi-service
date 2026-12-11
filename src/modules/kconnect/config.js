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
  /**
   * Chat actions ("approve Rohan's leave", "mark it done"). K-Connect only
   * prepares them: the person confirms, and their browser calls the same
   * endpoints the screens use. KCONNECT_ACTIONS=false turns commands back into questions.
   */
  actionsEnabled: String(process.env.KCONNECT_ACTIONS ?? 'true').toLowerCase() !== 'false',
  /** Most records one confirmation card offers (bulk approvals). */
  actionBatchLimit: positive(process.env.KCONNECT_ACTION_BATCH_LIMIT, 25),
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
  /** Rule-confident typed questions teach their unknown words at this weight (self-training). 0 disables. */
  selfTrainWeight: Number.isFinite(Number(process.env.KCONNECT_SELF_TRAIN_WEIGHT)) ? Math.max(0, Number(process.env.KCONNECT_SELF_TRAIN_WEIGHT)) : 0.2,

  /* ── Hierarchy ── */
  /**
   * Never show anything about people ranked above the asker (Role Hierarchy ranks),
   * even when the wider product rules would. Set KCONNECT_RANK_CEILING=false to turn off.
   */
  rankCeiling: String(process.env.KCONNECT_RANK_CEILING ?? 'true').toLowerCase() !== 'false',

  /* ── Platform knowledge (trained from goals, tasks, comments, milestones) ── */
  /** How often a company's knowledge (vocabulary, pace profiles) is retrained from live data. */
  knowledgeTtlMs: positive(process.env.KCONNECT_KNOWLEDGE_TTL_MS, 15 * 60_000),
  /** History used for performance and pace learning. */
  performanceLookbackDays: positive(process.env.KCONNECT_PERFORMANCE_DAYS, 90),
  paceLookbackDays: positive(process.env.KCONNECT_PACE_DAYS, 180),
  /** Default horizon for "who will be free" when no window is given. */
  availabilityDays: positive(process.env.KCONNECT_AVAILABILITY_DAYS, 15),
});
