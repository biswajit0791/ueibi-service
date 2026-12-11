/**
 * Data loading for analytics. Every query is AND-ed with the caller's scope
 * (scope.taskWhere / scope.goalWhere, which already carry the rank ceiling),
 * so a calculation can only ever see records the caller could open themselves.
 *
 * Results are cached per caller for a minute: follow-up questions in the same
 * conversation ("and next week?") reuse them.
 */
import { prisma } from '../../../lib/prisma.js';
import { and } from '../data/scope.js';
import { OPEN_TASK_STATUSES } from '../lib/format.js';
import { TtlCache } from '../lib/ttlCache.js';
import { kconnectConfig as cfg } from '../config.js';

const cache = new TtlCache({ ttlMs: 60_000, max: 2000 });
const DAY_MS = 86_400_000;

const DONE_SELECT = {
  id: true, employeeId: true, assigneeIds: true, startDate: true, dueDate: true,
  actualStartDate: true, actualCompletionDate: true, weight: true, managerRating: true, goalId: true,
};
const OPEN_SELECT = {
  id: true, title: true, employeeId: true, assigneeIds: true, startDate: true, dueDate: true,
  progress: true, status: true, goalId: true, weight: true, priority: true,
};

/** Completed (lookback) and open tasks owned by — or co-assigned to — these people, within scope. */
export function loadWork(ctx, ids, { lookbackDays = cfg.paceLookbackDays } = {}) {
  const { scope, clock } = ctx;
  const key = `${scope.tenantId}:${scope.userId}:${lookbackDays}:${[...ids].sort().join(',')}`;
  return cache.getOrLoad(key, async () => {
    if (!ids.length) return { done: [], open: [] };
    const who = { OR: [{ employeeId: { in: ids } }, { assigneeIds: { hasSome: ids } }] };
    const since = new Date(clock.todayStart.getTime() - lookbackDays * DAY_MS);
    const [done, open] = await Promise.all([
      prisma.task.findMany({
        where: and(scope.taskWhere, who, { status: 'done' }, { actualCompletionDate: { gte: since } }),
        select: DONE_SELECT,
        take: 8000,
      }),
      prisma.task.findMany({
        where: and(scope.taskWhere, who, { status: { in: OPEN_TASK_STATUSES } }),
        select: OPEN_SELECT,
        take: 5000,
      }),
    ]);
    return { done, open };
  });
}

/** Split tasks per person: owner gets the task; co-assignees share it for availability. */
export function byPerson(ids, tasks, { coAssignees = false } = {}) {
  const map = new Map(ids.map((id) => [id, []]));
  for (const t of tasks) {
    if (map.has(t.employeeId)) map.get(t.employeeId).push(t);
    if (coAssignees) for (const a of t.assigneeIds || []) if (a !== t.employeeId && map.has(a)) map.get(a).push(t);
  }
  return map;
}

/** Approved full-day leave per person, as sets of day offsets within [0, horizon). */
export async function loadLeave(ctx, ids, cal, horizon) {
  const { scope, clock } = ctx;
  if (!ids.length) return new Map();
  const rows = await prisma.leaveRequest.findMany({
    where: {
      tenantId: scope.tenantId,
      employeeId: { in: ids },
      status: 'APPROVED',
      requestType: { not: 'WFH' },
      startDate: { lt: clock.daysFromNow(horizon) },
      endDate: { gte: clock.todayStart },
    },
    select: { employeeId: true, startDate: true, endDate: true, dayType: true },
    take: 3000,
  });
  const out = new Map();
  for (const r of rows) {
    if (r.dayType && r.dayType !== 'FULL') continue; // half days still leave room to work
    const from = Math.max(0, cal.offsetOf(r.startDate));
    const to = Math.min(horizon - 1, cal.offsetOf(r.endDate));
    if (!out.has(r.employeeId)) out.set(r.employeeId, new Set());
    for (let d = from; d <= to; d += 1) out.get(r.employeeId).add(d);
  }
  return out;
}

/** Open tasks of these goals, within scope (for task-based project forecasts). */
export async function loadGoalTasks(ctx, goalIds) {
  const { scope } = ctx;
  if (!goalIds.length) return [];
  // scope.taskWhere limits this to tasks the caller may see (HR/employees: their own).
  return prisma.task.findMany({
    where: and(scope.taskWhere, { goalId: { in: goalIds } }, { status: { in: OPEN_TASK_STATUSES } }),
    select: OPEN_SELECT,
    take: 5000,
  });
}

/** Done tasks of the given owners, for learning pace (used by goal forecasts). */
export async function loadHistoryFor(ctx, ownerIds) {
  if (!ownerIds.length) return [];
  return (await loadWork(ctx, ownerIds)).done;
}

/** After a change made through K-Connect: the next answer reads fresh data. */
export function forgetTenantWork(tenantId) {
  cache.deletePrefix(`${tenantId}:`);
}

export function _clearAnalyticsCache() {
  cache.clear();
}
