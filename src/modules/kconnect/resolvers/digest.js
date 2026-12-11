/**
 * "What's new?" digest, the pending-approvals inbox, and the lightweight
 * summary counts behind the launcher badge and the welcome card.
 */
import { prisma } from '../../../lib/prisma.js';
import { HR_ROLES, hasRole } from '../../../lib/roles.js';
import { and, mineTaskWhere } from '../data/scope.js';
import { answer, followUp } from '../lib/answer.js';
import { LINKS, OPEN_TASK_STATUSES, plural, pick, firstName, truncate, taskStatusPill, statusPill, listJoin } from '../lib/format.js';
import { TtlCache } from '../lib/ttlCache.js';
import { isLeadership } from '../../../lib/capabilities.js';
import { TENANT_WIDE_GOVERNANCE_ROLES, APPROVAL_ELIGIBLE_ROLES } from '../../../services/profileApproval.service.js';
import { cxoWhere } from './engage.js';
import { kconnectConfig } from '../config.js';

const summaryCache = new TtlCache({ ttlMs: kconnectConfig.summaryTtlMs, max: 5000 });

/**
 * Every queue where something is waiting on the caller. Each source mirrors the
 * module that owns it; `countsOnly` skips the item queries (badge path).
 */
async function collectApprovals(ctx, { countsOnly = false } = {}) {
  const { scope, user } = ctx;
  const reports = [...scope.reports];
  const isHr = hasRole(user.role, HR_ROLES);
  const take = countsOnly ? 0 : 5;

  const sources = [];

  if (reports.length) {
    sources.push({
      key: 'leave',
      label: 'Leave & WFH requests',
      icon: 'calendar',
      href: LINKS.leaves,
      model: prisma.leaveRequest,
      where: { tenantId: scope.tenantId, status: 'PENDING', managerStatus: 'Pending', employeeId: { in: reports } },
      select: { id: true, employeeId: true, requestType: true, type: true, startDate: true, totalDays: true, leaveType: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
      item: (r) => ({
        title: ctx.directory.byId.get(r.employeeId)?.name || 'Employee',
        subtitle: `${r.requestType === 'WFH' ? 'WFH' : r.leaveType?.name || r.type} · ${ctx.clock.formatDate(r.startDate)} · ${r.totalDays} ${r.totalDays === 1 ? 'day' : 'days'}`,
        status: { label: 'Awaiting you', tone: 'orange' },
        href: LINKS.leaves,
      }),
    });
  }
  if (isHr) {
    sources.push({
      key: 'leave-hr',
      label: 'Leave requests for HR approval',
      icon: 'calendar',
      href: LINKS.leaves,
      model: prisma.leaveRequest,
      where: { tenantId: scope.tenantId, status: 'PENDING', hrStatus: 'Pending', managerStatus: { in: ['Approved', 'Not Required'] }, employeeId: { not: user.id } },
      select: { id: true, employeeId: true, requestType: true, type: true, startDate: true, totalDays: true, leaveType: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
      item: (r) => ({
        title: ctx.directory.byId.get(r.employeeId)?.name || 'Employee',
        subtitle: `${r.requestType === 'WFH' ? 'WFH' : r.leaveType?.name || r.type} · ${ctx.clock.formatDate(r.startDate)}`,
        status: { label: 'HR approval', tone: 'orange' },
        href: LINKS.leaves,
      }),
    });
  }

  const goalReviewOr = [{ ownerManagerId: user.id, status: { in: ['PENDING_APPROVAL', 'PENDING_MANAGER_REVIEW'] } }];
  if (reports.length) goalReviewOr.push({ employeeId: { in: reports }, status: { in: ['PENDING_APPROVAL', 'PENDING_MANAGER_REVIEW'] } });
  if (isHr) goalReviewOr.push({ status: 'PENDING_HR_REVIEW' });
  sources.push({
    key: 'goals',
    label: 'Goal approvals & reviews',
    icon: 'target',
    href: LINKS.goals,
    model: prisma.goal,
    where: and(scope.goalWhere, { OR: goalReviewOr }, { employeeId: { not: user.id } }),
    select: { id: true, title: true, status: true, employeeId: true },
    orderBy: { updatedAt: 'asc' },
    item: (g) => ({
      title: g.title,
      subtitle: ctx.directory.byId.get(g.employeeId)?.name,
      status: statusPill(g.status),
      href: LINKS.goals,
      ref: { type: 'goal', id: g.id },
    }),
  });

  sources.push({
    key: 'dependencies',
    label: 'Dependency requests',
    icon: 'link',
    href: LINKS.tasks,
    model: prisma.taskDependency,
    where: {
      tenantId: scope.tenantId,
      status: 'PENDING_APPROVAL',
      OR: [{ targetManagerId: user.id }, { deptHeadId: user.id, deptHeadApprovalReqd: true }],
    },
    select: { id: true, title: true, requester: { select: { name: true } }, dueDate: true },
    orderBy: { createdAt: 'asc' },
    item: (d) => ({ title: d.title, subtitle: d.requester?.name ? `From ${d.requester.name}` : undefined, status: { label: 'Needs approval', tone: 'orange' }, href: LINKS.tasks }),
  });

  if (reports.length && scope.seesTeamTasks) {
    sources.push({
      key: 'task-reviews',
      label: 'Task reviews',
      icon: 'check',
      href: LINKS.tasks,
      model: prisma.task,
      where: and(scope.taskWhere, { employeeId: { in: reports }, status: { in: ['pending_approval', 'in_review'] } }),
      select: { id: true, title: true, status: true, employeeId: true },
      orderBy: { updatedAt: 'asc' },
      item: (t) => ({ title: t.title, subtitle: ctx.directory.byId.get(t.employeeId)?.name, status: taskStatusPill(t.status), href: LINKS.tasks, ref: { type: 'task', id: t.id } }),
    });
  }

  // Profile change requests: broad approvers see their visible people; everyone
  // else only what is routed or delegated to them (profileApproval.service).
  const role = String(user.role || '').toUpperCase();
  const broadProfile = TENANT_WIDE_GOVERNANCE_ROLES.includes(role) || APPROVAL_ELIGIBLE_ROLES.includes(role);
  sources.push({
    key: 'profile',
    label: 'Profile change requests',
    icon: 'user',
    href: LINKS.employeeRecords,
    model: prisma.profileChangeRequest,
    where: {
      tenantId: scope.tenantId,
      status: 'PENDING',
      employeeId: { not: user.id },
      OR: [{ assignedApproverId: user.id }, { delegatedToId: user.id }, ...(broadProfile ? [{ employeeId: { in: [...scope.team] } }] : [])],
    },
    select: { id: true, employeeId: true, sectionLabel: true, submittedAt: true },
    orderBy: { submittedAt: 'asc' },
    item: (r) => ({ title: ctx.directory.byId.get(r.employeeId)?.name || 'Employee', subtitle: `${r.sectionLabel} · ${ctx.clock.relativePast(r.submittedAt)}`, status: { label: 'Profile', tone: 'blue' }, href: LINKS.employeeRecords }),
  });

  sources.push({
    key: 'peer-feedback',
    label: 'Peer feedback to give',
    icon: 'users',
    href: LINKS.feedback,
    model: prisma.peerNomination,
    where: { tenantId: scope.tenantId, reviewerId: user.id, status: 'PENDING' },
    select: { id: true, revieweeId: true, cycle: { select: { name: true } } },
    orderBy: { createdAt: 'asc' },
    item: (n) => ({ title: `Feedback for ${ctx.directory.byId.get(n.revieweeId)?.name || 'a colleague'}`, subtitle: n.cycle?.name, status: { label: 'To give', tone: 'orange' }, href: LINKS.feedback }),
  });

  if (isLeadership(user)) {
    sources.push({
      key: 'cxo',
      label: 'Messages to leadership',
      icon: 'inbox',
      href: LINKS.cxo,
      model: prisma.cxoMessage,
      where: { ...cxoWhere(ctx), status: 'PENDING' },
      select: { id: true, subject: true, category: true, isAnonymous: true, raisedById: true },
      orderBy: { createdAt: 'asc' },
      item: (m) => ({ title: m.subject, subtitle: m.isAnonymous ? 'Anonymous' : ctx.directory.byId.get(m.raisedById)?.name, status: { label: 'Awaiting reply', tone: 'orange' }, href: LINKS.cxo }),
    });
  }

  sources.push({
    key: 'exit',
    label: 'Exit clearance steps',
    icon: 'userminus',
    href: LINKS.offboarding,
    model: prisma.exitTask,
    where: { tenantId: scope.tenantId, assignedOwnerId: user.id, status: { in: ['PENDING', 'IN_PROGRESS'] } },
    select: { id: true, title: true, status: true, exit: { select: { userId: true } } },
    orderBy: { createdAt: 'asc' },
    item: (t) => ({ title: t.title, subtitle: ctx.directory.byId.get(t.exit?.userId)?.name, status: statusPill(t.status), href: LINKS.offboarding }),
  });

  sources.push({
    key: 'onboarding',
    label: 'Onboarding steps',
    icon: 'userplus',
    href: scope.isElevated ? LINKS.onboardingAdmin : LINKS.onboarding,
    model: prisma.onboardingTask,
    where: { tenantId: scope.tenantId, assignedToId: user.id, ownerDepartment: { not: 'EMPLOYEE' }, status: { in: ['PENDING', 'IN_PROGRESS'] } },
    select: { id: true, title: true, status: true, onboarding: { select: { employeeId: true } } },
    orderBy: { createdAt: 'asc' },
    item: (t) => ({ title: t.title, subtitle: ctx.directory.byId.get(t.onboarding?.employeeId)?.name, status: statusPill(t.status), href: scope.isElevated ? LINKS.onboardingAdmin : LINKS.onboarding }),
  });

  // Each source is independent: one unavailable module (table missing, query
  // error) must not blank the whole digest — it just counts as empty.
  const results = await Promise.all(sources.map(async (s) => {
    try {
      if (!s.model) throw new Error('model unavailable');
      const [count, rows] = await Promise.all([
        s.model.count({ where: s.where }),
        take ? s.model.findMany({ where: s.where, select: s.select, orderBy: s.orderBy, take }) : [],
      ]);
      return { key: s.key, label: s.label, icon: s.icon, href: s.href, count, items: rows.map(s.item) };
    } catch (err) {
      console.warn('[kconnect] approval source skipped', JSON.stringify({ source: s.key, error: err?.message?.split('\n')[0] }));
      return { key: s.key, label: s.label, icon: s.icon, href: s.href, count: 0, items: [] };
    }
  }));
  return results;
}

function greeting(clock) {
  if (clock.localHour < 12) return 'Good morning';
  if (clock.localHour < 17) return 'Good afternoon';
  return 'Good evening';
}

async function personalCounts(ctx) {
  const { scope, clock, user } = ctx;
  const mine = and(scope.taskWhere, mineTaskWhere(user.id), { status: { in: OPEN_TASK_STATUSES } });
  const [dueToday, overdue, unread, policies, approvals] = await Promise.all([
    prisma.task.count({ where: and(mine, { dueDate: { gte: clock.todayStart, lt: clock.todayEnd } }) }),
    prisma.task.count({ where: and(mine, { dueDate: { lt: clock.todayStart } }) }),
    prisma.notification.count({ where: { tenantId: scope.tenantId, recipientId: user.id, isRead: false } }),
    prisma.policyAssignment.count({ where: { tenantId: scope.tenantId, userId: user.id, status: { in: ['PENDING', 'OVERDUE'] }, policy: { status: 'PUBLISHED' } } }),
    collectApprovals(ctx, { countsOnly: true }),
  ]);
  const approvalsTotal = approvals.reduce((sum, a) => sum + a.count, 0);
  return { dueToday, overdue, unread, policies, approvals: approvalsTotal };
}

/** Badge + welcome numbers. Cached per user for a few seconds. */
export function summary(ctx) {
  return summaryCache.getOrLoad(`${ctx.scope.tenantId}:${ctx.user.id}:${ctx.clock.todayStart.getTime()}`, async () => {
    const counts = await personalCounts(ctx);
    return {
      ...counts,
      attention: counts.dueToday + counts.overdue + counts.approvals + counts.policies,
    };
  });
}

export async function digest(ctx) {
  const { scope, clock, user } = ctx;
  const mine = and(scope.taskWhere, mineTaskWhere(user.id), { status: { in: OPEN_TASK_STATUSES } });
  const taskSelect = { id: true, title: true, status: true, dueDate: true, goal: { select: { title: true } } };

  const [dueToday, dueTodayCount, overdue, overdueCount, notifications, unreadCount, policies, approvals] = await Promise.all([
    prisma.task.findMany({ where: and(mine, { dueDate: { gte: clock.todayStart, lt: clock.todayEnd } }), select: taskSelect, take: 3 }),
    prisma.task.count({ where: and(mine, { dueDate: { gte: clock.todayStart, lt: clock.todayEnd } }) }),
    prisma.task.findMany({ where: and(mine, { dueDate: { lt: clock.todayStart } }), select: taskSelect, orderBy: { dueDate: 'asc' }, take: 3 }),
    prisma.task.count({ where: and(mine, { dueDate: { lt: clock.todayStart } }) }),
    prisma.notification.findMany({ where: { tenantId: scope.tenantId, recipientId: user.id, isRead: false }, select: { title: true, body: true, createdAt: true, type: true }, orderBy: { createdAt: 'desc' }, take: 3 }),
    prisma.notification.count({ where: { tenantId: scope.tenantId, recipientId: user.id, isRead: false } }),
    prisma.policyAssignment.findMany({ where: { tenantId: scope.tenantId, userId: user.id, status: { in: ['PENDING', 'OVERDUE'] }, policy: { status: 'PUBLISHED' } }, select: { status: true, dueAt: true, policy: { select: { id: true, title: true } } }, take: 3 }),
    collectApprovals(ctx),
  ]);
  const approvalsTotal = approvals.reduce((s, a) => s + a.count, 0);
  const approvalItems = approvals.filter((a) => a.count).flatMap((a) => a.items).slice(0, 3);

  const taskRow = (t) => ({ title: t.title, subtitle: t.goal?.title ? truncate(t.goal.title, 40) : undefined, status: taskStatusPill(t.status), meta: clock.relativeDue(t.dueDate), metaTone: clock.dayDiff(t.dueDate) < 0 ? 'red' : 'orange', href: LINKS.tasks, ref: { type: 'task', id: t.id } });

  const sections = [
    { key: 'approvals', label: 'Waiting on you', icon: 'inbox', count: approvalsTotal, tone: 'purple', items: approvalItems, query: 'show my pending approvals' },
    { key: 'due', label: 'Due today', icon: 'clock', count: dueTodayCount, tone: 'orange', items: dueToday.map(taskRow), query: 'what is due today' },
    { key: 'overdue', label: 'Overdue', icon: 'alert', count: overdueCount, tone: 'red', items: overdue.map(taskRow), query: 'my overdue tasks' },
    { key: 'policies', label: 'Policies to accept', icon: 'shield', count: policies.length, tone: 'blue', items: policies.map((p) => ({ title: p.policy.title, status: statusPill(p.status), meta: p.dueAt ? `Due ${clock.formatDate(p.dueAt)}` : undefined, metaTone: 'muted', href: LINKS.policies })), query: 'pending policy acceptance' },
    { key: 'notifications', label: 'Unread updates', icon: 'bell', count: unreadCount, tone: 'slate', items: notifications.map((n) => ({ title: n.title, subtitle: n.body ? truncate(n.body, 70) : undefined, meta: clock.relativePast(n.createdAt), metaTone: 'muted' })) },
  ];

  const highlights = [
    approvalsTotal && `**${plural(approvalsTotal, 'item')}** waiting on you`,
    dueTodayCount && `**${plural(dueTodayCount, 'task')}** due today`,
    overdueCount && `**${overdueCount} overdue**`,
    policies.length && `**${plural(policies.length, 'policy', 'policies')}** to accept`,
  ].filter(Boolean);

  const hello = `${greeting(clock)}, ${firstName(user.name)}!`;
  const reply = highlights.length
    ? `${hello} Here's what needs your attention: ${listJoin(highlights)}.`
    : `${hello} ${pick(["You're all caught up — nothing urgent today.", 'All clear. Nothing is due or waiting on you.'], ctx.seed)}${unreadCount ? ` You have ${plural(unreadCount, 'unread update')}.` : ''}`;

  return answer({
    reply,
    cards: [{ type: 'digest', sections: sections.filter((s) => s.count || s.key === 'due') }],
    followUps: [
      approvalsTotal ? followUp('Show my pending approvals') : followUp('Tasks due this week', 'my tasks due this week'),
      followUp('Upcoming milestones'),
      scope.leadsPeople ? followUp('Team risk areas', 'show my team risk areas') : followUp('Show my goals'),
    ],
    sources: ['Tasks', 'Approvals', 'Policies', 'Notifications'],
  });
}

export async function approvals(ctx) {
  const groups = await collectApprovals(ctx);
  const total = groups.reduce((s, g) => s + g.count, 0);
  const nonEmpty = groups.filter((g) => g.count);

  const reply = total
    ? `You have **${plural(total, 'item')}** waiting on you${nonEmpty.length > 1 ? ` across ${plural(nonEmpty.length, 'area')}` : ''}: ${listJoin(nonEmpty.map((g) => `${g.count} ${g.label.toLowerCase()}`))}.`
    : pick(['Nothing is waiting on you. Your approval queue is clear.', "Inbox zero — there's nothing for you to approve."], ctx.seed);

  return answer({
    reply,
    cards: [{
      type: 'digest',
      title: 'Pending approvals',
      sections: (nonEmpty.length ? nonEmpty : groups.slice(0, 1)).map((g) => ({ key: g.key, label: g.label, icon: g.icon, count: g.count, tone: 'purple', items: g.items, href: g.href })),
    }],
    followUps: [
      // Act on the queue from here: each opens a confirmation card, nothing changes until confirmed.
      nonEmpty.some((g) => g.key === 'leave' || g.key === 'leave-hr') && followUp('Approve all pending leaves', 'approve all pending leaves'),
      nonEmpty.some((g) => g.key === 'goals') && followUp('Approve pending goals', 'approve all pending goals'),
      nonEmpty.some((g) => g.key === 'profile') && followUp('Approve profile changes', 'approve all profile change requests'),
      nonEmpty.some((g) => g.key === 'peer-feedback') && followUp('Feedback I owe', 'peer feedback i need to give'),
      nonEmpty.some((g) => g.key === 'cxo') && followUp('Open CXO inbox', 'show my cxo messages'),
      followUp("Who's on leave today?", 'who is on leave today'),
      followUp('Team risk areas', 'show my team risk areas'),
      followUp("What's new for me?", "what's new"),
    ],
    sources: ['Leave & WFH', 'Goals', 'Tasks', 'Offboarding', 'Onboarding'],
  });
}


/** After a change made through K-Connect: badges and approval counts are re-read. */
export function forgetTenantSummary(tenantId) {
  summaryCache.deletePrefix(`${tenantId}:`);
}
