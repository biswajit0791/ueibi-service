/**
 * K-Connect self-service: apply for / withdraw leave, guided self-appraisal,
 * peer feedback, policy acceptance, comments, notifications — against an
 * in-memory Prisma stand-in.
 *
 * Pins down that each card previews the owning module's rules (so people see
 * a refusal coming before they confirm), refuses what chat can't do safely
 * (documents, locked reviews, unopened periods), and never leaks people.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { detectCommand } from '../../src/modules/kconnect/actions/detect.js';
import { parseRange } from '../../src/modules/kconnect/actions/dates.js';
import { makeClock } from '../../src/modules/kconnect/lib/clock.js';

// Friday 11 Dec 2026, 11:30 IST.
const clock = makeClock(-330, new Date('2026-12-11T06:00:00Z'));

/* ───────────────────────── parsing ───────────────────────── */

test('ranges: day spans, weekday spans, counted working days, weeks', () => {
  const r = (t) => { const x = parseRange(t, clock); return x && [x.start, x.end]; };
  assert.deepEqual(r('15-17 dec'), ['2026-12-15', '2026-12-17']);
  assert.deepEqual(r('from 15 dec to 17 dec'), ['2026-12-15', '2026-12-17']);
  assert.deepEqual(r('monday to wednesday'), ['2026-12-14', '2026-12-16']);
  assert.deepEqual(r('friday to monday'), ['2026-12-18', '2026-12-21']);
  assert.deepEqual(r('for 3 days from monday'), ['2026-12-14', '2026-12-16']);
  assert.deepEqual(r('for 2 days'), ['2026-12-14', '2026-12-15']); // tomorrow is Saturday → Monday
  assert.deepEqual(r('next week'), ['2026-12-14', '2026-12-18']);
  assert.deepEqual(r('from 28 dec till 2 jan'), ['2026-12-28', '2027-01-02']);
  assert.deepEqual(r('tomorrow'), ['2026-12-12', '2026-12-12']);
  assert.equal(parseRange('no dates here', clock), null);
});

test('commands: self-service verbs, and questions stay questions', () => {
  const v = (t) => detectCommand(t, clock)?.verb ?? null;
  for (const [q, verb] of [
    ['apply for casual leave from 15 dec to 17 dec', 'leave'],
    ['I need sick leave today', 'leave'],
    ['wfh tomorrow', 'leave'],
    ['mark me on leave tomorrow', 'leave'],
    ["I'll be out of office next week", 'leave'],
    ['take tomorrow off', 'leave'],
    ['withdraw my wfh request', 'cancelleave'],
    ['submit my self appraisal', 'selfappraisal'],
    ['rate myself', 'selfappraisal'],
    ['give feedback to Anita', 'givefeedback'],
    ['accept the leave policy', 'sign'],
    ['mark all notifications as read', 'readall'],
    ['comment on the KYC task: waiting for vendor', 'comment'],
    ['approve all pending leaves', 'approve'],
    ['add Karthik to the CRM goal', 'add'],
  ]) assert.equal(v(q), verb, q);
  for (const q of ['how do i apply for leave', 'show my leave balance', 'leave policy', 'i want the report off my plate', 'what is my appraisal status']) {
    assert.equal(v(q), null, q);
  }
});

/* ───────────────────────── planner ───────────────────────── */

const soon = new Date(Date.now() + 4 * 86_400_000);
const people = [
  { id: 'u1', name: 'Asha Manager', role: 'MANAGER', status: 'ACTIVE', department: 'Engineering', designation: 'Eng Manager', managerId: null },
  { id: 'u2', name: 'Rohit Verma', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'Developer', managerId: 'u1' },
  { id: 'u3', name: 'Anita Desai', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'QA', managerId: 'u1' },
  { id: 'u5', name: 'Kiran Outsider', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Finance', designation: 'Accountant', managerId: 'u9' },
  { id: 'u9', name: 'Farah Finance', role: 'MANAGER', status: 'ACTIVE', department: 'Finance', designation: 'Finance Manager', managerId: null },
];
const base = () => ({
  tenantUser: people,
  leaveRequest: [],
  performanceReview: [{ id: 'rev00001', status: 'DRAFT', selfSubmittedAt: null, hrSignoffStatus: 'PENDING', selfAccomplishments: null, selfWeaknesses: null, selfRating: null, dueDate: soon, cycle: { id: 'cyc00001', name: 'Annual FY 2026-27', frequency: 'ANNUAL', startDate: new Date('2026-04-01'), endDate: soon, status: 'ACTIVE' }, scores: [{ parameterId: 'par00002', selfScore: 3 }] }],
  appraisalParameter: [{ id: 'par00001', name: 'Technical Skills' }, { id: 'par00002', name: 'Teamwork' }],
  peerNomination: [{ id: 'nom00001', revieweeId: 'u5', reviewerId: 'u2', status: 'PENDING', cycle: { name: 'Annual FY 2026-27' } }],
  policyAssignment: [{ status: 'PENDING', dueAt: soon, policyVersion: 2, policyVersionLabel: 'v2.0', policy: { id: 'pol00001', title: 'Leave & Attendance Policy' } }],
  notification: [{ id: 'n1', isRead: false }, { id: 'n2', isRead: false }],
  task: [{ id: 'task0001', title: 'Run test import', status: 'done', progress: 100, dueDate: soon, actualCompletionDate: new Date(), employeeId: 'u2', assigneeIds: ['u2'], updatedAt: new Date(), goalId: null }],
  goal: [],
});
let fixtures = base();
const calls = [];
function model(name) {
  const rows = () => fixtures[name] || [];
  return {
    findMany: async (args = {}) => { calls.push({ model: name, op: 'findMany', args }); return rows().slice(0, args.take ?? 100); },
    findFirst: async (args = {}) => { calls.push({ model: name, op: 'findFirst', args }); return rows()[0] ?? null; },
    findUnique: async () => rows()[0] ?? null,
    count: async (args = {}) => { calls.push({ model: name, op: 'count', args }); return rows().length; },
    groupBy: async () => [],
    create: async () => { throw new Error('K-Connect must never write'); },
    update: async () => { throw new Error('K-Connect must never write'); },
    upsert: async ({ create } = {}) => ({ id: 'new', ...create }),
  };
}
globalThis.prisma = new Proxy({}, { get: (t, k) => (typeof k === 'string' && !k.startsWith('$') ? (t[k] ||= model(k)) : t[k]) });

let balances;
const freshBalances = () => ({
  leaveTypes: [
    { id: 'lt000001', name: 'Casual Leave', code: 'CL', remaining: 2, allowHalfDay: true, allowNegativeBalance: false, maxConsecutiveDays: null, minNoticeDays: 0, requiresDocument: false },
    { id: 'lt000002', name: 'Sick Leave', code: 'SL', remaining: 6, allowHalfDay: false, allowNegativeBalance: false, maxConsecutiveDays: null, minNoticeDays: 0, requiresDocument: true, documentRequiredAfterDays: 3 },
    { id: 'lt000003', name: 'Earned Leave', code: 'EL', remaining: 10, allowHalfDay: true, allowNegativeBalance: false, maxConsecutiveDays: 10, minNoticeDays: 7, requiresDocument: false },
  ],
  wfh: { isEnabled: true, remaining: 20, maxConsecutiveDays: 5 },
});

let answer;
before(async () => {
  process.env.KCONNECT_LEARNING = 'false';
  ({ answer } = await import('../../src/modules/kconnect/engine.js'));
  const { leaveService } = await import('../../src/services/leave.service.js');
  leaveService.getBalances = async () => balances;
});
beforeEach(() => { fixtures = base(); balances = freshBalances(); });

const user = (id) => ({ ...people.find((p) => p.id === id), tenantId: 'ten1' });
const ask = async (id, text) => {
  calls.length = 0;
  const res = await answer({ user: user(id), text, tzOffset: -330 });
  const card = res.cards?.find((c) => c.type === 'action');
  const v = card ? Object.fromEntries((card.fields || []).map((f) => [f.key, f.value])) : {};
  return { res, card, v };
};

test('leave: dates, type, reason and approver are prefilled; balance is previewed', async () => {
  const { res, card, v } = await ask('u2', 'apply for earned leave from 21 dec to 23 dec for a family function');
  assert.equal(res.intent, 'action.leave.apply');
  assert.deepEqual([v.leaveType, v.start, v.end, v.dayType, v.reason], ['lt000003', '2026-12-21', '2026-12-23', 'FULL', 'Family function']);
  assert.match(res.reply, /3 working days/);
  assert.match(res.reply, /7\*\* Earned Leave left/);
  assert.match(res.reply, /Asha Manager/);
  assert.deepEqual(card.steps[0], { method: 'POST', path: '/leaves', body: { requestType: 'LEAVE', leaveTypeId: '$leaveType', startDate: '$start', endDate: '$end', dayType: '$dayType', reason: '$reason' } });
  assert.deepEqual(card.warnings, []);
});

test('leave: the rules the server enforces show up as warnings first', async () => {
  const short = await ask('u2', 'apply for casual leave from 15 dec to 17 dec');
  assert.ok(short.card.warnings.some((w) => /Not enough Casual Leave/.test(w) && /Earned Leave/.test(w)), short.card.warnings.join(' | '));
  const notice = await ask('u2', 'apply for earned leave on monday');
  assert.ok(notice.card.warnings.some((w) => /7 days' notice/.test(w)));
  fixtures.leaveRequest = [{ startDate: new Date('2026-12-15T00:00:00Z'), endDate: new Date('2026-12-15T00:00:00Z'), requestType: 'LEAVE', status: 'PENDING', leaveType: { name: 'Casual Leave' } }];
  const clash = await ask('u2', 'apply for earned leave on 15 dec');
  assert.ok(clash.card.warnings.some((w) => /already have/.test(w)));
});

test('leave: a reason that implies sick leave picks it; documents send you to the screen', async () => {
  const sick = await ask('u2', 'I need leave tomorrow because of fever');
  assert.equal(sick.v.leaveType, 'lt000002');
  assert.equal(sick.card.fields.find((f) => f.key === 'dayType').options.length, 1, 'no half day for this type');
  const doc = await ask('u2', 'apply for sick leave from 14 dec to 16 dec');
  assert.equal(doc.card, undefined);
  assert.match(doc.res.reply, /supporting document/);
});

test('leave: WFH and half days', async () => {
  const wfh = await ask('u2', 'wfh tomorrow for a plumber visit');
  assert.equal(wfh.card.steps[0].body.requestType, 'WFH');
  assert.equal(wfh.v.leaveType, undefined);
  const half = await ask('u2', 'request a half day tomorrow afternoon for a bank visit');
  assert.equal(half.v.dayType, 'SECOND_HALF');
  assert.equal(half.v.start, half.v.end);
});

test('leave: a manager sees which reports are away; an employee never sees colleagues', async () => {
  fixtures.leaveRequest = [{ employeeId: 'u3', startDate: new Date('2026-12-21T00:00:00Z'), endDate: new Date('2026-12-22T00:00:00Z'), requestType: 'LEAVE', status: 'APPROVED' }];
  const mgr = await ask('u1', 'apply for earned leave from 21 dec to 22 dec for travel');
  assert.match(mgr.res.reply, /Anita/);
  const emp = await ask('u2', 'apply for earned leave from 21 dec to 22 dec for travel');
  assert.doesNotMatch(emp.res.reply, /Anita/);
  assert.ok(!calls.some((c) => c.model === 'leaveRequest' && c.args.where?.employeeId?.in), 'no team query for someone without reports');
});

test('withdraw: only pending requests; approved ones point to the manager', async () => {
  fixtures.leaveRequest = [{ id: 'leave0001', startDate: soon, endDate: soon, totalDays: 1, status: 'PENDING', requestType: 'LEAVE', leaveType: { name: 'Casual Leave' } }];
  const { card } = await ask('u2', 'withdraw my leave request');
  assert.equal(card.items[0].steps[0].path, '/leaves/leave0001/cancel');
  fixtures.leaveRequest = [{ id: 'leave0002', startDate: soon, endDate: soon, totalDays: 1, status: 'APPROVED', requestType: 'LEAVE', leaveType: { name: 'Casual Leave' } }];
  const approved = await ask('u2', 'cancel my leave');
  assert.equal(approved.card, undefined);
  assert.match(approved.res.reply, /already approved.*Asha Manager/);
});

test('self-appraisal: one rating per parameter, prior scores kept, evidence drafted', async () => {
  const { res, card, v } = await ask('u2', 'submit my self appraisal');
  assert.equal(res.intent, 'action.appraisal.self');
  assert.equal(card.fields.filter((f) => f.type === 'rating').length, 2);
  assert.equal(v.p1, 3, 'keeps the score already saved');
  assert.match(v.acc, /Completed 1 task/);
  assert.equal(v.submit, true);
  assert.deepEqual(card.steps[0].body.scores, [{ parameterId: 'par00001', selfScore: '$num:p0' }, { parameterId: 'par00002', selfScore: '$num:p1' }]);
  assert.equal(card.steps[0].path, '/performance-reviews/rev00001/self');
  const draft = await ask('u2', 'start my self appraisal');
  assert.equal(draft.v.submit, false);
  assert.equal(draft.card.confirmLabel, 'Save draft');
});

test('self-appraisal: locked reviews and unopened periods get no card', async () => {
  fixtures.performanceReview[0].status = 'MANAGER_REVIEWED';
  fixtures.performanceReview[0].selfSubmittedAt = new Date();
  const locked = await ask('u2', 'update my self appraisal');
  assert.equal(locked.card, undefined);
  fixtures = base();
  fixtures.performanceReview[0].cycle = { ...fixtures.performanceReview[0].cycle, name: 'Q3', frequency: 'QUARTERLY', endDate: new Date(Date.now() + 20 * 86_400_000) };
  const early = await ask('u2', 'submit my self appraisal');
  assert.equal(early.card, undefined);
  assert.match(early.res.reply, /opens on/);
});

test('peer feedback: names are matched only against people who asked you', async () => {
  // Kiran (another department) asked Rohit for feedback — reachable through the nomination…
  const { card } = await ask('u2', 'give feedback to Kiran: very clear month-end reports');
  assert.equal(card.steps[0].path, '/peer-nominations/nom00001/feedback');
  assert.equal(card.fields.find((f) => f.key === 'strengths').value, 'Very clear month-end reports');
  // …and a request for someone who didn't ask goes to the one pending request, never confirming anyone else.
  fixtures.peerNomination.push({ id: 'nom00002', revieweeId: 'u3', reviewerId: 'u2', status: 'PENDING', cycle: null });
  const other = await ask('u2', 'give feedback to Farah');
  assert.equal(other.card, undefined);
  assert.doesNotMatch(JSON.stringify(other.res), /Farah/);
  const leaders = await ask('u2', 'submit feedback to leadership about the parking situation');
  assert.equal(leaders.card.kind, 'cxo.send');
});

test('policy: an explicit read-and-agree tick; several pending → pick one', async () => {
  const { card, v } = await ask('u2', 'accept the leave policy');
  assert.equal(v.ack, false);
  assert.equal(card.fields[0].required, true);
  assert.deepEqual(card.steps[0], { method: 'POST', path: '/policies/pol00001/sign', body: { acknowledged: '$ack' } });
  fixtures.policyAssignment.push({ status: 'OVERDUE', dueAt: null, policyVersion: 1, policy: { id: 'pol00002', title: 'Code of Conduct' } });
  const many = await ask('u2', 'accept all my policies');
  assert.equal(many.card, undefined);
  assert.equal(many.res.followUps.length, 2);
});

test('comments and notifications', async () => {
  const c = await ask('u2', 'comment on run test import: waiting for the vendor file');
  assert.deepEqual(c.card.steps[0], { method: 'POST', path: '/tasks/task0001/comments', body: { comment: '$comment' } });
  assert.equal(c.v.comment, 'Waiting for the vendor file');
  const n = await ask('u2', 'mark all notifications as read');
  assert.match(n.res.reply, /2 unread notifications/);
  fixtures.notification = [];
  const none = await ask('u2', 'clear my notifications');
  assert.equal(none.card, undefined);
});
