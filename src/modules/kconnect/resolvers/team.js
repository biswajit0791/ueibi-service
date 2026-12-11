/**
 * Team and leadership views: workload, risk areas, who's on leave, monthly
 * highlights and delayed goals by department.
 *
 * Gated on the caller's real reach: a team view needs people to lead, and task
 * aggregates need Task Board visibility of others (HR is deliberately limited
 * to their own board by visibleTaskWhere, so HR gets the goal/leave parts only).
 */
import { prisma } from '../../../lib/prisma.js';
import { and } from '../data/scope.js';
import { answer, followUp, action, listCard, noticeCard, noAccess } from '../lib/answer.js';
import { LINKS, OPEN_TASK_STATUSES, CLOSED_GOAL_STATUSES, plural, pick, truncate, titleCase, statusPill, clampPercent } from '../lib/format.js';
import { windowFor } from '../lib/clock.js';

const OPEN_DEP = { notIn: ['VERIFIED', 'CANCELLED', 'REJECTED'] };

function teamTaskScope(ctx) {
  const { scope } = ctx;
  return scope.isElevated ? scope.taskWhere : and(scope.taskWhere, { employeeId: { in: scope.teamIds } });
}

/**
 * "Who is in my team?" — direct reports first, then the wider team the caller
 * can see (same scope.team as every other answer: rank ceiling included).
 */
export async function teamMembers(ctx) {
  const { scope, directory, user } = ctx;
  const active = (id) => directory.byId.get(id) && directory.byId.get(id).status !== 'EXITED';
  const direct = [...scope.reports].filter(active);
  const wider = [...scope.team].filter((id) => active(id) && !scope.reports.has(id));
  if (!direct.length && !wider.length) {
    const me = directory.byId.get(user.id);
    const manager = me?.managerId && directory.byId.get(me.managerId);
    return answer({
      reply: `Nobody reports to you${manager ? `. You report to **${manager.name}**` : ''}.`,
      followUps: [followUp('My goals', 'show my goals'), followUp("Who's on leave today?", 'who is on leave today')],
    });
  }
  const row = (id) => {
    const p = directory.byId.get(id);
    return { title: p.name, subtitle: [p.designation, p.department].filter(Boolean).join(' · ') || undefined, ref: { type: 'person', id }, href: LINKS.teamMember(id) };
  };
  const byName = (a, b) => directory.byId.get(a).name.localeCompare(directory.byId.get(b).name);
  const parts = [];
  if (direct.length) parts.push(`**${plural(direct.length, 'direct report')}**`);
  if (wider.length) parts.push(`**${wider.length}** more ${wider.length === 1 ? 'person' : 'people'} in your wider ${scope.isElevated ? 'organisation' : 'team'}`);
  const first = directory.byId.get(direct[0] || wider[0]);
  return answer({
    reply: `You have ${parts.join(' and ')}. Tap anyone for their summary.`,
    cards: [
      direct.length ? listCard({ title: 'Direct reports', icon: 'users', items: direct.sort(byName).slice(0, 12).map(row), total: direct.length, actions: [action('Open Team', LINKS.team)] }) : null,
      wider.length ? listCard({ title: scope.isElevated ? 'Organisation' : 'Wider team', icon: 'users', items: wider.sort(byName).slice(0, direct.length ? 8 : 12).map(row), total: wider.length }) : null,
    ],
    followUps: [
      followUp('Team workload', 'show my team workload'),
      followUp("Who's on leave today?", 'who is on leave today'),
      followUp('Who is performing best?', 'who is performing best in my team'),
      first ? followUp(`Tell me about ${first.name.split(' ')[0]}`, `tell me about ${first.name}`, [{ type: 'person', id: first.id }]) : null,
    ],
    sources: ['Team', 'Organization Structure'],
  });
}

export async function teamLoad(ctx) {
  const { scope, clock, directory } = ctx;
  if (!scope.leadsPeople || !scope.seesTeamTasks) {
    return noAccess('team workload', [followUp('My open tasks', 'show my pending tasks'), followUp('My overdue tasks')]);
  }
  const base = and(teamTaskScope(ctx), { status: { in: OPEN_TASK_STATUSES } });
  const [open, overdue, urgent] = await Promise.all([
    prisma.task.groupBy({ by: ['employeeId'], where: base, _count: { _all: true } }),
    prisma.task.groupBy({ by: ['employeeId'], where: and(base, { dueDate: { lt: clock.todayStart } }), _count: { _all: true } }),
    prisma.task.groupBy({ by: ['employeeId'], where: and(base, { priority: { in: ['high', 'critical'] } }), _count: { _all: true } }),
  ]);

  const count = (rows) => new Map(rows.map((r) => [r.employeeId, r._count._all]));
  const overdueBy = count(overdue);
  const urgentBy = count(urgent);
  const rows = open
    .filter((r) => r.employeeId !== scope.userId && directory.byId.has(r.employeeId))
    .map((r) => {
      const p = directory.byId.get(r.employeeId);
      return {
        id: p.id,
        name: p.name,
        role: p.designation || p.department || '',
        open: r._count._all,
        overdue: overdueBy.get(r.employeeId) || 0,
        urgent: urgentBy.get(r.employeeId) || 0,
      };
    })
    .sort((a, b) => b.open - a.open || b.overdue - a.overdue)
    .slice(0, 10);

  let reply;
  if (!rows.length) reply = 'Nobody in your team has open tasks right now.';
  else {
    const topPerson = rows[0];
    reply = `**${topPerson.name}** has the heaviest load: **${plural(topPerson.open, 'open task')}**${topPerson.overdue ? `, ${topPerson.overdue} overdue` : ''}.`;
    if (rows[1]) reply += ` Next: ${rows[1].name} (${rows[1].open}).`;
  }

  return answer({
    reply,
    cards: [{
      type: 'table',
      title: 'Team workload',
      icon: 'users',
      columns: [
        { key: 'name', label: 'Member' },
        { key: 'open', label: 'Open', align: 'right' },
        { key: 'overdue', label: 'Overdue', align: 'right', tone: 'red' },
        { key: 'urgent', label: 'High priority', align: 'right' },
      ],
      rows: rows.map((r) => ({ ...r, href: LINKS.teamMember(r.id) })),
      emptyText: 'No open tasks in your team.',
      actions: [action('Open Team', LINKS.team)],
    }],
    followUps: [
      rows[0] ? followUp(`${rows[0].name.split(' ')[0]}'s tasks`, `show tasks of ${rows[0].name}`, [{ type: 'person', id: rows[0].id }]) : null,
      followUp('Who will be free in the next 15 days?', 'who will be free in the next 15 days'),
      followUp('Team risk areas', 'show my team risk areas'),
    ],
    sources: ['Tasks', 'Team'],
  });
}

export async function teamRisk(ctx) {
  const { scope, clock } = ctx;
  if (!scope.leadsPeople) return noAccess('team risk areas', [followUp('My overdue tasks'), followUp("What's blocking my work?")]);

  const goalScope = scope.isElevated
    ? scope.goalWhere
    : and(scope.goalWhere, { OR: [{ employeeId: { in: scope.teamIds } }, { assignments: { some: { employeeId: { in: scope.teamIds } } } }] });
  const soon = clock.daysFromNow(30);
  const goalsAtRiskWhere = and(goalScope, { status: { notIn: CLOSED_GOAL_STATUSES } }, { progress: { lt: 70 } }, {
    OR: [{ dueDate: { lt: soon } }, { dueDate: null, targetDate: { lt: soon } }],
  });
  const taskScope = scope.seesTeamTasks ? teamTaskScope(ctx) : null;

  const [goalsAtRisk, goalsAtRiskTop, overdueTasks, lateDeps, lateMilestones] = await Promise.all([
    prisma.goal.count({ where: goalsAtRiskWhere }),
    prisma.goal.findMany({
      where: goalsAtRiskWhere,
      select: { id: true, title: true, progress: true, dueDate: true, targetDate: true, status: true },
      orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }],
      take: 4,
    }),
    taskScope ? prisma.task.count({ where: and(taskScope, { status: { in: OPEN_TASK_STATUSES } }, { dueDate: { lt: clock.todayStart } }) }) : 0,
    taskScope ? prisma.taskDependency.count({ where: { tenantId: scope.tenantId, status: OPEN_DEP, dueDate: { lt: clock.todayStart }, sourceTask: { is: taskScope } } }) : 0,
    taskScope ? prisma.taskMilestone.count({ where: { tenantId: scope.tenantId, isDone: false, dueDate: { lt: clock.todayStart }, task: { is: taskScope } } }) : 0,
  ]);

  const lines = [
    overdueTasks && `${plural(overdueTasks, 'task')} past due`,
    goalsAtRisk && `${plural(goalsAtRisk, 'goal')} below 70% with a deadline within 30 days`,
    lateDeps && `${plural(lateDeps, 'dependency', 'dependencies')} overdue`,
    lateMilestones && `${plural(lateMilestones, 'milestone')} missed`,
  ].filter(Boolean);

  const reply = lines.length
    ? `Here are the key risk areas for your team: ${lines.length > 1 ? `${lines.slice(0, -1).join(', ')} and ${lines[lines.length - 1]}` : lines[0]}.`
    : pick(['No major risks right now — your team is on track.', 'All clear. Nothing is overdue and no goal is trending behind.'], ctx.seed);

  const stats = {
    type: 'stats',
    title: 'Risk snapshot',
    icon: 'alert',
    items: [
      taskScope && { label: 'Overdue tasks', value: overdueTasks, tone: overdueTasks ? 'red' : 'green' },
      { label: 'Goals at risk', value: goalsAtRisk, tone: goalsAtRisk ? 'orange' : 'green', hint: '<70%, due ≤30 days' },
      taskScope && { label: 'Late dependencies', value: lateDeps, tone: lateDeps ? 'red' : 'green' },
      taskScope && { label: 'Missed milestones', value: lateMilestones, tone: lateMilestones ? 'orange' : 'green' },
    ].filter(Boolean),
  };

  const cards = [stats];
  if (goalsAtRiskTop.length) {
    cards.push(listCard({
      title: 'Goals trending behind',
      icon: 'target',
      items: goalsAtRiskTop.map((g) => {
        const due = g.dueDate || g.targetDate;
        return {
          title: g.title,
          status: statusPill(g.status),
          progress: clampPercent(g.progress),
          meta: due ? clock.relativeDue(due) : undefined,
          metaTone: due && clock.dayDiff(due) < 0 ? 'red' : 'orange',
          href: LINKS.goals,
          ref: { type: 'goal', id: g.id },
        };
      }),
      total: goalsAtRisk,
      actions: [action('Open Goals', LINKS.goals)],
    }));
  }
  if (scope.isHr && !scope.seesTeamTasks) {
    cards.push(noticeCard('info', 'Task data not included', "HR access doesn't include other employees' task boards, so this view covers goals only."));
  }

  return answer({
    reply,
    cards,
    followUps: [
      goalsAtRiskTop[0] ? followUp(`Update on ${truncate(goalsAtRiskTop[0].title, 26)}`, `update on ${goalsAtRiskTop[0].title}`, [{ type: 'goal', id: goalsAtRiskTop[0].id }]) : null,
      scope.seesTeamTasks ? followUp('Team workload', 'who in my team has high pending tasks') : null,
      followUp('Delayed goals by department', 'delayed goals across departments'),
    ],
    sources: ['Goals', 'Tasks', 'Milestones'],
  });
}

export async function onLeave(ctx) {
  const { scope, clock, q, directory } = ctx;
  if (!scope.leadsPeople && !scope.isHr) return noAccess("your colleagues' leave", [followUp('My leave balance'), followUp('Status of my leave request')]);
  const window = windowFor(clock, q.timeKey || 'today');

  const where = {
    tenantId: scope.tenantId,
    status: 'APPROVED',
    startDate: { lt: window.to },
    endDate: { gte: window.from },
    ...(scope.isElevated ? {} : { employeeId: { in: scope.teamIds } }),
  };
  const [rows, total] = await Promise.all([
    prisma.leaveRequest.findMany({
      where,
      select: { id: true, employeeId: true, type: true, requestType: true, dayType: true, startDate: true, endDate: true, totalDays: true, leaveType: { select: { name: true } } },
      orderBy: { startDate: 'asc' },
      take: 12,
    }),
    prisma.leaveRequest.count({ where }),
  ]);

  const items = rows.map((r) => {
    const p = directory.byId.get(r.employeeId);
    const isWfh = r.requestType === 'WFH';
    const half = r.dayType === 'FIRST_HALF' ? ' · first half' : r.dayType === 'SECOND_HALF' ? ' · second half' : '';
    const range = clock.formatDate(r.startDate) === clock.formatDate(r.endDate)
      ? clock.formatDate(r.startDate)
      : `${clock.formatDate(r.startDate)} – ${clock.formatDate(r.endDate)}`;
    return {
      title: p?.name || 'Employee',
      subtitle: `${isWfh ? 'Work from home' : r.leaveType?.name || r.type}${half}`,
      status: isWfh ? { label: 'WFH', tone: 'blue' } : { label: 'On leave', tone: 'orange' },
      meta: range,
      metaTone: 'muted',
    };
  });

  const away = rows.filter((r) => r.requestType !== 'WFH').length;
  const wfh = rows.length - away;
  const reply = total
    ? `**${plural(total, 'person', 'people')}** ${total === 1 ? 'is' : 'are'} away or working remotely ${window.label}${wfh && away ? ` (${away} on leave, ${wfh} WFH)` : ''}.`
    : `Everyone's in ${window.label} — no approved leave or WFH${scope.isElevated ? '' : ' in your team'}.`;

  return answer({
    reply,
    cards: [listCard({ title: `Away ${window.label}`, icon: 'calendar', items, total, emptyText: 'Nobody is away.', actions: [action('Open Leave & WFH', LINKS.leaves)] })],
    followUps: [
      window.key === 'today' ? followUp('Who is off tomorrow?', 'who is on leave tomorrow') : followUp("Who's away today?", 'who is on leave today'),
      followUp('Show my pending approvals'),
    ],
    sources: ['Leave & WFH'],
  });
}

export async function highlights(ctx) {
  const { scope, clock } = ctx;
  if (!scope.leadsPeople && !scope.isElevated) {
    return noAccess('team highlights', [followUp("What's new for me?", "what's new"), followUp('Show my goals')]);
  }
  const month = { gte: clock.monthStart, lt: clock.monthEnd };
  const goalScope = scope.goalWhere;
  const taskScope = scope.seesTeamTasks ? scope.taskWhere : null;
  const leaveScope = scope.isElevated ? {} : { employeeId: { in: scope.teamIds } };

  const [goalsCompleted, activeGoals, overdueGoals, tasksDone, tasksOpenOverdue, leavesApproved, joiners] = await Promise.all([
    prisma.goal.count({ where: and(goalScope, { status: 'COMPLETED' }, { OR: [{ closedAt: month }, { closedAt: null, updatedAt: month }] }) }),
    prisma.goal.count({ where: and(goalScope, { status: { notIn: CLOSED_GOAL_STATUSES } }) }),
    prisma.goal.count({ where: and(goalScope, { status: { notIn: CLOSED_GOAL_STATUSES } }, { OR: [{ dueDate: { lt: clock.todayStart } }, { dueDate: null, targetDate: { lt: clock.todayStart } }] }) }),
    taskScope ? prisma.task.count({ where: and(taskScope, { status: 'done' }, { OR: [{ actualCompletionDate: month }, { actualCompletionDate: null, updatedAt: month }] }) }) : null,
    taskScope ? prisma.task.count({ where: and(taskScope, { status: { in: OPEN_TASK_STATUSES } }, { dueDate: { lt: clock.todayStart } }) }) : null,
    prisma.leaveRequest.count({ where: { tenantId: scope.tenantId, status: 'APPROVED', startDate: month, ...leaveScope } }),
    scope.isElevated ? prisma.employeeOnboarding.count({ where: { tenantId: scope.tenantId, createdAt: month } }) : null,
  ]);

  const onTrack = activeGoals ? Math.round(((activeGoals - overdueGoals) / activeGoals) * 100) : 100;
  const monthName = new Intl.DateTimeFormat('en-IN', { month: 'long', timeZone: 'UTC' }).format(new Date(clock.monthStart.getTime() + 12 * 3_600_000));

  const bits = [
    `**${onTrack}%** of active goals are on track`,
    tasksDone !== null && `**${plural(tasksDone, 'task')}** completed`,
    `**${plural(goalsCompleted, 'goal')}** closed`,
  ].filter(Boolean);

  return answer({
    reply: `Here are the highlights for ${monthName}: ${bits.slice(0, -1).join(', ')} and ${bits[bits.length - 1]}.`,
    cards: [{
      type: 'stats',
      title: `${monthName} highlights`,
      icon: 'chart',
      items: [
        { label: 'Goals on track', value: `${onTrack}%`, tone: onTrack >= 80 ? 'green' : onTrack >= 60 ? 'orange' : 'red', hint: `${activeGoals} active` },
        { label: 'Goals closed', value: goalsCompleted, tone: 'purple' },
        tasksDone !== null && { label: 'Tasks completed', value: tasksDone, tone: 'green' },
        tasksOpenOverdue !== null && { label: 'Tasks overdue', value: tasksOpenOverdue, tone: tasksOpenOverdue ? 'red' : 'green' },
        { label: 'Leaves approved', value: leavesApproved, tone: 'blue' },
        joiners !== null && { label: 'New joiners', value: joiners, tone: 'purple' },
      ].filter(Boolean),
      actions: [action('Open Dashboard', LINKS.dashboard)],
    }],
    followUps: [followUp('Delayed goals by department', 'delayed goals across departments'), followUp('Team risk areas', 'show my team risk areas'), followUp('Who is on leave today?')],
    sources: ['Goals', 'Tasks', 'Leave & WFH'],
  });
}

export async function delayedByDepartment(ctx) {
  const { scope, clock, directory } = ctx;
  if (!scope.isElevated && !scope.leadsPeople) return noAccess('department-level goal reports', [followUp('Show my goals')]);

  const rows = await prisma.goal.findMany({
    where: and(scope.goalWhere, { status: { notIn: CLOSED_GOAL_STATUSES } }, {
      OR: [{ dueDate: { lt: clock.todayStart } }, { dueDate: null, targetDate: { lt: clock.todayStart } }],
    }),
    select: { employeeId: true, assignments: { select: { employeeId: true }, take: 1 } },
    take: 2000,
  });

  const byDept = new Map();
  for (const g of rows) {
    const ownerId = g.employeeId || g.assignments[0]?.employeeId;
    const dept = (ownerId && directory.byId.get(ownerId)?.department) || 'Unassigned';
    byDept.set(dept, (byDept.get(dept) || 0) + 1);
  }
  const table = [...byDept.entries()].map(([department, delayed]) => ({ department: titleCase(department), delayed })).sort((a, b) => b.delayed - a.delayed);

  const reply = rows.length
    ? `**${plural(rows.length, 'goal')}** ${rows.length === 1 ? 'is' : 'are'} past due across ${plural(table.length, 'department')}. **${table[0].department}** has the most (${table[0].delayed}).`
    : 'No goals are past their due date in any department.';

  return answer({
    reply,
    cards: [{
      type: 'table',
      title: 'Delayed goals by department',
      icon: 'building',
      columns: [{ key: 'department', label: 'Department' }, { key: 'delayed', label: 'Delayed goals', align: 'right', tone: 'red' }],
      rows: table,
      emptyText: 'No delayed goals.',
      actions: [action('Open Goals', LINKS.goals)],
    }],
    followUps: [followUp('Which goals are delayed?', 'show delayed goals of my team'), followUp("This month's highlights", "summarize this month's performance")],
    sources: ['Goals'],
  });
}

/** "How is Rohit doing?" — a one-glance view of a colleague in scope. */
export async function personSummary(ctx) {
  const { scope, clock, person, directory } = ctx;
  const p = directory.byId.get(person.id);
  const seesTasks = scope.seesTeamTasks;
  const personTasks = and(scope.taskWhere, { OR: [{ employeeId: person.id }, { assigneeIds: { has: person.id } }] }, { status: { in: OPEN_TASK_STATUSES } });
  const goalScope = and(scope.goalWhere, { OR: [{ employeeId: person.id }, { assignments: { some: { employeeId: person.id } } }] }, { status: { notIn: CLOSED_GOAL_STATUSES } });

  const [openTasks, overdueTasks, goals, leaveToday] = await Promise.all([
    seesTasks ? prisma.task.count({ where: personTasks }) : null,
    seesTasks ? prisma.task.count({ where: and(personTasks, { dueDate: { lt: clock.todayStart } }) }) : null,
    prisma.goal.findMany({ where: goalScope, select: { id: true, title: true, status: true, progress: true, dueDate: true, targetDate: true }, orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }], take: 5 }),
    (scope.isElevated || scope.reports.has(person.id))
      ? prisma.leaveRequest.findFirst({ where: { tenantId: scope.tenantId, employeeId: person.id, status: 'APPROVED', startDate: { lt: clock.todayEnd }, endDate: { gte: clock.todayStart } }, select: { requestType: true } })
      : null,
  ]);

  const parts = [];
  if (openTasks !== null) parts.push(`**${plural(openTasks, 'open task')}**${overdueTasks ? ` (${overdueTasks} overdue)` : ''}`);
  parts.push(`**${plural(goals.length, 'active goal')}**`);
  let reply = `**${person.label}** has ${parts.join(' and ')}.`;
  if (leaveToday) reply += leaveToday.requestType === 'WFH' ? ' Working from home today.' : ' On leave today.';

  return answer({
    reply,
    cards: [
      {
        type: 'stats',
        title: person.label,
        subtitle: p?.designation || p?.department || undefined,
        icon: 'user',
        items: [
          openTasks !== null && { label: 'Open tasks', value: openTasks, tone: 'blue' },
          overdueTasks !== null && { label: 'Overdue', value: overdueTasks, tone: overdueTasks ? 'red' : 'green' },
          { label: 'Active goals', value: goals.length, tone: 'purple' },
          leaveToday && { label: 'Today', value: leaveToday.requestType === 'WFH' ? 'WFH' : 'On leave', tone: 'orange' },
        ].filter(Boolean),
        actions: scope.leadsPeople ? [action('Open profile', LINKS.teamMember(person.id))] : [],
      },
      goals.length ? listCard({
        title: 'Goals',
        icon: 'target',
        items: goals.map((g) => {
          const due = g.dueDate || g.targetDate;
          return { title: g.title, status: statusPill(g.status), progress: clampPercent(g.progress), meta: due ? clock.relativeDue(due) : undefined, metaTone: due && clock.dayDiff(due) < 0 ? 'red' : 'muted', ref: { type: 'goal', id: g.id } };
        }),
      }) : null,
    ],
    followUps: [
      seesTasks ? followUp(`${person.label.split(' ')[0]}'s tasks`, `show tasks of ${person.label}`, [{ type: 'person', id: person.id }]) : null,
      seesTasks ? followUp(`How is ${person.label.split(' ')[0]} performing?`, `how is ${person.label} performing`, [{ type: 'person', id: person.id }]) : null,
      followUp(`Schedule a 1:1`, `schedule a 1:1 with ${person.label}`, [{ type: 'person', id: person.id }]),
      followUp(`Appreciate ${person.label.split(' ')[0]}`, `appreciate ${person.label}`, [{ type: 'person', id: person.id }]),
      seesTasks ? followUp(`When will ${person.label.split(' ')[0]} be free?`, `when will ${person.label} be free`, [{ type: 'person', id: person.id }]) : null,
    ],
    context: { type: 'person', id: person.id, label: person.label },
    sources: ['Tasks', 'Goals', 'Leave & WFH'],
  });
}
