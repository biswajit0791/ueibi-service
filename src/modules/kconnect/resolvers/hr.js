/**
 * People-ops answers: leave & WFH, onboarding, exit, appraisal and policy.
 *
 * Leave balances come from leaveService.getBalances — the exact computation the
 * Leave & WFH page shows — so the assistant and the module never disagree.
 */
import { prisma } from '../../../lib/prisma.js';
import { leaveService } from '../../../services/leave.service.js';
import { searchPolicies } from '../data/search.js';
import { answer, followUp, action, listCard, noticeCard, noAccess } from '../lib/answer.js';
import { LINKS, plural, statusPill, titleCase, truncate, clampPercent, pick, listJoin } from '../lib/format.js';
import { has } from '../nlu/parse.js';
import { STOPWORDS } from '../nlu/vocabulary.js';

/** The person a question is about: a named visible colleague, else the caller. */
function subjectPerson(ctx) {
  if (ctx.person) return { id: ctx.person.id, name: ctx.person.label, self: false };
  return { id: ctx.user.id, name: ctx.user.name, self: true };
}

/** May the caller see this person's leave? Self, HR/elevated, or their manager chain. */
function canSeeLeave(ctx, personId) {
  return personId === ctx.user.id || ctx.scope.isElevated || ctx.scope.reports.has(personId);
}

const fmtDays = (n) => (Number.isInteger(n) ? String(n) : Number(n).toFixed(1));

/* ───────────────────────────── leave ───────────────────────────── */

export async function leaveBalance(ctx, { intro = null } = {}) {
  const who = subjectPerson(ctx);
  if (!canSeeLeave(ctx, who.id)) return noAccess(`${who.name}'s leave balance`, [followUp('My leave balance')]);

  const data = await leaveService.getBalances({ tenantId: ctx.scope.tenantId, employeeId: who.id, year: ctx.clock.year });
  const types = data.leaveTypes || [];
  const wfh = data.wfh;
  const wantsWfh = has(ctx.q, 'wfh') && !has(ctx.q, 'leave');
  // "casual leave", "casual", "CL" (initials) or the type's code all name a type.
  const said = new Set(ctx.q.tokens);
  const named = types.find((t) => {
    const parts = String(t.name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    if (!parts.length || t.name.length <= 3) return false;
    const initials = parts.length >= 2 ? parts.map((w) => w[0]).join('') : null;
    return said.has(parts[0]) || (initials && said.has(initials)) || (t.code && said.has(String(t.code).toLowerCase()));
  });

  const items = types.map((t) => ({
    label: t.name,
    remaining: t.remaining,
    total: t.allocated + t.carriedForward + t.adjusted,
    used: t.used,
    pending: t.pending,
  }));
  if (wfh?.isEnabled) items.push({ label: 'Work from home', remaining: wfh.remaining, total: wfh.allocated + wfh.adjusted, used: wfh.used, pending: wfh.pending, tone: 'blue' });

  const subject = who.self ? 'You have' : `**${who.name}** has`;
  let reply;
  if (wantsWfh && wfh) {
    reply = `${subject} **${fmtDays(wfh.remaining)} WFH ${wfh.remaining === 1 ? 'day' : 'days'}** left for ${ctx.clock.year}${wfh.pending ? ` (${fmtDays(wfh.pending)} pending approval)` : ''}.`;
  } else if (named) {
    reply = `${subject} **${fmtDays(named.remaining)} ${named.remaining === 1 ? 'day' : 'days'} of ${named.name}** left${named.pending ? `, with ${fmtDays(named.pending)} pending approval` : ''}.`;
  } else if (types.length) {
    const top = types.slice(0, 3).map((t) => `**${fmtDays(t.remaining)} ${t.name}**`);
    reply = `${subject} ${listJoin(top)} available for ${ctx.clock.year}${wfh?.isEnabled ? `, plus **${fmtDays(wfh.remaining)} WFH days**` : ''}.`;
  } else {
    reply = 'No leave types are configured for your company yet.';
  }
  if (intro) reply = `${intro} ${reply}`;

  return answer({
    reply,
    cards: [{ type: 'balance', title: `Leave balance · ${ctx.clock.year}`, items, actions: [action(who.self ? 'Apply in Leave & WFH' : 'Open Leave & WFH', LINKS.leaves)] }],
    followUps: [
      who.self ? followUp('Apply for leave', 'apply for leave') : null,
      who.self ? followUp('Status of my leave request') : null,
      followUp("Who's on leave today?", 'who is on leave today'),
      followUp('Show my pending approvals'),
    ],
    context: who.self ? null : { type: 'person', id: who.id, label: who.name },
    sources: ['Leave & WFH'],
  });
}

export async function leaveRequests(ctx) {
  const who = subjectPerson(ctx);
  if (!canSeeLeave(ctx, who.id)) return noAccess(`${who.name}'s leave requests`, [followUp('Status of my leave request')]);
  const { clock } = ctx;

  const rows = await prisma.leaveRequest.findMany({
    where: { tenantId: ctx.scope.tenantId, employeeId: who.id },
    select: {
      id: true, type: true, requestType: true, startDate: true, endDate: true, totalDays: true, status: true,
      managerStatus: true, hrStatus: true, leaveType: { select: { name: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 6,
  });

  const latest = rows[0];
  let reply;
  if (!latest) reply = `${who.self ? "You haven't" : `${who.name} hasn't`} applied for any leave or WFH yet.`;
  else {
    const label = latest.requestType === 'WFH' ? 'WFH request' : `${latest.leaveType?.name || latest.type} request`;
    const stage = latest.status === 'PENDING'
      ? (latest.managerStatus === 'Pending' ? 'waiting for manager approval' : 'waiting for HR approval')
      : titleCase(latest.status).toLowerCase();
    reply = `${who.self ? 'Your' : `${who.name}'s`} latest ${label} (${clock.formatDate(latest.startDate)}${latest.totalDays > 1 ? ` – ${clock.formatDate(latest.endDate)}` : ''}) is **${stage}**.`;
  }

  return answer({
    reply,
    cards: [listCard({
      title: 'Recent leave & WFH requests',
      icon: 'calendar',
      items: rows.map((r) => ({
        title: r.requestType === 'WFH' ? 'Work from home' : r.leaveType?.name || r.type,
        subtitle: `${clock.formatDate(r.startDate)}${r.totalDays > 1 ? ` – ${clock.formatDate(r.endDate)}` : ''} · ${fmtDays(r.totalDays)} ${r.totalDays === 1 ? 'day' : 'days'}`,
        status: statusPill(r.status),
        meta: r.status === 'PENDING' ? `Manager: ${r.managerStatus} · HR: ${r.hrStatus}` : undefined,
        metaTone: 'muted',
        href: LINKS.leaves,
      })),
      emptyText: 'No requests yet.',
      actions: [action('Open Leave & WFH', LINKS.leaves)],
    })],
    followUps: [
      who.self && latest?.status === 'PENDING' ? followUp('Withdraw it', 'withdraw my leave request') : null,
      followUp('Apply for leave', 'apply for leave'),
      followUp('My leave balance'),
    ],
    sources: ['Leave & WFH'],
  });
}

export async function leaveApply(ctx) {
  const isWfh = has(ctx.q, 'wfh') && !has(ctx.q, 'leave');
  const result = await leaveBalance({ ...ctx, person: null }, {
    intro: `I can raise it for you right here — just tell me the dates and reason, e.g. *"${isWfh ? 'WFH on Friday for a plumber visit' : 'apply for casual leave on 20 Dec for a family function'}"*.`,
  });
  result.cards.unshift(noticeCard('info', `Apply for ${isWfh ? 'work from home' : 'leave'}`, 'Say the dates and reason and I’ll prepare the request — weekends are excluded and your balance is checked before you confirm. Prefer the form? Use Leave & WFH.', [action('Open Leave & WFH', LINKS.leaves)]));
  const seen = new Set();
  result.followUps = [followUp(isWfh ? 'WFH tomorrow' : 'Leave tomorrow', isWfh ? 'wfh tomorrow' : 'apply for leave tomorrow'), followUp('Status of my leave request'), ...result.followUps.filter((f) => f.query !== 'apply for leave')]
    .filter((f) => !seen.has(f.label) && seen.add(f.label)).slice(0, 4);
  return result;
}

/* ─────────────────────────── onboarding ─────────────────────────── */

function onboardingCard(ctx, ob, name) {
  return {
    type: 'progress',
    title: name ? `${name}'s onboarding` : 'Your onboarding',
    subtitle: ob.joiningDate ? `Joined ${ctx.clock.formatDate(ob.joiningDate)}` : undefined,
    percent: clampPercent(ob.progressPercent),
    status: statusPill(ob.overallStatus),
    steps: ob.tasks.map((t) => ({ title: t.title, status: statusPill(t.status), owner: t.responsibleLabel })),
    actions: [action('Open Onboarding', name && ctx.scope.isElevated ? LINKS.onboardingAdmin : LINKS.onboarding)],
  };
}

const ONBOARDING_SELECT = {
  id: true, employeeId: true, overallStatus: true, progressPercent: true, completedTasksCount: true, totalTasksCount: true, joiningDate: true,
  tasks: { select: { title: true, status: true, responsibleLabel: true }, orderBy: { sortOrder: 'asc' } },
};

export async function onboarding(ctx) {
  const { scope, person } = ctx;

  if (person) {
    if (!scope.isElevated && !scope.reports.has(person.id)) return noAccess(`${person.label}'s onboarding`, [followUp('My onboarding progress')]);
    const ob = await prisma.employeeOnboarding.findFirst({ where: { tenantId: scope.tenantId, employeeId: person.id }, select: ONBOARDING_SELECT });
    if (!ob) return answer({ reply: `There's no onboarding record for **${person.label}**.`, followUps: [followUp('New joiners status')] });
    const pending = ob.tasks.filter((t) => t.status !== 'COMPLETED').map((t) => t.title);
    return answer({
      reply: `**${person.label}**'s onboarding is **${clampPercent(ob.progressPercent)}%** complete (${ob.completedTasksCount} of ${ob.totalTasksCount} steps).${pending.length ? ` Still open: ${listJoin(pending.slice(0, 2))}.` : ''}`,
      cards: [onboardingCard(ctx, ob, person.label)],
      followUps: [followUp('All new joiners', 'new joiners status')],
      sources: ['Onboarding'],
    });
  }

  if (scope.isElevated || scope.leadsPeople) {
    const where = {
      tenantId: scope.tenantId,
      overallStatus: { not: 'COMPLETED' },
      ...(scope.isElevated ? {} : { employeeId: { in: scope.teamIds } }),
    };
    const [rows, total] = await Promise.all([
      prisma.employeeOnboarding.findMany({ where, select: ONBOARDING_SELECT, orderBy: { createdAt: 'desc' }, take: 8 }),
      prisma.employeeOnboarding.count({ where }),
    ]);
    if (total || !(await prisma.employeeOnboarding.count({ where: { tenantId: scope.tenantId, employeeId: ctx.user.id, overallStatus: { not: 'COMPLETED' } } }))) {
      return answer({
        reply: total
          ? `**${plural(total, 'new joiner')}** ${total === 1 ? 'is' : 'are'} still being onboarded${scope.isElevated ? '' : ' in your team'}.`
          : 'Everyone has completed onboarding. No new joiners are pending.',
        cards: [listCard({
          title: 'Onboarding in progress',
          icon: 'userplus',
          items: rows.map((r) => {
            const p = ctx.directory.byId.get(r.employeeId);
            const next = r.tasks.find((t) => t.status !== 'COMPLETED');
            return {
              title: p?.name || 'New joiner',
              subtitle: next ? `Next: ${next.title} (${next.responsibleLabel})` : p?.designation || undefined,
              status: statusPill(r.overallStatus),
              progress: clampPercent(r.progressPercent),
              meta: r.joiningDate ? `Joined ${ctx.clock.formatDate(r.joiningDate)}` : undefined,
              metaTone: 'muted',
              ref: { type: 'person', id: r.employeeId },
            };
          }),
          total,
          emptyText: 'No onboarding in progress.',
          actions: [action('Open Onboarding', scope.isElevated ? LINKS.onboardingAdmin : LINKS.onboarding)],
        })],
        followUps: rows[0] ? [followUp(`${(ctx.directory.byId.get(rows[0].employeeId)?.name || 'First joiner').split(' ')[0]}'s onboarding`, `onboarding status of ${ctx.directory.byId.get(rows[0].employeeId)?.name || ''}`, [{ type: 'person', id: rows[0].employeeId }])] : [],
        sources: ['Onboarding'],
      });
    }
  }

  const mine = await prisma.employeeOnboarding.findFirst({ where: { tenantId: scope.tenantId, employeeId: ctx.user.id }, select: ONBOARDING_SELECT });
  if (!mine) return answer({ reply: "You don't have an onboarding checklist — you're all set up.", followUps: [followUp("What's new for me?", "what's new")] });
  const pending = mine.tasks.filter((t) => t.status !== 'COMPLETED');
  return answer({
    reply: mine.overallStatus === 'COMPLETED'
      ? 'Your onboarding is **complete**. Welcome aboard!'
      : `Your onboarding is **${clampPercent(mine.progressPercent)}%** done. ${pending.length ? `Next step: **${pending[0].title}** (${pending[0].responsibleLabel}).` : ''}`,
    cards: [onboardingCard(ctx, mine, null)],
    followUps: [followUp('Policies I have not accepted', 'pending policy acceptance'), followUp('My leave balance')],
    sources: ['Onboarding'],
  });
}

/* ───────────────────────────── exit ───────────────────────────── */

const EXIT_SELECT = {
  id: true, userId: true, exitStatus: true, exitType: true, lastWorkingDay: true, resignationDate: true, progressPercent: true,
  completedTasksCount: true, totalTasksCount: true, settlementStatus: true,
};

export async function exitStatus(ctx) {
  const { scope, person, q, clock, directory } = ctx;

  // "Pending exit clearances" → the exit steps assigned to me.
  if (!person && has(q, 'pending', 'approval', 'mine')) {
    const where = { tenantId: scope.tenantId, assignedOwnerId: ctx.user.id, status: { in: ['PENDING', 'IN_PROGRESS'] } };
    const [rows, total] = await Promise.all([
      prisma.exitTask.findMany({ where, select: { id: true, title: true, status: true, dueDate: true, exit: { select: { userId: true } } }, orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }], take: 8 }),
      prisma.exitTask.count({ where }),
    ]);
    return answer({
      reply: total ? `You have **${plural(total, 'exit clearance step')}** waiting on you.` : 'No exit clearance steps are waiting on you.',
      cards: [listCard({
        title: 'Exit clearances assigned to you',
        icon: 'userminus',
        items: rows.map((t) => ({
          title: t.title,
          subtitle: directory.byId.get(t.exit?.userId)?.name,
          status: statusPill(t.status),
          meta: t.dueDate ? clock.relativeDue(t.dueDate) : undefined,
          metaTone: t.dueDate && clock.dayDiff(t.dueDate) < 0 ? 'red' : 'muted',
          href: LINKS.offboarding,
        })),
        total,
        emptyText: 'Nothing pending.',
        actions: [action('Open Offboarding', LINKS.offboarding)],
      })],
      followUps: [followUp('Active exits', 'exit status'), followUp('Show my pending approvals')],
      sources: ['Offboarding'],
    });
  }

  if (person) {
    if (!scope.isElevated && !scope.reports.has(person.id)) return noAccess(`${person.label}'s exit details`, [followUp('Show my pending approvals')]);
    const exit = await prisma.exitDetails.findFirst({
      where: { tenantId: scope.tenantId, userId: person.id },
      select: { ...EXIT_SELECT, tasks: { select: { title: true, status: true, assignedOwnerName: true, assignedPosition: true }, orderBy: { stepNumber: 'asc' } } },
    });
    if (!exit) return answer({ reply: `There's no exit process for **${person.label}**.`, followUps: [followUp('Active exits', 'exit status')] });
    const open = exit.tasks.filter((t) => !['COMPLETED'].includes(t.status));
    return answer({
      reply: `**${person.label}**'s exit is **${titleCase(exit.exitStatus)}** — ${clampPercent(exit.progressPercent)}% complete, last working day **${clock.formatDate(exit.lastWorkingDay)}** (${clock.relativeDue(exit.lastWorkingDay, { done: true })}).${open.length ? ` ${plural(open.length, 'step')} still open; next is **${open[0].title}** with ${open[0].assignedOwnerName || open[0].assignedPosition}.` : ''}`,
      cards: [{
        type: 'progress',
        title: `${person.label} · ${titleCase(exit.exitType)} exit`,
        subtitle: `Last working day ${clock.formatDate(exit.lastWorkingDay)} · Settlement ${titleCase(exit.settlementStatus)}`,
        percent: clampPercent(exit.progressPercent),
        status: statusPill(exit.exitStatus),
        steps: exit.tasks.map((t) => ({ title: t.title, status: statusPill(t.status), owner: t.assignedOwnerName || t.assignedPosition })),
        actions: [action('Open Offboarding', LINKS.offboarding)],
      }],
      followUps: [followUp('Pending exit clearances', 'pending exit clearances with me'), followUp('Active exits', 'exit status')],
      context: { type: 'person', id: person.id, label: person.label },
      sources: ['Offboarding'],
    });
  }

  if (scope.isElevated || scope.leadsPeople) {
    const where = {
      tenantId: scope.tenantId,
      closedAt: null,
      exitStatus: { not: 'COMPLETED' },
      ...(scope.isElevated ? {} : { userId: { in: [...scope.reports] } }),
    };
    const [rows, total] = await Promise.all([
      prisma.exitDetails.findMany({ where, select: EXIT_SELECT, orderBy: { lastWorkingDay: 'asc' }, take: 8 }),
      prisma.exitDetails.count({ where }),
    ]);
    if (total || scope.isElevated) {
      return answer({
        reply: total
          ? `**${plural(total, 'exit')}** ${total === 1 ? 'is' : 'are'} in progress${scope.isElevated ? '' : ' in your team'}. The nearest last working day is **${clock.formatDate(rows[0].lastWorkingDay)}**.`
          : 'No exits are in progress right now.',
        cards: [listCard({
          title: 'Exits in progress',
          icon: 'userminus',
          items: rows.map((e) => ({
            title: directory.byId.get(e.userId)?.name || 'Employee',
            subtitle: `${titleCase(e.exitType)} · ${e.completedTasksCount}/${e.totalTasksCount} steps`,
            status: statusPill(e.exitStatus),
            progress: clampPercent(e.progressPercent),
            meta: `LWD ${clock.formatDate(e.lastWorkingDay)}`,
            metaTone: clock.dayDiff(e.lastWorkingDay) <= 7 ? 'orange' : 'muted',
            ref: { type: 'person', id: e.userId },
          })),
          total,
          emptyText: 'No active exits.',
          actions: [action('Open Offboarding', LINKS.offboarding)],
        })],
        followUps: [
          rows[0] ? followUp(`${(directory.byId.get(rows[0].userId)?.name || 'Employee').split(' ')[0]}'s exit`, `exit status of ${directory.byId.get(rows[0].userId)?.name || ''}`, [{ type: 'person', id: rows[0].userId }]) : null,
          followUp('Pending exit clearances', 'pending exit clearances with me'),
        ],
        sources: ['Offboarding'],
      });
    }
  }

  const mine = await prisma.exitDetails.findFirst({ where: { tenantId: scope.tenantId, userId: ctx.user.id }, select: EXIT_SELECT });
  if (!mine) return answer({ reply: 'There is no exit process for you.', followUps: [followUp('Pending exit clearances', 'pending exit clearances with me')] });
  return answer({
    reply: `Your exit is **${titleCase(mine.exitStatus)}**, ${clampPercent(mine.progressPercent)}% complete. Last working day: **${clock.formatDate(mine.lastWorkingDay)}**.`,
    cards: [{ type: 'progress', title: 'Your exit process', percent: clampPercent(mine.progressPercent), status: statusPill(mine.exitStatus), steps: [], subtitle: `${mine.completedTasksCount} of ${mine.totalTasksCount} steps done`, actions: [action('Open Offboarding', LINKS.offboarding)] }],
    sources: ['Offboarding'],
  });
}

/* ─────────────────────────── appraisal ─────────────────────────── */

export async function appraisalStatus(ctx) {
  const who = subjectPerson(ctx);
  if (!who.self && !ctx.scope.isElevated && !ctx.scope.reports.has(who.id)) return noAccess(`${who.name}'s appraisal`, [followUp('My appraisal status')]);
  const review = await prisma.performanceReview.findFirst({
    where: { employeeId: who.id, cycle: { tenantId: ctx.scope.tenantId } },
    select: {
      status: true, dueDate: true, selfSubmittedAt: true, managerSubmittedAt: true, hrSignoffStatus: true, managerRating: true,
      resultsSharedAt: true, cycle: { select: { name: true, status: true, endDate: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
  if (!review) {
    return answer({ reply: `${who.self ? "You don't" : `${who.name} doesn't`} have an appraisal in progress.`, followUps: [followUp('Show my goals')] });
  }
  const { clock } = ctx;
  const due = review.dueDate || review.cycle?.endDate;
  const stage = !review.selfSubmittedAt
    ? 'self-appraisal not submitted yet'
    : !review.managerSubmittedAt
      ? 'self-appraisal submitted, waiting for manager review'
      : review.resultsSharedAt
        ? 'completed and results shared'
        : 'manager review done, waiting for HR sign-off';

  return answer({
    reply: `${who.self ? 'Your' : `**${who.name}**'s`} **${review.cycle?.name || 'current'}** appraisal: ${stage}${due && !review.selfSubmittedAt ? `. Due **${clock.formatDate(due)}** (${clock.relativeDue(due)})` : ''}.`,
    cards: [{
      type: 'entity',
      kind: 'appraisal',
      title: review.cycle?.name || 'Appraisal',
      status: statusPill(review.status),
      fields: [
        { label: 'Stage', value: titleCase(review.status) },
        { label: 'Self-appraisal', value: review.selfSubmittedAt ? `Submitted ${clock.formatDate(review.selfSubmittedAt)}` : 'Not submitted', tone: review.selfSubmittedAt ? 'green' : 'orange' },
        { label: 'Manager review', value: review.managerSubmittedAt ? `Done ${clock.formatDate(review.managerSubmittedAt)}` : 'Pending', tone: review.managerSubmittedAt ? 'green' : undefined },
        { label: 'HR sign-off', value: titleCase(review.hrSignoffStatus) },
        due && { label: 'Due', value: clock.formatDate(due) },
      ].filter(Boolean),
      actions: [action('Open Appraisal', LINKS.reviews)],
    }],
    followUps: [
      who.self && !review.selfSubmittedAt ? followUp('Fill my self-appraisal', 'start my self appraisal') : null,
      ctx.scope.leadsPeople ? followUp('Pending self-appraisals in my team', "who hasn't submitted self appraisal") : null,
      followUp('What am I rated on?', 'what am i rated on'),
      followUp('Show my goals'),
    ],
    sources: ['Appraisal'],
  });
}

export async function pendingSelfAppraisals(ctx) {
  const { scope, directory, clock } = ctx;
  if (!scope.isElevated && !scope.leadsPeople) return noAccess("your team's appraisal status", [followUp('My appraisal status')]);
  const where = {
    cycle: { tenantId: scope.tenantId, status: 'ACTIVE' },
    selfSubmittedAt: null,
    status: 'DRAFT',
    ...(scope.isElevated ? {} : { employeeId: { in: scope.teamIds } }),
  };
  const [rows, total] = await Promise.all([
    prisma.performanceReview.findMany({ where, select: { employeeId: true, dueDate: true, cycle: { select: { name: true, endDate: true } } }, orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }], take: 10 }),
    prisma.performanceReview.count({ where }),
  ]);
  return answer({
    reply: total
      ? `**${plural(total, 'person', 'people')}** ${total === 1 ? "hasn't" : "haven't"} submitted their self-appraisal yet.`
      : pick(['Everyone has submitted their self-appraisal.', 'All self-appraisals are in. Nothing pending.'], ctx.seed),
    cards: [listCard({
      title: 'Pending self-appraisals',
      icon: 'award',
      items: rows.map((r) => {
        const due = r.dueDate || r.cycle?.endDate;
        return {
          title: directory.byId.get(r.employeeId)?.name || 'Employee',
          subtitle: r.cycle?.name,
          status: { label: 'Not submitted', tone: 'orange' },
          meta: due ? clock.relativeDue(due) : undefined,
          metaTone: due && clock.dayDiff(due) < 0 ? 'red' : 'muted',
        };
      }),
      total,
      emptyText: 'Nothing pending.',
      actions: [action('Open Appraisal', LINKS.reviews)],
    })],
    followUps: [followUp('Team risk areas', 'show my team risk areas'), followUp('My appraisal status')],
    sources: ['Appraisal'],
  });
}

/* ───────────────────────────── policy ───────────────────────────── */

const POLICY_WORDS = new Set(['policy', 'policies', 'rule', 'rules', 'handbook', 'guideline', 'guidelines', 'document', 'documents', 'sop', 'me', 'my', 'our', 'company']);

export async function policyFind(ctx) {
  const { q, scope, clock } = ctx;
  // "leave policy" → topic "leave": vocabulary words are valid topics here, so
  // fall back to the question's own words minus the generic policy words.
  const phrase = ctx.entity?.type === 'policy' ? null
    : (q.phrase || q.nameWords.join(' ') || q.tokens.filter((t) => !t.startsWith('_') && !STOPWORDS.has(t) && !POLICY_WORDS.has(t)).join(' ')) || null;
  let matches;
  if (ctx.entity?.type === 'policy') matches = [{ id: ctx.entity.id, label: ctx.entity.label, score: 1 }];
  else matches = await searchPolicies(scope, phrase, 5);

  const best = matches[0];
  if (!best || !ctx.entity && (!phrase || best.score < 0.45)) {
    const all = await searchPolicies(scope, null, 8);
    return answer({
      reply: phrase ? `I couldn't find a policy matching **${truncate(phrase, 50)}**. Here are the policies available to you.` : `Here are the policies available to you.`,
      cards: [listCard({ title: 'Your policies', icon: 'shield', items: all.map((p) => ({ title: p.label, subtitle: p.sub, href: LINKS.policies, ref: { type: 'policy', id: p.id } })), emptyText: 'No policies have been shared with you yet.', actions: [action('Open Policy Compliance', LINKS.policies)] })],
      followUps: [followUp('Policies I have not accepted', 'pending policy acceptance')],
      sources: ['Policies'],
    });
  }

  const [policy, assignment] = await Promise.all([
    prisma.policy.findFirst({
      where: { id: best.id, tenantId: scope.tenantId, status: 'PUBLISHED' },
      select: { id: true, title: true, description: true, category: true, versionString: true, effectiveDate: true, publishedAt: true },
    }),
    prisma.policyAssignment.findFirst({ where: { tenantId: scope.tenantId, policyId: best.id, userId: ctx.user.id, status: { not: 'REVOKED' } }, select: { status: true, dueAt: true, signedAt: true }, orderBy: { assignedAt: 'desc' } }),
  ]);
  if (!policy || (!scope.isHr && !assignment)) return noAccess('that policy', [followUp('Show my policies', 'show my policies')]);

  const effective = policy.effectiveDate || policy.publishedAt;
  const ack = assignment?.status === 'SIGNED' ? `You accepted it on ${clock.formatDate(assignment.signedAt)}.` : assignment ? `You haven't accepted it yet${assignment.dueAt ? ` (due ${clock.formatDate(assignment.dueAt)})` : ''}.` : '';
  return answer({
    reply: `Here's the **${policy.title}** (${policy.versionString}${effective ? `, effective ${clock.formatDate(effective)}` : ''}). ${ack}`.trim(),
    cards: [{
      type: 'entity',
      kind: 'policy',
      title: policy.title,
      status: assignment ? statusPill(assignment.status === 'SIGNED' ? 'Accepted' : assignment.status) : undefined,
      description: policy.description ? truncate(policy.description, 240) : undefined,
      fields: [
        { label: 'Category', value: policy.category },
        { label: 'Version', value: policy.versionString },
        effective && { label: 'Effective', value: clock.formatDate(effective) },
        assignment?.dueAt && assignment.status !== 'SIGNED' && { label: 'Accept by', value: clock.formatDate(assignment.dueAt), tone: clock.dayDiff(assignment.dueAt) < 0 ? 'red' : 'orange' },
      ].filter(Boolean),
      actions: [action('Open policy', LINKS.policies)],
    }],
    followUps: [
      matches[1] && matches[1].score > 0.45 ? followUp(truncate(matches[1].label, 30), `show ${matches[1].label}`, [{ type: 'policy', id: matches[1].id }]) : null,
      followUp('Policies I have not accepted', 'pending policy acceptance'),
    ],
    context: { type: 'policy', id: policy.id, label: policy.title },
    sources: ['Policies'],
  });
}

export async function policyPending(ctx) {
  const { scope, clock } = ctx;
  const where = { tenantId: scope.tenantId, userId: ctx.user.id, status: { in: ['PENDING', 'OVERDUE'] }, policy: { status: 'PUBLISHED' } };
  const [rows, total] = await Promise.all([
    prisma.policyAssignment.findMany({ where, select: { status: true, dueAt: true, policy: { select: { id: true, title: true, category: true } } }, orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }], take: 8 }),
    prisma.policyAssignment.count({ where }),
  ]);
  return answer({
    reply: total
      ? `You have **${plural(total, 'policy', 'policies')}** waiting for your acceptance${rows.some((r) => r.status === 'OVERDUE') ? ', some already overdue' : ''}.`
      : "You're fully compliant — every assigned policy is accepted.",
    cards: [listCard({
      title: 'Awaiting your acceptance',
      icon: 'shield',
      items: rows.map((r) => ({
        title: r.policy.title,
        subtitle: r.policy.category,
        status: statusPill(r.status),
        meta: r.dueAt ? `Due ${clock.formatDate(r.dueAt)}` : undefined,
        metaTone: r.dueAt && clock.dayDiff(r.dueAt) < 0 ? 'red' : 'muted',
        href: LINKS.policies,
        ref: { type: 'policy', id: r.policy.id },
      })),
      total,
      emptyText: 'Nothing to accept.',
      actions: [action('Open Policy Compliance', LINKS.policies)],
    })],
    followUps: [rows[0] ? followUp(`Accept ${truncate(rows[0].policy.title, 24)}`, `accept the ${rows[0].policy.title}`) : null, rows[0] ? followUp(`Show ${truncate(rows[0].policy.title, 26)}`, `show ${rows[0].policy.title}`, [{ type: 'policy', id: rows[0].policy.id }]) : null, followUp("What's new for me?", "what's new")],
    sources: ['Policies'],
  });
}

