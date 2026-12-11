/**
 * K-Connect analytics: pure functions, no I/O.
 *
 * Everything here is *learned from the company's own history* rather than
 * configured. Each person gets a profile trained on their completed tasks:
 *
 *   pace         actual duration ÷ planned duration (1.0 = exactly on plan,
 *                1.3 = usually needs 30% longer). Median, shrunk toward the
 *                team so three tasks don't define anyone.
 *   parallel     how many tasks they typically carry at once, learned from
 *                overlapping actual start→completion spans.
 *   onTime       share of deliveries finished on or before the due day
 *                (weighted by task weight).
 *   quality      average manager rating (1–5).
 *
 * Those profiles drive three models:
 *   scorePerformance     0–100 score with bands, trend and plain reasons
 *   projectTask          when an open task will really finish, and how much
 *                        effort is left (person-days)
 *   forecastAvailability free person-days per member over a horizon, minus
 *                        leave and holidays, and the date they become free
 *   forecastGoal         a project's likely finish vs its due date
 *
 * Day maths uses the working-day calendar from lib/workdays.js: integer day
 * offsets from today in the user's timezone.
 */

const OPEN_REVIEW = new Set(['in_review', 'pending_approval']);
const WAITING = new Set(['pending_on_others', 'on_hold']);

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const shrink = (value, n, prior, k) => (value == null ? prior : (value * n + prior * k) / (n + k));
const weightOf = (t) => (Number(t.weight) > 0 ? Number(t.weight) : 1);

/** Planned span of a task in working days (≥ 1). */
export function plannedDays(task, cal) {
  const s = cal.offsetOf(task.startDate);
  const d = cal.offsetOf(task.dueDate);
  if (s == null || d == null) return null;
  return Math.max(1, cal.workdaysBetween(Math.min(s, d), d));
}

/* ───────────────────────────── profiles ───────────────────────────── */

/**
 * Learn per-person working profiles from completed tasks.
 * @param {Array} done  [{ employeeId, startDate, dueDate, actualStartDate, actualCompletionDate, weight, managerRating }]
 * @returns {{ byPerson: Map<id, profile>, team: profile }}
 */
export function learnProfiles(done, cal) {
  const groups = new Map();
  for (const t of done) {
    if (!t.employeeId || !t.actualCompletionDate) continue;
    if (!groups.has(t.employeeId)) groups.set(t.employeeId, []);
    groups.get(t.employeeId).push(t);
  }

  const raw = new Map();
  for (const [id, tasks] of groups) raw.set(id, rawProfile(tasks, cal));

  // Team priors: what a "typical" person here looks like.
  const all = [...raw.values()];
  const team = {
    n: all.reduce((s, p) => s + p.n, 0),
    pace: median(all.flatMap((p) => p.ratios)) ?? 1,
    parallel: median(all.map((p) => p.parallelRaw).filter(Boolean)) ?? 2,
    onTime: (() => {
      const w = all.reduce((s, p) => s + p.weightTotal, 0);
      return w ? all.reduce((s, p) => s + p.onTimeWeight, 0) / w : 0.8;
    })(),
    quality: (() => {
      const r = all.flatMap((p) => p.ratings);
      return r.length ? r.reduce((a, b) => a + b, 0) / r.length : null;
    })(),
  };
  team.pace = clamp(team.pace, 0.6, 2);
  team.parallel = clamp(team.parallel, 1, 6);

  const byPerson = new Map();
  for (const [id, p] of raw) {
    byPerson.set(id, {
      n: p.n,
      pace: clamp(shrink(median(p.ratios), p.ratios.length, team.pace, 3), 0.5, 2.5),
      parallel: clamp(shrink(p.parallelRaw, Math.min(p.n, 6), team.parallel, 3), 1, 6),
      onTime: shrink(p.weightTotal ? p.onTimeWeight / p.weightTotal : null, p.n, team.onTime, 3),
      onTimeRaw: p.weightTotal ? p.onTimeWeight / p.weightTotal : null,
      quality: p.ratings.length ? shrink(p.ratings.reduce((a, b) => a + b, 0) / p.ratings.length, p.ratings.length, team.quality ?? 3.5, 2) : team.quality,
      qualityRaw: p.ratings.length ? p.ratings.reduce((a, b) => a + b, 0) / p.ratings.length : null,
      avgDelay: p.delays.length ? p.delays.reduce((a, b) => a + b, 0) / p.delays.length : 0,
      lateCount: p.delays.length,
      weighted: p.weightTotal,
    });
  }
  return { byPerson, team };
}

function rawProfile(tasks, cal) {
  const ratios = [];
  const delays = [];
  const ratings = [];
  let onTimeWeight = 0;
  let weightTotal = 0;
  const busy = new Map(); // day offset → tasks in flight

  for (const t of tasks) {
    const w = weightOf(t);
    const due = cal.offsetOf(t.dueDate);
    const end = cal.offsetOf(t.actualCompletionDate);
    const start = cal.offsetOf(t.actualStartDate || t.startDate);
    weightTotal += w;
    if (due != null && end != null) {
      if (end <= due) onTimeWeight += w;
      else delays.push(Math.max(1, cal.workdaysBetween(due + 1, end)));
    }
    const planned = plannedDays(t, cal);
    if (planned && start != null && end != null && end >= start) {
      const actual = Math.max(1, cal.workdaysBetween(start, end));
      ratios.push(clamp(actual / planned, 0.2, 5));
      for (let d = start; d <= end && d - start < 120; d += 1) if (cal.isWorkday(d)) busy.set(d, (busy.get(d) || 0) + 1);
    }
    const r = Number(t.managerRating);
    if (Number.isFinite(r) && r > 0) ratings.push(r);
  }
  return { n: tasks.length, ratios, delays, ratings, onTimeWeight, weightTotal, parallelRaw: median([...busy.values()]) };
}

export function profileFor(profiles, id) {
  return profiles.byPerson.get(id) || { n: 0, pace: profiles.team.pace, parallel: profiles.team.parallel, onTime: profiles.team.onTime, quality: profiles.team.quality, avgDelay: 0, lateCount: 0, weighted: 0 };
}

/* ───────────────────────────── tasks ───────────────────────────── */

/**
 * How many tasks the current plan expects this person to run at once: the
 * median overlap of their open tasks' planned start→due spans. When managers
 * schedule five tasks into the same nine days, each is clearly not nine days
 * of hands-on work.
 */
export function plannedParallel(open, cal) {
  const busy = new Map();
  for (const t of open) {
    const s = cal.offsetOf(t.startDate);
    const d = cal.offsetOf(t.dueDate);
    if (s == null || d == null || d < s) continue;
    for (let x = s; x <= d && x - s < 120; x += 1) if (cal.isWorkday(x)) busy.set(x, (busy.get(x) || 0) + 1);
  }
  return median([...busy.values()]) ?? 1;
}

/** Profile adjusted to the parallel load the current plan implies. */
export function withPlan(profile, open, cal) {
  const planned = plannedParallel(open, cal);
  return { ...profile, parallel: clamp(Math.max(profile?.parallel ?? 1, planned), 1, 8), plannedParallel: planned };
}

/**
 * Where an open task is heading.
 * @returns {{ start, end, effort, spanLeft, late, dueOff }}  offsets; effort in person-days
 */
export function projectTask(task, profile, cal) {
  const progress = clamp(Number(task.progress) || 0, 0, 100) / 100;
  const dueOff = cal.offsetOf(task.dueDate);
  const startOff = cal.offsetOf(task.startDate);
  const start = cal.nextWorkday(Math.max(0, startOff ?? 0));
  const planned = plannedDays(task, cal) ?? 5;
  const pace = profile?.pace ?? 1;
  const parallel = profile?.parallel ?? 2;

  // Span still needed at this person's learned pace (working days of calendar time).
  let spanLeft = Math.max(0.5, planned * (1 - progress) * pace);
  // Hands-on effort is that span shared with the other work they usually carry.
  let effort = spanLeft / parallel;
  if (OPEN_REVIEW.has(task.status)) { spanLeft = 1; effort = 0.25; }
  else if (WAITING.has(task.status)) effort *= 0.3;

  const byPace = cal.addWorkdays(start, spanLeft);
  const end = dueOff != null && dueOff >= start ? Math.max(dueOff, byPace) : byPace;
  return { start, end, effort, spanLeft, dueOff, late: dueOff != null && end > dueOff };
}

/* ─────────────────────────── performance ─────────────────────────── */

const BANDS = [
  [75, 'Strong', 'green'],
  [58, 'Steady', 'blue'],
  [42, 'Watch', 'orange'],
  [0, 'Needs support', 'red'],
];
export function bandFor(score) {
  const [, label, tone] = BANDS.find(([min]) => score >= min);
  return { label, tone };
}

/**
 * @param {Array} people  [{ id, done: [...], open: [...] }]  done = completed in the lookback window
 * @returns sorted best → worst: [{ id, score, band, onTimePct, quality, delivered, weighted, overdueOpen, open, trend, reasons, lowData }]
 */
export function scorePerformance(people, cal, { lookbackDays = 90 } = {}) {
  const profiles = learnProfiles(people.flatMap((p) => p.done.map((t) => ({ ...t, employeeId: p.id }))), cal);
  const weightedAll = people.map((p) => p.done.reduce((s, t) => s + weightOf(t), 0)).sort((a, b) => a - b);
  const solo = people.length <= 1;
  const pctRank = (v) => (solo ? 0.5 : weightedAll.filter((x) => x < v).length / (weightedAll.length - 1));
  const half = -Math.round(lookbackDays / 2);

  const rows = people.map((p) => {
    const prof = profileFor(profiles, p.id);
    const weighted = p.done.reduce((s, t) => s + weightOf(t), 0);
    const overdueOpen = p.open.filter((t) => { const d = cal.offsetOf(t.dueDate); return d != null && d < 0; }).length;
    const overdueShare = p.open.length ? overdueOpen / p.open.length : 0;
    const quality01 = prof.quality == null ? 0.6 : clamp((prof.quality - 1) / 4, 0, 1);
    const throughput = pctRank(weighted);

    const score = Math.round(100 * (0.4 * prof.onTime + 0.25 * quality01 + 0.2 * throughput + 0.15 * (1 - overdueShare)));

    // Trend: recent half of the window vs the earlier half (delivery + quality only).
    const recent = p.done.filter((t) => cal.offsetOf(t.actualCompletionDate) >= half);
    const earlier = p.done.filter((t) => cal.offsetOf(t.actualCompletionDate) < half);
    const sub = (ts) => {
      if (ts.length < 2) return null;
      const w = ts.reduce((s, t) => s + weightOf(t), 0);
      const on = ts.reduce((s, t) => s + (cal.offsetOf(t.actualCompletionDate) <= cal.offsetOf(t.dueDate) ? weightOf(t) : 0), 0) / w;
      const rs = ts.map((t) => Number(t.managerRating)).filter((r) => r > 0);
      const q = rs.length ? (rs.reduce((a, b) => a + b, 0) / rs.length - 1) / 4 : quality01;
      return 100 * (0.6 * on + 0.4 * q);
    };
    const a = sub(recent);
    const b = sub(earlier);
    const trend = a == null || b == null ? 'flat' : a - b >= 8 ? 'up' : a - b <= -8 ? 'down' : 'flat';

    const onTimePct = prof.onTimeRaw == null ? null : Math.round(prof.onTimeRaw * 100);
    const reasons = [];
    if (p.done.length) reasons.push({ good: (onTimePct ?? 0) >= 85, text: `${onTimePct}% on time` });
    if (prof.qualityRaw != null) reasons.push({ good: prof.qualityRaw >= 3.8, text: `rated ${prof.qualityRaw.toFixed(1)}/5` });
    // Output is only good/bad relative to colleagues; on its own it's just a fact.
    reasons.push({ good: solo || throughput >= 0.6, text: `${p.done.length} delivered` });
    if (overdueOpen) reasons.push({ good: false, text: `${overdueOpen} overdue now` });
    if (prof.lateCount && prof.avgDelay >= 2) reasons.push({ good: false, text: `late ones slip ~${Math.round(prof.avgDelay)} days` });

    return {
      id: p.id, score, band: bandFor(score), onTimePct, quality: prof.qualityRaw, delivered: p.done.length, weighted,
      overdueOpen, open: p.open.length, trend, reasons, lowData: p.done.length < 3,
    };
  });
  return rows.sort((x, y) => y.score - x.score || y.weighted - x.weighted);
}

/* ─────────────────────────── availability ─────────────────────────── */

/**
 * Free capacity per person over the next `horizon` calendar days.
 * @param {Array} people  [{ id, open: [...tasks], profile, leave: Set<offset> }]
 * @returns sorted most free → least: [{ id, freeDays, workdays, loadPct, freeFrom, busyUntil, leaveDays, openTasks, lateTasks }]
 */
export function forecastAvailability(people, cal, { horizon = 15, freeBelow = 0.25 } = {}) {
  const days = [];
  for (let d = 0; d < horizon; d += 1) if (cal.isWorkday(d)) days.push(d);

  const rows = people.map((p) => {
    const load = new Map(days.map((d) => [d, 0]));
    let busyUntil = null;
    let lateTasks = 0;
    let backlog = 0;
    for (const t of p.open) {
      const proj = projectTask(t, p.profile, cal);
      if (proj.late) lateTasks += 1;
      backlog += proj.effort;
      busyUntil = busyUntil == null ? proj.end : Math.max(busyUntil, proj.end);
      const span = Math.max(1, cal.workdaysBetween(proj.start, proj.end));
      const perDay = proj.effort / span;
      for (const d of days) if (d >= proj.start && d <= proj.end) load.set(d, load.get(d) + perDay);
    }
    const leave = p.leave || new Set();
    let freeDays = 0;
    let loadSum = 0;
    let worked = 0;
    for (const d of days) {
      if (leave.has(d)) continue;
      worked += 1;
      loadSum += Math.min(1.5, load.get(d));
      freeDays += Math.max(0, 1 - load.get(d));
    }
    // Free from: first day after which they stay (mostly) free for the rest of the window.
    let freeFrom = null;
    for (let i = days.length - 1; i >= 0; i -= 1) {
      const d = days[i];
      if (load.get(d) > freeBelow && !leave.has(d)) break;
      freeFrom = d;
    }
    if (freeFrom != null && leave.has(freeFrom)) {
      const after = days.find((d) => d >= freeFrom && !leave.has(d));
      freeFrom = after ?? null;
    }
    // Queue view: if they worked through their backlog back to back, skipping leave,
    // when would it be cleared? Used to say who frees up first when nobody is free now.
    let clearsOn = null;
    if (backlog > 0.25) {
      let left = backlog;
      let d = 0;
      for (let guard = 0; guard < 730 && left > 0; guard += 1, d += 1) if (cal.isWorkday(d) && !leave.has(d)) left -= 1;
      clearsOn = d - 1;
    }
    return {
      id: p.id,
      backlogDays: Math.round(backlog * 2) / 2,
      clearsOn,
      freeDays: Math.round(freeDays * 2) / 2,
      workdays: worked,
      loadPct: worked ? Math.round((loadSum / worked) * 100) : 0,
      freeFrom,
      busyUntil,
      leaveDays: days.filter((d) => leave.has(d)).length,
      openTasks: p.open.length,
      lateTasks,
    };
  });
  return rows.sort((a, b) => b.freeDays - a.freeDays || (a.freeFrom ?? 999) - (b.freeFrom ?? 999) || (a.clearsOn ?? -1) - (b.clearsOn ?? -1));
}

/* ───────────────────────────── projects ───────────────────────────── */

/**
 * A project's (goal's) likely finish.
 * @param {object} goal   { status, progress, startDate, dueDate|targetDate }
 * @param {Array}  tasks  projections of its open tasks: [{ end }]
 * @returns {{ status: 'done'|'on_track'|'at_risk'|'late'|'overdue'|'unknown', projected, slip, due, basis }}
 */
export function forecastGoal(goal, tasks, cal) {
  if (goal.status === 'COMPLETED') return { status: 'done', projected: null, slip: 0, due: null, basis: 'none' };
  const due = cal.offsetOf(goal.dueDate || goal.targetDate);
  const progress = clamp(Number(goal.progress) || 0, 0, 100);
  if (due != null && due < 0) return { status: 'overdue', projected: null, slip: cal.workdaysBetween(due + 1, 0), due, basis: 'due' };

  let projected = null;
  let basis = 'none';
  if (tasks.length) {
    projected = Math.max(...tasks.map((t) => t.end));
    basis = 'tasks';
  } else {
    const start = cal.offsetOf(goal.startDate);
    const elapsed = start != null && start < 0 ? cal.workdaysBetween(start, -1) : 0;
    if (progress >= 100) { projected = 0; basis = 'pace'; }
    else if (progress > 0 && elapsed >= 2) {
      projected = cal.addWorkdays(0, (100 - progress) / (progress / elapsed));
      basis = 'pace';
    }
  }

  // Behind the clock? Expected progress if work were spread evenly over the plan.
  // Only used without task data: when open tasks exist, their projections are the better signal.
  let behind = false;
  const start = cal.offsetOf(goal.startDate);
  if (basis !== 'tasks' && due != null && start != null && start < 0 && due > 0) {
    const total = Math.max(1, cal.workdaysBetween(start, due));
    const expected = (cal.workdaysBetween(start, -1) / total) * 100;
    behind = expected - progress > 25;
  }

  if (due == null) return { status: projected == null ? 'unknown' : 'on_track', projected, slip: 0, due, basis };
  if (projected == null) return { status: behind ? 'at_risk' : 'unknown', projected, slip: 0, due, basis };
  const slip = projected > due ? cal.workdaysBetween(due + 1, projected) : 0;
  const status = slip > 3 ? 'late' : slip > 0 || behind ? 'at_risk' : 'on_track';
  return { status, projected, slip, due, basis };
}

export const FORECAST_PILL = {
  done: { label: 'Delivered', tone: 'green' },
  on_track: { label: 'On track', tone: 'green' },
  at_risk: { label: 'At risk', tone: 'orange' },
  late: { label: 'Likely late', tone: 'red' },
  overdue: { label: 'Overdue', tone: 'red' },
  unknown: { label: 'No forecast', tone: 'slate' },
};
