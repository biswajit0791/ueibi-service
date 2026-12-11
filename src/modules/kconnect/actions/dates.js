/**
 * Dates in commands: "by Friday", "to 20 Dec", "next monday", "end of month",
 * "in 3 days", "2026-12-20", "20/12". Pure — the caller's clock decides what
 * "today" is, so a manager in IST and one in UTC get the same calendar day
 * they see on their own screen.
 *
 * Returns local calendar dates as 'YYYY-MM-DD' (what the app's date inputs send).
 */
const DAY_MS = 86_400_000;

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
  dec: 11, december: 11,
};
const WEEKDAYS = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, fifteen: 15 };

const MONTH_RE = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');
const WEEKDAY_RE = Object.keys(WEEKDAYS).sort((a, b) => b.length - a.length).join('|');
const NUM_RE = `\\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')}`;
/** Words that introduce a date and belong to it ("due on", "by", "to", "till"). */
const LEAD = '(?:(?:due|deadline|target|ending|ends?)\\s+)?(?:(?:on|by|before|to|till|until|for|from|at)\\s+)?(?:the\\s+)?';

export const iso = (d) => d.toISOString().slice(0, 10);

/** Today's local calendar date as a UTC-midnight Date (read with UTC getters). */
export function localToday(clock) {
  const local = new Date(clock.todayStart.getTime() + (clock.shiftMs || 0));
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
}

const addDays = (d, n) => new Date(d.getTime() + n * DAY_MS);
const toNumber = (s) => (/^\d+$/.test(s) ? Number(s) : NUMBER_WORDS[s]);

function valid(y, m, day) {
  const d = new Date(Date.UTC(y, m, day));
  return d.getUTCMonth() === m && d.getUTCDate() === day ? d : null;
}

/** A day/month without a year means the next time that date comes round. */
function upcoming(today, m, day, year) {
  if (year) return valid(year < 100 ? 2000 + year : year, m, day);
  const thisYear = valid(today.getUTCFullYear(), m, day);
  if (thisYear && thisYear >= today) return thisYear;
  return valid(today.getUTCFullYear() + 1, m, day);
}

const RULES = [
  { re: /\bday after tomorrow\b/, at: (t) => addDays(t, 2) },
  { re: /\b(?:tomorrow|tmrw|tmr)\b/, at: (t) => addDays(t, 1) },
  { re: /\b(?:today|tonight|eod|end of (?:the )?day)\b/, at: (t) => t },
  {
    re: /\bend of (?:the |this )?week\b|\bthis weekend\b/,
    at: (t) => { const dow = t.getUTCDay(); return addDays(t, dow <= 5 ? 5 - dow : 6); },
  },
  {
    re: /\bend of (?:the |this )?month\b|\bmonth[- ]end\b/,
    at: (t) => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)),
  },
  {
    re: /\bend of next month\b/,
    at: (t) => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 2, 0)),
  },
  {
    // "next week" as a deadline = that week's Friday.
    re: /\bnext week\b/,
    at: (t) => { const dow = (t.getUTCDay() + 6) % 7; return addDays(t, 7 - dow + 4); },
  },
  {
    re: new RegExp(`\\bin\\s+(${NUM_RE})\\s+(days?|weeks?|months?)\\b`),
    at: (t, m) => {
      const n = toNumber(m[1]);
      if (!n) return null;
      if (m[2].startsWith('month')) return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + n, t.getUTCDate()));
      return addDays(t, n * (m[2].startsWith('week') ? 7 : 1));
    },
  },
  {
    re: /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/,
    at: (t, m) => valid(Number(m[1]), Number(m[2]) - 1, Number(m[3])),
  },
  {
    // Indian order: 20/12 or 20/12/2026.
    re: /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/,
    at: (t, m) => upcoming(t, Number(m[2]) - 1, Number(m[1]), m[3] ? Number(m[3]) : null),
  },
  {
    re: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?(${MONTH_RE})\\b\\.?(?:,?\\s*(20\\d{2}))?`),
    at: (t, m) => upcoming(t, MONTHS[m[2]], Number(m[1]), m[3] ? Number(m[3]) : null),
  },
  {
    re: new RegExp(`\\b(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s*(20\\d{2}))?`),
    at: (t, m) => upcoming(t, MONTHS[m[1]], Number(m[2]), m[3] ? Number(m[3]) : null),
  },
  {
    re: new RegExp(`\\b(next|this|coming)?\\s*(${WEEKDAY_RE})\\b`),
    at: (t, m) => {
      const target = WEEKDAYS[m[2]];
      const dow = t.getUTCDay();
      let ahead = (target - dow + 7) % 7 || 7;
      // "next Tuesday" said on a Monday means the Tuesday of next week.
      if (m[1] === 'next' && ahead < 7 && (target === 0 ? 7 : target) > (dow === 0 ? 7 : dow)) ahead += 7;
      return addDays(t, ahead);
    },
  },
];

/**
 * The first date in `text` → { date: 'YYYY-MM-DD', text: matched words incl. "by"/"to" }.
 * @param {string} text  lower-case
 */
export function parseDate(text, clock) {
  const today = localToday(clock);
  let best = null;
  for (const rule of RULES) {
    const m = text.match(rule.re);
    if (!m) continue;
    const at = rule.at(today, m);
    if (!at) continue;
    // Prefer the earliest mention; ties go to the more specific (earlier) rule.
    if (!best || m.index < best.index) best = { at, index: m.index, core: m[0].trim() };
  }
  if (!best) return null;
  const withLead = text.match(new RegExp(`${LEAD}${escapeRe(best.core)}`));
  return { date: iso(best.at), text: withLead ? withLead[0] : best.core, past: best.at < today };
}

/** "push it by 3 days", "postpone by a week", "extend by 2 weeks" → +days. */
export function parseShift(text) {
  const m = text.match(new RegExp(`\\b(?:by|for|another|extra|more)\\s+(?:another\\s+)?(${NUM_RE})\\s+(?:more\\s+|extra\\s+)?(days?|weeks?)\\b`));
  if (!m) return null;
  const n = toNumber(m[1]);
  if (!n) return null;
  const days = n * (m[2].startsWith('week') ? 7 : 1);
  const back = /\b(?:prepone|bring (?:it )?forward|pull (?:it )?in|earlier)\b/.test(text);
  return { days: back ? -days : days, text: m[0] };
}

/** Shift an ISO date (or today if none) by whole days. */
export function shiftDate(fromIso, days, clock) {
  const base = fromIso ? new Date(`${String(fromIso).slice(0, 10)}T00:00:00Z`) : localToday(clock);
  return iso(addDays(base, days));
}

/** A stored instant → the local calendar date the user sees. */
export function localIso(date, clock) {
  if (!date) return null;
  return iso(new Date(new Date(date).getTime() + (clock.shiftMs || 0)));
}

export function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Working days after `fromIso` (inclusive) until `n` weekdays are covered → the last one. */
function addWeekdays(fromIso, n) {
  let d = new Date(`${fromIso}T00:00:00Z`);
  let left = n;
  while (true) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) left -= 1;
    if (left <= 0) return iso(d);
    d = addDays(d, 1);
  }
}

/**
 * A span of days, for leave: "15-17 dec", "from 15 dec to 17 dec",
 * "monday to wednesday", "for 3 days from monday", "next week", or one date.
 * → { start, end, text } with 'YYYY-MM-DD' dates, or null.
 */
export function parseRange(text, clock) {
  const today = localToday(clock);
  // "15-17 dec", "15 to 17 december"
  const dr = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:-|–|to|till|until|through)\\s*(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?(${MONTH_RE})\\b`));
  if (dr) {
    const end = upcoming(today, MONTHS[dr[3]], Number(dr[2]));
    const start = end && valid(end.getUTCFullYear(), MONTHS[dr[3]], Number(dr[1]));
    if (start && end && start <= end) return { start: iso(start), end: iso(end), text: dr[0], parts: [dr[0]] };
  }
  // "next week" / "this week" → its working days.
  const wk = text.match(/\b(next|this|coming) week\b/);
  if (wk && !/\bfrom\b|\bto\b/.test(text.replace(wk[0], ''))) {
    const dow = (today.getUTCDay() + 6) % 7; // Monday = 0
    const monday = addDays(today, wk[1] === 'this' ? -dow : 7 - dow);
    const start = monday < today ? today : monday;
    return { start: iso(start), end: iso(addDays(monday, 4)), text: wk[0], parts: [wk[0]] };
  }
  const first = parseDate(text, clock);
  // "for 3 days (from monday)" — counted in working days, like the Leave screen.
  const n = text.match(new RegExp(`\\b(?:for\\s+)?(${NUM_RE}|half)\\s+(?:working\\s+|business\\s+)?days?\\b`));
  if (n && n[1] !== 'half' && toNumber(n[1]) > 1) {
    const start = first ? addWeekdays(first.date, 1) : addWeekdays(iso(addDays(today, 1)), 1);
    return { start, end: addWeekdays(start, toNumber(n[1])), text: n[0], parts: [n[0], first?.text].filter(Boolean) };
  }
  if (!first) return null;
  const at = text.indexOf(first.text);
  const rest = at >= 0 ? text.slice(at + first.text.length) : '';
  if (/^\s*(?:-|–|to|till|until|through|thru|and)\b|^\s*[-–]/.test(rest)) {
    const second = parseDate(rest, clock);
    if (second) {
      let end = second.date;
      // "friday to monday" → the Monday after that Friday.
      while (end < first.date) end = iso(addDays(new Date(`${end}T00:00:00Z`), 7));
      const text2 = `${first.text}${rest.slice(0, rest.indexOf(second.text) + second.text.length)}`;
      return { start: first.date, end, text: text2, parts: [text2] };
    }
  }
  return { start: first.date, end: first.date, text: first.text, parts: [first.text] };
}
