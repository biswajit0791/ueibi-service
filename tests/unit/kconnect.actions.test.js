/**
 * K-Connect chat actions: command parsing, dates, and the confirmation cards
 * the planner builds — against an in-memory Prisma stand-in.
 *
 * The planner never writes. These tests pin down that it only offers records
 * inside the caller's scope, picks the same endpoint the screens use for the
 * caller's role, and only ever names endpoints the client allowlist accepts.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { detectCommand } from '../../src/modules/kconnect/actions/detect.js';
import { parseDate, parseShift, shiftDate } from '../../src/modules/kconnect/actions/dates.js';
import { makeClock } from '../../src/modules/kconnect/lib/clock.js';

// Friday 11 Dec 2026, 11:30 IST.
const clock = makeClock(-330, new Date('2026-12-11T06:00:00Z'));

/* ───────────────────────── dates ───────────────────────── */

test('dates: relative, weekday, day-month and numeric forms resolve in the user\'s calendar', () => {
  const at = (t) => parseDate(t, clock)?.date;
  assert.equal(at('due today'), '2026-12-11');
  assert.equal(at('by tomorrow'), '2026-12-12');
  assert.equal(at('by friday'), '2026-12-18'); // today is Friday → the next one
  assert.equal(at('next monday'), '2026-12-14');
  assert.equal(at('to 20 dec'), '2026-12-20');
  assert.equal(at('by 31 march'), '2027-03-31'); // already past this year → next year
  assert.equal(at('on jan 5th'), '2027-01-05');
  assert.equal(at('by 20/12'), '2026-12-20');
  assert.equal(at('2026-12-24'), '2026-12-24');
  assert.equal(at('in 3 days'), '2026-12-14');
  assert.equal(at('end of month'), '2026-12-31');
  assert.equal(at('end of week'), '2026-12-11');
  assert.equal(at('next week'), '2026-12-18');
  assert.equal(at('set progress to 60%'), undefined);
  assert.equal(at('version 2.5 release'), undefined);
  assert.equal(parseDate('by 20 dec', clock).text, 'by 20 dec');
});

test('dates: shifts and the IST day boundary', () => {
  assert.deepEqual(parseShift('push it by 3 days'), { days: 3, text: 'by 3 days' });
  assert.equal(parseShift('extend by a week').days, 7);
  assert.equal(parseShift('prepone by 2 days').days, -2);
  assert.equal(shiftDate('2026-12-18', 3, clock), '2026-12-21');
  // 20:00 UTC on 11 Dec is already 12 Dec in India.
  const late = makeClock(-330, new Date('2026-12-11T20:00:00Z'));
  assert.equal(parseDate('today', late).date, '2026-12-12');
});

/* ───────────────────────── commands ───────────────────────── */

const cmd = (t) => detectCommand(t, clock);

test('commands: only sentences that start with an instruction are commands', () => {
  for (const q of ['how do I approve a leave', 'who approved my leave', 'update me on the CRM project', 'give me a summary', 'what is due today', 'show my goals']) {
    assert.equal(cmd(q), null, q);
  }
  assert.equal(cmd('please approve all pending leaves').verb, 'approve');
  assert.equal(cmd('Can you reject it').verb, 'reject');
});

test('commands: approvals pick up object, scope words and the reason', () => {
  const a = cmd('approve all pending leaves');
  assert.equal(a.object, 'leave');
  assert.equal(a.all, true);
  const r = cmd("reject Tanvi's leave because of the release next week");
  assert.equal(r.verb, 'reject');
  assert.equal(r.reason, 'the release next week');
  assert.equal(r.all, false);
  assert.equal(cmd('approve wfh requests').wfh, true);
  assert.equal(cmd('approve it').pronoun, true);
});

test('commands: edits extract status, progress, dates, priority and the target', () => {
  const done = cmd('mark the Razorpay webhook task as done');
  assert.deepEqual([done.verb, done.object, done.status, done.phrase], ['update', 'task', 'done', 'Razorpay webhook']);
  const p = cmd('set progress of KYC revamp to 60%');
  assert.deepEqual([p.progress, p.status, p.phrase], [60, null, 'KYC revamp']);
  const d = cmd('extend the due date of Festive Season Campaign to 20 Dec');
  assert.deepEqual([d.date.date, d.phrase], ['2026-12-20', 'Festive Season Campaign']);
  const s = cmd('push razorpay webhook by 3 days');
  assert.deepEqual([s.shift.days, s.phrase], [3, 'razorpay webhook']);
  const pr = cmd('change priority of API integration task to high');
  assert.deepEqual([pr.priority, pr.phrase], ['high', 'API integration']);
  assert.equal(cmd('complete it').status, 'done');
  assert.equal(cmd('start the KYC task').status, 'in_progress');
  assert.equal(cmd('mark it 60% done').status, null, '"60% done" is progress, not completion');
});

test('commands: creation keeps the title as typed, without names, dates or priority', () => {
  const t = cmd('create a task Prepare board deck for Meera by friday with high priority');
  assert.deepEqual([t.verb, t.object, t.priority, t.date.date], ['create', 'task', 'high', '2026-12-18']);
  assert.equal(t.phrase, 'Prepare board deck for Meera'); // names are removed by the planner, which knows the directory
  const g = cmd('create a goal "Launch mobile app v2" for Arjun and Karthik by 31 March');
  assert.deepEqual([g.object, g.quoted, g.date.date], ['goal', 'Launch mobile app v2', '2027-03-31']);
  assert.equal(cmd('start a new task to fix login').verb, 'create');
});

/* ───────────────────────── planner ───────────────────────── */

const calls = [];
const soon = new Date(Date.now() + 4 * 86_400_000);
const people = [
  { id: 'u1', name: 'Asha Manager', role: 'MANAGER', status: 'ACTIVE', department: 'Engineering', designation: 'Eng Manager', managerId: null },
  { id: 'u2', name: 'Rohit Verma', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'Developer', managerId: 'u1' },
  { id: 'u3', name: 'Anita Desai', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'QA', managerId: 'u1' },
  { id: 'u4', name: 'Zubin Outsider', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Finance', designation: 'Accountant', managerId: 'u9' },
  { id: 'u9', name: 'Farah Finance', role: 'MANAGER', status: 'ACTIVE', department: 'Finance', designation: 'Finance Manager', managerId: null },
  { id: 'u7', name: 'Chitra Chairperson', role: 'CMD', status: 'ACTIVE', department: 'Leadership', designation: 'CMD', managerId: null },
];
const fixtures = {
  tenantUser: people,
  leaveRequest: [{ id: 'leave0001', employeeId: 'u2', type: 'Casual Leave', requestType: 'LEAVE', startDate: soon, endDate: soon, totalDays: 1, reason: 'Family function', status: 'PENDING', managerStatus: 'Pending', hrStatus: 'Pending', leaveType: { name: 'Casual Leave' } }],
  goal: [{ id: 'goal0001', title: 'CRM Data Migration', status: 'PENDING_APPROVAL', priority: 'high', dueDate: soon, targetDate: soon, employeeId: 'u2', updatedAt: soon, assignments: [{ employeeId: 'u2' }] }],
  task: [{ id: 'task0001', title: 'Run test import', status: 'in_progress', progress: 40, priority: 'high', dueDate: soon, employeeId: 'u2', assigneeIds: ['u2'], updatedAt: soon, goalId: 'goal0001', goal: { title: 'CRM Data Migration' } }],
};
function model(name) {
  const rows = () => fixtures[name] || [];
  return {
    findMany: async (args = {}) => { calls.push({ model: name, op: 'findMany', args }); return rows().slice(0, args.take ?? 100); },
    findFirst: async (args = {}) => { calls.push({ model: name, op: 'findFirst', args }); return rows()[0] ?? null; },
    findUnique: async () => rows()[0] ?? null,
    count: async () => rows().length,
    groupBy: async () => [],
    create: async () => { throw new Error('the planner must never write'); },
    update: async () => { throw new Error('the planner must never write'); },
    upsert: async ({ create } = {}) => ({ id: 'new', ...create }),
  };
}
const cache = {};
globalThis.prisma = new Proxy(cache, { get: (t, k) => (typeof k === 'string' && !k.startsWith('$') ? (t[k] ||= model(k)) : t[k]) });

/** Must match ueibi-new/src/modules/kconnect/actions.js — the client refuses anything else. */
const ID = '[A-Za-z0-9_-]{6,64}';
const CLIENT_ALLOWLIST = [
  ['PATCH', new RegExp(`^/leaves/${ID}/(?:admin|manager)/(?:approve|reject)$`)],
  ['POST', new RegExp(`^/goals/${ID}/(?:activate-approve|approve|reject|hr-approve|hr-reject)$`)],
  ['POST', new RegExp(`^/tasks/${ID}/review/(?:approve|reject)$`)],
  ['POST', /^\/tasks$/],
  ['POST', /^\/goals$/],
  ['PATCH', new RegExp(`^/tasks/${ID}(?:/status)?$`)],
  ['PATCH', new RegExp(`^/goals/${ID}$`)],
  ['POST', /^\/cxo\/messages$/],
  ['POST', new RegExp(`^/team/(?:${ID}|\\$\\w+)/(?:one-on-ones|achievements)$`)],
  ['POST', new RegExp(`^/profile/change-requests/${ID}/(?:approve|reject)$`)],
  ['POST', new RegExp(`^/profile/${ID}/appreciations$`)],
  ['POST', /^\/followers$/],
  ['POST', /^\/leaves$/],
  ['POST', new RegExp(`^/leaves/${ID}/cancel$`)],
  ['PATCH', new RegExp(`^/performance-reviews/${ID}/self$`)],
  ['POST', /^\/appraisals\/submit$/],
  ['POST', new RegExp(`^/peer-nominations/${ID}/feedback$`)],
  ['POST', new RegExp(`^/policies/${ID}/sign$`)],
  ['POST', new RegExp(`^/(?:tasks|goals)/${ID}/comments$`)],
  ['PATCH', /^\/notifications\/read-all$/],
];
const steps = (card) => [...(card.steps || []), ...(card.items || []).flatMap((i) => i.steps)];
function assertAllowed(card) {
  for (const s of steps(card)) {
    assert.ok(CLIENT_ALLOWLIST.some(([m, re]) => m === s.method && re.test(s.path)), `${s.method} ${s.path} must be on the client allowlist`);
  }
}

let answer;
before(async () => {
  process.env.KCONNECT_LEARNING = 'false';
  ({ answer } = await import('../../src/modules/kconnect/engine.js'));
});

const user = (id) => ({ ...people.find((p) => p.id === id), tenantId: 'ten1' });
const ask = async (id, text, extra = {}) => {
  calls.length = 0;
  const res = await answer({ user: user(id), text, tzOffset: -330, ...extra });
  return { res, card: res.cards?.find((c) => c.type === 'action') };
};

test('planner: a manager approves through the manager route, only for their reports', async () => {
  const { res, card } = await ask('u1', 'approve all pending leaves');
  assert.equal(res.intent, 'action.leave.decide');
  assert.equal(card.items.length, 1);
  assert.equal(card.items[0].steps[0].path, '/leaves/leave0001/manager/approve');
  assert.deepEqual(card.items[0].steps[0].body, { action: 'APPROVE', comment: '$comment' });
  const q = calls.find((c) => c.model === 'leaveRequest');
  assert.deepEqual(q.args.where.employeeId, { in: ['u2', 'u3'] });
  assert.equal(q.args.where.managerStatus, 'Pending');
  assertAllowed(card);
});

test('planner: leadership approves through the admin route; a rejection needs a reason', async () => {
  const { card } = await ask('u7', "reject Rohit's leave");
  assert.equal(card.items[0].steps[0].path, '/leaves/leave0001/admin/reject');
  const comment = card.fields.find((f) => f.key === 'comment');
  assert.equal(comment.required, true);
  assert.equal(card.tone, 'red');
  assertAllowed(card);
});

test('planner: an employee has nothing to approve and gets no confirmation card', async () => {
  const { res, card } = await ask('u2', 'approve all pending leaves');
  assert.equal(card, undefined);
  assert.equal(res.cards[0].tone, 'lock');
  assert.equal(calls.some((c) => c.model === 'leaveRequest'), false, 'no leave query for someone with no reports');
});

test('planner: goal activation uses the activate-approve endpoint', async () => {
  const { res, card } = await ask('u1', 'approve all pending goals');
  assert.equal(res.intent, 'action.goal.decide');
  assert.equal(card.items[0].steps[0].path, '/goals/goal0001/activate-approve');
  assertAllowed(card);
});

test('planner: task edits target the record in scope and send only what changed', async () => {
  const { res, card } = await ask('u1', 'mark run test import as done');
  assert.equal(res.intent, 'action.task.update');
  const status = card.fields.find((f) => f.key === 'status');
  assert.deepEqual([status.value, status.initial], ['done', 'in_progress']);
  assert.deepEqual(card.steps.map((s) => `${s.method} ${s.path}`), ['PATCH /tasks/task0001/status']);
  assert.equal(card.steps[0].optional, true);
  const lookup = calls.find((c) => c.model === 'task' && c.op === 'findFirst');
  assert.ok(JSON.stringify(lookup.args.where).includes('task0001'));
  assert.ok(lookup.args.where.AND || lookup.args.where.tenantId, 'the lookup is AND-ed with the caller scope');
  assertAllowed(card);

  const shift = (await ask('u1', 'push run test import by 3 days')).card;
  const due = shift.fields.find((f) => f.key === 'dueDate');
  const days = (Date.parse(due.value) - Date.parse(due.initial)) / 86_400_000;
  assert.equal(days, 3);
});

test('planner: new tasks go to the named teammate; people outside scope are not offered', async () => {
  const { res, card } = await ask('u1', 'create a task Prepare deck for Rohit by friday');
  assert.equal(res.intent, 'action.task.create');
  const f = Object.fromEntries(card.fields.map((x) => [x.key, x]));
  assert.equal(f.title.value, 'Prepare deck');
  assert.equal(f.assignee.value, 'u2');
  assert.ok(!f.assignee.options.some((o) => o.value === 'u4' || o.value === 'u7'), 'only self + own team');
  assert.equal(card.steps[0].path, '/tasks');
  assert.equal(card.steps[0].body.isStandalone, '$!goalId');
  assertAllowed(card);
});

test('planner: an employee cannot hand their task to someone else', async () => {
  const { res, card } = await ask('u2', 'reassign run test import to Zubin');
  assert.equal(card, undefined);
  assert.match(res.reply, /manager's call/);
});

test('planner: goals are created with the caller as owner and named people assigned', async () => {
  const { card } = await ask('u1', 'create a goal "Ship v2" for Rohit and Anita by 31 March');
  const f = Object.fromEntries(card.fields.map((x) => [x.key, x]));
  assert.equal(f.title.value, 'Ship v2');
  assert.deepEqual([...f.assignees.value].sort(), ['u2', 'u3']);
  assert.equal(card.steps[0].body.ownerId, 'u1');
  assert.equal(card.steps[0].body.financialYear, '$fy:targetDate');
  assertAllowed(card);
});

test('planner: questions about approving are still answered as questions', async () => {
  const { res } = await ask('u1', 'show my pending approvals');
  assert.equal(res.intent, 'approvals');
  assert.ok(res.followUps.some((f) => f.query === 'approve all pending leaves'), 'offers the action as a chip');
});
