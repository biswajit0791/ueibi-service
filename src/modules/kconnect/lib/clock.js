/**
 * Calendar maths in the *user's* timezone.
 *
 * The server runs in UTC but "due today" has to mean today where the user is
 * (IST for most tenants). The browser sends `Date#getTimezoneOffset()` with
 * each request; every day/week/month boundary below is computed in that zone
 * and returned as a UTC instant ready for a Prisma `where`.
 */
const DAY_MS = 86_400_000;

export function makeClock(tzOffsetMinutes = 0, now = new Date()) {
  const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;
  // local wall-clock = UTC + shift. Dates shifted this way are read with UTC getters.
  const shift = -offset * 60_000;
  const toLocal = (d) => new Date(d.getTime() + shift);
  const toUtc = (local) => new Date(local.getTime() - shift);

  const localNow = toLocal(now);
  const localDayStart = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()));
  const todayStart = toUtc(localDayStart);
  const dayStart = (n) => new Date(todayStart.getTime() + n * DAY_MS);

  // ISO week: Monday → Sunday.
  const weekday = (localDayStart.getUTCDay() + 6) % 7;
  const weekStart = dayStart(-weekday);
  const monthStartLocal = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), 1));
  const nextMonthStartLocal = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth() + 1, 1));
  const year = localNow.getUTCFullYear();

  const dateFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const dateFmtYear = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

  /** Whole local days from today to `date` (negative = in the past). */
  const dayDiff = (date) => {
    if (!date) return null;
    const local = toLocal(new Date(date));
    const startLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
    return Math.round((startLocal - localDayStart.getTime()) / DAY_MS);
  };

  const formatDate = (date) => {
    if (!date) return null;
    const local = toLocal(new Date(date));
    return (local.getUTCFullYear() === year ? dateFmt : dateFmtYear).format(local);
  };

  /** "today", "tomorrow", "in 3 days", "2 days overdue", or a date. */
  const relativeDue = (date, { done = false } = {}) => {
    const diff = dayDiff(date);
    if (diff === null) return null;
    if (diff === 0) return 'today';
    if (diff === 1) return 'tomorrow';
    if (diff === -1) return done ? 'yesterday' : '1 day overdue';
    if (diff < -1) return done ? formatDate(date) : `${-diff} days overdue`;
    if (diff <= 14) return `in ${diff} days`;
    return formatDate(date);
  };

  /** "just now", "3h ago", "2 days ago", or a date. */
  const relativePast = (date) => {
    if (!date) return null;
    const ms = now.getTime() - new Date(date).getTime();
    if (ms < 60_000) return 'just now';
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
    if (ms < DAY_MS) return `${Math.floor(ms / 3_600_000)}h ago`;
    const days = Math.floor(ms / DAY_MS);
    if (days === 1) return 'yesterday';
    if (days < 7) return `${days} days ago`;
    return formatDate(date);
  };

  const localHour = localNow.getUTCHours();

  return {
    now,
    /** ms to add to a UTC instant to read local wall-clock with UTC getters. */
    shiftMs: shift,
    year,
    localHour,
    todayStart,
    todayEnd: dayStart(1),
    tomorrowStart: dayStart(1),
    tomorrowEnd: dayStart(2),
    weekStart,
    weekEnd: new Date(weekStart.getTime() + 7 * DAY_MS),
    nextWeekStart: new Date(weekStart.getTime() + 7 * DAY_MS),
    nextWeekEnd: new Date(weekStart.getTime() + 14 * DAY_MS),
    monthStart: toUtc(monthStartLocal),
    monthEnd: toUtc(nextMonthStartLocal),
    daysFromNow: (n) => dayStart(n),
    dayDiff,
    formatDate,
    relativeDue,
    relativePast,
  };
}

/**
 * Resolve a named window ("today", "this week", ...) to [from, to).
 * Returns null for an unknown key.
 */
export function windowFor(clock, key) {
  switch (key) {
    case 'today': return { key, from: clock.todayStart, to: clock.todayEnd, label: 'today' };
    case 'tomorrow': return { key, from: clock.tomorrowStart, to: clock.tomorrowEnd, label: 'tomorrow' };
    case 'thisweek': return { key, from: clock.weekStart, to: clock.weekEnd, label: 'this week' };
    case 'nextweek': return { key, from: clock.nextWeekStart, to: clock.nextWeekEnd, label: 'next week' };
    case 'thismonth': return { key, from: clock.monthStart, to: clock.monthEnd, label: 'this month' };
    default: return null;
  }
}
