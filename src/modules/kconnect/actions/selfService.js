/**
 * Self-service confirmation cards — things people do for themselves:
 *
 *   apply for leave / WFH        POST  /leaves
 *   withdraw a pending request   POST  /leaves/:id/cancel
 *   guided self-appraisal        PATCH /performance-reviews/:id/self   (or POST /appraisals/submit)
 *   give peer (360) feedback     POST  /peer-nominations/:id/feedback
 *   accept a policy              POST  /policies/:id/sign
 *   comment on a task / goal     POST  /tasks/:id/comments, /goals/:id/comments
 *   mark notifications read      PATCH /notifications/read-all
 *
 * Same contract as plan.js: nothing is written here. Each card previews what
 * will happen using the owning module's own rules (leave duration and balance
 * from leave.service, appraisal windows from lib/appraisalPeriods), and the
 * person's browser sends the request to the module's endpoint on Confirm —
 * where the server re-checks everything.
 */
import { prisma } from '../../../lib/prisma.js';
import { leaveService } from '../../../services/leave.service.js';
import { calculateLeaveDuration } from '../../../services/leaveCalculation.service.js';
import { appraisalAvailability } from '../../../lib/appraisalPeriods.js';
import { answer, followUp, noticeCard, action } from '../lib/answer.js';
import { LINKS, plural, truncate, titleCase, firstName, listJoin } from '../lib/format.js';
import { rankByTitle } from '../nlu/fuzzy.js';
import { localToday, iso, parseRange, escapeRe } from './dates.js';
import { trimEdges } from './detect.js';
import { capitalise, actionCard, done, nameOf, peopleNamed, findTarget, whichOne, notFound } from './common.js';
import { planEngage } from './engagePlan.js';

const LEAD_RE = /^(?:(?:hey|hi|ok|okay)\s*,?\s+)?(?:k-?connect\s*,?\s*)?(?:(?:please|pls|plz|kindly|can you|could you|would you|will you|i want to|i'd like to|i would like to|i need to|help me|let's|lets)\s+)*/i;
const sentence = (ctx) => String(ctx.q.raw || '').replace(/[’]/g, "'").replace(/\s+/g, ' ').trim().replace(/[?.!]+$/, '').replace(LEAD_RE, '');
const fmtDays = (n) => (Number.isInteger(n) ? String(n) : Number(n).toFixed(1));
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const asDate = (isoDay) => new Date(`${isoDay}T00:00:00Z`);

/* ─────────────────────────────── leave ─────────────────────────────── */

const DAY_TYPES = [
  { value: 'FULL', label: 'Full day(s)' },
  { value: 'FIRST_HALF', label: 'First half' },
  { value: 'SECOND_HALF', label: 'Second half' },
];

function dayTypeOf(text) {
  if (!/\bhalf\b|\bmorning\b|\bafternoon\b|\blunch\b/.test(text)) return 'FULL';
  return /\bsecond half\b|\bafternoon\b|\bpost[- ]?lunch\b|\bevening\b/.test(text) ? 'SECOND_HALF' : 'FIRST_HALF';
}

/** "sick", "CL", "earned", "casual leave" — or a reason that implies one ("fever" → sick). */
function guessLeaveType(types, text) {
  const words = new Set(text.split(/[^a-z0-9]+/).filter(Boolean));
  const named = types.find((t) => {
    const parts = String(t.name || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && w !== 'leave');
    const initials = String(t.name || '').split(/\s+/).map((w) => w[0]?.toLowerCase()).join('');
    return parts.some((w) => w.length >= 3 && words.has(w)) || (t.code && words.has(String(t.code).toLowerCase())) || (initials.length >= 2 && words.has(initials));
  });
  if (named) return named;
  const hint = [
    [/\b(?:sick|unwell|ill|fever|flu|cold|doctor|hospital|medical|surgery|injury|health)\b/, /sick|medical/i],
    [/\b(?:vacation|trip|travel|holiday|annual)\b/, /earned|privilege|annual|vacation/i],
  ].find(([re]) => re.test(text));
  if (hint) {
    const t = types.find((x) => hint[1].test(x.name));
    if (t) return t;
  }
  return types.find((t) => /casual/i.test(t.name) && t.remaining > 0) || types.find((t) => t.remaining > 0) || types[0] || null;
}

/** What's left once the dates and the leave words are taken out: the reason. */
function leaveReason(raw, range) {
  let text = ` ${raw} `;
  for (const part of range?.parts || []) text = text.replace(new RegExp(escapeRe(part), 'i'), ' ');
  text = text.replace(/\b(?:half[- ]?day|first half|second half|(?:in the )?(?:morning|afternoon|evening)|post[- ]?lunch)\b/gi, ' ');
  const lead = text.match(/^.*?\b(?:leaves?|wfh|work(?:ing)? from home|remote work|day off|days off|time off|vacation|holiday|off|out of (?:the )?office|ooo)\b(?:\s+requests?)?/i);
  if (lead) text = text.slice(lead[0].length);
  text = text.replace(/^\s*(?:,|-|—|:)?\s*(?:on|for|from|because(?: of)?|due to|as|since|reason:?|regarding|to attend|so that|so)\s+/i, '');
  const out = trimEdges(text.replace(/\s+/g, ' '));
  return out.length >= 3 && !/^(?:on|for|from|please|today|tomorrow)$/i.test(out) ? capitalise(out) : '';
}

function overlaps(r, start, end) {
  return dayKey(r.startDate) <= end && dayKey(r.endDate) >= start;
}

async function planApplyLeave(ctx) {
  const { user, clock, scope, directory } = ctx;
  const raw = sentence(ctx);
  const lower = raw.toLowerCase();
  if (/\bholidays? (?:list|calendar)\b|\bholidays this year\b/.test(lower)) return null; // a question about holidays

  const isWfh = /\b(?:wfh|work(?:ing)? from home|remote work|remotely)\b/.test(lower);
  const range = parseRange(lower, clock);
  const today = iso(localToday(clock));
  let dayType = dayTypeOf(lower);
  const start = range?.start || '';
  const end = range ? (dayType === 'FULL' ? range.end : range.start) : '';
  if (range && range.start !== range.end && dayType !== 'FULL') dayType = 'FULL';
  const reason = leaveReason(raw, range);

  const year = start ? Number(start.slice(0, 4)) : clock.year;
  const balances = await leaveService.getBalances({ tenantId: scope.tenantId, employeeId: user.id, year });
  const types = (balances.leaveTypes || []).filter((t) => t.isActive !== false);
  const wfh = balances.wfh;

  if (isWfh && wfh && !wfh.isEnabled) {
    return done('leave.apply', answer({ reply: 'Work from home is turned off by your company policy, so I can’t raise a WFH request.', followUps: [followUp('My leave balance')] }));
  }
  if (!isWfh && !types.length) {
    return done('leave.apply', answer({ reply: 'No leave types are set up for your company yet — HR needs to add them in Leave settings first.' }));
  }

  const type = isWfh ? null : guessLeaveType(types, lower);
  const days = start && end ? calculateLeaveDuration({ startDate: start, endDate: end, dayType }) : null;
  const warnings = [];
  const notes = [];

  // The same checks the Leave screen and leave.service make, surfaced before you confirm.
  if (start && start < today) warnings.push('The start date is in the past — leave can only be applied for today or later.');
  if (type && days) {
    const left = type.remaining - days;
    if (left < 0 && !type.allowNegativeBalance) {
      const better = types.filter((t) => t.id !== type.id && t.remaining >= days).map((t) => `${t.name} (${fmtDays(t.remaining)} left)`);
      warnings.push(`Not enough ${type.name}: you have ${fmtDays(type.remaining)} ${type.remaining === 1 ? 'day' : 'days'}, this needs ${fmtDays(days)}.${better.length ? ` You could use ${listJoin(better.slice(0, 2))}.` : ''}`);
    } else {
      notes.push(`you'll have **${fmtDays(Math.max(left, 0))}** ${type.name} left`);
    }
    if (dayType !== 'FULL' && !type.allowHalfDay) warnings.push(`${type.name} can't be taken as a half day.`);
    if (type.maxConsecutiveDays && days > type.maxConsecutiveDays) warnings.push(`${type.name} allows at most ${type.maxConsecutiveDays} days in a row.`);
    if (type.minNoticeDays > 0 && start) {
      const notice = Math.round((asDate(start) - localToday(clock)) / 86_400_000);
      if (notice < type.minNoticeDays) warnings.push(`${type.name} needs ${type.minNoticeDays} days' notice.`);
    }
    if (type.requiresDocument && days >= (type.documentRequiredAfterDays || 0)) {
      return done('leave.apply', answer({
        reply: `**${type.name}** for ${fmtDays(days)} ${days === 1 ? 'day' : 'days'} needs a supporting document, which I can't attach from chat. Please apply in **Leave & WFH** so you can upload it.`,
        cards: [noticeCard('info', 'Document required', `${type.name} of ${type.documentRequiredAfterDays} or more days needs a supporting document.`, [action('Apply in Leave & WFH', LINKS.leaves)])],
        followUps: [followUp('My leave balance')],
      }));
    }
  }
  if (isWfh && wfh && days) {
    if (wfh.remaining - days < 0) warnings.push(`Not enough WFH days: you have ${fmtDays(wfh.remaining)}, this needs ${fmtDays(days)}.`);
    else notes.push(`you'll have **${fmtDays(wfh.remaining - days)}** WFH days left`);
    if (wfh.maxConsecutiveDays && days > wfh.maxConsecutiveDays) warnings.push(`WFH allows at most ${wfh.maxConsecutiveDays} days in a row.`);
  }

  // Your own requests on those dates (the server refuses overlaps), and — for
  // managers — who in your team is already away then.
  let teamAway = [];
  if (start && end) {
    const mine = await prisma.leaveRequest.findMany({
      where: { tenantId: scope.tenantId, employeeId: user.id, status: { notIn: ['REJECTED', 'CANCELLED', 'REVOKED'] } },
      select: { startDate: true, endDate: true, requestType: true, status: true, leaveType: { select: { name: true } } },
      orderBy: { startDate: 'desc' },
      take: 50,
    });
    const clash = mine.find((r) => overlaps(r, start, end));
    if (clash) warnings.push(`You already have ${clash.requestType === 'WFH' ? 'a WFH request' : `${clash.leaveType?.name || 'leave'}`} (${titleCase(clash.status).toLowerCase()}) on these dates.`);
    if (scope.reports.size) {
      const away = await prisma.leaveRequest.findMany({
        where: { tenantId: scope.tenantId, employeeId: { in: [...scope.reports] }, requestType: 'LEAVE', status: { in: ['APPROVED', 'PENDING'] }, startDate: { lte: asDate(end) }, endDate: { gte: asDate(start) } },
        select: { employeeId: true },
        take: 20,
      });
      teamAway = [...new Set(away.map((a) => a.employeeId))];
    }
  }

  const managerId = directory.byId.get(user.id)?.managerId;
  const approver = managerId ? nameOf(ctx, managerId) : null;
  const span = start && end ? (start === end ? clock.formatDate(asDate(start)) : `${clock.formatDate(asDate(start))} – ${clock.formatDate(asDate(end))}`) : '';
  const what = isWfh ? 'Work from home' : type?.name || 'Leave';

  const fields = [
    !isWfh && {
      key: 'leaveType',
      label: 'Leave type',
      type: 'select',
      value: type?.id || '',
      required: true,
      options: types.map((t) => ({ value: t.id, label: `${t.name} · ${fmtDays(t.remaining)} left` })),
    },
    { key: 'start', label: 'From', type: 'date', value: start, required: true, min: today },
    { key: 'end', label: 'To', type: 'date', value: end, required: true, min: today },
    { key: 'dayType', label: 'Day', type: 'select', value: dayType, options: (type && !type.allowHalfDay) ? DAY_TYPES.slice(0, 1) : DAY_TYPES, help: 'Half days are for a single date.' },
    { key: 'reason', label: 'Reason', type: 'textarea', value: reason, required: true, minLength: 3, maxLength: 1000, placeholder: isWfh ? 'e.g. Plumber visit at home' : 'e.g. Family function in Pune' },
  ].filter(Boolean);
  const body = isWfh
    ? { requestType: 'WFH', type: 'WFH', leaveType: 'WFH', startDate: '$start', endDate: '$end', dayType: '$dayType', reason: '$reason' }
    : { requestType: 'LEAVE', leaveTypeId: '$leaveType', startDate: '$start', endDate: '$end', dayType: '$dayType', reason: '$reason' };

  const missing = [!start && 'the dates', !reason && 'a reason'].filter(Boolean);
  let reply = span
    ? `**${what}**, **${span}** — **${fmtDays(days)} working ${days === 1 ? 'day' : 'days'}**${dayType !== 'FULL' ? ` (${DAY_TYPES.find((d) => d.value === dayType).label.toLowerCase()})` : ''}${notes.length ? `; ${notes.join(', ')}` : ''}.`
    : `Let's raise a **${what.toLowerCase()}** request.`;
  reply += approver ? ` It goes to **${approver}** for approval.` : ' It goes to HR for approval.';
  if (teamAway.length) reply += ` Heads-up: ${listJoin(teamAway.slice(0, 3).map((id) => `**${firstName(nameOf(ctx, id))}**`))}${teamAway.length > 3 ? ` and ${teamAway.length - 3} more` : ''} from your team ${teamAway.length === 1 ? 'is' : 'are'} also away then.`;
  if (missing.length) reply += ` Add ${missing.join(' and ')}, then press **Apply**.`;

  return done('leave.apply', answer({
    reply,
    cards: [actionCard(ctx, {
      kind: 'leave.apply',
      icon: 'calendar',
      tone: 'green',
      title: isWfh ? 'Apply for work from home' : 'Apply for leave',
      summary: 'Working days and balance are checked again when you apply — weekends are not counted.',
      warnings,
      fields,
      steps: [{ method: 'POST', path: '/leaves', body }],
      confirmLabel: 'Apply',
      successText: approver ? `Applied — ${firstName(approver)} has been notified` : 'Applied — your approvers have been notified',
      href: LINKS.leaves,
      next: [followUp('Status of my leave request'), followUp('My leave balance')],
    })],
    sources: ['Leave & WFH'],
  }));
}

async function planCancelLeave(ctx) {
  const { user, clock, scope, directory } = ctx;
  const lower = sentence(ctx).toLowerCase();
  const range = parseRange(lower, clock);
  const wfhOnly = /\b(?:wfh|work from home)\b/.test(lower);
  const rows = await prisma.leaveRequest.findMany({
    where: { tenantId: scope.tenantId, employeeId: user.id, status: { in: ['PENDING', 'APPROVED'] }, ...(wfhOnly ? { requestType: 'WFH' } : {}) },
    select: { id: true, startDate: true, endDate: true, totalDays: true, status: true, requestType: true, leaveType: { select: { name: true } } },
    orderBy: { startDate: 'asc' },
    take: 30,
  });
  const inRange = range ? rows.filter((r) => overlaps(r, range.start, range.end)) : rows.filter((r) => dayKey(r.endDate) >= iso(localToday(clock)));
  const pending = inRange.filter((r) => r.status === 'PENDING');
  const approved = inRange.filter((r) => r.status === 'APPROVED');
  const label = (r) => (r.requestType === 'WFH' ? 'Work from home' : r.leaveType?.name || 'Leave');
  const when = (r) => (dayKey(r.startDate) === dayKey(r.endDate) ? clock.formatDate(r.startDate) : `${clock.formatDate(r.startDate)} – ${clock.formatDate(r.endDate)}`);

  if (!pending.length) {
    const managerId = directory.byId.get(user.id)?.managerId;
    return done('leave.cancel', answer({
      reply: approved.length
        ? `Your ${label(approved[0])} on **${when(approved[0])}** is already approved, so it can't be withdrawn here — ask ${managerId ? `**${nameOf(ctx, managerId)}**` : 'your manager or HR'} to revoke it.`
        : `You have no pending ${wfhOnly ? 'WFH' : 'leave'} requests${range ? ' on those dates' : ''} to withdraw.`,
      followUps: [followUp('Status of my leave request'), followUp('My leave balance')],
    }));
  }
  const single = pending.length === 1;
  return done('leave.cancel', answer({
    reply: single
      ? `Withdraw your **${label(pending[0])}** request for **${when(pending[0])}**? The days go back to your balance.`
      : `You have **${plural(pending.length, 'pending request')}**. Tick the ones to withdraw.`,
    cards: [actionCard(ctx, {
      kind: 'leave.cancel',
      icon: 'calendar',
      tone: 'red',
      title: single ? 'Withdraw this request' : 'Withdraw requests',
      items: pending.slice(0, 10).map((r) => ({
        id: `leave:${r.id}`,
        title: label(r),
        subtitle: `${when(r)} · ${fmtDays(r.totalDays)} ${r.totalDays === 1 ? 'day' : 'days'}`,
        pill: { label: 'Pending', tone: 'orange' },
        checked: single || Boolean(range),
        steps: [{ method: 'POST', path: `/leaves/${r.id}/cancel`, body: {} }],
      })),
      confirmLabel: 'Withdraw',
      successText: 'Withdrawn',
      href: LINKS.leaves,
      next: [followUp('My leave balance')],
    })],
    sources: ['Leave & WFH'],
  }));
}

/* ─────────────────────────── self-appraisal ─────────────────────────── */

const LOCKED = ['MANAGER_REVIEWED', 'COMPLETED'];
const RATING_HELP = '1 Needs improvement · 2 Below expectations · 3 Meets · 4 Exceeds · 5 Outstanding';

/** Your record for the period, to rate yourself on evidence — and a first draft. */
async function evidence(ctx, cycle) {
  const { user, scope } = ctx;
  const from = cycle.startDate;
  const to = cycle.endDate < new Date() ? cycle.endDate : new Date();
  const mineTask = { tenantId: scope.tenantId, OR: [{ employeeId: user.id }, { assigneeIds: { has: user.id } }] };
  const [doneTasks, goals, achievements] = await Promise.all([
    // Completed in the period: by the recorded completion date, or (older tasks without one) the last update.
    prisma.task.findMany({
      where: { ...mineTask, status: 'done', OR: [{ actualCompletionDate: { gte: from, lte: to } }, { actualCompletionDate: null, updatedAt: { gte: from, lte: to } }] },
      select: { title: true, dueDate: true, actualCompletionDate: true },
      take: 300,
    }),
    prisma.goal.findMany({ where: { tenantId: scope.tenantId, employeeId: user.id, status: 'COMPLETED', updatedAt: { gte: from, lte: to } }, select: { title: true }, take: 6 }),
    prisma.achievement.findMany({ where: { tenantId: scope.tenantId, employeeId: user.id, occurredOn: { gte: from, lte: to } }, select: { title: true }, take: 4 }).catch(() => []),
  ]);
  // On-time only where the completion date was actually recorded, and only once there are enough to mean something.
  const measurable = doneTasks.filter((t) => t.dueDate && t.actualCompletionDate);
  const onTime = measurable.filter((t) => dayKey(t.actualCompletionDate) <= dayKey(t.dueDate)).length;
  const onTimePct = measurable.length >= 3 ? Math.round((onTime / measurable.length) * 100) : null;
  const lines = [];
  if (doneTasks.length) lines.push(`• Completed ${plural(doneTasks.length, 'task')}${onTimePct !== null ? ` (${onTimePct}% on time)` : ''}.`);
  if (goals.length) lines.push(`• Delivered ${goals.length === 1 ? 'the goal' : 'goals'}: ${goals.map((g) => g.title).join('; ')}.`);
  if (achievements.length) lines.push(`• Recognised for: ${achievements.map((a) => a.title).join('; ')}.`);
  return { tasks: doneTasks.length, onTimePct, goals: goals.length, achievements: achievements.length, draft: lines.join('\n') };
}

async function planSelfAppraisal(ctx) {
  const { user, clock, scope } = ctx;
  const lower = sentence(ctx).toLowerCase();
  const editing = /\b(?:update|edit|change|revise)\b/.test(lower);
  const draftOnly = /\b(?:draft|start|begin|prepare|save)\b/.test(lower) && !/\bsubmit\b/.test(lower);

  const reviews = await prisma.performanceReview.findMany({
    where: { employeeId: user.id, cycle: { tenantId: scope.tenantId } },
    select: {
      id: true, status: true, selfSubmittedAt: true, hrSignoffStatus: true, selfAccomplishments: true, selfWeaknesses: true, selfRating: true, dueDate: true,
      cycle: { select: { id: true, name: true, frequency: true, startDate: true, endDate: true, status: true } },
      scores: { select: { parameterId: true, selfScore: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 8,
  });
  // The one to work on: an open, unsubmitted review first; else the latest.
  let review = reviews.find((r) => !r.selfSubmittedAt && !LOCKED.includes(r.status) && r.hrSignoffStatus !== 'RELEASED') || (editing ? reviews[0] : null);
  let cycle = review?.cycle;
  if (!review && !reviews.length) {
    cycle = await prisma.appraisalCycle.findFirst({ where: { tenantId: scope.tenantId, status: 'ACTIVE' }, select: { id: true, name: true, frequency: true, startDate: true, endDate: true, status: true }, orderBy: { createdAt: 'desc' } });
  }
  if (!review && !cycle) {
    const last = reviews[0];
    return done('appraisal.self', answer({
      reply: last?.selfSubmittedAt
        ? `You've already submitted your **${last.cycle?.name}** self-appraisal (${clock.formatDate(last.selfSubmittedAt)}) — it's with your manager now. Say "update my self appraisal" if you need to change it before they review.`
        : 'There’s no appraisal cycle open for you right now.',
      followUps: [followUp('My appraisal status'), followUp('What am I rated on?', 'what am i rated on')],
    }));
  }
  if (review && (LOCKED.includes(review.status) || review.hrSignoffStatus === 'RELEASED')) {
    return done('appraisal.self', answer({ reply: `Your **${cycle.name}** self-appraisal is locked — your manager has already reviewed it.`, followUps: [followUp('My appraisal status')] }));
  }
  if (String(cycle.frequency).toUpperCase() !== 'ANNUAL') {
    const { available, opensAt } = appraisalAvailability(cycle);
    if (!available) {
      return done('appraisal.self', answer({ reply: `The **${cycle.name}** appraisal opens on **${clock.formatDate(new Date(opensAt))}**, once the period has ended. I'll be here then.`, followUps: [followUp('My appraisal status')] }));
    }
  }

  const [params, ev] = await Promise.all([
    prisma.appraisalParameter.findMany({ where: { cycleId: cycle.id, isActive: true }, select: { id: true, name: true }, orderBy: { order: 'asc' } }),
    evidence(ctx, cycle),
  ]);
  const prior = new Map((review?.scores || []).map((s) => [s.parameterId, s.selfScore]));
  const fields = params.length
    ? params.map((p, i) => ({ key: `p${i}`, label: p.name, type: 'rating', value: prior.get(p.id) ?? '', required: true, help: i === 0 ? RATING_HELP : undefined }))
    : [{ key: 'overall', label: 'Overall self-rating', type: 'rating', value: review?.selfRating != null ? Number(review.selfRating) : '', required: true, help: RATING_HELP }];
  fields.push(
    { key: 'acc', label: 'Key accomplishments', type: 'textarea', value: review?.selfAccomplishments || ev.draft, maxLength: 5000, placeholder: 'What you delivered and its impact', help: !review?.selfAccomplishments && ev.draft ? 'Drafted from your tasks, goals and achievements in this period — edit freely.' : undefined },
    { key: 'growth', label: 'Areas to grow', type: 'textarea', value: review?.selfWeaknesses || '', maxLength: 5000, placeholder: 'Where you want to improve, and the support you need' },
    { key: 'submit', label: 'Submit now (after your manager reviews it, it can’t be edited)', type: 'checkbox', value: !draftOnly },
  );
  const scores = params.map((p, i) => ({ parameterId: p.id, selfScore: `$num:p${i}` }));
  const body = {
    selfAccomplishments: '$acc',
    selfWeaknesses: '$growth',
    submit: '$submit',
    ...(params.length ? { scores } : { selfRating: '$num:overall' }),
  };
  const step = review
    ? { method: 'PATCH', path: `/performance-reviews/${review.id}/self`, body }
    : { method: 'POST', path: '/appraisals/submit', body: { cycleId: cycle.id, frequency: String(cycle.frequency).toUpperCase(), ...body } };

  const facts = [
    ev.tasks ? `**${plural(ev.tasks, 'task')}** done${ev.onTimePct !== null ? ` (**${ev.onTimePct}%** on time)` : ''}` : null,
    ev.goals ? `**${plural(ev.goals, 'goal')}** completed` : null,
    ev.achievements ? `**${plural(ev.achievements, 'achievement')}**` : null,
  ].filter(Boolean);
  const due = review?.dueDate || cycle.endDate;
  const periodic = String(cycle.frequency).toUpperCase() !== 'ANNUAL';
  return done('appraisal.self', answer({
    reply: `Here's your **${cycle.name}** self-appraisal${due && !periodic ? ` (due **${clock.formatDate(due)}**)` : ''}. ${facts.length ? `This period you have ${listJoin(facts)} — I've drafted your accomplishments from that.` : ''} Rate yourself on ${params.length ? plural(params.length, 'parameter') : 'the overall scale'}, review the text, then ${draftOnly ? 'save the draft' : 'submit'}.`.replace(/\s+/g, ' '),
    cards: [actionCard(ctx, {
      kind: 'appraisal.self',
      icon: 'award',
      tone: 'purple',
      title: `Self-appraisal · ${cycle.name}`,
      summary: periodic ? 'Goes to HR once submitted.' : 'Goes to your manager once submitted.',
      fields,
      steps: [step],
      confirmLabel: draftOnly ? 'Save draft' : 'Submit',
      confirmBy: { key: 'submit', on: 'Submit', off: 'Save draft' },
      successText: 'Self-appraisal saved',
      successBy: { key: 'submit', on: periodic ? 'Submitted — HR has been notified' : 'Submitted — your manager has been notified', off: 'Draft saved' },
      href: LINKS.reviews,
      next: [followUp('My appraisal status'), followUp('Peer feedback I need to give', 'peer feedback i need to give')],
    })],
    sources: ['Appraisal', 'Tasks', 'Goals'],
  }));
}

/* ───────────────────────────── peer feedback ───────────────────────────── */

async function planGiveFeedback(ctx, cmd) {
  const { user } = ctx;
  const raw = sentence(ctx);
  if (/\b(?:leadership|management|cmd|ceo|cxos?|founders?)\b/i.test(raw)) return planEngage(ctx, { ...cmd, verb: 'message' });

  const noms = await prisma.peerNomination.findMany({
    where: { tenantId: user.tenantId, reviewerId: user.id, status: 'PENDING' },
    select: { id: true, revieweeId: true, cycle: { select: { name: true } } },
    orderBy: { createdAt: 'asc' },
    take: 20,
  });
  if (!noms.length) {
    return done('feedback.give', answer({ reply: "No one has asked you for peer feedback right now. When they do, it'll show up in your pending approvals.", followUps: [followUp('My 360 feedback', 'show my 360 feedback')] }));
  }
  // Match the name only against people who asked *you* — never the wider directory.
  const named = noms.filter((n) => {
    const full = nameOf(ctx, n.revieweeId);
    return new RegExp(`\\b(?:${escapeRe(full)}|${escapeRe(full.split(' ')[0])})\\b`, 'i').test(raw);
  });
  const target = named[0] || (noms.length === 1 ? noms[0] : null);
  if (!target) {
    return done('feedback.give', answer({
      reply: `**${plural(noms.length, 'colleague')}** ${noms.length === 1 ? 'is' : 'are'} waiting for your feedback. Who would you like to start with?`,
      followUps: noms.slice(0, 4).map((n) => followUp(`Feedback for ${firstName(nameOf(ctx, n.revieweeId))}`, `give feedback to ${nameOf(ctx, n.revieweeId)}`)),
    }));
  }
  const who = nameOf(ctx, target.revieweeId);
  const said = trimEdges((raw.split(/:\s*|\b(?:saying|that)\b\s*/i).slice(1).join(' ') || ''));
  return done('feedback.give', answer({
    reply: `Feedback for **${who}**${target.cycle?.name ? ` (${target.cycle.name})` : ''}. ${firstName(who)} won't see who wrote it.`,
    cards: [actionCard(ctx, {
      kind: 'feedback.give',
      icon: 'users',
      title: `Peer feedback · ${who}`,
      fields: [
        { key: 'rating', label: 'Overall rating', type: 'rating', value: '', required: true, help: RATING_HELP },
        { key: 'strengths', label: 'Strengths', type: 'textarea', value: capitalise(said), required: true, minLength: 10, maxLength: 3000, placeholder: 'What they do well — a specific example helps' },
        { key: 'growth', label: 'Areas to grow', type: 'textarea', value: '', required: true, minLength: 10, maxLength: 3000, placeholder: 'One or two things that would make them even more effective' },
      ],
      steps: [{ method: 'POST', path: `/peer-nominations/${target.id}/feedback`, body: { rating: '$num:rating', strengths: '$strengths', growthAreas: '$growth' } }],
      confirmLabel: 'Submit feedback',
      successText: `Feedback submitted for ${firstName(who)}`,
      href: LINKS.feedback,
      next: noms.length > 1 ? [followUp('Next feedback request', 'peer feedback i need to give')] : [],
    })],
    sources: ['360 Feedback'],
  }));
}

/* ──────────────────────────────── policies ──────────────────────────────── */

async function planSignPolicy(ctx, cmd) {
  const { user, clock } = ctx;
  const pending = await prisma.policyAssignment.findMany({
    where: { tenantId: user.tenantId, userId: user.id, status: { in: ['PENDING', 'OVERDUE'] }, policy: { status: 'PUBLISHED' } },
    select: { status: true, dueAt: true, policyVersionLabel: true, policyVersion: true, policy: { select: { id: true, title: true } } },
    orderBy: { dueAt: { sort: 'asc', nulls: 'last' } },
    take: 20,
  });
  if (!pending.length) return done('policy.sign', answer({ reply: "You're all caught up — no policies are waiting for your acceptance.", followUps: [followUp('Show me the leave policy')] }));
  const phrase = trimEdges(String(cmd.phrase || '').replace(/\b(?:all|my|the|polic(?:y|ies)|pending)\b/gi, ' '));
  let chosen = null;
  if (phrase) chosen = rankByTitle(phrase, pending, (p) => p.policy.title, { limit: 1, min: 0.4 })[0]?.item || null;
  if (!chosen && pending.length === 1 && !phrase) chosen = pending[0];
  if (!chosen) {
    return done('policy.sign', answer({
      reply: `${phrase ? `I couldn't match **${truncate(phrase, 40)}**. ` : ''}You have **${plural(pending.length, 'policy', 'policies')}** to accept. Each one needs its own acknowledgement — which one have you read?`,
      followUps: pending.slice(0, 4).map((p) => followUp(`Accept ${truncate(p.policy.title, 30)}`, `accept the ${p.policy.title} policy`)),
    }));
  }
  const version = chosen.policyVersionLabel || (chosen.policyVersion ? `v${chosen.policyVersion}` : '');
  return done('policy.sign', answer({
    reply: `Accepting **${chosen.policy.title}**${version ? ` (${version})` : ''}${chosen.dueAt ? `, due ${clock.formatDate(chosen.dueAt)}` : ''}. Please read it first — your acceptance is recorded with a timestamp.`,
    cards: [actionCard(ctx, {
      kind: 'policy.sign',
      icon: 'shield',
      tone: 'blue',
      title: `Accept ${truncate(chosen.policy.title, 50)}`,
      summary: chosen.status === 'OVERDUE' ? 'This acceptance is overdue.' : undefined,
      fields: [{ key: 'ack', label: `I have read and agree to the ${chosen.policy.title}${version ? ` (${version})` : ''}`, type: 'checkbox', value: false, required: true }],
      steps: [{ method: 'POST', path: `/policies/${chosen.policy.id}/sign`, body: { acknowledged: '$ack' } }],
      confirmLabel: 'Accept',
      successText: 'Accepted',
      href: LINKS.policies,
      next: pending.length > 1 ? [followUp('Policies I have not accepted')] : [],
    })],
    sources: ['Policies'],
  }));
}

/* ─────────────────────────────── comments ─────────────────────────────── */

async function planComment(ctx, cmd) {
  const raw = sentence(ctx);
  const body = raw.replace(/^\S+(?:\s+(?:a|an|my))?(?:\s+(?:comment|note|remark|update))?\s*/i, '');
  const split = body.match(/^(?:on|to|in|for|under)?\s*(.+?)\s*(?::|—|\s-\s|\bsaying\b|\bthat says\b|\bwith (?:the )?(?:note|comment|text)\b)\s*(.+)$/i);
  const targetText = trimEdges((split ? split[1] : body.replace(/^(?:on|to|in|for|under)\s+/i, '')).replace(/\b(?:the|task|goal|project)\b/gi, ' '));
  const text = split ? capitalise(trimEdges(split[2])) : '';
  const people = await peopleNamed(ctx);
  const types = cmd.object === 'goal' ? ['goal'] : cmd.object === 'task' ? ['task'] : ['task', 'goal'];
  const found = await findTarget(ctx, { ...cmd, quoted: cmd.quoted, phrase: targetText, pronoun: !targetText || /^(?:it|this|that)$/i.test(targetText) }, types, people);
  if (found.ambiguous) return whichOne('comment', ctx, found.ambiguous);
  if (found.missing) return done('comment', answer({ reply: 'Which task or goal should the comment go on? Name it, or pick it with **#**.' }));
  if (found.notFound) return notFound('comment', ctx, found.notFound, types.length === 1 ? types[0] : 'task or goal', 'comment on');
  const hit = found.hit;
  const ref = { type: hit.type, id: hit.id, label: hit.label };
  return done('comment', answer({
    reply: `Comment on **${truncate(hit.label, 60)}**. Everyone following it is notified.`,
    cards: [actionCard(ctx, {
      kind: 'comment',
      icon: 'inbox',
      title: `Comment · ${truncate(hit.label, 50)}`,
      fields: [{ key: 'comment', label: 'Comment', type: 'textarea', value: text, required: true, maxLength: 2000, placeholder: 'Progress, a blocker, or a question' }],
      steps: [{ method: 'POST', path: `/${hit.type === 'goal' ? 'goals' : 'tasks'}/${hit.id}/comments`, body: { comment: '$comment' } }],
      confirmLabel: 'Post',
      successText: 'Comment posted',
      href: hit.type === 'goal' ? LINKS.goals : LINKS.tasks,
      next: [followUp('Tell me about it', 'tell me about it', [ref])],
    })],
    sources: [hit.type === 'goal' ? 'Goals' : 'Tasks'],
  }), ref);
}

/* ───────────────────────────── notifications ───────────────────────────── */

async function planReadAll(ctx) {
  const { user } = ctx;
  const unread = await prisma.notification.count({ where: { tenantId: user.tenantId, recipientId: user.id, isRead: false } });
  if (!unread) return done('notifications.read', answer({ reply: "You're all caught up — no unread notifications.", followUps: [followUp("What's new for me?", "what's new")] }));
  return done('notifications.read', answer({
    reply: `Mark all **${plural(unread, 'unread notification')}** as read?`,
    cards: [actionCard(ctx, {
      kind: 'notifications.read',
      icon: 'bell',
      tone: 'slate',
      title: 'Mark all as read',
      steps: [{ method: 'PATCH', path: '/notifications/read-all', body: {} }],
      confirmLabel: 'Mark read',
      successText: 'All caught up',
    })],
    sources: ['Notifications'],
  }));
}

/* ───────────────────────────────── entry ───────────────────────────────── */

export const SELF_SERVICE_VERBS = ['leave', 'cancelleave', 'selfappraisal', 'givefeedback', 'sign', 'comment', 'readall'];

export async function planSelfService(ctx, cmd) {
  switch (cmd.verb) {
    case 'leave': return planApplyLeave(ctx, cmd);
    case 'cancelleave': return planCancelLeave(ctx, cmd);
    case 'selfappraisal': return planSelfAppraisal(ctx, cmd);
    case 'givefeedback': return planGiveFeedback(ctx, cmd);
    case 'sign': return planSignPolicy(ctx, cmd);
    case 'comment': return planComment(ctx, cmd);
    case 'readall': return planReadAll(ctx, cmd);
    default: return null;
  }
}
