/**
 * The learned model: pure functions, no I/O.
 *
 * It is a small multinomial Naive Bayes over the features from features.js,
 * trained online from three signals (see learner.js): "Did you mean" picks,
 * rephrasings after a miss, and 👍/👎 on answers. Rows come from storage as
 *   { feature, intent, weight, voters, updatedAt }
 * and old evidence decays with a half-life so the model follows how people
 * currently talk.
 */
const LN2 = Math.log(2);

export function buildModel(rows, { now = Date.now(), halfLifeDays = 90, minVoters = 2 } = {}) {
  const features = new Map(); // feature → Map(intent → weight)
  const intentTotals = new Map();
  let total = 0;
  for (const r of rows) {
    if (!r || (r.voters ?? 0) < minVoters) continue;
    const ageDays = Math.max(0, (now - new Date(r.updatedAt || now).getTime()) / 86_400_000);
    const w = r.weight * Math.exp((-LN2 * ageDays) / halfLifeDays);
    if (!(w > 0.05)) continue; // negative (thumbs-down) or faded-out evidence teaches nothing
    if (!features.has(r.feature)) features.set(r.feature, new Map());
    features.get(r.feature).set(r.intent, w);
    intentTotals.set(r.intent, (intentTotals.get(r.intent) || 0) + w);
    total += w;
  }
  return { features, intentTotals, total, size: rows.length };
}

/**
 * @returns {{ intent, prob, support } | null}  support = learned evidence behind the pick
 */
export function predict(model, featureList, allowed) {
  if (!model || !model.total || !featureList?.length) return null;
  const known = featureList.filter((f) => model.features.has(f));
  if (!known.length) return null;

  const vocab = model.features.size;
  const scores = [];
  for (const [intent, intentTotal] of model.intentTotals) {
    if (allowed && !allowed.has(intent)) continue;
    let logp = Math.log(intentTotal / model.total);
    let support = 0;
    for (const f of known) {
      const w = model.features.get(f).get(intent) || 0;
      support += w;
      logp += Math.log((w + 0.5) / (intentTotal + 0.5 * vocab));
    }
    scores.push({ intent, logp, support });
  }
  if (!scores.length) return null;
  const max = Math.max(...scores.map((s) => s.logp));
  const z = scores.reduce((sum, s) => sum + Math.exp(s.logp - max), 0);
  scores.sort((a, b) => b.logp - a.logp);
  const best = scores[0];
  return { intent: best.intent, prob: Math.exp(best.logp - max) / z, support: best.support };
}

/**
 * Blend the rule-based ranking with the learned prediction.
 * Rules stay in charge when they are confident; learning decides the
 * uncertain cases and breaks near-ties.
 */
export function blend(ranked, learned, { confident = 0.6, minProb = 0.55, minSupport = 1.5 } = {}) {
  const top = ranked[0] || { id: 'fallback', score: 0 };
  if (!learned || learned.prob < minProb || learned.support < minSupport) return { intent: top.id, confidence: top.score, learned: false };
  if (top.score >= confident) {
    if (learned.intent === top.id) return { intent: top.id, confidence: Math.min(1, top.score + 0.05), learned: false };
    const rival = ranked.find((r) => r.id === learned.intent);
    if (rival && top.score - rival.score <= 0.05) return { intent: rival.id, confidence: top.score, learned: true };
    return { intent: top.id, confidence: top.score, learned: false };
  }
  const confidence = Math.min(0.8, 0.45 + 0.35 * learned.prob + (learned.intent === top.id ? 0.1 : 0));
  return { intent: learned.intent, confidence: Math.max(confidence, learned.intent === top.id ? top.score : 0), learned: learned.intent !== top.id || top.score < confident };
}
