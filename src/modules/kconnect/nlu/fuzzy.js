/**
 * Dependency-free fuzzy matching.
 *
 * - `editDistance`   bounded Damerau-Levenshtein for typo tolerance ("apprisal").
 * - `titleScore`     0..1 similarity between a user phrase and a record title,
 *                    blending word coverage with character-trigram overlap so
 *                    "crm migration" finds "CRM Data Migration – Phase 2".
 */

/** Damerau-Levenshtein (optimal string alignment) with early exit above `max`. */
export function editDistance(a, b, max = 2) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;

  let prevPrev = null;
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prevPrev && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prevPrev[j - 2] + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prevPrev = prev;
    prev = cur;
  }
  return prev[lb];
}

/** Lowercase, strip punctuation/diacritics, collapse whitespace. */
export function normText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function trigrams(s) {
  const padded = `  ${s} `;
  const grams = new Set();
  for (let i = 0; i < padded.length - 2; i += 1) grams.add(padded.slice(i, i + 3));
  return grams;
}

/** Sørensen–Dice coefficient over character trigrams. */
export function dice(a, b) {
  if (!a || !b) return 0;
  const ga = trigrams(a);
  const gb = trigrams(b);
  let shared = 0;
  for (const g of ga) if (gb.has(g)) shared += 1;
  return (2 * shared) / (ga.size + gb.size);
}

const FILLER = new Set(['the', 'a', 'an', 'of', 'for', 'on', 'and', 'to', 'in', 'my', 'our']);

/**
 * How well `query` describes `title`, 0..1.
 * Exact match 1, full containment ~0.95, otherwise a blend of the share of the
 * query's words found in the title (prefix / one-typo tolerant) and trigram overlap.
 */
export function titleScore(query, title) {
  const q = normText(query);
  const t = normText(title);
  if (!q || !t) return 0;
  if (q === t) return 1;
  if (t.includes(q) && q.length >= 3) return 0.9 + 0.05 * (q.length / t.length);

  const qWords = q.split(' ').filter((w) => !FILLER.has(w));
  const tWords = t.split(' ');
  if (!qWords.length) return 0;
  let covered = 0;
  for (const w of qWords) {
    if (tWords.some((x) => x === w || (w.length >= 3 && x.startsWith(w)))) covered += 1;
    else if (w.length >= 5 && tWords.some((x) => editDistance(w, x, 1) <= 1)) covered += 0.8;
  }
  const coverage = covered / qWords.length;
  const d = dice(q, t);
  return Math.min(0.89, Math.max(d, 0.65 * coverage + 0.35 * d));
}

/**
 * Rank `items` by `titleScore(query, getTitle(item))`.
 * Returns [{ item, score }] best first, filtered by `min`.
 */
export function rankByTitle(query, items, getTitle, { min = 0.42, limit = 5 } = {}) {
  const scored = [];
  for (const item of items) {
    const score = titleScore(query, getTitle(item));
    if (score >= min) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
