/**
 * Presentation helpers shared by every resolver: status labels/tones, plurals,
 * phrasing variety, and the module deep links the cards point at.
 *
 * Replies may contain **bold** markers only. The client renders them as text
 * nodes (never HTML), so user-controlled titles can't inject markup.
 */

export const LINKS = Object.freeze({
  goals: '/uer/goals',
  tasks: '/uer/tasks',
  leaves: '/uer/leaves',
  policies: '/uer/policies',
  reviews: '/uer/reviews',
  onboarding: '/uer/onboarding',
  onboardingAdmin: '/uer/onboarding-task-management',
  offboarding: '/uer/offboarding',
  team: '/uer/team',
  teamMember: (id) => `/uer/team/${encodeURIComponent(id)}`,
  dashboard: '/uer/dashboard',
  cxo: '/uer/cxo-connect',
  feedback: '/uer/feedback',
  hub: '/uer/hub',
  disputes: '/uer/disputes',
  reports: '/uer/reports',
  profile: '/uer/profile',
  employeeRecords: '/uer/employee-records',
});

export const OPEN_TASK_STATUSES = ['todo', 'in_progress', 'pending_on_others', 'on_hold', 'in_review', 'pending_approval'];
export const CLOSED_GOAL_STATUSES = ['COMPLETED', 'REJECTED', 'DRAFT'];

const TASK_STATUS = {
  todo: ['To Do', 'slate'],
  in_progress: ['In Progress', 'blue'],
  pending_on_others: ['Pending on Others', 'orange'],
  on_hold: ['On Hold', 'orange'],
  in_review: ['In Review', 'purple'],
  done: ['Done', 'green'],
  pending_approval: ['Pending Approval', 'orange'],
  rejected: ['Rejected', 'red'],
};

const GENERIC_TONE = [
  [/complete|done|approved|cleared|signed|verified|active$|published|submitted/i, 'green'],
  [/reject|revok|overdue|cancel|block/i, 'red'],
  [/pending|hold|waiting|draft|initiated|changes/i, 'orange'],
  [/review|interview/i, 'purple'],
  [/progress|ready/i, 'blue'],
];

export function titleCase(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .trim();
}

export function toneFor(status) {
  const s = String(status || '');
  for (const [re, tone] of GENERIC_TONE) if (re.test(s)) return tone;
  return 'slate';
}

export function statusPill(status) {
  if (!status) return null;
  return { label: titleCase(status), tone: toneFor(status) };
}

export function taskStatusPill(status) {
  const hit = TASK_STATUS[status];
  return hit ? { label: hit[0], tone: hit[1] } : statusPill(status);
}

export function isTaskOpen(status) {
  return OPEN_TASK_STATUSES.includes(status);
}

export function plural(n, singular, pluralForm = `${singular}s`) {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

export function firstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || 'there';
}

/** Pick a phrasing variant. Deterministic per request id so retries read the same. */
export function pick(variants, seed = '') {
  if (!variants.length) return '';
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return variants[h % variants.length];
}

export function truncate(text, max = 60) {
  const s = String(text || '').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** Join ["a","b","c"] → "a, b and c". */
export function listJoin(items) {
  const xs = items.filter(Boolean);
  if (xs.length <= 1) return xs[0] || '';
  return `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
}

export function clampPercent(n) {
  const v = Math.round(Number(n) || 0);
  return Math.max(0, Math.min(100, v));
}
