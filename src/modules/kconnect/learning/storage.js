/**
 * Where lessons live: MongoDB collections owned by K-Connect only
 * (kconnect_lessons, kconnect_intent_stats, kconnect_user_habits) — no Prisma
 * schema change, nothing shared with other modules.
 *
 * Every call is fail-soft: if MongoDB is offline the assistant keeps working
 * with its built-in rules and simply doesn't learn until it's back.
 * Tests swap the adapter with `_setAdapter(memoryAdapter())`.
 */
import mongoose from 'mongoose';

const lessonSchema = new mongoose.Schema({
  tenantId: { type: String, required: true },
  feature: { type: String, required: true, maxlength: 40 },
  intent: { type: String, required: true, maxlength: 40 },
  weight: { type: Number, default: 0 },
  voters: { type: [String], default: [] }, // hashed user keys, never raw ids
  minRank: { type: Number }, // most junior Role Hierarchy rank that taught it (visibility)
  updatedAt: { type: Date, default: Date.now },
}, { collection: 'kconnect_lessons', versionKey: false });
lessonSchema.index({ tenantId: 1, feature: 1, intent: 1 }, { unique: true });

const intentStatSchema = new mongoose.Schema({
  tenantId: { type: String, required: true },
  intent: { type: String, required: true, maxlength: 40 },
  asked: { type: Number, default: 0 },
  helpful: { type: Number, default: 0 },
  unhelpful: { type: Number, default: 0 },
  learnedHits: { type: Number, default: 0 },
  lastAt: { type: Date, default: Date.now },
}, { collection: 'kconnect_intent_stats', versionKey: false });
intentStatSchema.index({ tenantId: 1, intent: 1 }, { unique: true });

const habitSchema = new mongoose.Schema({
  tenantId: { type: String, required: true },
  userKey: { type: String, required: true },
  intent: { type: String, required: true, maxlength: 40 },
  count: { type: Number, default: 0 },
  lastAt: { type: Date, default: Date.now },
}, { collection: 'kconnect_user_habits', versionKey: false });
habitSchema.index({ tenantId: 1, userKey: 1, intent: 1 }, { unique: true });
habitSchema.index({ lastAt: 1 }, { expireAfterSeconds: 180 * 86_400 }); // personal habits expire after 6 months idle

const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
const Lesson = model('KConnectLesson', lessonSchema);
const IntentStat = model('KConnectIntentStat', intentStatSchema);
const Habit = model('KConnectHabit', habitSchema);

const online = () => mongoose.connection.readyState === 1;

function mongoAdapter() {
  return {
    online,
    async loadLessons(tenantId) {
      return Lesson.aggregate([
        { $match: { tenantId } },
        { $project: { _id: 0, feature: 1, intent: 1, weight: 1, updatedAt: 1, voters: { $size: '$voters' } } },
        { $limit: 20_000 },
      ]);
    },
    async writeLessons(ops) {
      if (!ops.length) return;
      await Lesson.bulkWrite(ops.map((o) => ({
        updateOne: {
          filter: { tenantId: o.tenantId, feature: o.feature, intent: o.intent },
          update: {
            $inc: { weight: o.weight },
            $addToSet: { voters: { $each: o.voters } },
            $set: { updatedAt: new Date() },
            ...(o.minRank != null ? { $min: { minRank: o.minRank } } : {}),
          },
          upsert: true,
        },
      })), { ordered: false });
    },
    async bumpIntent(tenantId, intent, inc) {
      await IntentStat.updateOne({ tenantId, intent }, { $inc: inc, $set: { lastAt: new Date() } }, { upsert: true });
    },
    async bumpHabit(tenantId, userKey, intent) {
      await Habit.updateOne({ tenantId, userKey, intent }, { $inc: { count: 1 }, $set: { lastAt: new Date() } }, { upsert: true });
    },
    async topIntents(tenantId, sinceDate, limit) {
      return IntentStat.find({ tenantId, lastAt: { $gte: sinceDate } }, { _id: 0 }).sort({ asked: -1 }).limit(limit).lean();
    },
    async habits(tenantId, userKey, limit) {
      return Habit.find({ tenantId, userKey }, { _id: 0, intent: 1, count: 1 }).sort({ count: -1 }).limit(limit).lean();
    },
    async insights(tenantId) {
      const [intents, lessons] = await Promise.all([
        IntentStat.find({ tenantId }, { _id: 0 }).sort({ asked: -1 }).limit(40).lean(),
        Lesson.aggregate([
          { $match: { tenantId } },
          { $project: { _id: 0, feature: 1, intent: 1, weight: 1, updatedAt: 1, minRank: 1, voters: { $size: '$voters' } } },
          { $sort: { weight: -1 } },
          { $limit: 200 },
        ]),
      ]);
      return { intents, lessons };
    },
    async reset(tenantId) {
      await Promise.all([Lesson.deleteMany({ tenantId }), IntentStat.deleteMany({ tenantId }), Habit.deleteMany({ tenantId })]);
    },
  };
}

/** In-memory adapter with the same contract — used by tests. */
export function memoryAdapter() {
  const lessons = new Map();
  const stats = new Map();
  const habitsMap = new Map();
  return {
    online: () => true,
    async loadLessons(tenantId) {
      return [...lessons.values()].filter((l) => l.tenantId === tenantId).map((l) => ({ ...l, voters: l.voters.size }));
    },
    async writeLessons(ops) {
      for (const o of ops) {
        const k = `${o.tenantId}|${o.feature}|${o.intent}`;
        const row = lessons.get(k) || { tenantId: o.tenantId, feature: o.feature, intent: o.intent, weight: 0, voters: new Set(), minRank: null };
        row.weight += o.weight;
        if (o.minRank != null) row.minRank = row.minRank == null ? o.minRank : Math.min(row.minRank, o.minRank);
        o.voters.forEach((v) => row.voters.add(v));
        row.updatedAt = new Date();
        lessons.set(k, row);
      }
    },
    async bumpIntent(tenantId, intent, inc) {
      const k = `${tenantId}|${intent}`;
      const row = stats.get(k) || { tenantId, intent, asked: 0, helpful: 0, unhelpful: 0, learnedHits: 0 };
      for (const [f, n] of Object.entries(inc)) row[f] = (row[f] || 0) + n;
      row.lastAt = new Date();
      stats.set(k, row);
    },
    async bumpHabit(tenantId, userKey, intent) {
      const k = `${tenantId}|${userKey}|${intent}`;
      const row = habitsMap.get(k) || { tenantId, userKey, intent, count: 0 };
      row.count += 1;
      habitsMap.set(k, row);
    },
    async topIntents(tenantId, since, limit) {
      return [...stats.values()].filter((s) => s.tenantId === tenantId && s.lastAt >= since).sort((a, b) => b.asked - a.asked).slice(0, limit);
    },
    async habits(tenantId, userKey, limit) {
      return [...habitsMap.values()].filter((h) => h.tenantId === tenantId && h.userKey === userKey).sort((a, b) => b.count - a.count).slice(0, limit);
    },
    async insights(tenantId) {
      return {
        intents: [...stats.values()].filter((s) => s.tenantId === tenantId).sort((a, b) => b.asked - a.asked),
        lessons: (await this.loadLessons(tenantId)).sort((a, b) => b.weight - a.weight),
      };
    },
    async reset(tenantId) {
      for (const m of [lessons, stats, habitsMap]) for (const [k, v] of m) if (v.tenantId === tenantId) m.delete(k);
    },
  };
}

let adapter = mongoAdapter();
export const storage = () => adapter;
export function _setAdapter(next) { adapter = next || mongoAdapter(); }
