/**
 * Company lexicon, learned from the tenant's live data.
 *
 * Every company names things its own way: leave types ("CL", "Comp Off",
 * "Bereavement"), policies ("POSH", "Travel & Expense"). The lexicon reads
 * those names from the database (refreshed every few minutes, so new leave
 * types or policies are picked up automatically) and maps their distinctive
 * words to the concept K-Connect already understands.
 *
 * It only *rescues* questions that would otherwise not be understood: words
 * are applied when the question has no topic of its own, so a goal called
 * "Travel portal" is still found as a goal.
 */
import { prisma } from '../../../lib/prisma.js';
import { TtlCache } from '../lib/ttlCache.js';
import { STOPWORDS, isVocabularyWord } from '../nlu/vocabulary.js';
import { DOMAIN } from '../nlu/classify.js';

const cache = new TtlCache({ ttlMs: 10 * 60_000, max: 500 });
const GENERIC = new Set(['employee', 'employees', 'company', 'general', 'standard', 'process', 'procedure', 'staff', 'team', 'annual', 'new', 'and', 'the', 'for', 'policy', 'leave', 'day', 'days', 'work']);
const WORD = /^[a-z][a-z0-9]{1,19}$/;

const words = (text) => String(text || '').toLowerCase().replace(/&/g, ' ').split(/[^a-z0-9]+/).filter(Boolean);

export function buildLexicon({ leaveTypes = [], policies = [] }) {
  const map = new Map();
  const add = (word, concept) => {
    if (!WORD.test(word) || STOPWORDS.has(word) || GENERIC.has(word) || isVocabularyWord(word)) return;
    if (!map.has(word)) map.set(word, concept);
  };
  for (const t of leaveTypes) {
    if (t.code && t.code.length >= 2) add(t.code.toLowerCase(), 'leave');
    // People type initials: "Casual Leave" → "cl", "Leave Without Pay" → "lwp".
    const parts = words(t.name);
    if (parts.length >= 2 && parts.length <= 4) add(parts.map((w) => w[0]).join(''), 'leave');
    words(t.name).filter((w) => w.length >= 3).forEach((w) => add(w, 'leave'));
  }
  for (const p of policies) {
    words(p.title).filter((w) => w.length >= 3).forEach((w) => add(w, 'policy'));
    // Acronyms in titles ("POSH Policy") are usually how people ask.
    (String(p.title || '').match(/\b[A-Z]{2,6}\b/g) || []).forEach((a) => add(a.toLowerCase(), 'policy'));
  }
  return map;
}

export function getLexicon(tenantId) {
  return cache.getOrLoad(tenantId, async () => {
    try {
      const [leaveTypes, policies] = await Promise.all([
        prisma.leaveType.findMany({ where: { tenantId, isActive: true }, select: { name: true, code: true }, take: 100 }),
        prisma.policy.findMany({ where: { tenantId, status: 'PUBLISHED' }, select: { title: true }, take: 300 }),
      ]);
      return buildLexicon({ leaveTypes, policies });
    } catch (err) {
      console.warn('[kconnect] lexicon unavailable', err?.message?.split('\n')[0]);
      return new Map();
    }
  });
}

/** Adds lexicon concepts to a parsed question that has no topic of its own. */
export function applyLexicon(q, lexicon) {
  if (!lexicon?.size || DOMAIN.some((d) => q.concepts.has(d))) return q;
  const hits = q.tokens.filter((t) => lexicon.has(t));
  if (!hits.length) return q;
  const concepts = new Set(q.concepts);
  hits.forEach((t) => concepts.add(lexicon.get(t)));
  const hitSet = new Set(hits);
  return { ...q, concepts, nameWords: q.nameWords.filter((w) => !hitSet.has(w)), lexiconHits: hits };
}
