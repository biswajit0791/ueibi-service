/**
 * Engagement & people-records answers: CXO Connect, 360 / peer feedback,
 * one-on-ones, profile change requests, disputes, Hub events, achievements &
 * training, followed work, reports and appraisal parameters.
 *
 * Every query mirrors the access rule of the module that owns the data (noted
 * on each function) and keeps that module's privacy rules: anonymous CXO
 * senders stay anonymous, and peer feedback is only shown in aggregate once
 * the anonymity threshold is met (lib/privacy.js — the same helper the
 * Feedback screen uses).
 */
import { prisma } from '../../../lib/prisma.js';
import { isLeadership } from '../../../lib/capabilities.js';
import { hasRole, ELEVATED_ROLES } from '../../../lib/roles.js';
import { anonymizeFeedbackForRecipient } from '../../../lib/privacy.js';
import { TENANT_WIDE_GOVERNANCE_ROLES, APPROVAL_ELIGIBLE_ROLES } from '../../../services/profileApproval.service.js';
import { canSeePerson } from '../data/scope.js';
import { answer, followUp, action, listCard, noticeCard, noAccess } from '../lib/answer.js';
import { LINKS, plural, titleCase, truncate, firstName, listJoin } from '../lib/format.js';
import { has } from '../nlu/parse.js';

const nameOf = (ctx, id) => ctx.directory.byId.get(id)?.name || 'a colleague';

/* ───────────────────────────── CXO Connect ───────────────────────────── */

const CXO_TONE = { PENDING: 'orange', ACKNOWLEDGED: 'blue', REPLIED: 'green', CLOSED: 'slate' };

/**
 * Same visibility as CxoService.listMessages/getStats: leadership sees messages
 * addressed to them, to the whole panel, or assigned to them; everyone else
 * sees only what they raised. Anonymous senders are never named to others.
 */
export function cxoWhere(ctx) {
  const { user } = ctx;
  return isLeadership(user)
    ? { tenantId: user.tenantId, OR: [{ targetLeaderId: user.id }, { targetLeaderId: null }, { assignedToId: user.id }] }
    : { tenantId: user.tenantId, raisedById: user.id };
}

export async function cxoInbox(ctx) {
  const { user, clock } = ctx;
  const leader = isLeadership(user);
  const where = cxoWhere(ctx);
  const openStatuses = ['PENDING', 'ACKNOWLEDGED'];
  const [rows, open, overdue, unread] = await Promise.all([
    prisma.cxoMessage.findMany({
      where,
      select: { id: true, ticketNumber: true, subject: true, category: true, status: true, isAnonymous: true, raisedById: true, dueAt: true, createdAt: true, lastReplyAt: true, readByLeadershipAt: true, readByEmployeeAt: true },
      orderBy: [{ createdAt: 'desc' }],
      take: 6,
    }),
    prisma.cxoMessage.count({ where: leader ? { ...where, status: { in: openStatuses } } : { ...where, status: { not: 'CLOSED' } } }),
    leader ? prisma.cxoMessage.count({ where: { ...where, status: { in: openStatuses }, dueAt: { lt: new Date() } } }) : 0,
    prisma.cxoMessage.count({ where: leader ? { ...where, readByLeadershipAt: null } : { ...where, readByEmployeeAt: null, status: 'REPLIED' } }),
  ]);

  const sender = (m) => (m.raisedById === user.id ? 'You' : m.isAnonymous ? 'Anonymous' : nameOf(ctx, m.raisedById));
  const reply = leader
    ? (open
      ? `**${plural(open, 'message')}** to leadership ${open === 1 ? 'is' : 'are'} awaiting a response${overdue ? `, **${overdue} past the response SLA**` : ''}${unread ? ` · ${unread} unread` : ''}.`
      : 'No CXO Connect messages are waiting on you.')
    : (rows.length
      ? `You have **${plural(open, 'open message')}** with leadership${unread ? `, and **${plural(unread, 'new reply', 'new replies')}** to read` : ''}.`
      : "You haven't written to leadership yet. You can — just tell me what you'd like to say.");

  return answer({
    reply,
    cards: [listCard({
      title: leader ? 'CXO Connect · your inbox' : 'Your messages to leadership',
      icon: 'inbox',
      items: rows.map((m) => ({
        title: m.subject,
        subtitle: `${m.ticketNumber} · ${titleCase(m.category)} · ${sender(m)} · ${clock.relativePast(m.createdAt)}`,
        status: { label: titleCase(m.status), tone: CXO_TONE[m.status] || 'slate' },
        meta: leader && openStatuses.includes(m.status) && m.dueAt ? (clock.dayDiff(m.dueAt) < 0 ? 'SLA missed' : `Reply by ${clock.formatDate(m.dueAt)}`) : undefined,
        metaTone: m.dueAt && clock.dayDiff(m.dueAt) < 0 ? 'red' : 'muted',
        href: LINKS.cxo,
      })),
      emptyText: leader ? 'Inbox clear.' : 'No messages yet.',
      actions: [action('Open CXO Connect', LINKS.cxo)],
    })],
    followUps: [
      followUp('Send a message to leadership', 'send a message to leadership'),
      leader ? followUp('Show my pending approvals') : followUp("What's new for me?", "what's new"),
    ],
    sources: ['CXO Connect'],
  });
}

/* ───────────────────────── 360 / peer feedback ───────────────────────── */

/** Same rules as /peer-nominations/pending-for-me and /peer-feedback/received-by-me. */
export async function feedbackMine(ctx) {
  const { user, clock } = ctx;
  const [pending, received] = await Promise.all([
    prisma.peerNomination.findMany({
      where: { tenantId: user.tenantId, reviewerId: user.id, status: 'PENDING' },
      select: { id: true, revieweeId: true, createdAt: true, cycle: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
      take: 10,
    }),
    prisma.peerNomination.findMany({
      where: { tenantId: user.tenantId, revieweeId: user.id, status: 'COMPLETED' },
      select: { id: true, reviewerId: true, feedback: { select: { id: true, rating: true, strengths: true, growthAreas: true, createdAt: true } } },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  const items = received.filter((n) => n.feedback).map((n) => ({
    id: n.feedback.id, nominationId: n.id, rating: Number(n.feedback.rating), strengths: n.feedback.strengths, growthAreas: n.feedback.growthAreas, createdAt: n.feedback.createdAt, reviewerId: n.reviewerId,
  }));
  const summary = anonymizeFeedbackForRecipient(items, { isPrivileged: false });

  const parts = [];
  if (pending.length) parts.push(`**${plural(pending.length, 'colleague')}** ${pending.length === 1 ? 'is' : 'are'} waiting for your feedback`);
  if (summary.count && summary.thresholdMet) parts.push(`you've received feedback from **${plural(summary.count, 'peer')}**, averaging **${summary.averageRating}/5**`);
  else if (summary.count) parts.push(`${plural(summary.count, 'peer')} ${summary.count === 1 ? 'has' : 'have'} responded so far — results unlock at ${summary.threshold} responses to keep reviewers anonymous`);

  const cards = [];
  if (pending.length) {
    cards.push(listCard({
      title: 'Feedback you owe',
      icon: 'users',
      items: pending.map((p) => ({ title: nameOf(ctx, p.revieweeId), subtitle: p.cycle?.name, meta: `Asked ${clock.relativePast(p.createdAt)}`, href: LINKS.feedback })),
      actions: [action('Give feedback', LINKS.feedback)],
    }));
  }
  if (summary.count && summary.thresholdMet) {
    const sample = (summary.items || []).slice(0, 3);
    cards.push({
      type: 'entity',
      kind: 'feedback',
      title: '360 feedback you received',
      fields: [
        { label: 'Responses', value: String(summary.count) },
        { label: 'Average rating', value: `${summary.averageRating} / 5`, tone: Number(summary.averageRating) >= 4 ? 'green' : Number(summary.averageRating) < 3 ? 'orange' : undefined },
      ],
      sections: [
        { title: 'What peers value', items: sample.filter((s) => s.strengths).map((s) => ({ title: truncate(s.strengths, 110) })) },
        { title: 'Where to grow', items: sample.filter((s) => s.growthAreas).map((s) => ({ title: truncate(s.growthAreas, 110) })) },
      ],
      actions: [action('Open Feedback', LINKS.feedback)],
    });
  }

  return answer({
    reply: parts.length ? `${parts.join(', and ')}.`.replace(/^./, (c) => c.toUpperCase()) : 'No peer feedback is pending from you, and none has come in for you yet.',
    cards,
    followUps: [
      pending[0] ? followUp(`Give feedback to ${firstName(nameOf(ctx, pending[0].revieweeId))}`, `give feedback to ${nameOf(ctx, pending[0].revieweeId)}`) : null,
      followUp('My appraisal status'),
      followUp('How am I performing?', 'how am i performing'),
    ],
    sources: ['360 Feedback'],
  });
}

/** CMD / Super Admin only — same gate as GET /cmd/peer-feedback/:employeeId. */
export async function feedbackFor(ctx) {
  const { user, person } = ctx;
  const unknown = unknownPerson(ctx, '360 feedback');
  if (unknown) return unknown;
  if (!person) return feedbackMine(ctx);
  if (!hasRole(user.role, ['CMD', 'SUPER_ADMIN'])) {
    return noAccess(`${firstName(person.label)}'s peer feedback`, [followUp('My feedback', 'my peer feedback')]);
  }
  const noms = await prisma.peerNomination.findMany({
    where: { tenantId: user.tenantId, revieweeId: person.id, status: 'COMPLETED' },
    select: { id: true, reviewerId: true, feedback: { select: { id: true, rating: true, strengths: true, growthAreas: true, createdAt: true } } },
  });
  const items = noms.filter((n) => n.feedback).map((n) => ({ id: n.feedback.id, rating: Number(n.feedback.rating), strengths: n.feedback.strengths, growthAreas: n.feedback.growthAreas, createdAt: n.feedback.createdAt, reviewerId: n.reviewerId }));
  const s = anonymizeFeedbackForRecipient(items, { isPrivileged: true });
  return answer({
    reply: s.count ? `**${person.label}** has **${plural(s.count, 'peer review')}**, averaging **${s.averageRating}/5**.` : `No completed peer feedback for **${person.label}** yet.`,
    cards: s.count ? [{
      type: 'entity', kind: 'feedback', title: `${person.label} · 360 feedback`,
      fields: [{ label: 'Responses', value: String(s.count) }, { label: 'Average rating', value: `${s.averageRating} / 5` }],
      sections: [
        { title: 'Strengths', items: s.items.slice(0, 4).filter((i) => i.strengths).map((i) => ({ title: truncate(i.strengths, 110) })) },
        { title: 'Growth areas', items: s.items.slice(0, 4).filter((i) => i.growthAreas).map((i) => ({ title: truncate(i.growthAreas, 110) })) },
      ],
      actions: [action('Open Feedback', LINKS.feedback)],
    }] : [],
    followUps: [followUp(`How is ${firstName(person.label)} performing?`, `how is ${person.label} performing`, [{ type: 'person', id: person.id }])],
    sources: ['360 Feedback'],
  });
}

/* ───────────────────────────── one-on-ones ───────────────────────────── */

/** Meetings the caller is in (organiser or participant) — never other people's 1:1s. */
export async function oneOnOnes(ctx) {
  const { user, clock, person } = ctx;
  const mine = { OR: [{ organiserId: user.id }, { participantId: user.id }] };
  const withWhom = person ? { OR: [{ organiserId: person.id }, { participantId: person.id }] } : {};
  const where = { tenantId: user.tenantId, AND: [mine, withWhom] };
  const [upcoming, last] = await Promise.all([
    prisma.oneOnOneMeeting.findMany({ where: { ...where, status: 'SCHEDULED', scheduledAt: { gte: clock.todayStart } }, orderBy: { scheduledAt: 'asc' }, take: 6 }),
    prisma.oneOnOneMeeting.findFirst({ where: { ...where, scheduledAt: { lt: clock.now } }, orderBy: { scheduledAt: 'desc' } }),
  ]);
  const other = (m) => nameOf(ctx, m.organiserId === user.id ? m.participantId : m.organiserId);
  const when = (d) => `${clock.relativeDue(d) === 'today' ? 'Today' : clock.formatDate(d)}, ${new Date(new Date(d).getTime() + clock.shiftMs).toISOString().slice(11, 16)}`;
  const withText = person ? ` with **${person.label}**` : '';
  const next = upcoming[0];
  return answer({
    reply: next
      ? `Your next 1:1${withText || ` is with **${other(next)}**`} is **${when(next.scheduledAt)}**${upcoming.length > 1 ? `, and ${plural(upcoming.length - 1, 'more')} after that` : ''}.${last ? ` The last one was ${clock.relativePast(last.scheduledAt)}.` : ''}`
      : `No upcoming 1:1s${withText}.${last ? ` The last one was ${clock.relativePast(last.scheduledAt)} with ${other(last)}.` : ''}`,
    cards: upcoming.length ? [listCard({
      title: 'Upcoming 1:1s',
      icon: 'users',
      items: upcoming.map((m) => ({ title: other(m), subtitle: [m.agenda && truncate(m.agenda, 60), m.location].filter(Boolean).join(' · ') || undefined, meta: when(m.scheduledAt) })),
    })] : [],
    followUps: [
      followUp(person ? `Schedule a 1:1 with ${firstName(person.label)}` : 'Schedule a 1:1', person ? `schedule a 1:1 with ${person.label}` : 'schedule a 1:1'),
      person ? followUp(`How is ${firstName(person.label)} doing?`, `how is ${person.label} doing`, [{ type: 'person', id: person.id }]) : followUp("Who's on leave today?", 'who is on leave today'),
    ],
    sources: ['Team'],
  });
}

/* ─────────────────────── profile change requests ─────────────────────── */

/**
 * Requests waiting on the caller. A subset of /profile/change-requests: those
 * assigned or delegated to them, plus (for tenant-wide governance roles and
 * HR) any pending request of a person within their K-Connect scope.
 */
export async function pendingProfileRequests(ctx, { take = 25, ids = null, people = [] } = {}) {
  const { user, scope } = ctx;
  const role = String(user.role || '').toUpperCase();
  const broad = TENANT_WIDE_GOVERNANCE_ROLES.includes(role) || APPROVAL_ELIGIBLE_ROLES.includes(role);
  const named = people.filter((p) => !p.self).map((p) => p.id);
  const rows = await prisma.profileChangeRequest.findMany({
    where: {
      tenantId: user.tenantId,
      status: 'PENDING',
      employeeId: named.length ? { in: named, not: user.id } : { not: user.id },
      ...(ids ? { id: { in: ids } } : {}),
      ...(broad ? {} : { OR: [{ assignedApproverId: user.id }, { delegatedToId: user.id }] }),
    },
    select: { id: true, employeeId: true, sectionLabel: true, section: true, action: true, submittedAt: true, assignedApproverId: true, delegatedToId: true },
    orderBy: { submittedAt: 'asc' },
    take,
  });
  return rows.filter((r) => r.assignedApproverId === user.id || r.delegatedToId === user.id || canSeePerson(scope, r.employeeId));
}

export async function profileRequests(ctx) {
  const { user, clock } = ctx;
  const reviewer = APPROVAL_ELIGIBLE_ROLES.includes(String(user.role).toUpperCase()) || user.role === 'MANAGER';
  const asksQueue = has(ctx.q, 'approval', 'team') || (reviewer && !has(ctx.q, 'me'));
  // Anyone can be the routed or delegated approver, whatever their role.
  const rows = asksQueue ? await pendingProfileRequests(ctx, { take: 8 }) : [];
  if (!rows.length && !(reviewer && asksQueue)) {
    const mine = await prisma.profileChangeRequest.findMany({
      where: { tenantId: user.tenantId, employeeId: user.id },
      select: { sectionLabel: true, status: true, submittedAt: true, rejectionReason: true },
      orderBy: { submittedAt: 'desc' },
      take: 6,
    });
    const pending = mine.filter((m) => m.status === 'PENDING').length;
    return answer({
      reply: mine.length ? `${pending ? `**${plural(pending, 'profile change')}** ${pending === 1 ? 'is' : 'are'} awaiting approval.` : 'None of your profile changes are pending.'}` : "You haven't submitted any profile changes.",
      cards: mine.length ? [listCard({
        title: 'Your profile change requests',
        icon: 'user',
        items: mine.map((m) => ({ title: m.sectionLabel, subtitle: m.rejectionReason ? `Reason: ${truncate(m.rejectionReason, 60)}` : clock.relativePast(m.submittedAt), status: { label: titleCase(m.status), tone: m.status === 'APPROVED' ? 'green' : m.status === 'REJECTED' ? 'red' : 'orange' }, href: LINKS.profile })),
        actions: [action('Open my profile', LINKS.profile)],
      })] : [],
      sources: ['Employee Profile'],
    });
  }
  return answer({
    reply: rows.length ? `**${plural(rows.length, 'profile change')}** ${rows.length === 1 ? 'is' : 'are'} waiting for your approval.` : 'No profile changes are waiting on you.',
    cards: rows.length ? [listCard({
      title: 'Profile changes to review',
      icon: 'user',
      items: rows.map((r) => ({ title: nameOf(ctx, r.employeeId), subtitle: `${r.sectionLabel} · ${titleCase(r.action)}`, meta: clock.relativePast(r.submittedAt), href: LINKS.employeeRecords })),
      actions: [action('Open Employee Records', LINKS.employeeRecords)],
    })] : [],
    followUps: rows.length ? [followUp('Approve all profile changes', 'approve all pending profile changes'), followUp('Show my pending approvals')] : [followUp('Show my pending approvals')],
    sources: ['Employee Profile'],
  });
}

/* ─────────────────────────────── disputes ─────────────────────────────── */

/** Same rule as GET /disputes: elevated roles see all; others see disputes they raised, are named in, or own. */
export async function disputes(ctx) {
  const { user, clock } = ctx;
  const where = hasRole(user.role, ELEVATED_ROLES)
    ? { tenantId: user.tenantId }
    : { tenantId: user.tenantId, OR: [{ raisedById: user.id }, { subjectEmployeeId: user.id }, { subjects: { some: { employeeId: user.id } } }, { assignedToId: user.id }] };
  const [rows, open] = await Promise.all([
    prisma.dispute.findMany({ where: { ...where, status: { not: 'RESOLVED' } }, select: { ticketNumber: true, subject: true, status: true, priority: true, createdAt: true, assignedToId: true }, orderBy: { createdAt: 'desc' }, take: 6 }),
    prisma.dispute.count({ where: { ...where, status: { not: 'RESOLVED' } } }),
  ]);
  return answer({
    reply: open ? `**${plural(open, 'dispute')}** ${open === 1 ? 'is' : 'are'} still open.` : 'There are no open disputes for you.',
    cards: rows.length ? [listCard({
      title: 'Open disputes',
      icon: 'alert',
      items: rows.map((d) => ({ title: d.subject, subtitle: `${d.ticketNumber}${d.assignedToId ? ` · with ${nameOf(ctx, d.assignedToId)}` : ' · unassigned'}`, status: { label: titleCase(d.status), tone: d.status === 'OPEN' ? 'orange' : 'blue' }, meta: `${titleCase(d.priority)} · ${clock.relativePast(d.createdAt)}`, metaTone: d.priority === 'HIGH' ? 'red' : 'muted', href: LINKS.disputes })),
      total: open,
      actions: [action('Open Disputes', LINKS.disputes)],
    })] : [],
    sources: ['Disputes'],
  });
}

/* ──────────────────────────────── Hub ──────────────────────────────── */

function eventDate(s) {
  const m = String(s || '').match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t);
}

/** Company events — visible to everyone in the tenant, as on the Hub page. */
export async function hubEvents(ctx) {
  const { user, clock } = ctx;
  const rows = await prisma.hubEvent.findMany({ where: { tenantId: user.tenantId }, select: { id: true, title: true, date: true, time: true, location: true, postedBy: true }, orderBy: { createdAt: 'desc' }, take: 60 });
  const todayLocal = new Date(clock.todayStart.getTime() + clock.shiftMs);
  const startOfToday = Date.UTC(todayLocal.getUTCFullYear(), todayLocal.getUTCMonth(), todayLocal.getUTCDate());
  const upcoming = rows
    .map((e) => ({ ...e, at: eventDate(e.date) }))
    .filter((e) => e.at && e.at.getTime() >= startOfToday)
    .sort((a, b) => a.at - b.at)
    .slice(0, 6);
  const fmt = (e) => {
    const days = Math.round((e.at.getTime() - startOfToday) / 86_400_000);
    return days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', weekday: 'short', timeZone: 'UTC' }).format(e.at);
  };
  return answer({
    reply: upcoming.length ? `**${plural(upcoming.length, 'event')}** coming up — the next is **${upcoming[0].title}** (${fmt(upcoming[0]).toLowerCase()}).` : 'No upcoming company events are posted on the Hub.',
    cards: upcoming.length ? [listCard({
      title: 'Upcoming at the Hub',
      icon: 'calendar',
      items: upcoming.map((e) => ({ title: e.title, subtitle: [e.time, e.location].filter(Boolean).join(' · ') || undefined, meta: fmt(e), href: LINKS.hub })),
      actions: [action('Open Hub', LINKS.hub)],
    })] : [],
    followUps: [followUp("Who's on leave today?", 'who is on leave today'), followUp("What's new for me?", "what's new")],
    sources: ['Hub'],
  });
}

/* ─────────────────────── achievements & training ─────────────────────── */

/**
 * A name was asked about but isn't anyone the caller can see. Never answer
 * about the caller instead, and never confirm the person exists elsewhere.
 */
function unknownPerson(ctx, what) {
  if (ctx.person || !ctx.q.nameWords.length || has(ctx.q, 'me')) return null;
  return answer({
    reply: `I couldn't find anyone by that name among the people you can see, so I can't show their ${what}.`,
    cards: [noticeCard('lock', 'Not in your view', 'K-Connect only shows people within your reporting scope.')],
    followUps: [followUp(`My ${what}`, `my ${what}`)],
  });
}

export async function personRecords(ctx) {
  const { user, clock, person, scope } = ctx;
  const unknown = unknownPerson(ctx, 'achievements');
  if (unknown) return unknown;
  const who = person ? { id: person.id, name: person.label, self: false } : { id: user.id, name: 'You', self: true };
  if (!who.self && !scope.leadsPeople && !scope.isHr) return noAccess(`${firstName(who.name)}'s records`);
  const [achievements, trainings] = await Promise.all([
    prisma.achievement.findMany({ where: { tenantId: user.tenantId, employeeId: who.id }, select: { title: true, category: true, occurredOn: true }, orderBy: { occurredOn: 'desc' }, take: 5 }),
    prisma.trainingRecord.findMany({ where: { tenantId: user.tenantId, employeeId: who.id }, select: { name: true, status: true, completedAt: true, source: true }, orderBy: { updatedAt: 'desc' }, take: 5 }),
  ]);
  const doneTrainings = trainings.filter((t) => /complete/i.test(t.status)).length;
  return answer({
    reply: achievements.length || trainings.length
      ? `${who.self ? 'You have' : `**${who.name}** has`} **${plural(achievements.length, 'achievement')}** recorded and **${plural(trainings.length, 'training')}** (${doneTrainings} completed).`
      : `No achievements or trainings are recorded for ${who.self ? 'you' : `**${who.name}**`} yet.`,
    cards: [
      achievements.length && listCard({ title: 'Achievements', icon: 'award', items: achievements.map((a) => ({ title: a.title, subtitle: a.category || undefined, meta: clock.formatDate(a.occurredOn) })) }),
      trainings.length && listCard({ title: 'Training', icon: 'flag', items: trainings.map((t) => ({ title: t.name, subtitle: t.source, status: { label: titleCase(t.status), tone: /complete/i.test(t.status) ? 'green' : 'blue' } })) }),
    ].filter(Boolean),
    followUps: [
      who.self ? null : followUp(`Record an achievement for ${firstName(who.name)}`, `record an achievement for ${who.name}`),
      who.self ? null : followUp(`Appreciate ${firstName(who.name)}`, `appreciate ${who.name}`),
    ],
    sources: ['Team'],
  });
}

/* ─────────────────────────── following, reports ─────────────────────────── */

export async function following(ctx) {
  const { user, scope } = ctx;
  const rows = await prisma.follower.findMany({ where: { tenantId: user.tenantId, userId: user.id, entityType: { in: ['GOAL', 'TASK'] } }, select: { entityType: true, entityId: true }, take: 40 });
  const goalIds = rows.filter((r) => r.entityType === 'GOAL').map((r) => r.entityId);
  const taskIds = rows.filter((r) => r.entityType === 'TASK').map((r) => r.entityId);
  const [goals, tasks] = await Promise.all([
    goalIds.length ? prisma.goal.findMany({ where: { AND: [scope.goalWhere, { id: { in: goalIds } }] }, select: { id: true, title: true, status: true, progress: true } }) : [],
    taskIds.length ? prisma.task.findMany({ where: { AND: [scope.taskWhere, { id: { in: taskIds } }] }, select: { id: true, title: true, status: true, progress: true } }) : [],
  ]);
  const items = [
    ...goals.map((g) => ({ title: g.title, subtitle: 'Goal', progress: g.progress, status: { label: titleCase(g.status), tone: 'purple' }, ref: { type: 'goal', id: g.id } })),
    ...tasks.map((t) => ({ title: t.title, subtitle: 'Task', progress: t.progress, status: { label: titleCase(t.status), tone: 'blue' }, ref: { type: 'task', id: t.id } })),
  ];
  return answer({
    reply: items.length ? `You're following **${plural(items.length, 'item')}**.` : "You aren't following any goals or tasks. Say **follow <goal or task>** to get its updates.",
    cards: items.length ? [listCard({ title: "What you're following", icon: 'bell', items })] : [],
    sources: ['Goals', 'Tasks'],
  });
}

const REPORT_ROLES = ['SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'];

export async function reportsCatalog(ctx) {
  if (!hasRole(ctx.user.role, REPORT_ROLES) && !ctx.user.capabilities?.includes?.('REGISTRY_ANALYTICS')) {
    return noAccess('company reports', [followUp('Ongoing projects overview', 'how many ongoing projects')]);
  }
  return answer({
    reply: 'Company reports — analytics, trends and exports — are on the **Reports** screen. I can also answer most of them right here:',
    cards: [noticeCard('info', 'Reports & analytics', 'Open Reports for exports and the full catalogue.', [action('Open Reports', LINKS.reports)])],
    followUps: [
      followUp('Ongoing projects overview', 'how many ongoing projects'),
      followUp('Delayed goals by department', 'delayed goals across departments'),
      followUp('Who is performing best?', 'who is performing best'),
      followUp("This month's highlights", 'summarize this month'),
    ],
    sources: ['Reports'],
  });
}

/* ────────────────────────── appraisal parameters ────────────────────────── */

export async function appraisalParameters(ctx) {
  const { user } = ctx;
  const cycle = await prisma.appraisalCycle.findFirst({ where: { tenantId: user.tenantId, status: 'ACTIVE' }, select: { id: true, name: true }, orderBy: { createdAt: 'desc' } })
    || await prisma.appraisalCycle.findFirst({ where: { tenantId: user.tenantId }, select: { id: true, name: true }, orderBy: { createdAt: 'desc' } });
  const params = cycle ? await prisma.appraisalParameter.findMany({ where: { tenantId: user.tenantId, cycleId: cycle.id, isActive: true }, select: { name: true }, orderBy: { order: 'asc' } }) : [];
  return answer({
    reply: params.length ? `In **${cycle.name}** you're rated on ${plural(params.length, 'parameter')}: ${listJoin(params.map((p) => `**${p.name}**`))}.` : 'No appraisal parameters are set up for the current cycle yet.',
    followUps: [followUp('My appraisal status'), followUp('My peer feedback', 'my peer feedback')],
    sources: ['Appraisals'],
  });
}
