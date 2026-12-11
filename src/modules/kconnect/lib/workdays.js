/**
 * Working-day calendar in the user's timezone.
 *
 * Forecasts count *working* days: the company's configured working days
 * (Mon–Fri by default) minus its holidays (Company Settings → working hours).
 * Days are integer offsets from "today" (0 = today, 1 = tomorrow…), which keeps
 * the maths exact; `dateOf` converts an offset back to an instant.
 *
 * Pure apart from `loadSchedule`, which reads the tenant settings (cached).
 */
import { getEffectiveWorkSchedule, DEFAULT_WORK_SCHEDULE } from '../../../services/workSchedule.service.js';
import { TtlCache } from './ttlCache.js';

const DAY_MS = 86_400_000;
const scheduleCache = new TtlCache({ ttlMs: 10 * 60_000, max: 500 });

export function loadSchedule(tenantId) {
  return scheduleCache.getOrLoad(tenantId, async () => {
    try {
      const s = await getEffectiveWorkSchedule(tenantId);
      return { workingDays: s.workingDays, holidays: s.holidays };
    } catch {
      return { workingDays: DEFAULT_WORK_SCHEDULE.workingDays, holidays: [] };
    }
  });
}

/**
 * @param {object} clock     makeClock(...)
 * @param {object} schedule  { workingDays: [0..6] (0 = Sunday), holidays: ['YYYY-MM-DD'] }
 */
export function makeCalendar(clock, schedule = {}) {
  const working = new Set((schedule.workingDays?.length ? schedule.workingDays : [1, 2, 3, 4, 5]).map(Number));
  const holidays = new Set(schedule.holidays || []);
  // Local wall-clock midnight of today, readable with UTC getters.
  const localToday = clock.todayStart.getTime() + (clock.shiftMs || 0);

  const memo = new Map();
  const isWorkday = (n) => {
    let ok = memo.get(n);
    if (ok === undefined) {
      const local = new Date(localToday + n * DAY_MS);
      ok = working.has(local.getUTCDay()) && !holidays.has(local.toISOString().slice(0, 10));
      memo.set(n, ok);
    }
    return ok;
  };

  /** Day offset (from today) of a date, in the user's timezone. */
  const offsetOf = (date) => (date ? clock.dayDiff(date) : null);

  /** Working days in [from, to] inclusive. */
  const workdaysBetween = (from, to) => {
    let n = 0;
    for (let d = from; d <= to; d += 1) if (isWorkday(d)) n += 1;
    return n;
  };

  /** Offset of the k-th working day counting from `from` (k = 1 → first working day on/after it). */
  const addWorkdays = (from, k) => {
    let left = Math.max(1, Math.ceil(k));
    let d = from;
    for (let guard = 0; guard < 3660; guard += 1, d += 1) {
      if (isWorkday(d) && --left === 0) return d;
    }
    return d;
  };

  /** First working day on or after `from`. */
  const nextWorkday = (from) => addWorkdays(from, 1);

  return { isWorkday, offsetOf, workdaysBetween, addWorkdays, nextWorkday, dateOf: (n) => clock.daysFromNow(n) };
}
