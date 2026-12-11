/**
 * Turns a recognised command into a confirmation card.
 *
 * K-Connect never changes anything itself. It works out *what* was asked —
 * which leave, which task, which date — within what the caller may see, and
 * returns an `action` card. When the person presses Confirm, their own browser
 * calls the very endpoints the Leave, Goals and Tasks screens call, with their
 * own session. So every permission check, workflow rule, leave balance,
 * weightage gate, audit entry and notification applies exactly as if they had
 * clicked through the screens.
 *
 * Action card:
 *   { type: 'action', id, kind, title, icon, tone, summary?, warnings[],
 *     fields[{ key, label, type: text|textarea|date|select|multiselect|percent,
 *              value, initial?, required?, options?[{ value, label }], placeholder? }],
 *     steps?[{ method, path, body, optional? }]      one record
 *     items?[{ id, title, subtitle?, note?, pill?, checked, steps[] }]   several records
 *     confirmLabel, successText, href? }
 *
 * Body values may reference fields: "$key", "$key[0]", "$!key" (true when
 * empty) and "$fy:key" (financial year of a date field). A field with an
 * `initial` value is sent only when the person changed it; an `optional` step
 * whose field values were all left unchanged is skipped.
 */
import { prisma } from '../../../lib/prisma.js';
import { and, canSeePerson } from '../data/scope.js';
import { searchWork, findPeopleInText } from '../data/search.js';
import { answer, followUp, noticeCard } from '../lib/answer.js';
import { LINKS, CLOSED_GOAL_STATUSES, plural, truncate, titleCase, firstName, listJoin, statusPill } from '../lib/format.js';
import { kconnectConfig } from '../config.js';
import { localIso, shiftDate, localToday, iso, escapeRe } from './dates.js';
import { stripNames, trimEdges } from './detect.js';

const PRIORITY_OPTIONS = ['low', 'medium', 'high', 'critical'].map((v) => ({ value: v, label: titleCase(v) }));
export const TASK_STATUS_OPTIONS = [
  { value: 'todo', label: 'To do' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'on_hold', label: 'On hold' },
  { value: 'pending_on_others', label: 'Waiting on others' },
  { value: 'done', label: 'Done' },
];
const STATUS_LABEL = Object.fromEntries(TASK_STATUS_OPTIONS.map((o) => [o.value, o.label]));

/** Where a goal waits, and the endpoint that moves it on — the same ones GoalsPage uses. */
export const GOAL_STAGES = {
  PENDING_APPROVAL: { approve: 'activate-approve', reject: 'reject', label: 'Awaiting activation' },
  PENDING_MANAGER_REVIEW: { approve: 'approve', reject: 'reject', label: 'Manager review' },
  SUBMITTED: { approve: 'approve', reject: 'reject', label: 'Manager review' },
  PENDING_HR_REVIEW: { approve: 'hr-approve', reject: 'hr-reject', label: 'HR review' },
};
const MANAGER_STAGES = ['PENDING_APPROVAL', 'PENDING_MANAGER_REVIEW', 'SUBMITTED'];

const GOAL_LINK_RE = /\b(?:under|in|into|for|on|to|against|part of)\s+(?:the\s+)?(?:goal|project|okr)\s+["“]?([^"”,;]+?)["”]?(?=\s+(?:for|to|by|due|with|priority|and|assign)\b|[,;]|$)|\b(?:under|in|into|for|against|part of)\s+(?:the\s+)?["“]?([^"”,;]+?)["”]?\s+(?:goal|project|okr)\b/i;

/* ───────────────────────────── helpers ───────────────────────────── */

const capitalise = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

function actionCard(ctx, spec) {
  return {
    type: 'action',
    id: `${ctx.seed}:${spec.kind}`,
    tone: 'purple',
    warnings: [],
    fields: [],
    ...spec,
  };
}

function done(kind, result, context = null) {
  if (context) result.context = context;
  return { intent: `action.${kind}`, result };
}

function nameOf(ctx, id) {
  return ctx.directory.byId.get(id)?.name || 'Employee';
}

function selfRef(ctx) {
  return { type: 'person', id: ctx.user.id, label: nameOf(ctx, ctx.user.id), self: true };
}

/** Everyone named in the command that the caller may see; "me"/"myself" is the caller. */
async function peopleNamed(ctx) {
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
function assignableOptions(ctx, { includeSelf = true } = {}) {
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

function formatRange(clock, start, end) {
  const a = clock.formatDate(start);
  const b = end ? clock.formatDate(end) : null;
  return b && b !== a ? `${a} – ${b}` : a;
}

function financialYear(isoDate) {
  const d = isoDate ? new Date(`${isoDate}T00:00:00Z`) : new Date();
  const y = d.getUTCFullYear();
  return d.getUTCMonth() >= 3 ? `FY ${y}-${String(y + 1).slice(-2)}` : `FY ${y - 1}-${String(y).slice(-2)}`;
}

function commentField(approve, reason) {
  return {
    key: 'comment',
    label: approve ? 'Comment (optional)' : 'Reason',
    type: 'textarea',
    value: reason || '',
    required: !approve,
    placeholder: approve ? 'Add a note for the employee' : 'Say why, so they know what to change',
  };
}

function nothingWaiting(kind, reply, followUps = []) {
  return done(kind, answer({
    reply,
    followUps: [followUp('Show my pending approvals', 'show my pending approvals'), ...followUps],
    sources: ['Approvals'],
  }));
}

/** Record lookup for edits: a picked record, then "it", then the name in the command. */
async function findTarget(ctx, cmd, types, people) {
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

function whichOne(kind, ctx, hits) {
  return done(kind, answer({
    reply: 'I found more than one match. Which one did you mean?',
    followUps: hits.slice(0, 4).map((h) => followUp(truncate(h.label, 40), ctx.q.raw, [{ type: h.type, id: h.id, label: h.label }])),
  }));
}

function notFound(kind, ctx, phrase, what, verb = 'change') {
  return done(kind, answer({
    reply: `I couldn't find a ${what} called **${truncate(phrase, 50)}** that you can ${verb}. Check the name, or pick it with **#** in the message box.`,
    followUps: [followUp(what === 'goal' ? 'Show my goals' : 'Show my open tasks', what === 'goal' ? 'show my goals' : 'show my open tasks')],
  }));
}

/* ─────────────────────────── approvals ─────────────────────────── */

/** Leave and WFH requests waiting on the caller, as one confirmable item each. */
async function leaveItems(ctx, cmd, people) {
  const { scope, user, clock } = ctx;
  const approve = cmd.verb === 'approve';
  const asHr = scope.isHr;
  const reports = [...scope.reports];
  if (!asHr && !reports.length) return null;

  const where = asHr
    ? { tenantId: scope.tenantId, status: 'PENDING', employeeId: { not: user.id } }
    : { tenantId: scope.tenantId, status: 'PENDING', managerStatus: 'Pending', employeeId: { in: reports } };
  const named = people.filter((p) => !p.self).map((p) => p.id);
  if (named.length) where.employeeId = { in: asHr ? named : named.filter((id) => reports.includes(id)) };
  if (cmd.wfh) where.requestType = 'WFH';

  const rows = await prisma.leaveRequest.findMany({
    where,
    select: { id: true, employeeId: true, requestType: true, type: true, startDate: true, endDate: true, totalDays: true, reason: true, leaveType: { select: { name: true } } },
    orderBy: { startDate: 'asc' },
    take: kconnectConfig.actionBatchLimit,
  });
  return rows
    .filter((r) => r.employeeId !== user.id && canSeePerson(scope, r.employeeId))
    .map((r) => {
      const kind = r.requestType === 'WFH' ? 'WFH' : r.leaveType?.name || r.type || 'Leave';
      return {
        id: `leave:${r.id}`,
        group: 'leave',
        title: nameOf(ctx, r.employeeId),
        subtitle: `${kind} · ${formatRange(clock, r.startDate, r.endDate)} · ${plural(r.totalDays, 'day')}`,
        note: r.reason ? truncate(r.reason, 90) : undefined,
        pill: { label: kind, tone: r.requestType === 'WFH' ? 'blue' : 'purple' },
        steps: [{
          method: 'PATCH',
          path: `/leaves/${r.id}/${asHr ? 'admin' : 'manager'}/${approve ? 'approve' : 'reject'}`,
          body: { action: approve ? 'APPROVE' : 'REJECT', comment: '$comment' },
        }],
      };
    });
}

/** Goals waiting on the caller's approval (activation, manager review, HR review). */
async function goalItems(ctx, cmd, { ids = null, people = [] } = {}) {
  const { scope, user } = ctx;
  const approve = cmd.verb === 'approve';
  const reports = [...scope.reports];
  const or = [{ ownerManagerId: user.id, status: { in: MANAGER_STAGES } }];
  if (reports.length) or.push({ employeeId: { in: reports }, status: { in: MANAGER_STAGES } });
  if (scope.isElevated) or.push({ status: { in: MANAGER_STAGES } });
  if (scope.isHr) or.push({ status: 'PENDING_HR_REVIEW' });
  const named = people.filter((p) => !p.self).map((p) => p.id);
  const goals = await prisma.goal.findMany({
    where: and(
      scope.goalWhere,
      { OR: or },
      { OR: [{ employeeId: null }, { employeeId: { not: user.id } }] },
      ids ? { id: { in: ids } } : {},
      named.length ? { OR: [{ employeeId: { in: named } }, { assignments: { some: { employeeId: { in: named } } } }] } : {},
    ),
    select: { id: true, title: true, status: true, employeeId: true },
    orderBy: { updatedAt: 'asc' },
    take: kconnectConfig.actionBatchLimit,
  });
  return goals.map((g) => {
    const stage = GOAL_STAGES[g.status];
    return {
      id: `goal:${g.id}`,
      group: 'goal',
      ref: { type: 'goal', id: g.id, label: g.title },
      title: g.title,
      subtitle: [g.employeeId ? nameOf(ctx, g.employeeId) : null, stage.label].filter(Boolean).join(' · '),
      pill: statusPill(g.status),
      steps: [{ method: 'POST', path: `/goals/${g.id}/${approve ? stage.approve : stage.reject}`, body: { comment: '$comment' } }],
    };
  });
}

/** Finished goal tasks submitted for the caller's sign-off. */
async function reviewItems(ctx, cmd, { ids = null, people = [] } = {}) {
  const { scope, user } = ctx;
  if (!scope.leadsPeople && !scope.isElevated) return [];
  const approve = cmd.verb === 'approve';
  const named = people.filter((p) => !p.self).map((p) => p.id);
  const tasks = await prisma.task.findMany({
    where: and(
      scope.taskWhere,
      { reviewStatus: 'SUBMITTED', employeeId: { not: user.id } },
      ids ? { id: { in: ids } } : {},
      named.length ? { employeeId: { in: named } } : {},
    ),
    select: { id: true, title: true, employeeId: true, goal: { select: { title: true } } },
    orderBy: { updatedAt: 'asc' },
    take: kconnectConfig.actionBatchLimit,
  });
  return tasks.map((t) => ({
    id: `task:${t.id}`,
    group: 'review',
    ref: { type: 'task', id: t.id, label: t.title },
    title: t.title,
    subtitle: [nameOf(ctx, t.employeeId), t.goal?.title ? truncate(t.goal.title, 40) : null].filter(Boolean).join(' · '),
    pill: { label: 'Submitted', tone: 'orange' },
    steps: [{ method: 'POST', path: `/tasks/${t.id}/review/${approve ? 'approve' : 'reject'}`, body: { comment: '$comment' } }],
  }));
}

const GROUP_WORD = { leave: 'leave request', goal: 'goal', review: 'task review' };

function decisionCard(ctx, cmd, items, { kind, what, checkAll, href }) {
  const approve = cmd.verb === 'approve';
  const verbWord = approve ? 'Approve' : 'Reject';
  const groups = [...new Set(items.map((i) => i.group))];
  const noun = groups.length === 1 ? GROUP_WORD[groups[0]] : 'request';
  const single = items.length === 1;
  const card = actionCard(ctx, {
    kind,
    icon: groups.length === 1 && groups[0] === 'leave' ? 'calendar' : groups[0] === 'goal' ? 'target' : 'check',
    tone: approve ? 'green' : 'red',
    title: `${verbWord} ${single ? `this ${noun}` : plural(items.length, noun)}`,
    fields: [commentField(approve, cmd.reason)],
    items: items.map((i) => ({ ...i, checked: single || checkAll })),
    confirmLabel: verbWord,
    successText: approve ? 'Approved' : 'Rejected',
    href,
  });
  const first = items[0];
  let reply;
  if (single) {
    reply = first.group === 'leave'
      ? `**${first.title}** asked for ${first.subtitle.split(' · ').slice(0, 2).join(' on ')}. Confirm and I'll ${approve ? 'approve' : 'reject'} it.`
      : `Ready to ${approve ? 'approve' : 'send back'} **${truncate(first.title, 60)}**${first.subtitle ? ` (${first.subtitle})` : ''}. Confirm to go ahead.`;
  } else {
    reply = `I found **${plural(items.length, noun)}** ${what}. ${checkAll ? 'All are selected — untick any you want to leave for now' : 'Tick the ones you want'}, then press **${verbWord}**.`;
  }
  if (!approve && !cmd.reason) reply += ' A reason is required when rejecting.';
  return done(kind, answer({
    reply,
    cards: [card],
    sources: [...new Set(groups.map((g) => (g === 'leave' ? 'Leave & WFH' : g === 'goal' ? 'Goals' : 'Tasks')))],
  }), single && first.ref ? first.ref : null);
}

async function planDecision(ctx, cmd) {
  const people = await peopleNamed(ctx);
  const approve = cmd.verb === 'approve';
  const verbWord = approve ? 'approve' : 'reject';
  const forWhom = people.filter((p) => !p.self);
  const fromText = forWhom.length ? ` from ${listJoin(forWhom.map((p) => firstName(p.label)))}` : '';

  // 1. Leave / WFH.
  if (cmd.object === 'leave') {
    const items = await leaveItems(ctx, cmd, people);
    if (items === null) {
      return done('leave.decide', answer({
        reply: "Leave requests are approved by the employee's manager or HR, and nobody reports to you — so there's nothing for you to approve.",
        cards: [noticeCard('lock', 'Nothing to approve', 'Approvals follow the same reporting lines as the Leave screen.')],
      }));
    }
    if (!items.length) return nothingWaiting('leave.decide', `No pending ${cmd.wfh ? 'WFH' : 'leave'} requests${fromText} are waiting on you.`);
    return decisionCard(ctx, cmd, items, { kind: 'leave.decide', what: `waiting on you${fromText}`, checkAll: cmd.all || forWhom.length > 0, href: LINKS.leaves });
  }

  // 2. A specific goal or task: picked, "it", or named.
  let target = null;
  const wantsSpecific = cmd.quoted || cmd.phrase || cmd.pronoun || ctx.explicitEntity;
  if (wantsSpecific && !cmd.all) {
    const types = cmd.object === 'goal' ? ['goal'] : cmd.object === 'task' || cmd.object === 'review' ? ['task'] : ['goal', 'task'];
    const found = await findTarget(ctx, cmd, types, people);
    if (found.ambiguous) return whichOne('decide', ctx, found.ambiguous);
    if (found.hit) target = found.hit;
    else if (found.notFound && !forWhom.length) return notFound('decide', ctx, found.notFound, types.length === 1 ? types[0] : 'goal or task', verbWord);
  }

  if (target?.type === 'goal') {
    const items = await goalItems(ctx, cmd, { ids: [target.id] });
    if (!items.length) {
      const goal = await prisma.goal.findFirst({ where: and(ctx.scope.goalWhere, { id: target.id }), select: { status: true, title: true } });
      const stage = goal && GOAL_STAGES[goal.status];
      return done('goal.decide', answer({
        reply: stage
          ? `**${truncate(target.label, 60)}** is in ${stage.label.toLowerCase()}, but the decision isn't yours to make — it's with the goal owner's manager${goal.status === 'PENDING_HR_REVIEW' ? ' or HR' : ''}.`
          : `**${truncate(target.label, 60)}** is ${statusPill(goal?.status || '').label?.toLowerCase() || 'not pending'}, so there's nothing to ${verbWord} on it right now.`,
        followUps: [followUp('Tell me about it', 'tell me about it', [target]), followUp('Show my pending approvals', 'show my pending approvals')],
      }), target);
    }
    return decisionCard(ctx, cmd, items, { kind: 'goal.decide', what: 'to decide', checkAll: true, href: LINKS.goals });
  }

  if (target?.type === 'task') {
    const items = await reviewItems(ctx, cmd, { ids: [target.id] });
    if (!items.length) {
      return done('task.decide', answer({
        reply: `**${truncate(target.label, 60)}** hasn't been submitted for your sign-off, so there's nothing to ${verbWord}. Tasks reach you once the assignee marks them done and submits them.`,
        followUps: [followUp('Tell me about it', 'tell me about it', [target])],
      }), target);
    }
    return decisionCard(ctx, cmd, items, { kind: 'task.decide', what: 'to decide', checkAll: true, href: LINKS.tasks });
  }

  // 3. A kind of request, or everything waiting ("approve all", "approve Rohan's requests").
  const kinds = cmd.object === 'goal' ? ['goal'] : cmd.object === 'task' || cmd.object === 'review' ? ['review'] : ['leave', 'goal', 'review'];
  const lists = await Promise.all(kinds.map((k) => (k === 'leave' ? leaveItems(ctx, cmd, people) : k === 'goal' ? goalItems(ctx, cmd, { people }) : reviewItems(ctx, cmd, { people }))));
  const items = lists.flatMap((l) => l || []).slice(0, kconnectConfig.actionBatchLimit);
  const kind = kinds.length === 1 ? `${kinds[0] === 'review' ? 'task' : kinds[0]}.decide` : 'approvals.decide';
  if (!items.length) {
    const what = kinds.length === 1 ? `${GROUP_WORD[kinds[0]]}s` : 'requests';
    return nothingWaiting(kind, `Nothing is waiting on you to ${verbWord}${fromText} — no pending ${what}.`);
  }
  return decisionCard(ctx, cmd, items, {
    kind,
    what: `waiting on you${fromText}`,
    checkAll: cmd.all || forWhom.length > 0 || items.length === 1,
    href: kinds.length === 1 && kinds[0] === 'leave' ? LINKS.leaves : kinds[0] === 'goal' && kinds.length === 1 ? LINKS.goals : undefined,
  });
}

/* ──────────────────────────── creating ──────────────────────────── */

async function goalOptions(ctx, ensure) {
  const goals = await prisma.goal.findMany({
    where: and(ctx.scope.goalWhere, { status: { notIn: [...CLOSED_GOAL_STATUSES, 'PENDING_HR_REVIEW'] } }),
    select: { id: true, title: true },
    orderBy: { updatedAt: 'desc' },
    take: 60,
  });
  if (ensure && !goals.some((g) => g.id === ensure.id)) goals.unshift({ id: ensure.id, title: ensure.label });
  return [{ value: '', label: 'No goal — standalone task' }, ...goals.map((g) => ({ value: g.id, label: truncate(g.title, 60) }))];
}

async function planCreateTask(ctx, cmd, people) {
  const { user, clock } = ctx;
  const others = people.filter((p) => !p.self);
  const assignee = others[0] || people[0] || selfRef(ctx);

  let title = cmd.quoted || cmd.phrase || '';
  let goal = null;
  const link = cmd.text.match(GOAL_LINK_RE);
  if (link) {
    const hit = (await searchWork(ctx.scope, trimEdges(link[1] || link[2]), ['goal'], 1))[0];
    if (hit && hit.score >= 0.55) {
      goal = hit;
      if (!cmd.quoted) title = title.replace(new RegExp(escapeRe(link[0].trim()), 'i'), ' ');
    }
  }
  if (!goal && ctx.explicitEntity?.type === 'goal') goal = ctx.explicitEntity;
  if (!cmd.quoted) title = trimEdges(stripNames(title, others).replace(/\b(?:for|to)\s+(?:me|myself)\b/gi, ' '));
  title = capitalise(title);

  const today = iso(localToday(clock));
  const warnings = [];
  if (cmd.date?.past) warnings.push('The due date you gave is in the past — pick a new one.');
  if (others.length > 1) warnings.push(`A task has one owner, so I've set it to ${firstName(assignee.label)}. Create another for ${listJoin(others.slice(1).map((p) => firstName(p.label)))} if needed.`);

  const card = actionCard(ctx, {
    kind: 'task.create',
    icon: 'check',
    title: 'Create a task',
    fields: [
      { key: 'title', label: 'Title', type: 'text', value: title, required: true, placeholder: 'What needs to be done?' },
      { key: 'assignee', label: 'Assign to', type: 'select', value: assignee.id, required: true, options: assignableOptions(ctx) },
      { key: 'dueDate', label: 'Due date', type: 'date', value: cmd.date && !cmd.date.past ? cmd.date.date : '', required: true, min: today },
      { key: 'priority', label: 'Priority', type: 'select', value: cmd.priority || 'medium', options: PRIORITY_OPTIONS },
      { key: 'goalId', label: 'Goal', type: 'select', value: goal?.id || '', options: await goalOptions(ctx, goal) },
      { key: 'description', label: 'Details (optional)', type: 'textarea', value: '', placeholder: 'Anything the assignee should know' },
    ],
    steps: [{
      method: 'POST',
      path: '/tasks',
      body: {
        title: '$title',
        description: '$description',
        employeeId: '$assignee',
        assigneeIds: ['$assignee'],
        startDate: today,
        dueDate: '$dueDate',
        priority: '$priority',
        goalId: '$goalId',
        isStandalone: '$!goalId',
        status: 'todo',
      },
    }],
    warnings,
    confirmLabel: 'Create task',
    successText: 'Task created',
    href: LINKS.tasks,
  });

  const forText = assignee.id === user.id ? '' : ` for **${assignee.label}**`;
  const missing = [!title && 'a title', !(cmd.date && !cmd.date.past) && 'a due date'].filter(Boolean);
  return done('task.create', answer({
    reply: `Here's the task${forText}${goal ? ` under **${truncate(goal.label, 40)}**` : ''}. ${missing.length ? `Add ${listJoin(missing)}, then confirm.` : 'Check the details and confirm to create it.'}`,
    cards: [card],
    sources: ['Tasks'],
  }));
}

async function planCreateGoal(ctx, cmd, people) {
  const { user, clock } = ctx;
  const others = people.filter((p) => !p.self);
  const assignees = others.length ? others : [selfRef(ctx)];
  const title = capitalise(cmd.quoted || trimEdges(stripNames(cmd.phrase || '', others)));
  const today = iso(localToday(clock));
  const target = cmd.date && !cmd.date.past ? cmd.date.date : '';

  const card = actionCard(ctx, {
    kind: 'goal.create',
    icon: 'target',
    title: 'Create a goal',
    fields: [
      { key: 'title', label: 'Goal', type: 'text', value: title, required: true, placeholder: 'What should be achieved?' },
      { key: 'assignees', label: 'Assign to', type: 'multiselect', value: assignees.map((p) => p.id), required: true, options: assignableOptions(ctx) },
      { key: 'targetDate', label: 'Target date', type: 'date', value: target, required: true, min: today },
      { key: 'priority', label: 'Priority', type: 'select', value: cmd.priority || 'medium', options: PRIORITY_OPTIONS },
      { key: 'description', label: 'Description (optional)', type: 'textarea', value: '', placeholder: 'What does success look like?' },
    ],
    steps: [{
      method: 'POST',
      path: '/goals',
      body: {
        title: '$title',
        description: '$description',
        ownerId: user.id,
        ownerManagerId: user.id,
        category: 'General',
        priority: '$priority',
        financialYear: '$fy:targetDate',
        startDate: today,
        targetDate: '$targetDate',
        dueDate: '$targetDate',
        employeeIds: '$assignees',
        employeeId: '$assignees[0]',
        approvalMode: 'AUTO_APPROVE',
      },
    }],
    warnings: cmd.date?.past ? ['The target date you gave is in the past — pick a new one.'] : [],
    confirmLabel: 'Create goal',
    successText: 'Goal created',
    href: LINKS.goals,
  });

  const who = assignees[0].self ? 'you' : listJoin(assignees.map((p) => `**${firstName(p.label)}**`));
  const missing = [!title && 'a title', !target && 'a target date'].filter(Boolean);
  return done('goal.create', answer({
    reply: `Here's the goal for ${who}. ${missing.length ? `Add ${listJoin(missing)}, then confirm.` : 'Check the details and confirm to create it.'} You'll be its owner.`,
    cards: [card],
    sources: ['Goals'],
  }));
}

/* ──────────────────────────── changing ──────────────────────────── */

function describeTaskChange(ctx, key, from, to) {
  const { clock } = ctx;
  switch (key) {
    case 'status': return `mark it as **${STATUS_LABEL[to] || titleCase(to)}**`;
    case 'progress': return `set progress to **${to}%**`;
    case 'dueDate': return from ? `move the due date from ${clock.formatDate(from)} to **${clock.formatDate(to)}**` : `set the due date to **${clock.formatDate(to)}**`;
    case 'priority': return `set priority to **${titleCase(to)}**`;
    case 'assignee': return `reassign it to **${nameOf(ctx, to)}**`;
    case 'addPeople': return `add ${listJoin(to.map((id) => `**${firstName(nameOf(ctx, id))}**`))}`;
    default: return null;
  }
}

async function planUpdateTask(ctx, cmd, people, ref) {
  const { scope, clock } = ctx;
  const task = await prisma.task.findFirst({
    where: and(scope.taskWhere, { id: ref.id }),
    select: { id: true, title: true, status: true, progress: true, dueDate: true, priority: true, employeeId: true },
  });
  if (!task) return notFound('task.update', ctx, ref.label || 'that task', 'task');

  const current = {
    status: task.status,
    progress: task.progress ?? 0,
    dueDate: localIso(task.dueDate, clock),
    priority: (task.priority || 'medium').toLowerCase(),
    assignee: task.employeeId,
  };
  const next = {};
  if (cmd.progress != null) {
    if (cmd.progress >= 100) next.status = 'done';
    else next.progress = cmd.progress;
  }
  if (cmd.status) next.status = cmd.status;
  if (cmd.date) next.dueDate = cmd.date.date;
  else if (cmd.shift) next.dueDate = shiftDate(current.dueDate, cmd.shift.days, clock);
  if (cmd.priority) next.priority = cmd.priority;
  const newOwner = people.find((p) => p.id !== task.employeeId);
  const handingOver = cmd.verb === 'reassign' || cmd.verb === 'assign';
  if (handingOver && newOwner) next.assignee = newOwner.id;
  if (handingOver && !newOwner && !scope.leadsPeople) {
    return done('task.update', answer({
      reply: `Handing **${truncate(task.title, 60)}** to someone else is your manager's call. Ask them to reassign it, or tell me what else to change on it.`,
      cards: [noticeCard('lock', 'Reassigning needs your manager', 'Only people leaders can move work between team members — the same rule as the Tasks screen.')],
      followUps: [followUp('Tell me about it', 'tell me about it', [{ type: 'task', id: task.id }])],
    }), { type: 'task', id: task.id, label: task.title });
  }

  const asked = Object.keys(next);
  const changes = asked.filter((k) => String(next[k]) !== String(current[k]));
  if (asked.length && !changes.length) {
    return done('task.update', answer({
      reply: `Nothing to change — **${truncate(task.title, 60)}** already has that${next.status ? ` (it's ${STATUS_LABEL[current.status] || current.status})` : ''}.`,
      followUps: [followUp('Tell me about it', 'tell me about it', [{ type: 'task', id: task.id }])],
    }), { type: 'task', id: task.id, label: task.title });
  }

  // Handing work to someone else is a people-leader's call; others see the rest.
  const show = (asked.length ? asked : handingOver ? ['assignee'] : ['status', 'progress', 'dueDate', 'priority', 'assignee'])
    .filter((k) => k !== 'assignee' || scope.leadsPeople || asked.includes('assignee'));
  const FIELD = {
    status: { key: 'status', label: 'Status', type: 'select', options: TASK_STATUS_OPTIONS },
    progress: { key: 'progress', label: 'Progress', type: 'percent' },
    dueDate: { key: 'dueDate', label: 'Due date', type: 'date' },
    priority: { key: 'priority', label: 'Priority', type: 'select', options: PRIORITY_OPTIONS },
    assignee: { key: 'assignee', label: 'Owner', type: 'select', options: assignableOptions(ctx) },
  };
  const fields = show.map((k) => ({ ...FIELD[k], value: next[k] ?? current[k], initial: current[k] }));

  const patch = {};
  if (show.includes('progress')) patch.progress = '$progress';
  if (show.includes('dueDate')) patch.dueDate = '$dueDate';
  if (show.includes('priority')) patch.priority = '$priority';
  if (show.includes('assignee')) { patch.employeeId = '$assignee'; patch.assigneeIds = ['$assignee']; }
  const steps = [];
  if (Object.keys(patch).length) steps.push({ method: 'PATCH', path: `/tasks/${task.id}`, body: patch, optional: true });
  if (show.includes('status')) steps.push({ method: 'PATCH', path: `/tasks/${task.id}/status`, body: { status: '$status' }, optional: true });

  const warnings = [];
  if (next.dueDate && next.dueDate < iso(localToday(clock))) warnings.push('That due date is already in the past.');
  if (next.status === 'done') warnings.push('Goal tasks marked done go to the goal owner for sign-off, as they do on the Tasks screen.');

  const said = changes.map((k) => describeTaskChange(ctx, k, current[k], next[k])).filter(Boolean);
  const ref2 = { type: 'task', id: task.id, label: task.title };
  return done('task.update', answer({
    reply: said.length
      ? `**${truncate(task.title, 60)}** — I'll ${listJoin(said)}. Confirm to save.`
      : handingOver
        ? `Who should take over **${truncate(task.title, 60)}**? Pick a person and press **Save**.`
        : `Here's **${truncate(task.title, 60)}**. Change what you need and press **Save**.`,
    cards: [actionCard(ctx, {
      kind: 'task.update',
      icon: 'check',
      title: truncate(task.title, 70),
      summary: `Currently ${STATUS_LABEL[current.status] || titleCase(current.status)} · ${current.progress}%${current.dueDate ? ` · due ${clock.formatDate(task.dueDate)}` : ''} · ${nameOf(ctx, task.employeeId)}`,
      fields,
      steps,
      warnings,
      confirmLabel: 'Save',
      successText: 'Task updated',
      href: LINKS.tasks,
      ref: ref2,
    })],
    sources: ['Tasks'],
  }), ref2);
}

async function planUpdateGoal(ctx, cmd, people, ref) {
  const { scope, clock } = ctx;
  const goal = await prisma.goal.findFirst({
    where: and(scope.goalWhere, { id: ref.id }),
    select: { id: true, title: true, status: true, priority: true, dueDate: true, targetDate: true, employeeId: true, assignments: { select: { employeeId: true } } },
  });
  if (!goal) return notFound('goal.update', ctx, ref.label || 'that goal', 'goal');
  const ref2 = { type: 'goal', id: goal.id, label: goal.title };

  if (cmd.status || cmd.progress != null) {
    const stage = GOAL_STAGES[goal.status];
    return done('goal.update', answer({
      reply: `A goal's status and progress come from its tasks and reviews, so I can't set them directly on **${truncate(goal.title, 60)}**. ${stage ? `It's waiting for ${stage.label.toLowerCase()} — you can approve it.` : 'Update its tasks instead, or change its target date or priority.'}`,
      followUps: [
        stage && followUp('Approve it', 'approve it', [ref2]),
        followUp('Show its tasks', 'show tasks for it', [ref2]),
        followUp('Tell me about it', 'tell me about it', [ref2]),
      ],
    }), ref2);
  }

  const due = goal.targetDate || goal.dueDate;
  const current = { dueDate: localIso(due, clock), priority: (goal.priority || 'medium').toLowerCase() };
  const assigned = new Set([goal.employeeId, ...goal.assignments.map((a) => a.employeeId)].filter(Boolean));
  const next = {};
  if (cmd.date) next.dueDate = cmd.date.date;
  else if (cmd.shift) next.dueDate = shiftDate(current.dueDate, cmd.shift.days, clock);
  if (cmd.priority) next.priority = cmd.priority;
  const adding = people.filter((p) => !assigned.has(p.id)).map((p) => p.id);
  if (['add', 'assign', 'reassign'].includes(cmd.verb) && adding.length) next.addPeople = adding;
  if (['add', 'assign', 'reassign'].includes(cmd.verb) && people.length && !adding.length) {
    return done('goal.update', answer({
      reply: `${listJoin(people.map((p) => `**${firstName(p.label)}**`))} ${people.length === 1 ? 'is' : 'are'} already on **${truncate(goal.title, 60)}**.`,
      followUps: [followUp('Tell me about it', 'tell me about it', [ref2])],
    }), ref2);
  }

  const asked = Object.keys(next);
  const changes = asked.filter((k) => k === 'addPeople' || String(next[k]) !== String(current[k]));
  if (asked.length && !changes.length) {
    return done('goal.update', answer({ reply: `Nothing to change — **${truncate(goal.title, 60)}** already has that.` }), ref2);
  }
  const show = asked.length ? asked : ['dueDate', 'priority', 'addPeople'];
  const FIELD = {
    dueDate: { key: 'dueDate', label: 'Target date', type: 'date', value: next.dueDate ?? current.dueDate, initial: current.dueDate },
    priority: { key: 'priority', label: 'Priority', type: 'select', options: PRIORITY_OPTIONS, value: next.priority ?? current.priority, initial: current.priority },
    addPeople: { key: 'addPeople', label: 'Add people', type: 'multiselect', value: next.addPeople || [], options: assignableOptions(ctx).filter((o) => !assigned.has(o.value)) },
  };
  const body = {};
  if (show.includes('dueDate')) { body.dueDate = '$dueDate'; body.targetDate = '$dueDate'; }
  if (show.includes('priority')) body.priority = '$priority';
  if (show.includes('addPeople')) body.addEmployeeIds = '$addPeople';

  const said = changes.map((k) => (k === 'dueDate'
    ? (current.dueDate ? `move the target date from ${clock.formatDate(due)} to **${clock.formatDate(next.dueDate)}**` : `set the target date to **${clock.formatDate(next.dueDate)}**`)
    : describeTaskChange(ctx, k, current[k], next[k])));
  return done('goal.update', answer({
    reply: said.length ? `**${truncate(goal.title, 60)}** — I'll ${listJoin(said)}. Confirm to save.` : `Here's **${truncate(goal.title, 60)}**. Change what you need and press **Save**.`,
    cards: [actionCard(ctx, {
      kind: 'goal.update',
      icon: 'target',
      title: truncate(goal.title, 70),
      summary: `${statusPill(goal.status).label}${due ? ` · target ${clock.formatDate(due)}` : ''} · ${plural(assigned.size, 'person', 'people')}`,
      fields: show.map((k) => FIELD[k]),
      steps: [{ method: 'PATCH', path: `/goals/${goal.id}`, body, optional: true }],
      warnings: next.dueDate && next.dueDate < iso(localToday(clock)) ? ['That target date is already in the past.'] : [],
      confirmLabel: 'Save',
      successText: 'Goal updated',
      href: LINKS.goals,
      ref: ref2,
    })],
    sources: ['Goals'],
  }), ref2);
}

async function planChange(ctx, cmd) {
  const people = await peopleNamed(ctx);
  const types = cmd.object === 'goal' ? ['goal'] : cmd.object === 'task' ? ['task'] : ['task', 'goal'];
  const found = await findTarget(ctx, cmd, types, people);
  if (found.ambiguous) return whichOne('update', ctx, found.ambiguous);
  if (found.missing) {
    return done('update', answer({
      reply: `Which ${types.length === 1 ? types[0] : 'task or goal'} should I change? Name it, or pick it with **#** in the message box.`,
      followUps: [followUp('Show my open tasks', 'show my open tasks'), followUp('Show my goals', 'show my goals')],
    }));
  }
  if (found.notFound) return notFound('update', ctx, found.notFound, types.length === 1 ? types[0] : 'task or goal');
  return found.hit.type === 'goal' ? planUpdateGoal(ctx, cmd, people, found.hit) : planUpdateTask(ctx, cmd, people, found.hit);
}

/* ───────────────────────────── entry ───────────────────────────── */

/**
 * @returns {Promise<null | { intent, result }>} null when the command isn't
 *   one K-Connect can act on — the engine then answers it as a question.
 */
export async function planAction(ctx, cmd) {
  if (cmd.verb === 'approve' || cmd.verb === 'reject') return planDecision(ctx, cmd);
  if (cmd.object === 'leave') return null; // applying for leave is a question flow ("how do I apply?")

  if (cmd.verb === 'create') {
    const people = await peopleNamed(ctx);
    return cmd.object === 'goal' ? planCreateGoal(ctx, cmd, people) : planCreateTask(ctx, cmd, people);
  }

  if (cmd.verb === 'assign') {
    const people = await peopleNamed(ctx);
    // "assign a task to Rohan: …" / "assign Rohan a goal …" → new work.
    if (/^(?:a|an|new|one)\b|\b(?:a|an)\s+(?:new\s+)?(?:task|goal|project)\b/i.test(cmd.text)) {
      return cmd.object === 'goal' ? planCreateGoal(ctx, cmd, people) : planCreateTask(ctx, cmd, people);
    }
    const found = await findTarget(ctx, cmd, cmd.object === 'goal' ? ['goal'] : ['task', 'goal'], people);
    if (found.hit && (found.hit.score === undefined || found.hit.score >= 0.75)) {
      return found.hit.type === 'goal' ? planUpdateGoal(ctx, cmd, people, found.hit) : planUpdateTask(ctx, cmd, people, found.hit);
    }
    if (found.ambiguous) return whichOne('update', ctx, found.ambiguous);
    return cmd.object === 'goal' ? planCreateGoal(ctx, cmd, people) : planCreateTask(ctx, cmd, people);
  }

  if (cmd.verb === 'add') {
    const people = await peopleNamed(ctx);
    if (!people.length) return null;
    return planChange(ctx, { ...cmd, object: cmd.object || 'goal' });
  }

  return planChange(ctx, cmd);
}
