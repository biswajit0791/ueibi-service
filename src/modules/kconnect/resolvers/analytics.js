/**
 * Leadership analytics: project portfolio, deliveries, forecasts, team
 * performance and who will be free for new work.
 *
 * All numbers are computed from live data the caller may see (scope, rank
 * ceiling) with the models in analytics/model.js, which learn each person's
 * pace and parallel load from their own history. Every answer says how it was
 * calculated, so a leader can trust (and challenge) it.
 */
import { answer, followUp, action, listCard, noticeCard, noAccess } from '../lib/answer.js';
import { LINKS, CLOSED_GOAL_STATUSES, plural, truncate, titleCase, clampPercent, listJoin, firstName } from '../lib/format.js';
import { windowFor } from '../lib/clock.js';
import { loadSchedule, makeCalendar } from '../lib/workdays.js';
import { has } from '../nlu/parse.js';
import { prisma } from '../../../lib/prisma.js';
import { and } from '../data/scope.js';
import { kconnectConfig as cfg } from '../config.js';
import {
  learnProfiles, profileFor, projectTask, scorePerformance, forecastAvailability, forecastGoal, FORECAST_PILL, withPlan,
} from '../analytics/model.js';
import { loadWork, byPerson, loadLeave, loadGoalTasks } from '../analytics/load.js';

const PENDING_GOAL = ['PENDING_APPROVAL', 'PENDING_MANAGER_REVIEW', 'PENDING_HR_REVIEW', 'READY_FOR_SUBMISSION', 'CHANGES_REQUESTED'];
const GOAL_SELECT = { id: true, title: true, status: true, progress: true, startDate: true, dueDate: true, targetDate: true, employeeId: true, closedAt: true, updatedAt: true };
const SEVERITY = { overdue: 0, late: 1, at_risk: 2, unknown: 3, on_track: 4, done: 5 };

export async function calendar(ctx) {
  if (!ctx.cal) ctx.cal = makeCalendar(ctx.clock, await loadSchedule(ctx.user.tenantId));
  return ctx.cal;
}

const nameOf = (ctx, id) => ctx.directory.byId.get(id)?.name || 'Employee';
const first = (ctx, id) => firstName(nameOf(ctx, id));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A department named in the question ("who in engineering will be free"). */
function departmentIn(ctx, ids) {
  const depts = new Set(ids.map((id) => ctx.directory.byId.get(id)?.department).filter(Boolean));
  for (const d of depts) {
    if (d.length >= 2 && new RegExp(`\\b${escapeRe(d.toLowerCase())}\\b`).test(ctx.q.text)) return d;
  }
  return null;
}

/**
 * Whose numbers a question is about. Returns { ids, label, single, self } or { denied }.
 * Team views need people to lead and Task Board reach of others.
 */
function subjects(ctx, what) {
  const { scope, person, q, user, directory } = ctx;
  if (person) {
    if (!scope.seesTeamTasks) return { denied: noAccess(`${person.label}'s ${what}`, [followUp(`How am I performing?`, 'how am i performing')]) };
    return { ids: [person.id], label: person.label, single: true };
  }
  const askedTeam = has(q, 'team', 'who', 'rank');
  const self = has(q, 'me') && !has(q, 'team') && !has(q, 'who');
  if (self || (!askedTeam && !scope.leadsPeople)) return { ids: [user.id], label: 'you', single: true, self: true };
  if (!scope.leadsPeople || !scope.seesTeamTasks) {
    return {
      denied: noAccess(`team ${what}`, [
        followUp(what === 'performance' ? 'How am I performing?' : 'When will I be free?', what === 'performance' ? 'how am i performing' : 'when will i be free'),
        followUp('My open tasks', 'show my pending tasks'),
      ]),
    };
  }
  let ids = (scope.isElevated ? [...scope.team] : scope.teamIds).filter((id) => directory.byId.get(id)?.status !== 'EXITED');
  const dept = departmentIn(ctx, ids);
  if (dept) ids = ids.filter((id) => directory.byId.get(id)?.department === dept);
  return { ids, label: dept ? titleCase(dept) : scope.isElevated ? 'the company' : 'your team', dept };
}

/** Lookback window for performance: "this month", "last 30 days" or the default. */
function lookback(ctx) {
  const { q, clock } = ctx;
  if (q.timeKey === 'thismonth') return { days: Math.max(7, 1 - clock.dayDiff(clock.monthStart)), label: 'this month' };
  if (q.timeKey === 'thisweek') return { days: Math.max(7, 1 - clock.dayDiff(clock.weekStart)), label: 'this week' };
  if (q.horizon) return { days: Math.max(7, q.horizon.days), label: q.horizon.label.replace('the next', 'the last') };
  return { days: cfg.performanceLookbackDays, label: `the last ${cfg.performanceLookbackDays} days` };
}

/** Forward horizon for availability: "next 15 days", "next week", default 15 days. */
function horizon(ctx) {
  const { q, clock } = ctx;
  if (q.horizon) return { days: q.horizon.days, label: q.horizon.label };
  const w = q.timeKey && windowFor(clock, q.timeKey);
  if (w) return { days: Math.max(1, clock.dayDiff(w.to)), label: w.label };
  return { days: cfg.availabilityDays, label: `the next ${cfg.availabilityDays} days` };
}

const TREND = { up: '↑ Improving', down: '↓ Slipping', flat: '→ Stable' };
const fmtOff = (ctx, cal, off) => ctx.clock.formatDate(cal.dateOf(off));

/* ───────────────────────────── performance ───────────────────────────── */

export async function performance(ctx) {
  const subj = subjects(ctx, 'performance');
  if (subj.denied) return subj.denied;
  const cal = await calendar(ctx);
  const win = lookback(ctx);
  const { done, open } = await loadWork(ctx, subj.ids, { lookbackDays: win.days });
  const doneBy = byPerson(subj.ids, done);
  const openBy = byPerson(subj.ids, open);
  const people = subj.ids.map((id) => ({ id, done: doneBy.get(id), open: openBy.get(id) })).filter((p) => subj.single || p.done.length || p.open.length);
  const rows = scorePerformance(people, cal, { lookbackDays: win.days });

  const method = noticeCard('info', 'How the score is worked out', `40% on-time delivery, 25% manager ratings, 20% output compared with the team and 15% overdue backlog, over ${win.label}. People with only a few completed tasks are blended toward the team average, so one late task doesn't define anyone.`);

  if (subj.single) {
    const r = rows[0];
    const who = subj.self ? 'You' : `**${subj.label}**`;
    if (!r || (!r.delivered && !r.open)) {
      return answer({ reply: `${subj.self ? "You don't" : `**${subj.label}** doesn't`} have enough task history in ${win.label} for a performance read yet.`, followUps: [followUp('Team workload', 'who in my team has high pending tasks')] });
    }
    const strengths = r.reasons.filter((x) => x.good).map((x) => x.text);
    const gaps = r.reasons.filter((x) => !x.good).map((x) => x.text);
    let reply = `${who} ${subj.self ? 'score' : 'scores'} **${r.score}/100 (${r.band.label})** over ${win.label}`;
    reply += strengths.length ? `: ${listJoin(strengths)}.` : '.';
    if (gaps.length) reply += ` To watch: ${listJoin(gaps)}.`;
    if (r.trend !== 'flat') reply += r.trend === 'up' ? ' The trend is improving.' : ' Recent work is slipping compared with earlier in the period.';
    if (r.lowData) reply += ' (Limited history, so treat this as indicative.)';
    return answer({
      reply,
      cards: [{
        type: 'stats',
        title: subj.self ? 'Your performance' : `${subj.label} · performance`,
        icon: 'chart',
        items: [
          { label: 'Score', value: r.score, tone: r.band.tone, hint: r.band.label },
          { label: 'On time', value: r.onTimePct == null ? '—' : `${r.onTimePct}%`, tone: (r.onTimePct ?? 0) >= 85 ? 'green' : (r.onTimePct ?? 0) >= 65 ? 'orange' : 'red' },
          { label: 'Avg rating', value: r.quality == null ? '—' : `${r.quality.toFixed(1)}/5`, tone: 'purple' },
          { label: 'Delivered', value: r.delivered, tone: 'blue' },
          { label: 'Overdue now', value: r.overdueOpen, tone: r.overdueOpen ? 'red' : 'green' },
          { label: 'Trend', value: TREND[r.trend], tone: r.trend === 'up' ? 'green' : r.trend === 'down' ? 'orange' : 'slate' },
        ],
        actions: subj.self ? [action('Open Task Board', LINKS.tasks)] : [action('Open profile', LINKS.teamMember(subj.ids[0]))],
      }, method],
      followUps: [
        subj.self ? followUp('When will I be free?', 'when will i be free') : followUp(`When will ${firstName(subj.label)} be free?`, `when will ${subj.label} be free`, [{ type: 'person', id: subj.ids[0] }]),
        subj.self ? followUp('My overdue tasks') : followUp(`${firstName(subj.label)}'s tasks`, `show tasks of ${subj.label}`, [{ type: 'person', id: subj.ids[0] }]),
      ],
      context: subj.self ? null : { type: 'person', id: subj.ids[0], label: subj.label },
      sources: ['Tasks', 'Ratings'],
    });
  }

  if (!rows.length) {
    return answer({ reply: `There's no completed or open task history for ${subj.label} in ${win.label} yet, so I can't compare performance.`, cards: [method], followUps: [followUp('Team workload', 'who in my team has high pending tasks')] });
  }

  const worstFirst = has(ctx.q, 'worst') || (has(ctx.q, 'overdue') && !has(ctx.q, 'best'));
  const ordered = worstFirst ? [...rows].reverse() : rows;
  const solid = rows.filter((r) => !r.lowData);
  const top = (solid.length ? solid : rows).slice(0, 2);
  const support = [...(solid.length ? solid : rows)].reverse().filter((r) => r.score < 58).slice(0, 2);

  let reply;
  if (worstFirst) {
    reply = support.length
      ? `Over ${win.label}, ${listJoin(support.map((r) => `**${nameOf(ctx, r.id)}** (${r.score})`))} ${support.length === 1 ? 'needs' : 'need'} the most support${support[0].reasons.some((x) => !x.good) ? `: ${listJoin(support[0].reasons.filter((x) => !x.good).map((x) => x.text))} for ${first(ctx, support[0].id)}` : ''}.`
      : `Nobody in ${subj.label} is in the "needs support" band over ${win.label}. The lowest score is **${nameOf(ctx, rows[rows.length - 1].id)}** at ${rows[rows.length - 1].score}.`;
  } else {
    reply = `Top performers over ${win.label}: ${listJoin(top.map((r) => `**${nameOf(ctx, r.id)}** (${r.score}, ${r.band.label})`))}.`;
    if (support.length) reply += ` ${listJoin(support.map((r) => `**${first(ctx, r.id)}**`))} ${support.length === 1 ? 'needs' : 'need'} support.`;
  }
  const improving = rows.filter((r) => r.trend === 'up').length;
  const slipping = rows.filter((r) => r.trend === 'down').length;
  if (improving || slipping) reply += ` Trend: ${[improving && `${improving} improving`, slipping && `${slipping} slipping`].filter(Boolean).join(', ')}.`;

  const shown = ordered.slice(0, 12);
  return answer({
    reply,
    cards: [{
      type: 'table',
      title: `Performance · ${subj.label}`,
      icon: 'chart',
      columns: [
        { key: 'name', label: 'Member' },
        { key: 'score', label: 'Score', align: 'right' },
        { key: 'band', label: 'Band' },
        { key: 'onTime', label: 'On time', align: 'right' },
        { key: 'rating', label: 'Rating', align: 'right' },
        { key: 'delivered', label: 'Done', align: 'right' },
        { key: 'overdue', label: 'Overdue', align: 'right', tone: 'red' },
        { key: 'trend', label: 'Trend' },
      ],
      rows: shown.map((r) => ({
        id: r.id,
        name: nameOf(ctx, r.id),
        score: r.score,
        band: r.lowData ? { label: `${r.band.label} · low data`, tone: 'slate' } : r.band,
        onTime: r.onTimePct == null ? '—' : `${r.onTimePct}%`,
        rating: r.quality == null ? '—' : r.quality.toFixed(1),
        delivered: r.delivered,
        overdue: r.overdueOpen,
        trend: TREND[r.trend],
        href: LINKS.teamMember(r.id),
      })),
      actions: [action('Open Team', LINKS.team)],
    }, method],
    followUps: [
      support[0] ? followUp(`How is ${first(ctx, support[0].id)} doing?`, `how is ${nameOf(ctx, support[0].id)} performing`, [{ type: 'person', id: support[0].id }]) : null,
      worstFirst ? followUp('Who is performing best?', 'who is performing best in my team') : followUp('Who needs support?', 'who is performing poorly in my team'),
      followUp('Who will be free in the next 15 days?', 'who will be free in the next 15 days'),
    ],
    sources: ['Tasks', 'Ratings'],
  });
}

/* ───────────────────────────── availability ───────────────────────────── */

export async function availability(ctx) {
  const subj = subjects(ctx, 'availability');
  if (subj.denied) return subj.denied;
  const cal = await calendar(ctx);
  const win = horizon(ctx);
  const [{ done, open }, leave] = await Promise.all([loadWork(ctx, subj.ids), loadLeave(ctx, subj.ids, cal, win.days)]);
  const profiles = learnProfiles(done, cal);
  const openBy = byPerson(subj.ids, open, { coAssignees: true });
  const active = new Set(done.map((t) => t.employeeId));
  const people = subj.ids
    .filter((id) => subj.single || active.has(id) || openBy.get(id).length)
    .map((id) => ({ id, open: openBy.get(id), profile: withPlan(profileFor(profiles, id), openBy.get(id), cal), leave: leave.get(id) }));
  const rows = forecastAvailability(people, cal, { horizon: win.days });

  const method = noticeCard('info', 'How this is forecast', `Each open task is projected with the person's own learned pace (how long their tasks really take vs plan) and how many tasks they usually run in parallel, then spread over working days. Approved leave, weekends and company holidays are removed. Window: ${win.label}.`);
  const freeFromText = (r) => (r.freeFrom == null ? null : r.freeFrom === 0 ? 'now' : fmtOff(ctx, cal, r.freeFrom));

  if (subj.single) {
    const r = rows[0];
    const prof = withPlan(profileFor(profiles, subj.ids[0]), openBy.get(subj.ids[0]), cal);
    const who = subj.self ? 'You' : `**${subj.label}**`;
    const from = freeFromText(r);
    let reply = from
      ? `${who} should be ${from === 'now' ? '**free now**' : `free from **${from}**`}, with about **${r.freeDays} free working ${r.freeDays === 1 ? 'day' : 'days'}** in ${win.label}.`
      : `${who} ${subj.self ? 'are' : 'is'} booked through ${win.label} (**${r.loadPct}%** load, ~${r.backlogDays} days of work left)${r.clearsOn != null ? `; at the usual pace the queue clears around **${fmtOff(ctx, cal, r.clearsOn)}**` : ''}.`;
    if (r.leaveDays) reply += ` ${plural(r.leaveDays, 'day')} of approved leave in that window.`;
    if (r.openTasks) reply += ` ${plural(r.openTasks, 'open task')}; ${prof.n >= 3 ? `tasks usually take **${prof.pace.toFixed(1)}×** the planned time, and the current plan runs ~${Math.round(prof.parallel)} in parallel` : 'not enough history yet, so team averages are used'}.`;

    const tasks = openBy.get(subj.ids[0])
      .map((t) => ({ t, p: projectTask(t, prof, cal) }))
      .sort((a, b) => a.p.end - b.p.end)
      .slice(0, 6);
    return answer({
      reply,
      cards: [
        {
          type: 'stats',
          title: subj.self ? 'Your availability' : `${subj.label} · availability`,
          icon: 'calendar',
          items: [
            { label: 'Free days', value: r.freeDays, tone: r.freeDays >= r.workdays / 2 ? 'green' : r.freeDays >= 2 ? 'orange' : 'red', hint: `of ${r.workdays} working` },
            { label: 'Free from', value: from ? titleCase(from) : r.clearsOn != null ? `~${fmtOff(ctx, cal, r.clearsOn)}` : 'Not in window', tone: from ? 'green' : 'orange' },
            { label: 'Work left', value: `${r.backlogDays}d`, tone: 'slate', hint: 'person-days' },
            { label: 'Load', value: `${r.loadPct}%`, tone: r.loadPct >= 90 ? 'red' : r.loadPct >= 60 ? 'orange' : 'green' },
            { label: 'Open tasks', value: r.openTasks, tone: 'blue' },
            r.leaveDays ? { label: 'On leave', value: `${r.leaveDays}d`, tone: 'orange' } : null,
          ].filter(Boolean),
        },
        tasks.length ? listCard({
          title: 'When each task should wrap up',
          icon: 'clock',
          items: tasks.map(({ t, p }) => ({
            title: t.title,
            status: p.late ? { label: `~${Math.max(1, cal.workdaysBetween(p.dueOff + 1, p.end))}d late`, tone: 'red' } : { label: 'On plan', tone: 'green' },
            progress: clampPercent(t.progress),
            meta: `Expected ${fmtOff(ctx, cal, p.end)}`,
            metaTone: p.late ? 'red' : 'muted',
            href: LINKS.tasks,
          })),
          actions: [action('Open Task Board', LINKS.tasks)],
        }) : null,
        method,
      ],
      followUps: [
        subj.self ? followUp('How am I performing?', 'how am i performing') : followUp(`How is ${firstName(subj.label)} performing?`, `how is ${subj.label} performing`, [{ type: 'person', id: subj.ids[0] }]),
        subj.self ? null : followUp('Who else will be free?', 'who will be free in the next 15 days'),
      ],
      context: subj.self ? null : { type: 'person', id: subj.ids[0], label: subj.label },
      sources: ['Tasks', 'Leave & WFH'],
    });
  }

  if (!rows.length) return answer({ reply: `I couldn't find anyone in ${subj.label} with task history to forecast.`, cards: [method] });

  const freeSoon = rows.filter((r) => r.freeFrom != null);
  const busy = rows.filter((r) => r.freeFrom == null && r.freeDays < 1);
  const clearText = (r) => (r.clearsOn == null ? 'now' : `~${fmtOff(ctx, cal, r.clearsOn)}`);
  let reply;
  let best = rows[0];
  if (best.freeDays < 1 && !freeSoon.length) {
    // Nobody has room in the window: say who frees up first.
    const earliest = [...rows].sort((a, b) => (a.clearsOn ?? -1) - (b.clearsOn ?? -1));
    best = earliest[0];
    reply = `Nobody in ${subj.label} has spare capacity in ${win.label}: open work already fills it. Earliest to free up: ${listJoin(earliest.slice(0, 3).map((r) => `**${nameOf(ctx, r.id)}** (${clearText(r)}, ${r.backlogDays}d of work left)`))}.`;
    const slipping = rows.reduce((n, r) => n + r.lateTasks, 0);
    if (slipping) reply += ` ${plural(slipping, 'open task')} ${slipping === 1 ? 'is' : 'are'} forecast to miss ${slipping === 1 ? 'its' : 'their'} due date, so new work would add to the delay.`;
    rows.sort((a, b) => (a.clearsOn ?? -1) - (b.clearsOn ?? -1));
  } else {
    reply = `In ${win.label}, **${nameOf(ctx, best.id)}** has the most room: about **${best.freeDays} free ${best.freeDays === 1 ? 'day' : 'days'}**${freeFromText(best) ? `, ${freeFromText(best) === 'now' ? 'free now' : `fully free from ${freeFromText(best)}`}` : ''}.`;
    if (rows[1] && rows[1].freeDays >= 1) reply += ` Next: ${listJoin(rows.slice(1, 3).filter((r) => r.freeDays >= 1).map((r) => `${nameOf(ctx, r.id)} (${r.freeDays})`))}.`;
    if (freeSoon.length > 1) reply += ` **${plural(freeSoon.length, 'person', 'people')}** will be free for new work before the window ends.`;
    if (busy.length) reply += ` ${busy.length === 1 ? `**${nameOf(ctx, busy[0].id)}** is` : `**${busy.length} people** are`} fully booked.`;
  }

  return answer({
    reply,
    cards: [{
      type: 'table',
      title: `Availability · ${win.label}`,
      icon: 'calendar',
      columns: [
        { key: 'name', label: 'Member' },
        { key: 'free', label: 'Free days', align: 'right' },
        { key: 'from', label: 'Free from' },
        { key: 'backlog', label: 'Work left', align: 'right' },
        { key: 'load', label: 'Load' },
        { key: 'open', label: 'Open', align: 'right' },
        { key: 'late', label: 'Will slip', align: 'right', tone: 'red' },
        { key: 'leave', label: 'Leave', align: 'right' },
      ],
      rows: rows.slice(0, 15).map((r) => ({
        id: r.id,
        name: nameOf(ctx, r.id),
        free: `${r.freeDays} / ${r.workdays}`,
        from: freeFromText(r) ? (freeFromText(r) === 'now' ? { label: 'Now', tone: 'green' } : freeFromText(r)) : { label: r.clearsOn == null ? 'Booked' : clearText(r), tone: 'orange' },
        backlog: `${r.backlogDays}d`,
        load: { label: `${r.loadPct}%`, tone: r.loadPct >= 90 ? 'red' : r.loadPct >= 60 ? 'orange' : 'green' },
        open: r.openTasks,
        late: r.lateTasks,
        leave: r.leaveDays ? `${r.leaveDays}d` : '—',
        href: LINKS.teamMember(r.id),
      })),
      actions: [action('Open Team', LINKS.team)],
    }, method],
    followUps: [
      followUp(`When will ${first(ctx, best.id)} be free?`, `when will ${nameOf(ctx, best.id)} be free`, [{ type: 'person', id: best.id }]),
      followUp('Who is performing best?', 'who is performing best in my team'),
      followUp('Which projects deliver next week?', 'which projects will be delivered next week'),
    ],
    sources: ['Tasks', 'Leave & WFH'],
  });
}

/* ───────────────────────────── projects ───────────────────────────── */

/** Goals the question is about: the caller's portfolio (leaders) or their own. */
function goalSubject(ctx) {
  const { scope, q, user } = ctx;
  const own = (has(q, 'me') && !has(q, 'team')) || (!scope.leadsPeople && !scope.isElevated);
  if (own) return { where: { OR: [{ employeeId: user.id }, { assignments: { some: { employeeId: user.id } } }] }, label: 'you', own: true };
  if (scope.isElevated) return { where: null, label: 'the company', own: false };
  return { where: { OR: [{ employeeId: { in: [...scope.teamIds, user.id] } }, { assignments: { some: { employeeId: { in: [...scope.teamIds, user.id] } } } }, { ownerManagerId: user.id }] }, label: 'your team', own: false };
}

/** Forecast a set of goals from their open tasks and their owners' learned pace. */
export async function forecastGoals(ctx, goals) {
  const cal = await calendar(ctx);
  if (!goals.length) return new Map();
  const tasks = await loadGoalTasks(ctx, goals.map((g) => g.id));
  const owners = [...new Set(tasks.map((t) => t.employeeId))];
  const { done, open } = owners.length ? await loadWork(ctx, owners) : { done: [], open: [] };
  const profiles = learnProfiles(done, cal);
  const openBy = byPerson(owners, open);
  const planned = new Map(owners.map((id) => [id, withPlan(profileFor(profiles, id), openBy.get(id) || [], cal)]));
  const byGoal = new Map();
  for (const t of tasks) {
    if (!byGoal.has(t.goalId)) byGoal.set(t.goalId, []);
    byGoal.get(t.goalId).push(projectTask(t, planned.get(t.employeeId), cal));
  }
  return new Map(goals.map((g) => [g.id, forecastGoal(g, byGoal.get(g.id) || [], cal)]));
}

function goalItem(ctx, cal, g, f) {
  const due = g.dueDate || g.targetDate;
  const pill = FORECAST_PILL[f.status];
  let meta = due ? `Due ${ctx.clock.formatDate(due)}` : 'No due date';
  if (f.status === 'late' || f.status === 'at_risk') meta = f.projected != null ? `Expected ${fmtOff(ctx, cal, f.projected)} · due ${ctx.clock.formatDate(due)}` : meta;
  if (f.status === 'overdue') meta = ctx.clock.relativeDue(due);
  return {
    title: g.title,
    subtitle: g.employeeId && g.employeeId !== ctx.user.id ? nameOf(ctx, g.employeeId) : undefined,
    status: f.slip && f.status === 'late' ? { ...pill, label: `~${f.slip}d late` } : pill,
    progress: clampPercent(g.progress),
    meta,
    metaTone: f.status === 'overdue' || f.status === 'late' ? 'red' : f.status === 'at_risk' ? 'orange' : 'muted',
    href: LINKS.goals,
    ref: { type: 'goal', id: g.id },
  };
}

async function activeGoals(ctx, subj, extra = null, take = 600) {
  const rows = await prisma.goal.findMany({
    where: and(ctx.scope.goalWhere, subj.where, { status: { notIn: CLOSED_GOAL_STATUSES } }, extra),
    select: GOAL_SELECT,
    orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }],
    take,
  });
  const dept = !subj.own ? departmentIn(ctx, [...new Set(rows.map((g) => g.employeeId).filter(Boolean))]) : null;
  return { rows: dept ? rows.filter((g) => ctx.directory.byId.get(g.employeeId)?.department === dept) : rows, dept };
}

export async function portfolio(ctx) {
  const { clock } = ctx;
  const cal = await calendar(ctx);
  const subj = goalSubject(ctx);
  const month = { gte: clock.monthStart, lt: clock.monthEnd };
  const [{ rows, dept }, deliveredThisMonth] = await Promise.all([
    activeGoals(ctx, subj),
    prisma.goal.count({ where: and(ctx.scope.goalWhere, subj.where, { status: 'COMPLETED' }, { OR: [{ closedAt: month }, { closedAt: null, updatedAt: month }] }) }),
  ]);
  const label = dept ? titleCase(dept) : subj.label;
  const forecasts = await forecastGoals(ctx, rows);
  const inApproval = rows.filter((g) => PENDING_GOAL.includes(g.status));
  const ongoing = rows.filter((g) => !PENDING_GOAL.includes(g.status));
  const tally = { on_track: 0, at_risk: 0, late: 0, overdue: 0, unknown: 0 };
  for (const g of ongoing) tally[forecasts.get(g.id).status] = (tally[forecasts.get(g.id).status] || 0) + 1;
  const dueSoon = ongoing.filter((g) => { const d = cal.offsetOf(g.dueDate || g.targetDate); return d != null && d >= 0 && d < 14; });

  const verb = subj.own ? 'You have' : label === 'the company' ? 'There are' : `${label[0].toUpperCase()}${label.slice(1)} has`;
  let reply = `${verb} **${plural(ongoing.length, 'ongoing project')}**`;
  if (ongoing.length) {
    const parts = [
      tally.on_track && `**${tally.on_track} on track**`,
      tally.at_risk && `**${tally.at_risk} at risk**`,
      tally.late + tally.overdue && `**${tally.late + tally.overdue} overdue or likely late**`,
    ].filter(Boolean);
    if (parts.length) reply += `: ${listJoin(parts)}`;
  }
  reply += '.';
  if (dueSoon.length) reply += ` ${plural(dueSoon.length, 'project')} ${dueSoon.length === 1 ? 'is' : 'are'} due in the next 2 weeks.`;
  if (deliveredThisMonth) reply += ` ${plural(deliveredThisMonth, 'project')} delivered this month.`;
  if (inApproval.length) reply += ` ${inApproval.length} more ${inApproval.length === 1 ? 'is' : 'are'} waiting for approval.`;

  const attention = ongoing
    .filter((g) => ['overdue', 'late', 'at_risk'].includes(forecasts.get(g.id).status))
    .sort((a, b) => SEVERITY[forecasts.get(a.id).status] - SEVERITY[forecasts.get(b.id).status] || forecasts.get(b.id).slip - forecasts.get(a.id).slip);

  return answer({
    reply,
    cards: [
      {
        type: 'stats',
        title: `Project portfolio · ${label === 'you' ? 'You' : label[0].toUpperCase() + label.slice(1)}`,
        icon: 'target',
        items: [
          { label: 'Ongoing', value: ongoing.length, tone: 'purple' },
          { label: 'On track', value: tally.on_track, tone: 'green' },
          { label: 'At risk', value: tally.at_risk, tone: tally.at_risk ? 'orange' : 'green' },
          { label: 'Overdue / likely late', value: tally.late + tally.overdue, tone: tally.late + tally.overdue ? 'red' : 'green' },
          { label: 'Due in 2 weeks', value: dueSoon.length, tone: 'blue' },
          { label: 'Delivered this month', value: deliveredThisMonth, tone: 'green' },
          inApproval.length ? { label: 'Awaiting approval', value: inApproval.length, tone: 'orange' } : null,
        ].filter(Boolean),
        actions: [action('Open Goals', LINKS.goals)],
      },
      attention.length ? listCard({ title: 'Needs attention', icon: 'alert', items: attention.slice(0, 5).map((g) => goalItem(ctx, cal, g, forecasts.get(g.id))), total: attention.length }) : null,
      dueSoon.length ? listCard({ title: 'Delivering in the next 2 weeks', icon: 'flag', items: dueSoon.slice(0, 5).map((g) => goalItem(ctx, cal, g, forecasts.get(g.id))), total: dueSoon.length }) : null,
    ],
    followUps: [
      followUp('Which projects deliver next week?', 'which projects will be delivered next week'),
      attention[0] ? followUp(`Update on ${truncate(attention[0].title, 26)}`, `update on ${attention[0].title}`, [{ type: 'goal', id: attention[0].id }]) : followUp('Which projects will slip?', 'which projects will slip'),
      subj.own ? null : followUp('Who will be free for new work?', 'who will be free in the next 15 days'),
    ],
    sources: ['Goals', 'Tasks'],
  });
}

/** Delivery window: "next week", "next 10 days", default the next 7 days. */
function deliveryWindow(ctx) {
  const { q, clock } = ctx;
  if (q.horizon) return { from: clock.todayStart, to: clock.daysFromNow(q.horizon.days), label: q.horizon.label };
  const w = q.timeKey && windowFor(clock, q.timeKey);
  if (w) return w;
  return { from: clock.todayStart, to: clock.daysFromNow(7), label: 'the next 7 days' };
}

export async function delivery(ctx) {
  const { clock } = ctx;
  const cal = await calendar(ctx);
  const subj = goalSubject(ctx);
  const win = deliveryWindow(ctx);
  const dueIn = { OR: [{ dueDate: { gte: win.from, lt: win.to } }, { dueDate: null, targetDate: { gte: win.from, lt: win.to } }] };
  const pastPart = win.from < clock.todayStart;
  const [{ rows, dept }, delivered, nextUp] = await Promise.all([
    activeGoals(ctx, subj, dueIn, 200),
    pastPart
      ? prisma.goal.findMany({ where: and(ctx.scope.goalWhere, subj.where, { status: 'COMPLETED' }, { OR: [{ closedAt: { gte: win.from, lt: win.to } }, { closedAt: null, updatedAt: { gte: win.from, lt: win.to } }] }), select: GOAL_SELECT, take: 50 })
      : [],
    prisma.goal.findFirst({ where: and(ctx.scope.goalWhere, subj.where, { status: { notIn: CLOSED_GOAL_STATUSES } }, { dueDate: { gte: win.to } }), select: GOAL_SELECT, orderBy: { dueDate: 'asc' } }),
  ]);
  const label = dept ? ` in ${titleCase(dept)}` : '';
  const forecasts = await forecastGoals(ctx, rows);
  const items = rows
    .map((g) => ({ g, f: forecasts.get(g.id) }))
    .sort((a, b) => cal.offsetOf(a.g.dueDate || a.g.targetDate) - cal.offsetOf(b.g.dueDate || b.g.targetDate));
  const onTrack = items.filter((x) => x.f.status === 'on_track').length;
  const slipping = items.filter((x) => ['late', 'at_risk', 'overdue'].includes(x.f.status));

  let reply;
  if (!items.length && !delivered.length) {
    reply = `No projects${label} are due ${win.label}.`;
    if (nextUp) reply += ` The next one is **${truncate(nextUp.title, 50)}**, due ${clock.formatDate(nextUp.dueDate)}.`;
  } else {
    const parts = [];
    if (items.length) parts.push(`**${plural(items.length, 'project')}**${label} ${items.length === 1 ? 'is' : 'are'} due ${win.label}`);
    if (delivered.length) parts.push(`**${delivered.length}** already delivered`);
    reply = `${parts.join(', and ')}.`;
    if (items.length) {
      if (onTrack) reply += ` ${onTrack === items.length ? (items.length === 1 ? 'It looks' : 'All look') : `${onTrack} ${onTrack === 1 ? 'looks' : 'look'}`} on track.`;
      if (slipping.length) {
        const s = slipping[0];
        reply += ` **${truncate(s.g.title, 40)}** ${s.f.status === 'late' ? `is likely to slip by ~${s.f.slip} working ${s.f.slip === 1 ? 'day' : 'days'}` : s.f.status === 'overdue' ? 'is already overdue' : 'is at risk'}${slipping.length > 1 ? ` (and ${slipping.length - 1} more)` : ''}.`;
      }
    }
  }

  return answer({
    reply,
    cards: [
      listCard({
        title: `Due ${win.label}`,
        icon: 'flag',
        items: items.slice(0, 8).map(({ g, f }) => goalItem(ctx, cal, g, f)),
        total: items.length,
        emptyText: 'Nothing due in this window.',
        actions: [action('Open Goals', LINKS.goals)],
      }),
      delivered.length ? listCard({
        title: `Delivered ${win.label}`,
        icon: 'check',
        items: delivered.slice(0, 5).map((g) => ({ title: g.title, status: { label: 'Delivered', tone: 'green' }, progress: 100, meta: clock.formatDate(g.closedAt || g.updatedAt), metaTone: 'muted', ref: { type: 'goal', id: g.id } })),
        total: delivered.length,
      }) : null,
    ],
    followUps: [
      slipping[0] ? followUp(`Update on ${truncate(slipping[0].g.title, 26)}`, `update on ${slipping[0].g.title}`, [{ type: 'goal', id: slipping[0].g.id }]) : null,
      ctx.q.timeKey === 'nextweek' ? followUp('Due this week', 'which projects are due this week') : followUp('Due next week', 'which projects will be delivered next week'),
      followUp('All ongoing projects', 'how many ongoing projects'),
    ],
    sources: ['Goals', 'Tasks'],
  });
}

export async function forecast(ctx) {
  const cal = await calendar(ctx);
  const subj = goalSubject(ctx);
  const { rows, dept } = await activeGoals(ctx, subj);
  const ongoing = rows.filter((g) => !PENDING_GOAL.includes(g.status));
  const forecasts = await forecastGoals(ctx, ongoing);
  const risky = ongoing
    .map((g) => ({ g, f: forecasts.get(g.id) }))
    .filter((x) => ['late', 'at_risk', 'overdue'].includes(x.f.status))
    .sort((a, b) => SEVERITY[a.f.status] - SEVERITY[b.f.status] || b.f.slip - a.f.slip);
  const late = risky.filter((x) => x.f.status === 'late');
  const overdue = risky.filter((x) => x.f.status === 'overdue');
  const atRisk = risky.filter((x) => x.f.status === 'at_risk');
  const where = dept ? ` in ${titleCase(dept)}` : '';

  let reply;
  if (!risky.length) {
    reply = ongoing.length
      ? `All **${plural(ongoing.length, 'ongoing project')}**${where} are forecast to finish on time.`
      : `There are no ongoing projects${where} to forecast.`;
  } else {
    const parts = [
      late.length && `**${plural(late.length, 'project')}** likely to miss the due date`,
      atRisk.length && `**${atRisk.length}** at risk`,
      overdue.length && `**${overdue.length}** already overdue`,
    ].filter(Boolean);
    reply = `Of ${plural(ongoing.length, 'ongoing project')}${where}: ${listJoin(parts)}.`;
    if (late[0]) reply += ` The biggest slip is **${truncate(late[0].g.title, 40)}** (~${late[0].f.slip} working days).`;
  }

  return answer({
    reply,
    cards: [
      listCard({ title: 'Delivery forecast', icon: 'alert', items: risky.slice(0, 8).map(({ g, f }) => goalItem(ctx, cal, g, f)), total: risky.length, emptyText: 'Everything is on track.', actions: [action('Open Goals', LINKS.goals)] }),
      noticeCard('info', 'How the forecast works', "Each project's open tasks are projected with their owners' learned pace (how long their tasks really take compared with the plan). Projects without tasks use their progress rate so far. A project is at risk when it's 1–3 working days behind or well behind the clock."),
    ],
    followUps: [
      risky[0] ? followUp(`Update on ${truncate(risky[0].g.title, 26)}`, `update on ${risky[0].g.title}`, [{ type: 'goal', id: risky[0].g.id }]) : null,
      followUp('Who will be free to help?', 'who will be free in the next 15 days'),
      followUp('Project portfolio', 'how many ongoing projects'),
    ],
    sources: ['Goals', 'Tasks'],
  });
}

