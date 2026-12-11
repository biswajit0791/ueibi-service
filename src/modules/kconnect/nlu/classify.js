/**
 * Intent classification.
 *
 * Each intent is a small scoring function over the parsed question (concepts,
 * time window, name phrase) and `hints` resolved from data the engine already
 * holds (a recognised colleague, an explicit #goal pick, the previous answer).
 * Scores are 0..1; the engine answers the top intent and offers the runners-up
 * as "did you mean" chips when the margin is thin.
 *
 * Pure: unit-tested in tests/unit/kconnect.nlu.test.js.
 */
import { has, hasAll } from './parse.js';

export const DOMAIN = ['teamlist', 'goal', 'task', 'milestone', 'leave', 'wfh', 'approval', 'onboarding', 'exit', 'appraisal', 'policy', 'sales', 'support', 'risk', 'load', 'insight', 'blocked', 'onleave', 'perform', 'free', 'deliver', 'forecast', 'portfolio', 'newwork',
  'cxo', 'feedback', 'oneonone', 'profile', 'dispute', 'event', 'appreciate', 'achievement', 'training', 'follow', 'reportcat', 'params'];
const noDomain = (q) => !has(q, ...DOMAIN);

/**
 * hints: {
 *   ref: 'goal' | 'task' | 'policy' | null    explicit pick from the # menu
 *   person: boolean                            a visible colleague was named / @-picked
 *   context: 'goal' | 'task' | 'person' | null the previous answer's subject
 * }
 */
const INTENTS = [
  {
    id: 'smalltalk.greeting',
    score: (q) => (has(q, 'hello') ? (q.wordCount <= 4 && noDomain(q) ? 0.95 : 0.2) : 0),
  },
  {
    id: 'smalltalk.thanks',
    score: (q) => (has(q, 'thanks') && q.wordCount <= 5 && noDomain(q) && !has(q, 'update', 'whatsnew') ? 0.95 : 0),
  },
  {
    id: 'help',
    score: (q) => (has(q, 'help') ? (noDomain(q) ? 0.92 : 0.45) : 0),
  },
  {
    id: 'comingsoon',
    score: (q) => (has(q, 'sales', 'support', 'reminder') ? 0.9 : 0),
  },
  {
    id: 'digest',
    score: (q) => {
      if (has(q, 'whatsnew')) return noDomain(q) ? 0.96 : 0.55;
      if (has(q, 'update') && noDomain(q) && !q.phrase && !has(q, 'team')) return has(q, 'me', 'today') ? 0.8 : 0.62;
      if (has(q, 'today') && noDomain(q) && !q.phrase && q.wordCount <= 6) return 0.6;
      return 0;
    },
  },
  {
    id: 'entity.detail',
    score: (q, h) => {
      if (h.ref === 'goal' || h.ref === 'task') {
        const narrower = has(q, 'blocked', 'milestone') || (h.ref === 'goal' && has(q, 'task') && !has(q, 'update'));
        return narrower ? 0.5 : 0.92;
      }
      if (h.ref === 'policy') return 0;
      const subjecty = q.phrase && q.phraseSource !== 'residual' ? 0.15 : 0;
      if (q.phrase && !h.person && has(q, 'goal', 'task', 'update')) {
        if (has(q, 'leave', 'wfh', 'policy', 'appraisal', 'onboarding', 'exit', 'approval', 'blocked', 'milestone', 'team', 'load', 'risk')) return 0.35;
        return 0.72 + subjecty;
      }
      if (q.pronoun && (h.context === 'goal' || h.context === 'task') && has(q, 'update', 'forecast') && !has(q, 'blocked', 'milestone', 'task')) return 0.8;
      // "when will the CRM migration be done?" — a forecast about one named thing.
      if (q.phrase && !h.person && has(q, 'forecast', 'deliver') && !has(q, 'team', 'free', 'perform', 'who')) return 0.66 + subjecty;
      return 0;
    },
  },
  {
    id: 'person.summary',
    score: (q, h) => (h.person && noDomain(q) && !has(q, 'hello', 'thanks', 'help', 'whatsnew') ? 0.86 : 0),
  },
  {
    id: 'goal.list',
    score: (q, h) => {
      if (!has(q, 'goal') || h.ref) return 0;
      if (has(q, 'department') || has(q, 'insight') || has(q, 'deliver', 'forecast', 'portfolio')) return 0.4;
      if (has(q, 'howmany', 'active') && !has(q, 'me')) return 0.5;
      if (q.phrase && !h.person && (q.phraseSource !== 'residual' || has(q, 'update'))) return 0.45;
      return has(q, 'overdue', 'risk', 'pending', 'completed', 'team', 'me', 'update') ? 0.82 : 0.75;
    },
  },
  {
    id: 'task.list',
    score: (q, h) => {
      if (has(q, 'blocked', 'milestone', 'load', 'risk')) return 0.3;
      if (h.ref) return h.ref === 'goal' && has(q, 'task') ? 0.93 : 0;
      const timed = Boolean(q.timeKey) || has(q, 'overdue');
      if (has(q, 'task')) {
        if (q.phrase && !h.person && !timed && (q.phraseSource !== 'residual' || has(q, 'update'))) return 0.45;
        return timed || h.person || has(q, 'pending', 'me', 'completed') ? 0.88 : 0.78;
      }
      if (has(q, 'due') || (has(q, 'overdue') && !has(q, 'goal'))) return 0.8;
      if (q.pronoun && h.context === 'goal' && has(q, 'task')) return 0.85;
      return 0;
    },
  },
  {
    id: 'task.blocked',
    score: (q) => (has(q, 'blocked') ? 0.88 : 0),
  },
  {
    id: 'milestone.upcoming',
    score: (q) => (has(q, 'milestone') ? 0.88 : 0),
  },
  {
    id: 'team.load',
    score: (q) => {
      if (has(q, 'load')) return 0.88;
      if (has(q, 'team') && has(q, 'task') && has(q, 'pending', 'who')) return 0.86;
      if (has(q, 'who') && has(q, 'pending') && has(q, 'task')) return 0.8;
      return 0;
    },
  },
  {
    id: 'team.risk',
    score: (q) => (has(q, 'risk') ? 0.9 : 0),
  },
  {
    id: 'team.onleave',
    score: (q) => {
      if (has(q, 'onleave')) return 0.93;
      if (has(q, 'who') && has(q, 'leave', 'wfh') && !has(q, 'balance', 'pending', 'approval')) return 0.86;
      if (has(q, 'team') && has(q, 'leave') && (q.timeKey || has(q, 'today'))) return 0.82;
      return 0;
    },
  },
  {
    id: 'leave.balance',
    score: (q) => {
      if (!has(q, 'leave', 'wfh')) return 0;
      if (has(q, 'balance') || has(q, 'howmany')) return 0.95;
      if (has(q, 'apply', 'request', 'approval', 'team', 'who', 'onleave', 'policy')) return 0.3;
      return 0.6;
    },
  },
  {
    id: 'leave.requests',
    score: (q) => (has(q, 'leave', 'wfh') && has(q, 'request', 'update') && !has(q, 'approval', 'apply', 'balance', 'team') ? 0.84 : 0),
  },
  {
    id: 'leave.apply',
    score: (q) => (has(q, 'leave', 'wfh') && has(q, 'apply') ? 0.92 : 0),
  },
  {
    id: 'approvals',
    score: (q) => {
      if (has(q, 'approval')) return has(q, 'policy') ? 0.4 : 0.9;
      if (has(q, 'mine') || (has(q, 'pending') && has(q, 'me') && noDomain(q))) return 0.75;
      return 0;
    },
  },
  {
    id: 'onboarding',
    score: (q) => (has(q, 'onboarding') ? 0.92 : 0),
  },
  {
    id: 'exit',
    score: (q) => (has(q, 'exit') ? 0.92 : 0),
  },
  {
    id: 'appraisal',
    score: (q) => {
      if (!has(q, 'appraisal')) return 0;
      if (has(q, 'self') && (has(q, 'who', 'team', 'pending') || has(q, 'howmany'))) return 0.5;
      return 0.86;
    },
  },
  {
    id: 'appraisal.pendingSelf',
    score: (q) => {
      if (!has(q, 'appraisal')) return 0;
      if (has(q, 'who', 'team', 'howmany') && has(q, 'self', 'pending')) return 0.9;
      if (hasAll(q, 'self', 'pending') && !has(q, 'me')) return 0.85;
      return 0;
    },
  },
  {
    id: 'policy.pending',
    score: (q) => (has(q, 'policy') && has(q, 'pending', 'accept', 'approval', 'mine') ? 0.92 : 0),
  },
  {
    id: 'policy.find',
    score: (q, h) => (h.ref === 'policy' ? 0.95 : has(q, 'policy') ? 0.84 : 0),
  },
  {
    id: 'insights.highlights',
    score: (q) => (has(q, 'insight') && !has(q, 'department') ? 0.84 : 0),
  },
  /* ── Engagement: CXO Connect, 360 feedback, 1:1s, profile, disputes, Hub, records ── */
  {
    id: 'cxo.inbox',
    score: (q) => (has(q, 'cxo') ? 0.92 : 0),
  },
  {
    id: 'feedback.mine',
    score: (q, h) => (has(q, 'feedback') && !has(q, 'cxo') ? (h.person && !has(q, 'me') ? 0.5 : 0.9) : 0),
  },
  {
    id: 'feedback.person',
    score: (q, h) => (has(q, 'feedback') && h.person && !has(q, 'cxo') ? 0.93 : 0),
  },
  {
    id: 'oneonone.list',
    score: (q) => {
      if (!has(q, 'oneonone')) return 0;
      // "meeting" alone is weak: it could be anything on a calendar.
      return q.tokens.includes('_oneonone') ? 0.92 : 0.55;
    },
  },
  {
    id: 'profile.requests',
    score: (q) => (has(q, 'profile') ? (has(q, 'request', 'approval', 'pending', 'update') ? 0.93 : 0.6) : 0),
  },
  {
    id: 'dispute.list',
    score: (q) => (has(q, 'dispute') ? 0.9 : 0),
  },
  {
    id: 'hub.events',
    score: (q) => (has(q, 'event') && !has(q, 'leave', 'onleave') ? 0.86 : 0),
  },
  {
    id: 'person.records',
    score: (q) => (has(q, 'achievement', 'training') ? 0.87 : 0),
  },
  {
    id: 'follow.list',
    score: (q) => (has(q, 'follow') ? 0.88 : 0),
  },
  {
    id: 'team.members',
    score: (q) => (has(q, 'teamlist') ? 0.94 : 0),
  },
  {
    id: 'reports.catalog',
    score: (q) => (has(q, 'reportcat') ? 0.9 : 0),
  },
  {
    id: 'appraisal.parameters',
    score: (q) => (has(q, 'params') ? 0.95 : 0),
  },
  /* ── Analytics: portfolio, delivery, forecasts, performance, capacity ── */
  {
    id: 'project.portfolio',
    score: (q, h) => {
      if (h.ref || h.person) return 0;
      if (!has(q, 'goal')) return has(q, 'portfolio') ? 0.86 : 0;
      if (has(q, 'deliver', 'forecast', 'perform', 'free', 'blocked', 'milestone')) return 0.3;
      const own = has(q, 'me') && !has(q, 'team');
      if (has(q, 'howmany')) return own ? 0.6 : 0.9;
      if (has(q, 'active', 'portfolio', 'insight')) return own ? 0.55 : 0.86;
      return 0;
    },
  },
  {
    id: 'project.delivery',
    score: (q, h) => {
      if (h.ref === 'goal' || h.ref === 'task') return 0;
      const timed = Boolean(q.timeKey || q.horizon);
      if (has(q, 'deliver')) {
        if (has(q, 'perform', 'free')) return 0.4;
        return q.phrase && q.phraseSource !== 'residual' && !timed ? 0.5 : 0.9;
      }
      if (has(q, 'goal') && timed && has(q, 'due', 'completed')) return 0.88;
      if (has(q, 'goal') && timed && !has(q, 'overdue', 'risk', 'pending', 'me')) return 0.8;
      return 0;
    },
  },
  {
    id: 'project.forecast',
    score: (q, h) => {
      if (!has(q, 'forecast') || h.ref || h.person) return 0;
      if (has(q, 'free', 'perform')) return 0.3;
      if (q.phrase && !has(q, 'goal', 'task', 'team')) return 0.45; // a named thing → entity detail
      return has(q, 'goal', 'deliver', 'overdue', 'task', 'risk') ? 0.9 : 0.7;
    },
  },
  {
    id: 'team.performance',
    score: (q, h) => {
      const ranked = has(q, 'rank') && (has(q, 'who', 'team') || h.person);
      if (!has(q, 'perform') && !ranked) return 0;
      if (has(q, 'appraisal')) return 0.3;
      if (has(q, 'free', 'deliver', 'newwork')) return 0.4;
      // "summarize this month's performance" is the monthly highlights card.
      if (has(q, 'insight') && !has(q, 'who', 'rank', 'team', 'me') && !h.person) return 0.3;
      if (has(q, 'goal') && !has(q, 'who', 'team', 'rank') && !h.person) return 0.5;
      return 0.9;
    },
  },
  {
    id: 'team.availability',
    score: (q) => {
      if (has(q, 'free')) return has(q, 'leave', 'wfh') && !has(q, 'who') ? 0.3 : 0.93;
      if (has(q, 'newwork') && has(q, 'who', 'team', 'load')) return 0.9;
      if (has(q, 'load') && (q.horizon || has(q, 'forecast', 'newwork'))) return 0.9;
      return 0;
    },
  },
  {
    id: 'insights.delayedByDept',
    score: (q) => {
      if (!has(q, 'department')) return 0;
      if (has(q, 'goal', 'overdue', 'risk', 'insight')) return 0.92;
      return 0.6;
    },
  },
];

/**
 * Rank every intent for the question. Ties keep declaration order, which lists
 * specific intents after generic ones only where the scores already separate them.
 */
export function classify(q, hints = {}) {
  const h = { ref: null, person: false, context: null, ...hints };
  const ranked = [];
  for (const intent of INTENTS) {
    const score = intent.score(q, h);
    if (score > 0) ranked.push({ id: intent.id, score: Math.round(score * 100) / 100 });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

export const INTENT_IDS = INTENTS.map((i) => i.id);
