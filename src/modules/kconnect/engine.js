/**
 * K-Connect engine: question in, answer out.
 *
 *   parse → resolve references (picked records, named colleagues, "it")
 *         → classify (rules) ⊕ learned model → dispatch to a resolver
 *         → shape the response → observe (self-learning, fire-and-forget)
 *
 * Every reference from the client (picked ids, previous-answer context) is
 * re-validated against the caller's scope here; resolvers then AND their
 * queries with that same scope, so nothing outside the caller's permissions
 * can be reached through the assistant.
 *
 * `answer()` is the only entry point the controller uses — a different
 * implementation (for example an LLM-backed one) can replace it without any
 * route or UI change.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '../../lib/prisma.js';
import { parseQuestion } from './nlu/parse.js';
import { classify } from './nlu/classify.js';
import { makeClock } from './lib/clock.js';
import { answer as shape, followUp, noticeCard } from './lib/answer.js';
import { truncate } from './lib/format.js';
import { getScope, getDirectory, canSeePerson, and } from './data/scope.js';
import { getLexicon, applyLexicon } from './data/lexicon.js';
import { searchWork, findPeopleInText, visibleKeys } from './data/search.js';
import { getKnowledge, searchCorpus, topicsFor } from './knowledge/corpus.js';
import { loadWork } from './analytics/load.js';
import { learnProfiles } from './analytics/model.js';
import { kconnectConfig } from './config.js';
import * as work from './resolvers/work.js';
import * as team from './resolvers/team.js';
import * as hr from './resolvers/hr.js';
import * as digestR from './resolvers/digest.js';
import * as talk from './resolvers/conversation.js';
import * as analytics from './resolvers/analytics.js';
import * as engage from './resolvers/engage.js';
import { extractFeatures, nameWordSet } from './learning/features.js';
import { blend } from './learning/model.js';
import * as learner from './learning/learner.js';
import { detectCommand } from './actions/detect.js';
import { planAction } from './actions/plan.js';
import { forgetTenantIndex } from './data/search.js';
import { forgetTenantWork } from './analytics/load.js';

const CONFIDENT = 0.6;
const PLAUSIBLE = 0.4;

const HANDLERS = {
  'smalltalk.greeting': talk.greetingAnswer,
  'smalltalk.thanks': talk.thanksAnswer,
  help: talk.helpAnswer,
  comingsoon: talk.comingSoonAnswer,
  digest: digestR.digest,
  approvals: digestR.approvals,
  'entity.detail': entityDetail,
  'person.summary': team.personSummary,
  'goal.list': work.goalList,
  'task.list': work.taskList,
  'task.blocked': work.blockers,
  'milestone.upcoming': work.milestones,
  'team.load': team.teamLoad,
  'team.risk': team.teamRisk,
  'team.onleave': team.onLeave,
  'insights.highlights': team.highlights,
  'insights.delayedByDept': team.delayedByDepartment,
  'project.portfolio': analytics.portfolio,
  'project.delivery': analytics.delivery,
  'project.forecast': analytics.forecast,
  'team.performance': analytics.performance,
  'team.availability': analytics.availability,
  'leave.balance': hr.leaveBalance,
  'leave.requests': hr.leaveRequests,
  'leave.apply': hr.leaveApply,
  onboarding: hr.onboarding,
  exit: hr.exitStatus,
  appraisal: hr.appraisalStatus,
  'appraisal.pendingSelf': hr.pendingSelfAppraisals,
  'policy.pending': hr.policyPending,
  'policy.find': hr.policyFind,
  'cxo.inbox': engage.cxoInbox,
  'feedback.mine': engage.feedbackMine,
  'feedback.person': engage.feedbackFor,
  'oneonone.list': engage.oneOnOnes,
  'profile.requests': engage.profileRequests,
  'dispute.list': engage.disputes,
  'hub.events': engage.hubEvents,
  'person.records': engage.personRecords,
  'follow.list': engage.following,
  'reports.catalog': engage.reportsCatalog,
  'team.members': team.teamMembers,
  'appraisal.parameters': engage.appraisalParameters,
};

const INTENT_LABELS = {
  'team.members': 'Who is in my team',
  digest: "What's new for me",
  approvals: 'My pending approvals',
  'goal.list': 'My goals',
  'task.list': 'My open tasks',
  'task.blocked': "What's blocking my work",
  'milestone.upcoming': 'Upcoming milestones',
  'team.load': 'Team workload',
  'team.risk': 'Team risk areas',
  'team.onleave': "Who's on leave today",
  'leave.balance': 'My leave balance',
  'leave.requests': 'My leave requests',
  onboarding: 'Onboarding status',
  exit: 'Exit status',
  appraisal: 'My appraisal status',
  'appraisal.pendingSelf': 'Pending self-appraisals',
  'policy.pending': 'Policies to accept',
  'policy.find': 'Show my policies',
  'insights.highlights': "This month's highlights",
  'insights.delayedByDept': 'Delayed goals by department',
  'project.portfolio': 'Ongoing projects overview',
  'project.delivery': 'Projects due next week',
  'project.forecast': 'Which projects will slip?',
  'team.performance': 'Who is performing best?',
  'team.availability': 'Who will be free in the next 15 days?',
  'cxo.inbox': 'CXO Connect messages',
  'feedback.mine': 'My 360 feedback',
  'oneonone.list': 'My upcoming 1:1s',
  'profile.requests': 'Profile change requests',
  'dispute.list': 'Open disputes',
  'hub.events': 'Upcoming company events',
  'person.records': 'My achievements & training',
  'follow.list': "What I'm following",
  'appraisal.parameters': 'What am I rated on?',
};

/** Topics only people leaders can use: never suggested to others. */
const LEADERSHIP_INTENTS = new Set(['team.load', 'team.risk', 'team.onleave', 'team.performance', 'team.availability', 'insights.highlights', 'insights.delayedByDept', 'appraisal.pendingSelf']);

/* ───────────────────── reference resolution ───────────────────── */

async function resolveRef(ctx, ref) {
  if (!ref || typeof ref.id !== 'string') return null;
  const { scope, directory } = ctx;
  switch (ref.type) {
    case 'goal': {
      const g = await prisma.goal.findFirst({ where: and(scope.goalWhere, { id: ref.id }), select: { id: true, title: true } });
      return g ? { type: 'goal', id: g.id, label: g.title } : null;
    }
    case 'task': {
      const t = await prisma.task.findFirst({ where: and(scope.taskWhere, { id: ref.id }), select: { id: true, title: true } });
      return t ? { type: 'task', id: t.id, label: t.title } : null;
    }
    case 'policy':
      // policyFind re-checks publication and assignment before showing anything.
      return { type: 'policy', id: ref.id, label: ref.label || 'Policy' };
    case 'person': {
      const p = directory.byId.get(ref.id);
      return p && p.id !== ctx.user.id && canSeePerson(scope, p.id) ? { type: 'person', id: p.id, label: p.name } : null;
    }
    default:
      return null;
  }
}

async function resolveReferences(ctx, refs, context) {
  const { q, scope } = ctx;
  const resolved = (await Promise.all((refs || []).slice(0, 4).map((r) => resolveRef(ctx, r)))).filter(Boolean);
  ctx.person = resolved.find((r) => r.type === 'person') || null;
  ctx.entity = resolved.find((r) => r.type !== 'person') || null;
  /** A record the person picked or tapped — commands act on it before any name guess. */
  ctx.explicitEntity = ctx.entity;

  if (!ctx.person && q.nameWords.length) {
    const people = await findPeopleInText(scope, q.nameWords, q.text);
    if (people[0] && people[0].score >= 0.7 && (!people[1] || people[0].score - people[1].score >= 0.1 || people[0].score === 1)) {
      ctx.person = people[0];
    } else if (people.length > 1 && people[0].score >= 0.7) {
      ctx.ambiguousPeople = people.filter((p) => p.score >= 0.7).slice(0, 4);
    }
  }

  // "it" / "its" / "that" → the subject of the previous answer, re-validated.
  ctx.contextType = null;
  if (context?.type && context?.id && !ctx.entity && !ctx.person) {
    const prior = await resolveRef(ctx, context);
    if (prior) {
      ctx.contextType = prior.type;
      if (q.pronoun || (!q.phrase && q.wordCount <= 4)) {
        if (prior.type === 'person') ctx.person = prior;
        else ctx.entity = prior;
      }
    }
  }
}

/* ───────────────────────── platform knowledge ───────────────────────── */

/**
 * Goals/tasks whose descriptions, comments or milestones match the question —
 * from the knowledge K-Connect trained on the company's text. Only records the
 * caller may open are considered.
 */
async function knowledgeMatches(ctx, text, limit = 4) {
  const names = nameWordSet(ctx.directory);
  const [model, visible] = await Promise.all([getKnowledge(ctx.user.tenantId, names), visibleKeys(ctx.scope)]);
  return searchCorpus(model, text, visible.keys, { limit, nameWords: names }).map((h) => ({ ...h, label: visible.titles.get(h.key) || '' }));
}

/** A single clear winner, or null. */
function clearWinner(hits, minCoverage) {
  const [a, b] = hits;
  if (!a || a.coverage < minCoverage) return null;
  if (b && b.coverage >= a.coverage - 0.05 && b.score >= a.score * 0.8) return null;
  return a;
}

function explainMatch(result, hit) {
  if (!hit?.matched?.length) return result;
  return { ...result, reply: `${result.reply} (I matched this on ${hit.matched.slice(0, 3).map((m) => `“${m}”`).join(', ')} from what I've learned about this work.)` };
}

/* ───────────────────────── entity detail ───────────────────────── */

async function entityDetail(ctx) {
  const { entity, q, scope } = ctx;
  if (entity?.type === 'goal') return (await work.goalDetail(ctx, entity.id)) || work.notFound(entity.label);
  if (entity?.type === 'task') return (await work.taskDetail(ctx, entity.id)) || work.notFound(entity.label);

  const phrase = q.phrase || q.nameWords.join(' ');
  if (!phrase) return talk.fallbackAnswer(ctx);

  const types = q.concepts.has('goal') && !q.concepts.has('task') ? ['goal']
    : q.concepts.has('task') && !q.concepts.has('goal') ? ['task'] : ['goal', 'task'];
  const matches = await searchWork(scope, phrase, types, 5);
  if (!matches.length) {
    // Not in any title: look through descriptions, comments and milestones.
    const hits = (await knowledgeMatches(ctx, phrase)).filter((h) => types.includes(h.type));
    const hit = clearWinner(hits, 0.6);
    if (hit) return explainMatch((hit.type === 'goal' ? await work.goalDetail(ctx, hit.id) : await work.taskDetail(ctx, hit.id)) || work.notFound(phrase), hit);
    const options = hits.filter((h) => h.coverage >= 0.5).slice(0, 4);
    if (options.length) {
      return shape({
        reply: `No title matches **${truncate(phrase, 40)}**, but these mention it. Which one did you mean?`,
        followUps: options.map((m) => followUp(`${truncate(m.label, 34)} · ${m.type === 'goal' ? 'Goal' : 'Task'}`, `update on ${m.label}`, [{ type: m.type, id: m.id }])),
      });
    }
    return work.notFound(phrase);
  }

  const [best, second] = matches;
  const ambiguous = second && best.score < 0.95 && second.score >= 0.55 && best.score - second.score < 0.08 && best.label !== second.label;
  if (ambiguous) {
    const options = matches.filter((m) => m.score >= 0.55).slice(0, 4);
    return shape({
      reply: `I found ${options.length} matches for **${truncate(phrase, 40)}**. Which one did you mean?`,
      followUps: options.map((m) => followUp(`${truncate(m.label, 34)} · ${m.type === 'goal' ? 'Goal' : 'Task'}`, `update on ${m.label}`, [{ type: m.type, id: m.id }])),
    });
  }
  const detail = best.type === 'goal' ? await work.goalDetail(ctx, best.id) : await work.taskDetail(ctx, best.id);
  return detail || work.notFound(phrase);
}

/* ───────────────────────────── entry ───────────────────────────── */

function didYouMean(ranked, chosen) {
  return ranked
    .filter((r) => r.id !== chosen && INTENT_LABELS[r.id] && r.score >= 0.3)
    .slice(0, 2)
    .map((r) => followUp(`Did you mean: ${INTENT_LABELS[r.id]}?`, INTENT_LABELS[r.id]));
}

/**
 * @param {object} args
 * @param {object} args.user      req.user (requireAuth)
 * @param {string} args.text      the question
 * @param {Array}  [args.refs]    [{ type, id }] picked records / follow-up chips
 * @param {object} [args.context] { type, id } subject of the previous answer
 * @param {number} [args.tzOffset] Date#getTimezoneOffset() from the browser
 * @param {string} [args.source]  'typed' | 'chip' | 'welcome' — how the question was asked (learning signal)
 * @param {string} [args.replyTo] id of the answer whose chip was tapped (learning signal)
 */
export async function answer({ user, text, refs = [], context = null, tzOffset = 0, source = 'typed', replyTo = null }) {
  const started = performance.now();
  const id = randomUUID();
  const [scope, directory, lexicon] = await Promise.all([getScope(user), getDirectory(user.tenantId), getLexicon(user.tenantId)]);
  const q = applyLexicon(parseQuestion(text), lexicon);
  const ctx = { user, scope, directory, clock: makeClock(tzOffset), q, seed: id, entity: null, person: null };

  await resolveReferences(ctx, refs, context);

  // Commands ("approve Rohan's leave", "mark it done") become a confirmation card.
  if (kconnectConfig.actionsEnabled) {
    const command = detectCommand(text, ctx.clock);
    if (command) {
      let planned = null;
      try {
        planned = await planAction(ctx, command);
      } catch (err) {
        console.error('[kconnect] action planning failed', JSON.stringify({ verb: command.verb, tenantId: user.tenantId, error: err?.message }));
        planned = {
          intent: 'action.failed',
          result: shape({
            reply: "I couldn't prepare that change right now. Nothing was changed — please try again in a moment.",
            cards: [noticeCard('warning', 'Temporarily unavailable', 'The data source did not respond.')],
          }),
        };
      }
      if (planned) {
        return {
          id,
          intent: planned.intent,
          confidence: 1,
          ...planned.result,
          meta: { tookMs: Math.round(performance.now() - started), action: true },
        };
      }
    }
  }

  const ranked = classify(ctx.q, { ref: ctx.entity?.type || null, person: Boolean(ctx.person), context: ctx.contextType });
  const features = extractFeatures(ctx.q, directory);

  // Rules first; what the company has taught K-Connect decides the unsure cases.
  // Picked records / named people are explicit, so learning never overrides them.
  let intent = ranked[0]?.id || 'fallback';
  let confidence = ranked[0]?.score || 0;
  let learned = false;
  if (!ctx.entity && !ctx.person) {
    const prediction = await learner.predictIntent(user.tenantId, features);
    if (prediction) ({ intent, confidence, learned } = blend(ranked, prediction, { confident: CONFIDENT }));
  }

  // Weak intent but a name-like phrase: maybe it's just a goal/task title ("CRM migration?").
  let knowledgeHit = null;
  if (confidence < CONFIDENT && !learned && ctx.q.phrase && !ctx.person) {
    const hit = (await searchWork(scope, ctx.q.phrase, ['goal', 'task'], 1))[0];
    if (hit && hit.score >= 0.6) {
      intent = 'entity.detail';
      confidence = Math.max(confidence, hit.score);
    }
  }
  // Still unsure: what the company's own text says ("the vendor KYC thing").
  if (confidence < CONFIDENT && !learned && intent !== 'entity.detail' && !ctx.person && !ctx.entity && ctx.q.wordCount >= 2) {
    try {
      knowledgeHit = clearWinner(await knowledgeMatches(ctx, ctx.q.text), 0.75);
    } catch (err) {
      console.warn('[kconnect] knowledge lookup skipped', err?.message);
    }
    if (knowledgeHit) {
      intent = 'entity.detail';
      confidence = Math.min(0.8, 0.55 + 0.25 * knowledgeHit.coverage);
      ctx.entity = { type: knowledgeHit.type, id: knowledgeHit.id, label: knowledgeHit.label };
    }
  }

  let result;
  try {
    if (ctx.ambiguousPeople && !ctx.person && ['person.summary', 'leave.balance', 'exit', 'onboarding', 'task.list', 'goal.list', 'appraisal', 'team.performance', 'team.availability', 'feedback.person', 'oneonone.list', 'person.records'].includes(intent)) {
      result = shape({
        reply: 'I found more than one person with that name. Who did you mean?',
        followUps: ctx.ambiguousPeople.map((p) => followUp(`${p.label}${p.sub ? ` · ${truncate(p.sub, 20)}` : ''}`, ctx.q.raw, [{ type: 'person', id: p.id }])),
      });
    } else if (confidence < PLAUSIBLE || !HANDLERS[intent]) {
      intent = 'fallback';
      result = talk.fallbackAnswer(ctx, didYouMean(ranked, null));
    } else {
      result = await HANDLERS[intent](ctx);
      if (knowledgeHit && intent === 'entity.detail') result = explainMatch(result, knowledgeHit);
      if (confidence < CONFIDENT) result.followUps = [...didYouMean(ranked, intent), ...result.followUps].slice(0, 4);
    }
  } catch (err) {
    console.error('[kconnect] resolver failed', JSON.stringify({ intent, tenantId: user.tenantId, error: err?.message }));
    result = shape({
      reply: "I couldn't fetch that right now. Please try again in a moment.",
      cards: [noticeCard('warning', 'Temporarily unavailable', 'The data source did not respond. Your question was not lost — try again.')],
      followUps: [followUp(ctx.q.raw.slice(0, 80) || 'Try again', ctx.q.raw)],
    });
    result.degraded = true;
  }

  const tookMs = Math.round(performance.now() - started);
  if (tookMs > kconnectConfig.slowLogMs) {
    console.warn('[kconnect] slow answer', JSON.stringify({ intent, tookMs, tenantId: user.tenantId }));
  }

  if (!result.degraded) {
    learner.observe({ user, rank: scope.rank, answerId: id, features, intent, confidence, ranked, source, replyTo, learned });
  }

  return {
    id,
    intent,
    confidence: Math.round(confidence * 100) / 100,
    ...result,
    meta: { tookMs, ...(learned ? { learned: true } : {}), ...(knowledgeHit ? { knowledge: true } : {}) },
  };
}

/**
 * Called after a change confirmed in K-Connect succeeds, so the next answer
 * (and everyone else's in the company) reads the new state instead of a
 * minute-old cache.
 */
export async function refresh({ user }) {
  forgetTenantIndex(user.tenantId);
  forgetTenantWork(user.tenantId);
  digestR.forgetTenantSummary(user.tenantId);
}

/** Launcher badge + welcome counts. */
export async function summary({ user, tzOffset = 0 }) {
  const [scope, directory] = await Promise.all([getScope(user), getDirectory(user.tenantId)]);
  const ctx = { user, scope, directory, clock: makeClock(tzOffset), q: parseQuestion(''), seed: '' };
  const [counts, popular, mine] = await Promise.all([digestR.summary(ctx), learner.popular(user.tenantId), learner.habits(user)]);
  const usable = (intent) => scope.leadsPeople || !LEADERSHIP_INTENTS.has(intent);
  const asChip = ({ intent }) => (INTENT_LABELS[intent] && usable(intent) ? { label: INTENT_LABELS[intent], query: INTENT_LABELS[intent], intent } : null);
  return {
    firstName: String(user.name || '').split(/\s+/)[0] || '',
    counts,
    categories: talk.categories(scope),
    leadsPeople: scope.leadsPeople,
    // Learned from usage: what this person asks most, and what the company asks most.
    forYou: mine.map(asChip).filter(Boolean),
    popular: popular.map(asChip).filter(Boolean).filter((p) => !mine.some((m) => m.intent === p.intent)),
  };
}


/**
 * "What K-Connect has learned", as this person may see it. Everyone gets the
 * view; what it contains follows the hierarchy:
 *   - their own learned working profile (pace, parallel work, on-time rate)
 *   - topics and associations learned from the goals/tasks THEY can open
 *   - words the company taught K-Connect, limited to lessons taught at or below their rank
 *   - unanswered words, usage totals and reset: administrators / HR only
 */
export async function insights({ user, tzOffset = 0 }) {
  const [scope, directory] = await Promise.all([getScope(user), getDirectory(user.tenantId)]);
  const clock = makeClock(tzOffset);
  const ctx = { user, scope, directory, clock, q: parseQuestion(''), seed: '' };
  const names = nameWordSet(directory);
  const [learned, model, visible, cal] = await Promise.all([
    learner.insights(user.tenantId, { rank: scope.rank, isElevated: scope.isElevated }),
    getKnowledge(user.tenantId, names),
    visibleKeys(scope),
    analytics.calendar(ctx),
  ]);
  const { done } = await loadWork(ctx, [user.id]);
  const prof = learnProfiles(done.filter((t) => t.employeeId === user.id), cal).byPerson.get(user.id);
  const known = topicsFor(model, visible.keys);
  const mine = prof && prof.n >= 1 ? {
    tasksLearnedFrom: prof.n,
    pace: Math.round(prof.pace * 100) / 100,
    parallel: Math.round(prof.parallel * 10) / 10,
    onTimePct: prof.onTimeRaw == null ? null : Math.round(prof.onTimeRaw * 100),
    avgRating: prof.qualityRaw == null ? null : Math.round(prof.qualityRaw * 10) / 10,
  } : null;

  const totals = learned.available && scope.isElevated ? learned.totals : null;
  return {
    ...learned,
    totals,
    topics: learned.available ? (learned.topics || []).filter((t) => scope.leadsPeople || !LEADERSHIP_INTENTS.has(t.intent)) : [],
    viewer: { isElevated: scope.isElevated, leadsPeople: scope.leadsPeople, canReset: ['SUPER_ADMIN', 'ADMIN', 'CMD'].includes(scope.role) },
    you: mine,
    knowledge: {
      trainedAt: model.trainedAt,
      recordsYouCanSee: known.documents,
      vocabulary: model.idf?.size || 0,
      topics: known.topics,
      associations: known.associations,
      refreshMinutes: Math.round(kconnectConfig.knowledgeTtlMs / 60_000),
    },
  };
}
