/**
 * Shared building blocks for the action planners (plan.js, engage.js):
 * the action card shape, people lookup within scope, and record targeting.
 */
import { searchWork, findPeopleInText } from '../data/search.js';
import { answer, followUp } from '../lib/answer.js';
import { truncate, titleCase } from '../lib/format.js';
import { stripNames, trimEdges } from './detect.js';

export const PRIORITY_OPTIONS = ['low', 'medium', 'high', 'critical'].map((v) => ({ value: v, label: titleCase(v) }));

export const capitalise = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

export function actionCard(ctx, spec) {
  return {
    type: 'action',
    id: `${ctx.seed}:${spec.kind}`,
    tone: 'purple',
    warnings: [],
    fields: [],
    ...spec,
  };
}

export function done(kind, result, context = null) {
  if (context) result.context = context;
  return { intent: `action.${kind}`, result };
}

export function nameOf(ctx, id) {
  return ctx.directory.byId.get(id)?.name || 'Employee';
}

export function selfRef(ctx) {
  return { type: 'person', id: ctx.user.id, label: nameOf(ctx, ctx.user.id), self: true };
}

/** Everyone named in the command that the caller may see; "me"/"myself" is the caller. */
export async function peopleNamed(ctx) {
  const out = [];
  if (ctx.person) out.push(ctx.person);
  if (ctx.q.nameWords.length) {
    for (const p of await findPeopleInText(ctx.scope, ctx.q.nameWords, ctx.q.text)) {
      if (p.score >= 0.7 && !out.some((o) => o.id === p.id)) out.push(p);
    }
  }
  if (/\b(?:me|myself)\b/.test(ctx.q.text) && !/^\s*(?:please\s+)?(?:give|show|tell)\s+me\b/.test(ctx.q.text)) out.unshift(selfRef(ctx));
  return out;
}

/** People the caller may give work to: themselves plus their visible team. */
export function assignableOptions(ctx, { includeSelf = true } = {}) {
  const { scope, directory, user } = ctx;
  const opts = [];
  if (includeSelf) opts.push({ value: user.id, label: `${nameOf(ctx, user.id)} (me)` });
  const team = [...scope.team]
    .map((id) => directory.byId.get(id))
    .filter((p) => p && p.status !== 'EXITED')
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 400);
  for (const p of team) opts.push({ value: p.id, label: p.designation ? `${p.name} · ${truncate(p.designation, 24)}` : p.name });
  return opts;
}

export function formatRange(clock, start, end) {
  const a = clock.formatDate(start);
  const b = end ? clock.formatDate(end) : null;
  return b && b !== a ? `${a} – ${b}` : a;
}

export function financialYear(isoDate) {
  const d = isoDate ? new Date(`${isoDate}T00:00:00Z`) : new Date();
  const y = d.getUTCFullYear();
  return d.getUTCMonth() >= 3 ? `FY ${y}-${String(y + 1).slice(-2)}` : `FY ${y - 1}-${String(y).slice(-2)}`;
}

export function commentField(approve, reason) {
  return {
    key: 'comment',
    label: approve ? 'Comment (optional)' : 'Reason',
    type: 'textarea',
    value: reason || '',
    required: !approve,
    placeholder: approve ? 'Add a note for the employee' : 'Say why, so they know what to change',
  };
}

export function nothingWaiting(kind, reply, followUps = []) {
  return done(kind, answer({
    reply,
    followUps: [followUp('Show my pending approvals', 'show my pending approvals'), ...followUps],
    sources: ['Approvals'],
  }));
}

/** Record lookup for edits: a picked record, then "it", then the name in the command. */
export async function findTarget(ctx, cmd, types, people) {
  if (ctx.explicitEntity && types.includes(ctx.explicitEntity.type)) return { hit: ctx.explicitEntity };
  const others = people.filter((p) => !p.self);
  const phrase = cmd.quoted || trimEdges(stripNames(cmd.phrase || '', others).replace(/\b(?:me|myself)\b/gi, ' '));
  if ((!phrase || cmd.pronoun) && ctx.entity && types.includes(ctx.entity.type)) return { hit: ctx.entity };
  if (!phrase) return { missing: true };
  const hits = (await searchWork(ctx.scope, phrase, types, 4)).filter((h) => h.score >= 0.5);
  if (!hits.length) return { notFound: phrase };
  if (hits.length > 1 && hits[0].score < 0.98 && hits[0].score - hits[1].score < 0.08) return { ambiguous: hits, phrase };
  return { hit: hits[0], phrase };
}

export function whichOne(kind, ctx, hits) {
  return done(kind, answer({
    reply: 'I found more than one match. Which one did you mean?',
    followUps: hits.slice(0, 4).map((h) => followUp(truncate(h.label, 40), ctx.q.raw, [{ type: h.type, id: h.id, label: h.label }])),
  }));
}

export function notFound(kind, ctx, phrase, what, verb = 'change') {
  return done(kind, answer({
    reply: `I couldn't find a ${what} called **${truncate(phrase, 50)}** that you can ${verb}. Check the name, or pick it with **#** in the message box.`,
    followUps: [followUp(what === 'goal' ? 'Show my goals' : 'Show my open tasks', what === 'goal' ? 'show my goals' : 'show my open tasks')],
  }));
}
