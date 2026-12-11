/**
 * Goals ("projects"), tasks, milestones and dependencies.
 *
 * Every query is AND-ed with the caller's scope (scope.goalWhere / scope.taskWhere)
 * so an answer can never include a record the Goals page or Task Board would hide.
 */
import { prisma } from '../../../lib/prisma.js';
import { and, mineTaskWhere, personTaskWhere } from '../data/scope.js';
import { answer, followUp, action, listCard, noticeCard } from '../lib/answer.js';
import {
  LINKS, OPEN_TASK_STATUSES, CLOSED_GOAL_STATUSES, taskStatusPill, statusPill, isTaskOpen, plural, pick, truncate, clampPercent,
} from '../lib/format.js';
import { windowFor } from '../lib/clock.js';
import { has } from '../nlu/parse.js';
import { forecastGoals, calendar } from './analytics.js';

const DUE_ASC = [{ dueDate: { sort: 'asc', nulls: 'last' } }, { updatedAt: 'desc' }];
const OPEN_DEP = { notIn: ['VERIFIED', 'CANCELLED', 'REJECTED'] };

function dueMeta(clock, date, open = true) {
  if (!date) return { meta: 'No due date', metaTone: 'muted' };
  const diff = clock.dayDiff(date);
  return {
    meta: clock.relativeDue(date, { done: !open }),
    metaTone: open && diff < 0 ? 'red' : open && diff <= 1 ? 'orange' : 'muted',
  };
}

function personName(ctx, id) {
  return ctx.directory.byId.get(id)?.name || null;
}

function taskItem(ctx, t, { showOwner = false } = {}) {
  const open = isTaskOpen(t.status);
  const owner = showOwner && t.employeeId !== ctx.user.id ? personName(ctx, t.employeeId) : null;
  return {
    title: t.title,
    subtitle: [t.goal?.title ? truncate(t.goal.title, 40) : null, owner].filter(Boolean).join(' · ') || undefined,
    status: taskStatusPill(t.status),
    progress: open ? clampPercent(t.progress) : undefined,
    ...dueMeta(ctx.clock, t.dueDate, open),
    href: LINKS.tasks,
  };
}

/**
 * Which tasks a question is about: an explicit goal/task, a named colleague,
 * "my team", or (default) just mine.
 */
function taskSubjectWhere(ctx) {
  const { entity, person, q, scope, user } = ctx;
  if (entity?.type === 'goal') return { goalId: entity.id };
  if (entity?.type === 'task') return { OR: [{ id: entity.id }, { isDependencyOf: entity.id }] };
  if (person && scope.seesTeamTasks) return personTaskWhere(person.id);
  if (has(q, 'team') && scope.seesTeamTasks) return { employeeId: { not: user.id } };
  return mineTaskWhere(user.id);
}

function subjectLabel(ctx) {
  const { entity, person, q, scope } = ctx;
  if (entity) return { who: `**${truncate(entity.label, 50)}**`, own: false };
  if (person && scope.seesTeamTasks) return { who: `**${person.label}**`, own: false };
  if (has(q, 'team') && scope.seesTeamTasks) return { who: 'your team', own: false };
  return { who: 'you', own: true };
}

/* ───────────────────────────── detail ───────────────────────────── */

/** Goal stages someone may approve from chat (actions/plan.js GOAL_STAGES). */
const AWAITING_DECISION = ['PENDING_APPROVAL', 'PENDING_MANAGER_REVIEW', 'SUBMITTED', 'PENDING_HR_REVIEW'];

export async function goalDetail(ctx, goalId) {
  const { clock, scope } = ctx;
  const goal = await prisma.goal.findFirst({
    where: and(scope.goalWhere, { id: goalId }),
    select: {
      id: true, title: true, status: true, progress: true, priority: true, category: true,
      dueDate: true, targetDate: true, updatedAt: true, milestones: true, completedMilestones: true,
      employee: { select: { name: true } },
      ownerManager: { select: { name: true } },
      assignments: { select: { progress: true, status: true, employee: { select: { name: true } } }, take: 6 },
      tasks: {
        where: scope.taskWhere,
        select: { id: true, title: true, status: true, dueDate: true, progress: true, employeeId: true },
        orderBy: DUE_ASC,
        take: 200,
      },
    },
  });
  if (!goal) return null;

  const due = goal.dueDate || goal.targetDate;
  const tasks = goal.tasks;
  const done = tasks.filter((t) => t.status === 'done').length;
  const open = tasks.filter((t) => isTaskOpen(t.status));
  const overdue = open.filter((t) => t.dueDate && clock.dayDiff(t.dueDate) < 0).length;
  const pill = statusPill(goal.status);
  const progress = clampPercent(goal.progress);
  const owner = goal.employee?.name || goal.assignments[0]?.employee?.name || goal.ownerManager?.name;

  // Delivery forecast from open tasks and their owners' learned pace (best effort).
  let fc = null;
  try {
    if (goal.status !== 'COMPLETED') {
      const cal = await calendar(ctx);
      const f = (await forecastGoals(ctx, [goal])).get(goal.id);
      if (f && f.status !== 'unknown') fc = { ...f, when: f.projected != null ? clock.formatDate(cal.dateOf(f.projected)) : null };
    }
  } catch (err) {
    console.warn('[kconnect] goal forecast skipped', err?.message);
  }

  const sentences = [
    `Here's the latest on **${goal.title}**: it's **${pill.label}** at **${progress}%**${due ? `, due **${clock.formatDate(due)}** (${clock.relativeDue(due, { done: goal.status === 'COMPLETED' })})` : ''}.`,
  ];
  if (tasks.length) sentences.push(`${done} of ${plural(tasks.length, 'task')} ${done === 1 ? 'is' : 'are'} done${overdue ? `, and **${overdue} ${overdue === 1 ? 'is' : 'are'} overdue**` : ''}.`);
  if (fc?.status === 'on_track' && fc.when) sentences.push(`At the current pace it should finish around **${fc.when}**, on time.`);
  if (fc?.status === 'late') sentences.push(`Forecast: likely to finish around **${fc.when}**, ~${fc.slip} working ${fc.slip === 1 ? 'day' : 'days'} late.`);
  if (fc?.status === 'at_risk') sentences.push(`Forecast: **at risk**${fc.when ? `, expected around ${fc.when}` : ', progress is behind the clock'}.`);

  const fields = [
    { label: 'Status', value: pill.label, tone: pill.tone },
    { label: 'Progress', value: `${progress}%` },
    fc && { label: 'Forecast', value: fc.status === 'on_track' ? `On track${fc.when ? ` · ~${fc.when}` : ''}` : fc.status === 'late' ? `~${fc.slip}d late · ~${fc.when}` : fc.status === 'overdue' ? 'Overdue' : `At risk${fc.when ? ` · ~${fc.when}` : ''}`, tone: fc.status === 'on_track' ? 'green' : fc.status === 'at_risk' ? 'orange' : 'red' },
    owner && { label: 'Owner', value: owner },
    due && { label: 'Due', value: `${clock.formatDate(due)} · ${clock.relativeDue(due, { done: goal.status === 'COMPLETED' })}`, tone: clock.dayDiff(due) < 0 && goal.status !== 'COMPLETED' ? 'red' : undefined },
    goal.priority && { label: 'Priority', value: goal.priority[0].toUpperCase() + goal.priority.slice(1) },
    goal.milestones > 0 && { label: 'Milestones', value: `${goal.completedMilestones} of ${goal.milestones} done` },
    tasks.length > 0 && { label: 'Tasks', value: `${done} of ${tasks.length} done` },
    { label: 'Last updated', value: clock.relativePast(goal.updatedAt) },
  ].filter(Boolean);

  const sections = [];
  if (open.length) sections.push({ title: 'Open tasks', items: open.slice(0, 4).map((t) => taskItem(ctx, t, { showOwner: true })) });
  if (goal.assignments.length > 1) {
    sections.push({
      title: 'Assignees',
      items: goal.assignments.map((a) => ({ title: a.employee?.name || 'Employee', status: statusPill(a.status), progress: clampPercent(a.progress) })),
    });
  }

  const ref = [{ type: 'goal', id: goal.id }];
  return answer({
    reply: sentences.join(' '),
    cards: [{ type: 'entity', kind: 'goal', title: goal.title, status: pill, progress, fields, sections, actions: [action('Open in Goals', LINKS.goals)] }],
    followUps: [
      // Quick actions first: each opens a confirmation card, nothing changes until confirmed.
      AWAITING_DECISION.includes(goal.status) ? followUp('Approve it', 'approve it', ref) : null,
      open.length ? followUp('Show its open tasks', 'show its open tasks', ref) : null,
      followUp("What's blocking it?", "what's blocking it", ref),
      followUp('Follow this goal', 'follow it', ref),
      followUp('Upcoming milestones', 'upcoming milestones for it', ref),
    ],
    context: { type: 'goal', id: goal.id, label: goal.title },
    sources: ['Goals', 'Tasks'],
  });
}

export async function taskDetail(ctx, taskId) {
  const { clock, scope } = ctx;
  const task = await prisma.task.findFirst({
    where: and(scope.taskWhere, { id: taskId }),
    select: {
      id: true, title: true, status: true, progress: true, priority: true, dueDate: true, startDate: true,
      updatedAt: true, assigneeIds: true, employeeId: true, onHoldReason: true,
      goal: { select: { id: true, title: true } },
      milestones: { select: { title: true, dueDate: true, isDone: true, status: true, progress: true }, orderBy: { order: 'asc' } },
      sourceDependencies: {
        where: { status: OPEN_DEP },
        select: { title: true, status: true, dueDate: true, targetManager: { select: { name: true } } },
        take: 5,
      },
    },
  });
  if (!task) return null;

  const pill = taskStatusPill(task.status);
  const open = isTaskOpen(task.status);
  const progress = clampPercent(task.progress);
  const owner = personName(ctx, task.employeeId);
  const coAssignees = task.assigneeIds.filter((id) => id !== task.employeeId).map((id) => personName(ctx, id)).filter(Boolean);

  const sentences = [`**${task.title}** is **${pill.label}**${open ? ` at **${progress}%**` : ''}${task.dueDate ? `, due **${clock.formatDate(task.dueDate)}** (${clock.relativeDue(task.dueDate, { done: !open })})` : ''}.`];
  if (task.status === 'on_hold' && task.onHoldReason) sentences.push(`It's on hold: ${truncate(task.onHoldReason, 120)}`);
  if (task.sourceDependencies.length) sentences.push(`It's waiting on **${plural(task.sourceDependencies.length, 'dependency', 'dependencies')}**.`);

  const doneMilestones = task.milestones.filter((m) => m.isDone).length;
  const fields = [
    { label: 'Status', value: pill.label, tone: pill.tone },
    { label: 'Progress', value: `${progress}%` },
    owner && { label: 'Owner', value: owner },
    coAssignees.length && { label: 'Also assigned', value: coAssignees.slice(0, 3).join(', ') },
    task.dueDate && { label: 'Due', value: `${clock.formatDate(task.dueDate)} · ${clock.relativeDue(task.dueDate, { done: !open })}`, tone: open && clock.dayDiff(task.dueDate) < 0 ? 'red' : undefined },
    task.goal && { label: 'Goal', value: task.goal.title },
    task.priority && { label: 'Priority', value: task.priority[0].toUpperCase() + task.priority.slice(1) },
    task.milestones.length && { label: 'Milestones', value: `${doneMilestones} of ${task.milestones.length} done` },
    { label: 'Last updated', value: clock.relativePast(task.updatedAt) },
  ].filter(Boolean);

  const sections = [];
  if (task.milestones.length) {
    sections.push({
      title: 'Milestones',
      items: task.milestones.map((m) => ({
        title: m.title,
        status: m.isDone ? { label: 'Done', tone: 'green' } : statusPill(m.status),
        ...dueMeta(clock, m.dueDate, !m.isDone),
      })),
    });
  }
  if (task.sourceDependencies.length) {
    sections.push({
      title: 'Waiting on',
      items: task.sourceDependencies.map((d) => ({
        title: d.title,
        subtitle: d.targetManager?.name ? `With ${d.targetManager.name}` : undefined,
        status: statusPill(d.status),
        ...dueMeta(clock, d.dueDate),
      })),
    });
  }

  const ref = [{ type: 'task', id: task.id }];
  return answer({
    reply: sentences.join(' '),
    cards: [{ type: 'entity', kind: 'task', title: task.title, status: pill, progress, fields, sections, actions: [action('Open Task Board', LINKS.tasks)] }],
    followUps: [
      open && task.status !== 'pending_approval' ? followUp('Mark it done', 'mark it as done', ref) : null,
      open && task.dueDate ? followUp('Push by 3 days', 'push it by 3 days', ref) : null,
      task.goal ? followUp('Update on its goal', `update on ${task.goal.title}`, [{ type: 'goal', id: task.goal.id }]) : null,
      followUp("What's blocking it?", "what's blocking it", ref),
      followUp('What else is due this week?', 'my tasks due this week'),
    ],
    context: { type: 'task', id: task.id, label: task.title },
    sources: ['Tasks'],
  });
}

/* ───────────────────────────── lists ───────────────────────────── */

export async function goalList(ctx) {
  const { q, scope, user, clock, person } = ctx;
  const delayed = has(q, 'overdue', 'risk');
  const completed = has(q, 'completed') && !delayed;
  const pending = has(q, 'pending', 'approval') && !delayed && !completed;

  let who;
  let whoLabel = 'You have';
  if (person) {
    who = { OR: [{ employeeId: person.id }, { assignments: { some: { employeeId: person.id } } }] };
    whoLabel = `**${person.label}** has`;
  } else if (has(q, 'team') && scope.leadsPeople) {
    who = { OR: [{ employeeId: { in: scope.teamIds } }, { assignments: { some: { employeeId: { in: scope.teamIds } } } }] };
    whoLabel = 'Your team has';
  } else {
    who = { OR: [{ employeeId: user.id }, { assignments: { some: { employeeId: user.id } } }] };
  }

  let statusWhere = { status: { notIn: CLOSED_GOAL_STATUSES } };
  if (completed) statusWhere = { status: 'COMPLETED' };
  if (pending) statusWhere = { status: { in: ['PENDING_APPROVAL', 'PENDING_MANAGER_REVIEW', 'PENDING_HR_REVIEW', 'READY_FOR_SUBMISSION', 'CHANGES_REQUESTED'] } };
  const delayedWhere = delayed
    ? { OR: [{ dueDate: { lt: clock.todayStart } }, { dueDate: null, targetDate: { lt: clock.todayStart } }] }
    : null;

  const where = and(scope.goalWhere, who, statusWhere, delayedWhere);
  const [rows, total] = await Promise.all([
    prisma.goal.findMany({
      where,
      select: { id: true, title: true, status: true, progress: true, priority: true, dueDate: true, targetDate: true, employeeId: true },
      orderBy: completed ? [{ updatedAt: 'desc' }] : DUE_ASC,
      take: 8,
    }),
    prisma.goal.count({ where }),
  ]);

  const adjective = delayed ? 'delayed' : completed ? 'completed' : pending ? 'in review' : 'active';
  const overdueCount = completed ? 0 : rows.filter((g) => {
    const due = g.dueDate || g.targetDate;
    return due && clock.dayDiff(due) < 0;
  }).length;

  let reply;
  if (!total) {
    reply = delayed
      ? pick(["Good news — nothing is running late. No goals are past their due date.", 'No delayed goals right now. Everything is within its timeline.'], ctx.seed)
      : `I couldn't find any ${adjective} goals${person ? ` for **${person.label}**` : ''}.`;
  } else {
    reply = `${whoLabel} **${plural(total, `${adjective} goal`)}**.`;
    if (!delayed && overdueCount) reply += ` **${overdueCount}** of the ones below ${overdueCount === 1 ? 'is' : 'are'} past due.`;
  }

  const items = rows.map((g) => {
    const due = g.dueDate || g.targetDate;
    const open = g.status !== 'COMPLETED';
    return {
      title: g.title,
      subtitle: g.employeeId && g.employeeId !== user.id ? personName(ctx, g.employeeId) || undefined : undefined,
      status: statusPill(g.status),
      progress: clampPercent(g.progress),
      ...dueMeta(clock, due, open),
      href: LINKS.goals,
      ref: { type: 'goal', id: g.id },
    };
  });

  const first = rows[0];
  return answer({
    reply,
    cards: [listCard({ title: `${adjective[0].toUpperCase()}${adjective.slice(1)} goals`, icon: 'target', items, total, emptyText: 'Nothing to show here.', actions: [action('Open Goals', LINKS.goals)] })],
    followUps: [
      first ? followUp(`Update on ${truncate(first.title, 28)}`, `update on ${first.title}`, [{ type: 'goal', id: first.id }]) : null,
      delayed ? followUp('Show all my goals', 'show my goals') : followUp('Which goals are delayed?', 'which of my goals are delayed'),
      followUp("What's blocking my work?"),
    ],
    sources: ['Goals'],
  });
}

export async function taskList(ctx) {
  const { q, scope, clock } = ctx;
  const completed = has(q, 'completed') && !has(q, 'pending', 'overdue');
  const overdue = has(q, 'overdue');
  const window = overdue ? null : windowFor(clock, q.timeKey);

  const statusWhere = completed ? { status: 'done' } : { status: { in: OPEN_TASK_STATUSES } };
  let dateWhere = null;
  if (overdue) dateWhere = { dueDate: { lt: clock.todayStart } };
  else if (window) dateWhere = completed ? { updatedAt: { gte: window.from, lt: window.to } } : { dueDate: { gte: window.from, lt: window.to } };

  const where = and(scope.taskWhere, taskSubjectWhere(ctx), statusWhere, dateWhere);
  const [rows, total] = await Promise.all([
    prisma.task.findMany({
      where,
      select: { id: true, title: true, status: true, progress: true, dueDate: true, employeeId: true, goal: { select: { title: true } } },
      orderBy: completed ? [{ updatedAt: 'desc' }] : DUE_ASC,
      take: 8,
    }),
    prisma.task.count({ where }),
  ]);

  const subject = subjectLabel(ctx);
  const kind = overdue ? 'overdue task' : completed ? 'completed task' : 'open task';
  const when = window ? ` ${completed ? 'completed' : 'due'} ${window.label}` : '';
  const verb = subject.own ? 'You have' : subject.who === 'your team' ? 'Your team has' : `${subject.who} has`;

  let reply;
  if (!total) {
    reply = overdue
      ? pick(["You're on track — nothing is overdue.", 'Nothing overdue. Nice work staying on top of things.'], ctx.seed)
      : window && !completed
        ? `Nothing is due ${window.label}${subject.own ? ' for you' : ''}. ${pick(['Clear runway!', 'A good time to get ahead.'], ctx.seed)}`
        : `I couldn't find any ${kind}s${when}.`;
  } else {
    reply = `${verb} **${plural(total, kind)}**${when}.`;
    const next = rows.find((t) => t.dueDate && !completed);
    if (next && !overdue && !window) reply += ` Next up: **${truncate(next.title, 50)}** (${clock.relativeDue(next.dueDate)}).`;
    if (overdue && rows[0]) reply += ` The oldest is **${truncate(rows[0].title, 50)}** (${clock.relativeDue(rows[0].dueDate)}).`;
  }

  const showOwner = !subject.own;
  const title = overdue ? 'Overdue tasks' : completed ? `Completed${when}` : window ? `Due ${window.label}` : 'Open tasks';
  return answer({
    reply,
    cards: [listCard({
      title,
      icon: overdue ? 'alert' : 'check',
      items: rows.map((t) => ({ ...taskItem(ctx, t, { showOwner }), ref: { type: 'task', id: t.id } })),
      total,
      emptyText: 'Nothing here.',
      actions: [action('Open Task Board', LINKS.tasks)],
    })],
    followUps: [
      rows[0] ? followUp(`Status of ${truncate(rows[0].title, 26)}`, `status of ${rows[0].title}`, [{ type: 'task', id: rows[0].id }]) : null,
      overdue ? followUp('Due this week', 'my tasks due this week') : followUp('Anything overdue?', 'my overdue tasks'),
      followUp("What's blocking my work?"),
    ],
    context: ctx.entity || null,
    sources: ['Tasks'],
  });
}

export async function blockers(ctx) {
  const { scope, clock } = ctx;
  const subject = subjectLabel(ctx);
  const taskScope = and(scope.taskWhere, taskSubjectWhere(ctx), { status: { in: OPEN_TASK_STATUSES } });

  const depWhere = { tenantId: scope.tenantId, status: OPEN_DEP, sourceTask: { is: taskScope } };
  const heldWhere = and(taskScope, { status: { in: ['pending_on_others', 'on_hold'] } });
  const [deps, depTotal, held] = await Promise.all([
    prisma.taskDependency.findMany({
      where: depWhere,
      select: {
        id: true, title: true, status: true, dueDate: true, dependencyType: true,
        targetManager: { select: { name: true } },
        sourceTask: { select: { title: true } },
      },
      orderBy: DUE_ASC,
      take: 8,
    }),
    prisma.taskDependency.count({ where: depWhere }),
    prisma.task.findMany({
      where: heldWhere,
      select: { id: true, title: true, status: true, progress: true, dueDate: true, employeeId: true, onHoldReason: true, goal: { select: { title: true } } },
      orderBy: DUE_ASC,
      take: 5,
    }),
  ]);

  const target = subject.own ? 'your work' : subject.who;
  let reply;
  if (!depTotal && !held.length) {
    reply = pick([`Nothing is blocking ${target} right now.`, `All clear — no open dependencies or holds on ${target}.`], ctx.seed);
  } else {
    const parts = [];
    if (depTotal) parts.push(`**${plural(depTotal, 'open dependency', 'open dependencies')}**`);
    if (held.length) parts.push(`**${plural(held.length, 'task')}** on hold or waiting on others`);
    reply = `${parts.join(' and ')} ${depTotal + held.length === 1 ? 'is' : 'are'} holding up ${target}.`;
    const late = deps.find((d) => d.dueDate && clock.dayDiff(d.dueDate) < 0);
    if (late) reply += ` **${truncate(late.title, 40)}** is already ${clock.relativeDue(late.dueDate)}.`;
  }

  const cards = [];
  if (depTotal || !held.length) {
    cards.push(listCard({
      title: 'Open dependencies',
      icon: 'link',
      items: deps.map((d) => ({
        title: d.title,
        subtitle: [d.sourceTask?.title ? `For ${truncate(d.sourceTask.title, 40)}` : null, d.targetManager?.name ? `with ${d.targetManager.name}` : null].filter(Boolean).join(' · '),
        status: statusPill(d.status),
        ...dueMeta(clock, d.dueDate),
        href: LINKS.tasks,
      })),
      total: depTotal,
      emptyText: 'No open dependencies.',
      actions: [action('Open Task Board', LINKS.tasks)],
    }));
  }
  if (held.length) {
    cards.push(listCard({
      title: 'On hold / waiting on others',
      icon: 'pause',
      items: held.map((t) => {
        const item = taskItem(ctx, t, { showOwner: !subject.own });
        return t.onHoldReason ? { ...item, subtitle: truncate(t.onHoldReason, 60) } : item;
      }),
    }));
  }

  return answer({
    reply,
    cards,
    followUps: [followUp('Upcoming milestones'), followUp('My overdue tasks'), followUp('Show my pending approvals')],
    context: ctx.entity || null,
    sources: ['Tasks', 'Dependencies'],
  });
}

export async function milestones(ctx) {
  const { scope, clock } = ctx;
  const subject = subjectLabel(ctx);
  const horizon = clock.daysFromNow(15);
  const where = {
    tenantId: scope.tenantId,
    isDone: false,
    dueDate: { lt: horizon },
    task: { is: and(scope.taskWhere, taskSubjectWhere(ctx)) },
  };
  const [rows, total] = await Promise.all([
    prisma.taskMilestone.findMany({
      where,
      select: { id: true, title: true, status: true, dueDate: true, progress: true, task: { select: { title: true } } },
      orderBy: { dueDate: 'asc' },
      take: 8,
    }),
    prisma.taskMilestone.count({ where }),
  ]);

  const overdue = rows.filter((m) => clock.dayDiff(m.dueDate) < 0).length;
  let reply;
  if (!total) reply = `No milestones are due in the next two weeks${subject.own ? '' : ` for ${subject.who}`}.`;
  else {
    reply = `**${plural(total, 'milestone')}** ${total === 1 ? 'is' : 'are'} due in the next two weeks${subject.own ? '' : ` for ${subject.who}`}.`;
    if (overdue) reply += ` **${overdue}** ${overdue === 1 ? 'has' : 'have'} already slipped past the due date.`;
  }

  return answer({
    reply,
    cards: [listCard({
      title: 'Upcoming milestones',
      icon: 'flag',
      items: rows.map((m) => ({
        title: m.title,
        subtitle: m.task?.title ? truncate(m.task.title, 50) : undefined,
        status: statusPill(m.status),
        progress: clampPercent(m.progress),
        ...dueMeta(clock, m.dueDate),
        href: LINKS.tasks,
      })),
      total,
      emptyText: 'No milestones due soon.',
      actions: [action('Open Task Board', LINKS.tasks)],
    })],
    followUps: [followUp("What's blocking my work?"), followUp('Tasks due this week', 'my tasks due this week'), followUp('Show my goals')],
    context: ctx.entity || null,
    sources: ['Milestones'],
  });
}

/** Answer for "update on <thing>" when nothing in scope matched. */
export function notFound(phrase) {
  return answer({
    reply: `I couldn't find a goal or task matching **${truncate(phrase, 60)}** that you have access to.`,
    cards: [noticeCard('info', 'Try picking it from the list', 'Type # in the message box to search your goals and tasks by name, or check the spelling.')],
    followUps: [followUp('Show my goals'), followUp('Show my open tasks', 'show my pending tasks')],
  });
}
