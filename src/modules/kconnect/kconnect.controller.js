import { askSchema, feedbackSchema, suggestSchema, summarySchema } from './kconnect.validation.js';
import { answer, summary, insights as viewerInsights, refresh as engineRefresh } from './engine.js';
import { getScope } from './data/scope.js';
import { suggest as suggestRecords } from './data/search.js';
import * as learner from './learning/learner.js';
import { hasRole, SUPER_ELEVATED_ROLES } from '../../lib/roles.js';

function badRequest(res, error) {
  return res.status(400).json({
    error: 'Invalid request',
    details: error.issues.map((i) => ({ path: i.path, message: i.message })),
  });
}

/** POST /kconnect/ask */
export async function ask(req, res, next) {
  try {
    const parsed = askSchema.safeParse(req.body || {});
    if (!parsed.success) return badRequest(res, parsed.error);
    const result = await answer({ user: req.user, ...parsed.data, context: parsed.data.context || null });
    res.set('Cache-Control', 'no-store');
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

/** GET /kconnect/summary — launcher badge and welcome card. */
export async function getSummary(req, res, next) {
  try {
    const parsed = summarySchema.safeParse(req.query || {});
    if (!parsed.success) return badRequest(res, parsed.error);
    const result = await summary({ user: req.user, tzOffset: parsed.data.tzOffset });
    res.set('Cache-Control', 'private, max-age=15');
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

/** GET /kconnect/suggest?type=work|person|policy&q= — composer # and @ menus. */
export async function suggest(req, res, next) {
  try {
    const parsed = suggestSchema.safeParse(req.query || {});
    if (!parsed.success) return badRequest(res, parsed.error);
    const scope = await getScope(req.user);
    const items = await suggestRecords(scope, parsed.data.type, parsed.data.q, 8);
    res.set('Cache-Control', 'private, max-age=30');
    return res.json({ items });
  } catch (err) {
    return next(err);
  }
}

/** POST /kconnect/feedback — 👍/👎 on an answer the caller received. */
export async function feedback(req, res, next) {
  try {
    const parsed = feedbackSchema.safeParse(req.body || {});
    if (!parsed.success) return badRequest(res, parsed.error);
    const result = learner.feedback({ user: req.user, ...parsed.data });
    return res.status(result.ok ? 200 : 410).json(result);
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /kconnect/insights — what K-Connect has learned. Open to every member;
 * the content is filtered to what the caller's rank and scope allow.
 */
export async function insights(req, res, next) {
  try {
    const tzOffset = Number(req.query?.tzOffset);
    res.set('Cache-Control', 'private, no-store');
    return res.json(await viewerInsights({ user: req.user, tzOffset: Number.isFinite(tzOffset) ? tzOffset : 0 }));
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /kconnect/refresh — a change confirmed in K-Connect just went through
 * the regular API; drop the short-lived caches so answers show it at once.
 */
export async function refresh(req, res, next) {
  try {
    await engineRefresh({ user: req.user });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
}

/** DELETE /kconnect/learning — forget everything learned for this company (admins). */
export async function resetLearning(req, res, next) {
  try {
    if (!hasRole(req.user.role, SUPER_ELEVATED_ROLES)) return res.status(403).json({ error: 'Only administrators can reset what the assistant has learned.' });
    await learner.reset(req.user.tenantId);
    console.info('[kconnect] learning reset', JSON.stringify({ tenantId: req.user.tenantId, by: req.user.id }));
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
}
