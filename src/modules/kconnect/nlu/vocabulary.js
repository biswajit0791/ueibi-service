/**
 * The assistant's vocabulary.
 *
 * Words map to *concepts*; intents are scored on concepts, never on raw words,
 * so "project", "initiative" and "OKR" all mean `goal`, and "WFH", "remote"
 * and "work from home" all mean `wfh`. Extend these tables to teach the
 * assistant new phrasings — no code change needed.
 */

/** Multi-word phrases, rewritten before tokenising. Order matters (longest first). */
export const PHRASES = [
  // Forecasting, delivery, performance and capacity (analytics)
  [/\b(will|would|going to|likely to|expected to|gonna) (be )?(late|delayed|slip|slipping|miss|overrun)\b|\bwill slip\b|\blikely (late|to slip)\b/g, ' _forecast overdue '],
  [/\bwhen will\b|\bby when\b/g, ' _forecast '],
  [/\bwho (will be|would be|is|are|'s|can be|might be|gets?) (free|available|idle)\b|\b(free|available) (for|to take)\b|\btake (up|on) (new|more|extra|additional)\b|\b(has|have|with) (bandwidth|capacity|room|spare time)\b|\bspare (time|capacity|bandwidth)\b|\bon (the )?bench\b/g, ' who _free '],
  [/\b(new|more|extra|additional) (work|tasks?|projects?|assignments?)\b/g, ' _newwork '],
  [/\bin progress\b|\bon ?going\b|\bunder ?way\b|\bin flight\b/g, ' _active '],
  [/\bgo(ing)? ?live\b|\broll ?out\b/g, ' deliver '],
  [/\b(best|top|star|strongest|highest|good|great) performers?\b|\bperforming (well|better|best|great|good|strongly)\b|\bdoing (well|great|best)\b/g, ' _perform _rank _best '],
  [/\b(poor|low|lowest|worst|weak|weakest|bad) performers?\b|\bperforming (poor(ly)?|badly|worse|worst|low|weakly)\b|\bunder ?perform(ing|ers?|ance)?\b|\bnot performing\b|\bneeds? (support|improvement)\b|\bstruggling\b/g, ' _perform _rank _worst '],
  [/\bwhat'?s new\b|\bwhat is new\b|\bwhat did i miss\b|\bany updates? for me\b|\bcatch me up\b|\bmy day\b|\bbrief me\b|\bwhat'?s up\b/g, ' _whatsnew '],
  // Engagement modules: CXO Connect, 360 feedback, 1:1s, profile, Hub, reports
  [/\bcxo(?:[- ]?connect)?\b|\b(?:messages?|notes?|tickets?|concerns?|suggestions?|questions?|feedback) (?:to|for|with) (?:the )?(?:leadership|management|cxos?|ceo|cmd|md|founders?|top management)\b|\b(?:write|talk|speak|reach out) to (?:the )?(?:leadership|management|ceo|cmd|founders?)\b|\bleadership (?:inbox|messages?|tickets?)\b/g, ' _cxo '],
  [/\b(?:one[- ]?on[- ]?ones?|1[:-]1s?|1 1s?|1 ?on ?1s?|1o1s?|one[- ]to[- ]ones?|check[- ]?ins?)\b/g, ' _oneonone '],
  [/\b360(?:[- ]degree)?(?: feedback)?\b|\bpeer (?:feedback|reviews?|nominations?)\b/g, ' _feedback '],
  [/\bprofile (?:change|update|edit)s?(?: requests?)?\b|\bchange requests?\b/g, ' _profile request '],
  [/\b(?:analytics|mis) reports?\b|\breports? (?:catalog(?:ue)?|screen|section|module)\b|\b(?:export|download) (?:a |the )?reports?\b|\bcompany reports?\b|\b(?:which|what) reports? (?:can|could|do|may|should) (?:i|we) (?:run|see|access|view|download|export|use|get|have)\b|\breports? (?:i|we) can (?:run|see|access|view|download)\b/g, ' _reportcat '],
  [/\bappraisal (?:parameters?|criteria|kras?|metrics)\b|\b(?:rating|review|evaluation) (?:parameters?|criteria)\b|\bwhat am i (?:rated|evaluated|judged) on\b/g, ' appraisal _params '],
  // "who is in my team", "who reports to me", "my direct reports" — the roster, not a report document.
  [/\bwho (?:is|are|all are|all is) (?:in|on|part of|under) my (?:team|department|dept)\b|\bwho (?:all )?(?:reports?|works?) (?:to|under|for) me\b|\bmy (?:direct )?(?:reports|reportees|subordinates|team members|teammates|juniors)\b|\b(?:list|show|see|view)(?: me)?(?: all)? (?:of )?my (?:whole |entire )?team\s*$|\bmembers of my team\b|\bmy team (?:members|list|roster|size)\b|\bhow many (?:people|members|employees) (?:are )?(?:in|on|under) my team\b|\bwho is my (?:team|reportee)s?\b/g, ' _teamlist '],
  [/\b(?:what|which) am i following\b|\bi(?:'m| am) following\b|\bmy (?:followed|watched|watchlist)\b/g, ' _follow '],
  [/\bwhat can you do\b|\bhow (do|does) (this|it|you) work\b|\bwhat do you do\b/g, ' help '],
  [/\bgood (morning|afternoon|evening|day)\b/g, ' hello '],
  [/\bthank(s| you)\b|\bthanks a lot\b/g, ' thanks '],
  [/\bwork(ing)? from home\b/g, ' wfh '],
  [/\btime off\b|\bdays? off\b/g, ' leave '],
  [/\bon leave\b|\bout of (the )?office\b|\bon vacation\b|\bnot in office\b/g, ' _onleave '],
  [/\bnew (joiners?|joinees?|hires?|employees?|recruits?)\b/g, ' onboarding '],
  [/\bnotice period\b|\blast working day\b|\bfull and final\b|\bf ?& ?f\b|\bexit process\b/g, ' exit '],
  [/\bself[- ]?(appraisals?|reviews?|assessments?)\b/g, ' appraisal _self '],
  [/\bperformance (reviews?|appraisals?)\b/g, ' appraisal '],
  [/\bwaiting (on|for)\b|\bdepends? on\b|\bheld up\b|\bholding (up )?(my|our|the)\b/g, ' blocked '],
  [/\bat risk\b|\bred flags?\b|\bgoing off track\b|\boff track\b/g, ' risk '],
  [/\b(pending|waiting) (with|on|for) me\b|\bawaiting (my|me)\b|\bneeds? my (approval|action|sign ?off)\b|\bfor my approval\b|\bto approve\b/g, ' approval _mine '],
  [/\bhigh pending\b|\bmost (pending|tasks|work)\b|\bwho is (busy|overloaded)\b/g, ' load '],
  [/\bthis week\b/g, ' _thisweek '],
  [/\bnext week\b/g, ' _nextweek '],
  [/\bthis month\b/g, ' _thismonth '],
  [/\bhow many\b|\bhow much\b|\bnumber of\b|\bcount of\b|\btotal (no\.? of |number of )?/g, ' _howmany '],
  [/\bremind me\b/g, ' reminder '],
  [/\bby department\b|\bacross departments?\b|\bdepartment wise\b|\bdept wise\b/g, ' department '],
];

/** Single words → concept. */
const WORD_TABLE = {
  goal: ['goal', 'goals', 'project', 'projects', 'initiative', 'initiatives', 'objective', 'objectives', 'okr', 'okrs', 'kra', 'kras'],
  task: ['task', 'tasks', 'todo', 'todos', 'deliverable', 'deliverables', 'assignment', 'assignments', 'work'],
  milestone: ['milestone', 'milestones', 'checkpoint', 'checkpoints'],
  due: ['due', 'deadline', 'deadlines', 'upcoming'],
  overdue: ['overdue', 'late', 'delayed', 'delay', 'delays', 'slipping', 'slip', 'slips', 'slipped', 'behind', 'missed', 'lagging'],
  blocked: ['blocked', 'blocking', 'blocker', 'blockers', 'dependency', 'dependencies', 'dependent', 'stuck'],
  leave: ['leave', 'leaves', 'vacation', 'pto', 'holiday', 'casual', 'sick', 'earned', 'privilege'],
  wfh: ['wfh', 'remote'],
  balance: ['balance', 'balances', 'remaining', 'left', 'available', 'quota', 'entitlement'],
  approval: ['approval', 'approvals', 'approve', 'approving', 'signoff', 'sanction'],
  pending: ['pending', 'outstanding', 'open', 'unfinished', 'incomplete'],
  request: ['request', 'requests', 'application', 'applications', 'applied'],
  apply: ['apply', 'applying', 'book', 'raise'],
  team: ['team', 'teams', 'reportee', 'reportees', 'reports', 'subordinates', 'directs', 'squad', 'members', 'member', 'everyone', 'people', 'staff', 'resources', 'resource', 'employees', 'colleagues'],
  onboarding: ['onboarding', 'onboard', 'joiner', 'joiners', 'joinee', 'joinees', 'induction'],
  exit: ['exit', 'exits', 'offboarding', 'offboard', 'resignation', 'resignations', 'resigned', 'resign', 'relieving', 'clearance', 'clearances', 'fnf', 'separation'],
  appraisal: ['appraisal', 'appraisals', 'apprisal', 'review', 'reviews', 'rating', 'ratings', 'increment', 'hike'],
  policy: ['policy', 'policies', 'guideline', 'guidelines', 'handbook', 'sop', 'sops', 'rulebook', 'rule', 'rules'],
  accept: ['accept', 'accepted', 'acknowledge', 'acknowledged', 'sign', 'signed', 'unsigned', 'acceptance'],
  update: ['update', 'updates', 'status', 'progress', 'latest', 'news', 'happening', 'going', 'where', 'track'],
  me: ['me', 'my', 'mine', 'i', 'myself', 'im'],
  today: ['today', 'tonight', 'now'],
  tomorrow: ['tomorrow', 'tmrw', 'tmr'],
  risk: ['risk', 'risks', 'risky', 'concern', 'concerns', 'issue', 'issues', 'problem', 'problems', 'escalate'],
  load: ['workload', 'load', 'busy', 'busiest', 'overloaded', 'capacity', 'bandwidth'],
  department: ['department', 'departments', 'dept', 'depts', 'division', 'divisions'],
  insight: ['insight', 'insights', 'highlight', 'highlights', 'summary', 'summarize', 'summarise', 'overview', 'metrics', 'stats', 'statistics', 'analytics', 'dashboard', 'snapshot'],
  perform: ['perform', 'performs', 'performing', 'performance', 'performer', 'performers', 'performed', 'productivity', 'productive', 'efficiency', 'efficient', 'scorecard'],
  rank: ['best', 'top', 'better', 'worst', 'worse', 'poor', 'poorly', 'weakest', 'strongest', 'star', 'stars', 'rank', 'ranking', 'rankings', 'leaderboard', 'compare', 'comparison', 'lowest', 'highest'],
  free: ['free', 'idle', 'bench', 'availability', 'spare', 'freed', 'unoccupied', 'underutilized', 'underutilised', 'underloaded'],
  deliver: ['deliver', 'delivering', 'delivery', 'deliveries', 'ship', 'shipping', 'release', 'releases', 'releasing', 'launch', 'launches', 'launching', 'golive', 'handover', 'rollout'],
  forecast: ['forecast', 'forecasts', 'predict', 'prediction', 'predictions', 'predicted', 'projection', 'projections', 'eta', 'etas', 'estimate', 'estimated', 'expected', 'likely', 'outlook'],
  active: ['ongoing', 'active', 'running', 'live', 'wip', 'inflight', 'progressing'],
  portfolio: ['portfolio', 'portfolios'],
  hello: ['hi', 'hello', 'hey', 'hola', 'namaste', 'greetings', 'yo'],
  thanks: ['thanks', 'thx', 'ty', 'cheers', 'great', 'awesome', 'perfect', 'cool', 'nice', 'ok', 'okay'],
  help: ['help', 'commands', 'options', 'capabilities', 'menu', 'guide'],
  who: ['who', 'whom', 'whose', 'which'],
  sales: ['sales', 'revenue', 'target', 'targets', 'kpi', 'kpis', 'renewal', 'renewals', 'deal', 'deals', 'pipeline', 'lead', 'leads', 'quota'],
  support: ['support', 'ticket', 'tickets', 'sla', 'slas', 'csat', 'escalation', 'escalations', 'helpdesk'],
  reminder: ['reminder', 'reminders', 'remind', 'alarm'],
  cxo: ['cxo', 'cxos'],
  feedback: ['feedback', 'feedbacks', 'nomination', 'nominations', 'nominated', 'peers'],
  oneonone: ['meeting', 'meetings'],
  profile: ['profile', 'profiles'],
  dispute: ['dispute', 'disputes', 'disputed', 'grievance', 'grievances', 'complaint', 'complaints'],
  event: ['event', 'events', 'celebration', 'celebrations', 'townhall', 'offsite', 'hub', 'party', 'outing'],
  appreciate: ['appreciate', 'appreciation', 'appreciations', 'kudos', 'shoutout', 'shoutouts', 'praise', 'recognition', 'recognise', 'recognize'],
  achievement: ['achievement', 'achievements', 'award', 'awards', 'accomplishment', 'accomplishments'],
  training: ['training', 'trainings', 'course', 'courses', 'certification', 'certifications', 'learning'],
  follow: ['follow', 'following', 'followed', 'watchlist'],
  completed: ['completed', 'complete', 'finished', 'closed', 'done', 'delivered', 'achieved'],
};

/** Pronouns that point back at the previous answer ("what's blocking it?"). */
export const PRONOUNS = new Set(['it', 'its', 'this', 'that', 'them', 'those', 'same', 'there']);

/** Words that never form part of a record name. */
export const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'for', 'on', 'in', 'to', 'at', 'by', 'with', 'about', 'regarding', 're', 'and', 'or',
  'is', 'are', 'was', 'were', 'be', 'been', 'am', 'do', 'does', 'did', 'has', 'have', 'had', 'can', 'could',
  'would', 'should', 'will', 'shall', 'may', 'might', 'please', 'pls', 'plz', 'kindly', 'tell', 'show', 'give',
  'get', 'list', 'find', 'see', 'check', 'let', 'know', 'want', 'need', 'any', 'all', 'some', 'what', 'whats',
  'how', 'hows', 'when', 'why', 'there', 'here', 'quick', 'current', 'currently', 'us', 'we', 'our', 'you',
  'your', 'his', 'her', 'their', 'them', 'they', 'he', 'she', 'it', 'its', 'this', 'that', 'these', 'those',
  'up', 'so', 'far', 'yet', 'still', 'just', 'also', 'more', 'than', 'about', 'detail', 'details', 'info',
  'information', 'whole', 'entire', 'from', 'into', 'over', 'per', 's', 'name', 'named', 'called',
  'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'yesterday', 'morning', 'evening', 'pm', 'am',
  'next', 'coming', 'within', 'last', 'past', 'fortnight', 'working', 'business', 'take', 'taking', 'room', 'well', 'good',
  'bad', 'great', 'under', 'new', 'more', 'extra', 'additional', 'going', 'gonna', 'someone', 'somebody', 'anyone', 'one',
  'most', 'least', 'right', 'among',
]);

const WORDS = new Map();
for (const [concept, words] of Object.entries(WORD_TABLE)) {
  for (const w of words) if (!WORDS.has(w)) WORDS.set(w, concept);
}

/** Vocabulary words long enough to be worth typo-matching. */
const FUZZY_CANDIDATES = [...WORDS.keys()].filter((w) => w.length >= 5);

export function lookupWord(word) {
  return WORDS.get(word);
}

export function fuzzyCandidates() {
  return FUZZY_CANDIDATES;
}

export function isVocabularyWord(word) {
  return WORDS.has(word);
}
