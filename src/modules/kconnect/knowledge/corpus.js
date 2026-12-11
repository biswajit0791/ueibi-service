/**
 * Platform knowledge: K-Connect trains itself on the company's own text.
 *
 * Every few minutes (KCONNECT_KNOWLEDGE_TTL_MS) it re-reads goal and task
 * titles, descriptions, tags, milestone names and comments, and learns:
 *
 *   vocabulary   the words this company actually uses ("payment gateway",
 *                "vapt", "sap"), with how distinctive each one is (IDF)
 *   documents    a TF-IDF vector per goal/task (its comments and milestones
 *                are folded into it), so "the vendor KYC thing" finds a task
 *                whose *description* says KYC even if the title doesn't
 *   associations words that keep appearing together (pointwise mutual
 *                information), so a question about "salesforce" also matches
 *                work that says "crm"
 *   spelling     typos are corrected toward the company's vocabulary
 *
 * Hierarchy: the model is per company, but every lookup is filtered to the
 * records the asker may open (their scoped search index, which carries the
 * rank ceiling). Topics and associations shown to a person are computed only
 * from documents they can see, so nothing from a senior colleague's private
 * work can surface to a junior.
 *
 * Privacy: colleague names and numbers are dropped from the vocabulary; raw
 * text is never stored outside process memory.
 */
import { prisma } from '../../../lib/prisma.js';
import { TtlCache } from '../lib/ttlCache.js';
import { kconnectConfig as cfg } from '../config.js';
import { STOPWORDS } from '../nlu/vocabulary.js';
import { editDistance } from '../nlu/fuzzy.js';

const cache = new TtlCache({ ttlMs: cfg.knowledgeTtlMs, max: 200 });

/** Generic work words that say nothing about *which* work. */
const GENERIC = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'will', 'should', 'need', 'needs', 'done', 'please', 'also', 'into',
  'update', 'updated', 'complete', 'completed', 'completion', 'task', 'tasks', 'goal', 'goals', 'work', 'team', 'phase',
  'create', 'created', 'ensure', 'make', 'new', 'all', 'per', 'via', 'based', 'using', 'use', 'etc', 'have', 'has', 'are',
  'was', 'were', 'been', 'being', 'can', 'could', 'would', 'shall', 'must', 'may', 'our', 'your', 'their', 'its', 'not',
  'any', 'each', 'other', 'more', 'less', 'than', 'then', 'them', 'they', 'what', 'when', 'where', 'which', 'who', 'how',
  'hi', 'hello', 'thanks', 'thank', 'regards', 'kindly', 'ok', 'okay', 'yes', 'no', 'pfa', 'attached', 'attachment',
  'description', 'details', 'detail', 'note', 'notes', 'item', 'items', 'part', 'level', 'related', 'relevant', 'required',
  'progress', 'status', 'review', 'reviewed', 'approved', 'pending', 'start', 'started', 'end', 'ended', 'date', 'dates',
]);
const MAX_TERMS_PER_DOC = 40;

function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

/** Text → terms (unigrams + bigrams). Pure. */
export function terms(text, nameWords = new Set()) {
  const words = String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const kept = [];
  for (const raw of words) {
    if (raw.length < 3 || raw.length > 24 || /^\d+$/.test(raw) || /\d{3,}/.test(raw)) { kept.push(null); continue; }
    if (STOPWORDS.has(raw) || GENERIC.has(raw) || nameWords.has(raw)) { kept.push(null); continue; }
    kept.push(stem(raw));
  }
  const out = [];
  for (let i = 0; i < kept.length; i += 1) {
    if (!kept[i]) continue;
    out.push(kept[i]);
    if (kept[i + 1]) out.push(`${kept[i]} ${kept[i + 1]}`);
  }
  return out;
}

/**
 * Build the knowledge model. Pure.
 * @param {Array} docs  [{ key: 'goal:id'|'task:id', type, id, title, text }]
 */
export function buildCorpus(docs, { nameWords = new Set(), now = Date.now() } = {}) {
  const store = new Map();
  const df = new Map();
  for (const d of docs) {
    const tf = new Map();
    // Titles say what the work *is*: weight them above descriptions and comments.
    for (const t of terms(d.title, nameWords)) tf.set(t, (tf.get(t) || 0) + 2);
    for (const t of terms(d.text, nameWords)) tf.set(t, (tf.get(t) || 0) + 1);
    if (!tf.size) continue;
    store.set(d.key, { type: d.type, id: d.id, tf });
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = store.size || 1;
  const idf = new Map();
  for (const [t, n] of df) idf.set(t, Math.log(1 + N / n));

  // Keep each doc's most distinctive terms (bounded size) and their weights.
  const cooc = new Map();
  for (const doc of store.values()) {
    const weighted = [...doc.tf.entries()].map(([t, c]) => [t, (1 + Math.log(c)) * idf.get(t)]).sort((a, b) => b[1] - a[1]).slice(0, MAX_TERMS_PER_DOC);
    doc.vec = new Map(weighted);
    doc.norm = Math.sqrt(weighted.reduce((s, [, w]) => s + w * w, 0)) || 1;
    const uni = weighted.map(([t]) => t).filter((t) => !t.includes(' ')).slice(0, 20);
    for (let i = 0; i < uni.length; i += 1) {
      for (let j = i + 1; j < uni.length; j += 1) {
        const [a, b] = uni[i] < uni[j] ? [uni[i], uni[j]] : [uni[j], uni[i]];
        const k = `${a}|${b}`;
        cooc.set(k, (cooc.get(k) || 0) + 1);
      }
    }
  }

  // Associations: PMI over co-occurrence, only for pairs seen together at least twice.
  const neighbours = new Map();
  for (const [k, n] of cooc) {
    if (n < 2) continue;
    const [a, b] = k.split('|');
    const pmi = Math.log((n * N) / (df.get(a) * df.get(b)));
    if (pmi <= 0.5) continue;
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!neighbours.has(x)) neighbours.set(x, []);
      neighbours.get(x).push({ term: y, pmi, together: n });
    }
  }
  for (const list of neighbours.values()) list.sort((p, q) => q.pmi - p.pmi).splice(5);

  const vocab = [...df.keys()].filter((t) => !t.includes(' ') && t.length >= 4);
  return { docs: store, df, idf, N: store.size, neighbours, vocab, trainedAt: new Date(now) };
}

/** Correct a word toward the company vocabulary ("migraton" → "migration"). */
export function correct(model, word) {
  if (model.idf.has(word) || word.length < 5) return model.idf.has(word) ? word : null;
  const max = word.length >= 8 ? 2 : 1;
  let best = null;
  let bestD = max + 1;
  let bestDf = 0;
  for (const v of model.vocab) {
    if (v[0] !== word[0] || Math.abs(v.length - word.length) > max) continue;
    const d = editDistance(word, v, max);
    const n = model.df.get(v);
    if (d < bestD || (d === bestD && n > bestDf)) { best = v; bestD = d; bestDf = n; }
  }
  return bestD <= max ? best : null;
}

/**
 * Rank documents for a question. Pure.
 * @param {Set<string>} visible  'goal:id' / 'task:id' keys the asker may open
 * @returns [{ key, type, id, score, coverage, matched }]  coverage = share of the question's
 *          distinctive meaning found in the doc (0..1)
 */
export function searchCorpus(model, text, visible, { limit = 5, nameWords } = {}) {
  if (!model?.N) return [];
  const qTerms = [];
  const seen = new Set();
  for (const t of terms(text, nameWords)) {
    const fixed = t.includes(' ') ? (model.idf.has(t) ? t : null) : correct(model, t);
    if (fixed && !seen.has(fixed)) { seen.add(fixed); qTerms.push({ term: fixed, w: 1, original: true }); }
  }
  if (!qTerms.length) return [];
  for (const q of qTerms.filter((x) => !x.term.includes(' '))) {
    for (const n of (model.neighbours.get(q.term) || []).slice(0, 3)) {
      if (!seen.has(n.term)) { seen.add(n.term); qTerms.push({ term: n.term, w: 0.35, original: false }); }
    }
  }
  const meaning = qTerms.filter((q) => q.original && !q.term.includes(' ')).reduce((s, q) => s + model.idf.get(q.term), 0) || 1;

  const out = [];
  for (const key of visible) {
    const doc = model.docs.get(key);
    if (!doc) continue;
    let score = 0;
    let found = 0;
    const matched = [];
    for (const q of qTerms) {
      const w = doc.vec.get(q.term) ?? (doc.tf.has(q.term) ? model.idf.get(q.term) * 0.5 : 0);
      if (!w) continue;
      score += q.w * w;
      if (q.original && !q.term.includes(' ')) { found += model.idf.get(q.term); matched.push(q.term); }
    }
    if (score > 0) out.push({ key, type: doc.type, id: doc.id, score: score / doc.norm, coverage: Math.min(1, found / meaning), matched });
  }
  out.sort((a, b) => b.coverage - a.coverage || b.score - a.score);
  return out.slice(0, limit);
}

/**
 * What the asker's work is about: the most distinctive topics in documents they
 * can see, and associations between them that also appear in those documents.
 */
export function topicsFor(model, visible, { limit = 12 } = {}) {
  if (!model?.N) return { topics: [], associations: [] };
  const weight = new Map();
  const docsWith = new Map();
  let docs = 0;
  for (const key of visible) {
    const doc = model.docs.get(key);
    if (!doc) continue;
    docs += 1;
    for (const [t, w] of doc.vec) {
      weight.set(t, (weight.get(t) || 0) + w * (t.includes(' ') ? 1.4 : 1));
      docsWith.set(t, (docsWith.get(t) || 0) + 1);
    }
  }
  const ranked = [...weight.entries()].filter(([t]) => docsWith.get(t) >= 2).sort((a, b) => b[1] - a[1]);
  const topics = [];
  for (const [t] of ranked) {
    if (topics.some((x) => x.term.includes(t) || t.includes(x.term))) continue;
    topics.push({ term: t, records: docsWith.get(t) });
    if (topics.length >= limit) break;
  }
  const associations = [];
  for (const { term } of topics) {
    if (term.includes(' ')) continue;
    for (const n of model.neighbours.get(term) || []) {
      if ((docsWith.get(n.term) || 0) < 1 || associations.some((a) => (a.a === n.term && a.b === term))) continue;
      associations.push({ a: term, b: n.term, strength: Math.round(n.pmi * 10) / 10 });
      if (associations.length >= 10) break;
    }
  }
  return { topics, associations, documents: docs };
}

/* ───────────────────────────── loading ───────────────────────────── */

async function loadDocs(tenantId) {
  const [goals, tasks, taskComments, goalComments, milestones] = await Promise.all([
    prisma.goal.findMany({ where: { tenantId }, select: { id: true, title: true, description: true, category: true }, orderBy: { updatedAt: 'desc' }, take: 3000 }),
    prisma.task.findMany({ where: { tenantId }, select: { id: true, title: true, description: true, tags: true }, orderBy: { updatedAt: 'desc' }, take: 6000 }),
    prisma.taskComment.findMany({ where: { task: { tenantId } }, select: { taskId: true, comment: true }, orderBy: { createdAt: 'desc' }, take: 4000 }),
    prisma.goalComment.findMany({ where: { goal: { tenantId } }, select: { goalId: true, comment: true }, orderBy: { createdAt: 'desc' }, take: 2000 }),
    prisma.taskMilestone.findMany({ where: { tenantId }, select: { taskId: true, title: true, description: true }, take: 4000 }),
  ]);
  const extra = new Map();
  const add = (key, text) => { if (text) extra.set(key, `${extra.get(key) || ''} ${String(text).slice(0, 2000)}`); };
  for (const c of taskComments) add(`task:${c.taskId}`, c.comment);
  for (const c of goalComments) add(`goal:${c.goalId}`, c.comment);
  for (const m of milestones) add(`task:${m.taskId}`, `${m.title} ${m.description || ''}`);
  return [
    ...goals.map((g) => ({ key: `goal:${g.id}`, type: 'goal', id: g.id, title: g.title, text: `${g.category || ''} ${String(g.description || '').slice(0, 4000)} ${extra.get(`goal:${g.id}`) || ''}` })),
    ...tasks.map((t) => ({ key: `task:${t.id}`, type: 'task', id: t.id, title: t.title, text: `${t.tags || ''} ${String(t.description || '').slice(0, 4000)} ${extra.get(`task:${t.id}`) || ''}` })),
  ];
}

/** The company's trained knowledge (rebuilt every KCONNECT_KNOWLEDGE_TTL_MS). */
export function getKnowledge(tenantId, nameWords) {
  return cache.getOrLoad(tenantId, async () => {
    try {
      const started = Date.now();
      const docs = await loadDocs(tenantId);
      const model = buildCorpus(docs, { nameWords });
      model.trainMs = Date.now() - started;
      model.sources = { goals: docs.filter((d) => d.type === 'goal').length, tasks: docs.filter((d) => d.type === 'task').length };
      return model;
    } catch (err) {
      console.warn('[kconnect] knowledge training skipped', err?.message?.split('\n')[0]);
      return buildCorpus([]);
    }
  });
}

export function _clearKnowledge() {
  cache.clear();
}

