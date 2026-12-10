/**
 * Turns a parsed question into privacy-safe learning features.
 *
 *   c:<concept>  a concept the vocabulary already knows (leave, team, overdue…)
 *   w:<word>     a word the vocabulary does NOT know yet — this is what gets learned
 *
 * Never kept: the raw question, quoted record names, colleague names, numbers,
 * or anything that looks like an id/email. Only these short tokens are stored.
 */
import { STOPWORDS, isVocabularyWord } from '../nlu/vocabulary.js';

const MAX_FEATURES = 12;
const WORD_RE = /^[a-z][a-z&]{2,19}$/;
const SKIP_CONCEPTS = new Set(['self', 'mine', 'howmany']); // too generic to teach anything

/** Words that are part of anyone's name in the tenant directory. */
export function nameWordSet(directory) {
  if (!directory) return new Set();
  if (directory._nameWords) return directory._nameWords;
  const set = new Set();
  for (const p of directory.people || []) {
    for (const w of String(p.nameLower || p.name || '').toLowerCase().split(/[^a-z]+/)) if (w.length >= 3) set.add(w);
  }
  // Cached on the directory object, which itself is cached per tenant.
  Object.defineProperty(directory, '_nameWords', { value: set, enumerable: false });
  return set;
}

export function extractFeatures(q, directory) {
  const names = nameWordSet(directory);
  const quoted = new Set(String(q.phraseSource === 'quoted' ? q.phrase : '').split(/\s+/));
  const out = new Set();
  for (const c of q.concepts) if (!SKIP_CONCEPTS.has(c)) out.add(`c:${c}`);
  for (const t of q.tokens) {
    if (t.startsWith('_') || STOPWORDS.has(t) || isVocabularyWord(t) || names.has(t) || quoted.has(t)) continue;
    if (WORD_RE.test(t)) out.add(`w:${t}`);
  }
  return [...out].slice(0, MAX_FEATURES);
}
