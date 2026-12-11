/**
 * Turns a raw question into a structured query: the concepts it mentions, the
 * time window it asks about, any name-like phrase ("CRM migration"), and
 * whether it refers back to the previous answer ("what's blocking it?").
 *
 * Pure and synchronous — no database, safe to unit test exhaustively.
 */
import { PHRASES, PRONOUNS, STOPWORDS, lookupWord, fuzzyCandidates, isVocabularyWord } from './vocabulary.js';
import { editDistance } from './fuzzy.js';

const TIME_KEYS = ['today', 'tomorrow', 'thisweek', 'nextweek', 'thismonth'];

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  twelve: 12, fifteen: 15, twenty: 20, thirty: 30, sixty: 60, ninety: 90,
};
const HORIZON_RE = new RegExp(
  `\\b(?:next|in|within|coming|over|for|during)\\s+(?:the\\s+)?(?:next\\s+|coming\\s+)?(\\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')})\\s*(working\\s+|business\\s+|work\\s+)?(days?|weeks?|months?)\\b`,
);

/**
 * "next 15 days", "within 2 weeks", "in 10 working days", "next fortnight"
 * → { days (calendar), label, text }. Working days are converted at 5 per week.
 */
export function horizonOf(text) {
  const fortnight = text.match(/\b(?:next|this|coming)?\s*fortnight\b|\b(?:next|coming) two weeks\b/);
  if (fortnight) return { days: 14, label: 'the next 2 weeks', text: fortnight[0] };
  const m = text.match(HORIZON_RE);
  if (!m) return null;
  const n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS[m[1]];
  if (!n) return null;
  const unit = m[3].startsWith('week') ? 7 : m[3].startsWith('month') ? 30 : 1;
  let days = n * unit;
  if (m[2] && unit === 1) days = Math.ceil((n * 7) / 5);
  days = Math.max(1, Math.min(120, days));
  const unitLabel = unit === 7 ? 'week' : unit === 30 ? 'month' : `${m[2] ? 'working ' : ''}day`;
  return { days, label: `the next ${n} ${unitLabel}${n === 1 ? '' : 's'}`, text: m[0] };
}

/** Words trimmed from the edges of a name phrase: "the CRM migration project" → "CRM migration". */
const EDGE_WORDS = new Set([
  ...STOPWORDS,
  'goal', 'goals', 'project', 'projects', 'initiative', 'task', 'tasks', 'milestone', 'milestones',
  'policy', 'policies', 'status', 'update', 'updates', 'progress', 'latest', 'today', 'tomorrow',
  'week', 'month', 'now', 'going', 'doing', 'look', 'looking', 'like', 'okr', 'currently',
]);

const fuzzyMemo = new Map();

/** Concept for a word, tolerating one typo (two for long words). */
function conceptOf(word) {
  if (word.startsWith('_')) return word.slice(1);
  const direct = lookupWord(word);
  if (direct) return direct;
  if (word.length < 5 || /\d/.test(word)) return undefined;
  if (fuzzyMemo.has(word)) return fuzzyMemo.get(word);

  const max = word.length >= 8 ? 2 : 1;
  let best;
  let bestDist = max + 1;
  for (const candidate of fuzzyCandidates()) {
    if (candidate[0] !== word[0]) continue;
    const d = editDistance(word, candidate, max);
    if (d < bestDist) {
      bestDist = d;
      best = candidate;
    }
  }
  const concept = best ? lookupWord(best) : undefined;
  if (fuzzyMemo.size > 5000) fuzzyMemo.clear();
  fuzzyMemo.set(word, concept);
  return concept;
}

function clean(raw) {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"');
}

function stripEdges(words) {
  let start = 0;
  let end = words.length;
  while (start < end && EDGE_WORDS.has(words[start])) start += 1;
  while (end > start && EDGE_WORDS.has(words[end - 1])) end -= 1;
  return words.slice(start, end);
}

const hasNameWord = (words) => words.some((w) => w.length >= 2 && !STOPWORDS.has(w) && !isVocabularyWord(w) && !PRONOUNS.has(w));

/**
 * The thing being asked about, if any.
 *  1. "quoted text"
 *  2. whatever follows the last on/of/for/about/regarding
 *  3. leftover words that aren't vocabulary or filler
 */
function extractSubject(base, subjectBase = base) {
  const quoted = base.match(/"([^"]{2,80})"/);
  if (quoted) return { phrase: quoted[1].trim(), source: 'quoted' };

  // Recognised phrases ("who will be free", "next 15 days") are instructions, not record names.
  const plain = subjectBase.replace(/[^a-z0-9\s&-]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = plain.split(' ').filter(Boolean);

  for (let i = words.length - 2; i >= 0; i -= 1) {
    if (['on', 'of', 'for', 'about', 'regarding', 're', 'named', 'called'].includes(words[i])) {
      const tail = stripEdges(words.slice(i + 1));
      if (tail.length && hasNameWord(tail)) return { phrase: tail.join(' '), source: 'connector' };
      break;
    }
  }

  const residual = words.filter((w) => w.length >= 2 && !STOPWORDS.has(w) && !PRONOUNS.has(w) && !isVocabularyWord(w) && !conceptOf(w));
  if (residual.length && residual.join(' ').length >= 3) {
    return { phrase: residual.join(' '), source: 'residual' };
  }
  return { phrase: null, source: null };
}

export function parseQuestion(raw) {
  const base = clean(raw).replace(/\s+/g, ' ').trim();

  // Quoted text is a record name, not an instruction: keep it out of concept detection.
  let rewritten = base.replace(/"[^"]*"/g, ' ').replace(/[^a-z0-9#@'&\s-]/g, ' ');
  for (const [pattern, replacement] of PHRASES) rewritten = rewritten.replace(pattern, replacement);

  const tokens = rewritten.replace(/['-]/g, ' ').split(/\s+/).filter(Boolean);
  const concepts = new Set();
  for (const token of tokens) {
    const c = conceptOf(token);
    if (c) concepts.add(c);
  }

  const horizon = horizonOf(base);
  if (horizon) concepts.add('horizon');
  let subjectBase = horizon ? base.replace(horizon.text, ' ') : base;
  for (const [pattern] of PHRASES) subjectBase = subjectBase.replace(pattern, ' ');
  const { phrase, source } = extractSubject(base, subjectBase);
  const pronoun = tokens.some((t) => PRONOUNS.has(t));
  const timeKey = TIME_KEYS.find((k) => concepts.has(k)) || null;
  const nameWords = base
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !isVocabularyWord(w) && !PRONOUNS.has(w));

  return {
    raw: String(raw || ''),
    text: base,
    tokens,
    wordCount: base.split(/\s+/).filter(Boolean).length,
    concepts,
    phrase,
    phraseSource: source,
    pronoun,
    timeKey,
    /** { days, label } for "next 15 days"-style windows, else null. */
    horizon,
    nameWords,
  };
}

export const has = (q, ...concepts) => concepts.some((c) => q.concepts.has(c));
export const hasAll = (q, ...concepts) => concepts.every((c) => q.concepts.has(c));
