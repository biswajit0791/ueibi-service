/**
 * Recognises commands ("approve Rohan's leave", "mark the KYC task done",
 * "create a goal Launch v2 for Arjun by 31 Mar") and pulls out what they ask
 * for. Pure and synchronous: people and records are resolved by plan.js.
 *
 * Only a sentence that *starts* with an instruction is a command — "how do I
 * approve a leave?" or "who approved my leave?" stay questions.
 */
import { parseDate, parseShift, escapeRe } from './dates.js';

const LEAD_RE = /^(?:(?:hey|hi|hello|ok|okay)\s*,?\s+)?(?:k-?connect\s*,?\s*)?(?:(?:please|pls|plz|kindly|quickly|just|now|also|then|can you|could you|would you|will you|go ahead and|i want to|i'd like to|i would like to|i need to|help me|let's|lets|let us)\s+)*/i;

/** [pattern at the start, verb, implied status]. Order matters: longest first. */
const LEAVE_WORDS = '(?:leaves?|wfh|work(?:ing)? from home|remote work|day off|days off|time off|half[- ]?day|vacation|holiday)';
const VERBS = [
  // Self-service (actions/selfService.js). Before the generic verbs: "accept the policy" is not an approval,
  // "submit feedback for Anita" is not a message to leadership, "add a note on X" is not "add people".
  [new RegExp(`^(?:apply|request|raise|book|put in|submit|file)\\s+(?:for\\s+|a\\s+)?(?:an?\\s+)?(?:(?:\\d+|half|one|two|three|four|five)\\s+days?\\s+(?:of\\s+)?)?(?:[a-z]+\\s+){0,2}?${LEAVE_WORDS}\\b`), 'leave'],
  [new RegExp(`^(?:i\\s+)?(?:need|want|take|taking|will take|'ll take|would like)\\s+(?:an?\\s+|to take\\s+|to apply for\\s+)?(?:(?:\\d+|half|one|two|three|four|five)\\s+days?\\s+(?:of\\s+)?)?(?:[a-z]+\\s+){0,2}?${LEAVE_WORDS}\\b`), 'leave'],
  [/^(?:i(?:'ll| will| am|'m| shall)\s+(?:be\s+)?|mark me\s+(?:as\s+)?|put me\s+)(?:on\s+(?:leave|wfh|vacation)|off|out of (?:the )?office|ooo|working from home|wfh|on sick leave)\b/, 'leave'],
  [/^(?:wfh|work from home|working from home)\b/, 'leave'],
  [/^(?:i\s+)?(?:need to\s+|want to\s+|will\s+|'ll\s+)?(?:take|taking)\s+(?:the\s+)?(?:day\s+|tomorrow\s+|today\s+|(?:next|this)\s+\w+\s+|\w+day\s+)?off\b/, 'leave'],
  [/^(?:cancel|withdraw|retract|revoke|take back|delete)\s+(?:my\s+|the\s+)?(?:pending\s+)?(?:[a-z]+\s+){0,2}?(?:leave|wfh|work from home|time off)(?:\s+requests?)?\b/, 'cancelleave'],
  [/^(?:submit|fill(?:\s+(?:in|out|up))?|complete|start|do|write|finish|draft|prepare|begin|update|edit|open)\s+(?:my\s+|the\s+|our\s+)?(?:[a-z0-9-]+\s+){0,2}?(?:self[- ]?(?:appraisal|assessment|review|evaluation|rating)|appraisal|performance review)s?\b|^(?:rate|assess|evaluate|appraise)\s+myself\b/, 'selfappraisal'],
  [/^(?:give|write|submit|provide|complete|fill|do)\s+(?:my\s+|a\s+|the\s+|some\s+)?(?:pending\s+)?(?:peer\s+|360\s+|360-degree\s+)?(?:feedback|review)\s+(?:for|to|on|about)\b|^(?:give|write|submit|provide|complete|fill)\s+(?:my\s+|the\s+)?(?:pending\s+)?(?:peer|360)\s+(?:feedback|reviews?)\b/, 'givefeedback'],
  [/^(?:accept|acknowledge|sign|agree to|read and accept|e-?sign)\s+(?:the\s+|all\s+(?:my\s+)?|my\s+)?(?:[a-z0-9&-]+\s+){0,6}?polic(?:y|ies)\b/, 'sign'],
  [/^(?:mark|set)\s+(?:all\s+)?(?:my\s+|the\s+)?(?:all\s+)?notifications?\s+(?:as\s+)?read\b|^(?:clear|dismiss|read)\s+(?:all\s+)?(?:my\s+)?notifications?\b|^mark all (?:as )?read\b/, 'readall'],
  // Engagement commands first: "give kudos", "send a message", "set up a 1:1" would otherwise read as assign/create/update.
  [/^(?:appreciate|praise|thank|recogni[sz]e|congratulate|(?:give|send)\s+(?:a\s+|some\s+)?(?:kudos|shout[- ]?outs?|appreciation|recognition))\b/, 'appreciate'],
  [/^(?:schedule|book|set\s?up|arrange|plan|fix|organi[sz]e|create|add|start)\s+(?:an?\s+)?(?:new\s+)?(?:quick\s+)?(?:(?:\d{2,3}|half an|an|one)[- ]?(?:min|mins|minutes?|hours?|hr)\s+)?(?:1[:-]?1|1 1|one[- ]?on[- ]?one|1 ?on ?1|check[- ]?in|catch[- ]?up|sync|meeting)s?\b/, 'schedule'],
  [/^(?:send|write|post|drop|raise|share|submit|escalate)\s+(?:an?\s+)?(?:anonymous\s+|quick\s+)?(?:message|note|suggestion|concern|question|feedback|ticket|idea)s?\b|^(?:tell|ask|inform|message|notify|write to|suggest to|escalate to)\s+(?:the\s+)?(?:leadership|management|top management|cmd|ceo|md|founders?|cxos?|directors?)\b/, 'message'],
  [/^(?:record|log|add|note|capture)\s+(?:an?\s+)?(?:new\s+)?(?:achievement|award|accomplishment)s?\b/, 'record'],
  [/^(?:comment|reply|add\s+(?:a\s+|my\s+)?(?:comment|note|remark)|leave\s+(?:a\s+)?(?:comment|note)|post\s+(?:a\s+|an\s+)?(?:comment|update|note))\b/, 'comment'],
  [/^(?:follow|watch|subscribe to|start following)\b/, 'follow'],
  [/^(?:re-?assign|transfer|hand\s?over)\b/, 'reassign'],
  [/^(?:approve|accept|sanction|grant)\b/, 'approve'],
  [/^(?:reject|decline|deny|refuse|send back)\b/, 'reject'],
  [/^(?:assign|allocate|delegate|give)\b/, 'assign'],
  [/^(?:create|raise|open|set\s?up|log|add|make|new|start|begin|kick\s?off)\s+(?:a\s+|an\s+)?(?:new\s+)?(?:task|todo|to-do|goal|project|okr)\b/, 'create'],
  [/^add\b/, 'add'],
  [/^(?:complete|finish|close|wrap\s?up)\b/, 'update', 'done'],
  [/^(?:start|begin|resume|kick\s?off)\b/, 'update', 'in_progress'],
  [/^(?:pause|hold)\b/, 'update', 'on_hold'],
  [/^(?:mark|set|update|change|move|extend|postpone|push|delay|prepone|reschedule|shift|bump|put|make|raise|lower)\b/, 'update'],
];

const OBJECTS = [
  [/\bprofile(?: change| update| edit)?s?\b|\bchange requests?\b/, 'profile'],
  [/\b(?:leaves?|wfh|work from home|time[- ]off|vacation|holiday request|leave requests?)\b/, 'leave'],
  [/\b(?:reviews?|submissions?)\b/, 'review'],
  [/\b(?:goals?|projects?|okrs?|initiatives?|objectives?)\b/, 'goal'],
  [/\b(?:tasks?|to-?dos?|tickets?|action items?)\b/, 'task'],
];

const LEVELS = { critical: 'critical', urgent: 'critical', high: 'high', medium: 'medium', normal: 'medium', low: 'low' };

const STATUSES = [
  [/\b(?:as\s+|to\s+|into\s+)?(?:in[ -]progress|wip|ongoing|started|working)\b/, 'in_progress'],
  [/\b(?:as\s+|to\s+|into\s+)?on[ -]hold\b|\bpaused\b/, 'on_hold'],
  [/\b(?:as\s+|to\s+)?(?:blocked|waiting on others|pending on others)\b/, 'pending_on_others'],
  [/\b(?:as\s+|to\s+|back to\s+)?(?:to[ -]?do|not started)\b/, 'todo'],
  [/\b(?:as\s+|to\s+)?(?:done|completed?|finished|closed)\b/, 'done'],
];

const REASON_RE = /\s*[,;:\-—]*\s*\b(?:because(?:\s+of)?|since|due to|reason(?:\s+being|\s+is)?|saying|with\s+(?:the\s+)?(?:comment|note|remark|reason|message)|comment|remarks?|note)\b\s*[:\-—]?\s*(.+)$/i;

const PRONOUN_ONLY = /^(?:it|this|that|these|those|them|its|this one|that one|the same)$/i;
const EDGE = new Set([
  'a', 'an', 'the', 'my', 'our', 'his', 'her', 'their', 'this', 'that', 'its', 'it', 'of', 'for', 'to', 'as', 'on', 'in',
  'and', 'with', 'from', 'please', 'pending', 'new', 'all', 'every', 'request', 'requests', 'called', 'named', 'titled', 'about',
  'status', 'by', 'at', 'is', 'be', 'so', 'now', 'also', 'up',
]);
const OBJECT_WORDS = /\b(?:tasks?|to-?dos?|goals?|projects?|okrs?|leaves?|leave requests?|reviews?)\b/gi;
const FIELD_WORDS = /\b(?:due\s+date|deadline|target\s+date|end\s+date|completion\s+date|date|progress|priority|status|timeline)\b(?:\s+(?:of|for|on))?/gi;

/** Blank out matched spans while keeping the original casing of the rest. */
function makeCutter(text) {
  const lower = text.toLowerCase();
  const spans = [];
  return {
    lower,
    cut(fragment) {
      if (!fragment) return;
      const at = lower.indexOf(fragment.toLowerCase());
      if (at >= 0) spans.push([at, at + fragment.length]);
    },
    cutAt(index, length) { spans.push([index, index + length]); },
    rest() {
      let out = '';
      let pos = 0;
      for (const [s, e] of [...spans].sort((a, b) => a[0] - b[0])) {
        if (s > pos) out += text.slice(pos, s);
        out += ' ';
        pos = Math.max(pos, e);
      }
      return (out + text.slice(pos)).replace(/\s+/g, ' ').trim();
    },
  };
}

/** Trim filler words and punctuation from both ends of a phrase. */
export function trimEdges(phrase) {
  const words = String(phrase || '').replace(/[“”]/g, '"').replace(/^["\s,;:.\-—]+|["\s,;:.?!\-—]+$/g, '').split(/\s+/).filter(Boolean);
  while (words.length && EDGE.has(words[0].toLowerCase().replace(/[^a-z]/g, ''))) words.shift();
  while (words.length && EDGE.has(words[words.length - 1].toLowerCase().replace(/[^a-z'’]/g, '').replace(/['’]s$/, ''))) words.pop();
  return words.join(' ').replace(/^["\s,;:.\-—]+|["\s,;:.?!\-—]+$/g, '').trim();
}

/**
 * @returns {null | {
 *   verb, object, wfh, all, status, progress, priority, date, shift, reason,
 *   quoted, phrase, pronoun, text
 * }}
 */
export function detectCommand(raw, clock) {
  const text = String(raw || '').replace(/[’]/g, "'").replace(/\s+/g, ' ').trim().replace(/[?.!]+$/, '');
  if (!text || text.length > 400) return null;
  const lead = text.match(LEAD_RE)?.[0] || '';
  const body = text.slice(lead.length);
  const head = body.toLowerCase();

  let verb = null;
  let implied = null;
  let verbLen = 0;
  for (const [re, v, s] of VERBS) {
    const m = head.match(re);
    if (m) {
      verb = v; implied = s || null;
      // "create a task …" keeps "task" for object detection; only the verb word is consumed.
      verbLen = v === 'create' ? m[0].match(/^\S+(?:\s?up|\s?off)?/)[0].length : m[0].length;
      break;
    }
  }
  if (!verb) return null;
  // "thank you", "thanks a lot" are small talk, not appreciation.
  if (verb === 'appreciate' && /^thank\s+(?:you|u|so|a lot|very)\b/.test(head)) return null;
  // "update me on…", "give me…", "set me up…" are requests for information.
  if (/^\S+\s+(?:me|us)\b/.test(head) && !['approve', 'reject', 'leave'].includes(verb)) return null;

  const tail = body.slice(verbLen).trim();
  const cutter = makeCutter(tail);
  const lower = cutter.lower;

  let object = null;
  for (const [re, o] of OBJECTS) if (re.test(lower)) { object = o; break; }
  if (verb === 'create' && !object) object = /\b(?:goal|project|okr)\b/.test(head) ? 'goal' : 'task';

  // A quoted phrase is a record name or a title, exactly as typed.
  const quotedMatch = tail.match(/["“]([^"”]{2,160})["”]/);
  const quoted = quotedMatch ? quotedMatch[1].trim() : null;
  if (quotedMatch) cutter.cutAt(quotedMatch.index, quotedMatch[0].length);

  let reason = null;
  if (verb === 'reject' || verb === 'approve') {
    const r = tail.match(REASON_RE);
    if (r && r[1].trim().length >= 2) {
      reason = r[1].trim();
      cutter.cutAt(r.index, r[0].length);
    }
  }

  let progress = null;
  const pm = lower.match(/\b(?:progress\s*(?:to|at|=|:|as|of)?\s*)?(?:to\s+|at\s+)?(\d{1,3})\s*(?:%|percent\b|pc\b)(?:\s*(?:done|complete|completed|progress))?/);
  if (pm && Number(pm[1]) <= 100) {
    progress = Number(pm[1]);
    cutter.cutAt(pm.index, pm[0].length);
  }

  let priority = null;
  if (/\bpriority\b|\burgent\b/.test(lower)) {
    const lv = lower.match(/\b(?:(?:to|as|at|with|set)\s+)?(?:a\s+)?(critical|urgent|high|medium|normal|low)\b(?:[\s-]+priority)?/);
    if (lv) {
      priority = LEVELS[lv[1]];
      cutter.cutAt(lv.index, lv[0].length);
    }
  }

  let status = implied;
  if (verb === 'update' || verb === 'reassign') {
    const afterProgress = progress == null ? lower : lower.replace(pm[0], ' '.repeat(pm[0].length));
    for (const [re, s] of STATUSES) {
      const m = afterProgress.match(re);
      if (m) { status = status || s; cutter.cutAt(m.index, m[0].length); break; }
    }
  }

  let date = null;
  let shift = null;
  // Leave reads date *ranges* itself (selfService.js); "for 3 days" there is a length, not a shift.
  if (!['approve', 'reject', 'message', 'appreciate', 'leave', 'cancelleave', 'selfappraisal', 'givefeedback', 'sign', 'readall', 'comment'].includes(verb)) {
    shift = parseShift(lower);
    if (shift) cutter.cut(shift.text);
    else {
      date = parseDate(lower, clock);
      if (date) cutter.cut(date.text);
    }
  }

  const all = /\b(?:all|every|everything|each|everyone's|everyones|bulk)\b/.test(lower)
    || (object === 'leave' && /\b(?:leaves|requests)\b/.test(lower) && !/\b\w+'s\b/.test(lower));
  const wfh = /\b(?:wfh|work from home)\b/.test(lower);

  const rest = cutter.rest()
    .replace(/\b(?:and\s+)?(?:assign(?:ed)?|give|allocate)(?:\s+(?:it|this))?\s+to\b/gi, ' ')
    .replace(FIELD_WORDS, ' ')
    .replace(/\s+/g, ' ');
  const phrase = trimEdges(verb === 'create' ? rest.replace(/^\s*(?:a|an|the|new|one)?\s*(?:new\s+)?(?:tasks?|to-?dos?|goals?|projects?|okrs?)\b\s*(?:called|named|titled|to|for|about|:|-)?/i, ' ') : rest.replace(OBJECT_WORDS, ' '));
  const pronoun = !phrase || PRONOUN_ONLY.test(phrase) || /\b(?:it|this|that|them)\b/i.test(tail) && phrase.split(' ').length <= 1;

  return {
    verb,
    object,
    wfh,
    all,
    status,
    progress,
    priority,
    date,
    shift,
    reason,
    quoted,
    phrase: PRONOUN_ONLY.test(phrase) ? '' : phrase,
    pronoun,
    text: tail,
  };
}

/** Remove people's names (and the "for/to/and" in front of them) from a phrase. */
export function stripNames(phrase, people) {
  let out = ` ${phrase} `;
  for (const p of people) {
    const parts = [p.label, ...String(p.label || '').split(/\s+/).filter((w) => w.length >= 3)];
    for (const part of parts) {
      out = out.replace(new RegExp(`\\s(?:(?:and|&|,)\\s+)?(?:(?:for|to|with|by|from|of)\\s+)?@?${escapeRe(part)}(?:'s)?(?=[\\s,.;:]|$)`, 'gi'), ' ');
    }
  }
  return trimEdges(out.replace(/\s+/g, ' '));
}
