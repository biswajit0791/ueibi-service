/**
 * End-to-end engine tests against an in-memory Prisma stand-in.
 *
 * Verifies that every supported question produces a well-formed answer, and —
 * more importantly — that every goal/task query the assistant issues is
 * constrained by the caller's visibility scope, and that colleagues outside the
 * caller's reach are never recognised.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const calls = [];
const future = new Date(Date.now() + 5 * 86_400_000);
const past = new Date(Date.now() - 3 * 86_400_000);

const people = [
  { id: 'u1', name: 'Asha Manager', role: 'MANAGER', status: 'ACTIVE', department: 'Engineering', designation: 'Eng Manager', managerId: null },
  { id: 'u2', name: 'Rohit Verma', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'Developer', managerId: 'u1' },
  { id: 'u3', name: 'Anita Desai', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'QA', managerId: 'u1' },
  { id: 'u4', name: 'Zubin Outsider', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Finance', designation: 'Accountant', managerId: 'u9' },
  { id: 'u9', name: 'Farah Finance', role: 'MANAGER', status: 'ACTIVE', department: 'Finance', designation: 'Finance Manager', managerId: null },
  { id: 'u7', name: 'Chitra Chairperson', role: 'CMD', status: 'ACTIVE', department: 'Leadership', designation: 'CMD', managerId: null },
  { id: 'u8', name: 'Arun Admin', role: 'ADMIN', status: 'ACTIVE', department: 'Leadership', designation: 'Admin', managerId: 'u7' },
];

const fixtures = {
  tenantUser: people,
  goal: [{
    id: 'g1', title: 'CRM Data Migration', status: 'IN_PROGRESS', progress: 72, priority: 'high', category: 'Tech',
    dueDate: future, targetDate: null, updatedAt: past, milestones: 4, completedMilestones: 2, employeeId: 'u2',
    employee: { name: 'Rohit Verma' }, ownerManager: { name: 'Asha Manager' },
    assignments: [{ employeeId: 'u2', progress: 72, status: 'IN_PROGRESS', employee: { name: 'Rohit Verma' } }],
    tasks: [
      { id: 't1', title: 'Map legacy fields', status: 'done', dueDate: past, progress: 100, employeeId: 'u2' },
      { id: 't2', title: 'Run test import', status: 'in_progress', dueDate: past, progress: 40, employeeId: 'u2' },
    ],
  }],
  task: [{
    id: 't2', title: 'Run test import', status: 'in_progress', progress: 40, priority: 'high', dueDate: past, startDate: past,
    updatedAt: past, assigneeIds: [], employeeId: 'u2', onHoldReason: null, isDependencyOf: null, goalId: 'g1',
    goal: { id: 'g1', title: 'CRM Data Migration' }, milestones: [], sourceDependencies: [],
  }],
  taskDependency: [{ id: 'd1', title: 'API keys from IT', status: 'APPROVED', dueDate: past, dependencyType: 'pre', targetManager: { name: 'Farah Finance' }, sourceTask: { title: 'Run test import' }, requester: { name: 'Rohit Verma' } }],
  taskMilestone: [{ id: 'm1', title: 'Dry run', status: 'APPROVED', dueDate: future, progress: 20, task: { title: 'Run test import' } }],
  leaveRequest: [{ id: 'l1', employeeId: 'u2', type: 'Casual Leave', requestType: 'LEAVE', dayType: 'FULL', startDate: past, endDate: future, totalDays: 2, status: 'APPROVED', managerStatus: 'Approved', hrStatus: 'Pending', leaveType: { name: 'Casual Leave' } }],
  leaveType: [{ id: 'lt1', name: 'Casual Leave', code: 'CL', defaultDays: 12, isActive: true, allocationType: 'ANNUAL', allowNegativeBalance: false, createdAt: past }],
  policy: [{ id: 'p1', title: 'Travel Policy', category: 'HR Operations', description: 'Travel and reimbursement rules', versionString: 'v3.2', effectiveDate: past, publishedAt: past, status: 'PUBLISHED' }],
  policyAssignment: [{ status: 'PENDING', dueAt: future, signedAt: null, policy: { id: 'p1', title: 'Travel Policy', category: 'HR Operations' } }],
  employeeOnboarding: [{ id: 'o1', employeeId: 'u3', overallStatus: 'IN_PROGRESS', progressPercent: 50, completedTasksCount: 3, totalTasksCount: 6, joiningDate: past, tasks: [{ title: 'IT setup', status: 'PENDING', responsibleLabel: 'IT' }] }],
  exitDetails: [],
  exitTask: [],
  performanceReview: [{ employeeId: 'u2', status: 'DRAFT', dueDate: future, selfSubmittedAt: null, managerSubmittedAt: null, hrSignoffStatus: 'PENDING_RELEASE', resultsSharedAt: null, cycle: { name: 'H2 2026', status: 'ACTIVE', endDate: future } }],
  notification: [{ title: 'Goal approved', body: 'CRM Data Migration was approved', createdAt: past, type: 'goal_update' }],
};

function model(name) {
  const rows = () => fixtures[name] || [];
  const record = (op, args) => calls.push({ model: name, op, args });
  return {
    findMany: async (args = {}) => { record('findMany', args); return rows().slice(0, args.take ?? 100); },
    findFirst: async (args = {}) => { record('findFirst', args); return rows()[0] ?? null; },
    findUnique: async (args = {}) => { record('findUnique', args); return name === 'wfhPolicy' ? { isEnabled: true, annualDays: 15, requiresApproval: true } : rows()[0] ?? null; },
    count: async (args = {}) => { record('count', args); return rows().length; },
    groupBy: async (args = {}) => { record('groupBy', args); return [{ employeeId: 'u2', _count: { _all: 3 } }]; },
    create: async ({ data } = {}) => ({ id: 'new', ...data }),
    update: async ({ data } = {}) => ({ ...data }),
    upsert: async ({ create } = {}) => ({ id: 'new', ...create }),
  };
}
const cache = {};
globalThis.prisma = new Proxy(cache, { get: (t, k) => (typeof k === 'string' && !k.startsWith('$') ? (t[k] ||= model(k)) : t[k]) });

let answer;
let summary;
let insights;
before(async () => {
  ({ answer, summary, insights } = await import('../../src/modules/kconnect/engine.js'));
  // Run with the learning loop live (in-memory) so routing + scoping are verified with it on.
  const { _setAdapter, memoryAdapter } = await import('../../src/modules/kconnect/learning/storage.js');
  _setAdapter(memoryAdapter());
});

const manager = { id: 'u1', tenantId: 't1', role: 'MANAGER', name: 'Asha Manager', department: 'Engineering' };

const QUESTIONS = [
  ['hi', 'smalltalk.greeting'],
  ["what's new", 'digest'],
  ['show my pending approvals', 'approvals'],
  ["What's the update on CRM migration project?", 'entity.detail'],
  ['status of run test import task', 'entity.detail'],
  ['show my goals', 'goal.list'],
  // Company lexicon learned from live data: leave type code + policy title words.
  ['how many CL do I have', 'leave.balance'],
  ['travel reimbursement', 'policy.find'],
  ['which goals are delayed', 'goal.list'],
  ['what is due today', 'task.list'],
  ['my overdue tasks', 'task.list'],
  ["what's blocking my work", 'task.blocked'],
  ['upcoming milestones', 'milestone.upcoming'],
  ['who in my team has high pending tasks', 'team.load'],
  ['show my team risk areas', 'team.risk'],
  ['who is on leave today', 'team.onleave'],
  ['how is Rohit doing', 'person.summary'],
  ['my leave balance', 'leave.balance'],
  ['status of my leave request', 'leave.requests'],
  ['how do i apply for wfh', 'leave.apply'],
  ['new joiners status', 'onboarding'],
  ['exit status', 'exit'],
  ['my appraisal status', 'appraisal'],
  ["who hasn't submitted self appraisal", 'appraisal.pendingSelf'],
  ['show me travel policy', 'policy.find'],
  ['pending policy acceptance', 'policy.pending'],
  ["summarize this month's performance", 'insights.highlights'],
  ['delayed goals across departments', 'insights.delayedByDept'],
  ['show sales target progress', 'comingsoon'],
  ['what can you do', 'help'],
  ['asdfgh qwerty', 'fallback'],
  // Analytics
  ['how many ongoing projects are in progress', 'project.portfolio'],
  ['which projects will be delivered next week', 'project.delivery'],
  ['which projects will slip', 'project.forecast'],
  ['which team member is performing better', 'team.performance'],
  ['who is performing poor', 'team.performance'],
  ['how is Rohit performing', 'team.performance'],
  ['how am I performing', 'team.performance'],
  ['in next 15 days which team member will be free for new work', 'team.availability'],
  ['when will Rohit be free', 'team.availability'],
];

for (const [text, intent] of QUESTIONS) {
  test(`answers "${text}"`, async () => {
    const res = await answer({ user: manager, text, tzOffset: -330 });
    assert.equal(res.degraded, undefined, `degraded: ${res.reply}`);
    assert.equal(res.intent, intent);
    assert.equal(typeof res.reply, 'string');
    assert.ok(res.reply.length > 5);
    assert.ok(Array.isArray(res.cards) && Array.isArray(res.followUps));
    for (const card of res.cards) assert.ok(card.type, 'card has a type');
    assert.ok(res.meta.tookMs >= 0);
  });
}

test('every goal and task query is constrained by the caller scope', async () => {
  calls.length = 0;
  for (const [text] of QUESTIONS) await answer({ user: manager, text, tzOffset: -330 });
  const scoped = calls.filter((c) => ['goal', 'task'].includes(c.model) && c.op !== 'groupBy' && c.args?.where);
  assert.ok(scoped.length > 20);
  for (const c of scoped) {
    const where = JSON.stringify(c.args.where);
    // visibleTaskWhere / goal scope for a manager always narrows by people.
    assert.ok(where.includes('"t1"'), `${c.model}.${c.op} missing tenant: ${where}`);
    if (c.model === 'goal') assert.ok(where.includes('"ownerManagerId":"u1"'), `goal query not scoped: ${where}`);
    if (c.model === 'task' && !where.includes('"id":{"in"')) {
      assert.ok(where.includes('isPrivate') || where.includes('"employeeId":"u1"'), `task query not scoped: ${where}`);
    }
  }
});

test('colleagues outside the caller reach are not recognised', async () => {
  const res = await answer({ user: manager, text: 'how is Zubin doing', tzOffset: -330 });
  assert.notEqual(res.intent, 'person.summary');
  const res2 = await answer({ user: manager, text: 'leave balance', refs: [{ type: 'person', id: 'u4' }], tzOffset: -330 });
  assert.ok(!res2.reply.includes('Zubin'));
});

test('an employee cannot see team views', async () => {
  const employee = { id: 'u2', tenantId: 't1', role: 'EMPLOYEE', name: 'Rohit Verma', department: 'Engineering' };
  const res = await answer({ user: employee, text: 'who in my team has high pending tasks', tzOffset: -330 });
  assert.equal(res.cards[0].type, 'notice');
  assert.equal(res.cards[0].tone, 'lock');
});

test('summary returns badge counts and categories', async () => {
  const res = await summary({ user: manager, tzOffset: -330 });
  assert.equal(res.firstName, 'Asha');
  assert.equal(typeof res.counts.attention, 'number');
  assert.ok(res.categories.length >= 5);
});

test('analytics answers carry real cards', async () => {
  const perf = await answer({ user: manager, text: 'who is performing best in my team', tzOffset: -330 });
  assert.equal(perf.cards[0].type, 'table');
  assert.ok(perf.cards[0].rows.every((r) => typeof r.score === 'number'));
  const free = await answer({ user: manager, text: 'who will be free in the next 15 days', tzOffset: -330 });
  assert.equal(free.cards[0].type, 'table');
  assert.match(free.reply, /next 15 days/);
  const port = await answer({ user: manager, text: 'how many ongoing projects', tzOffset: -330 });
  assert.equal(port.cards[0].type, 'stats');
  const detail = await answer({ user: manager, text: "What's the update on CRM migration project?", tzOffset: -330 });
  assert.ok(detail.cards[0].fields.some((f) => f.label === 'Forecast'), 'goal detail includes a delivery forecast');
});

test('an employee gets their own numbers but never team rankings or availability', async () => {
  const employee = { id: 'u2', tenantId: 't1', role: 'EMPLOYEE', name: 'Rohit Verma', department: 'Engineering' };
  for (const text of ['who is performing poor', 'which team member will be free in next 15 days']) {
    const res = await answer({ user: employee, text, tzOffset: -330 });
    assert.equal(res.cards[0].tone, 'lock', text);
  }
  const self = await answer({ user: employee, text: 'how am I performing', tzOffset: -330 });
  assert.equal(self.cards[0].type, 'stats');
});

test('rank ceiling: an admin never sees the CMD through the assistant', async () => {
  const { getScope, _clearScopeCaches } = await import('../../src/modules/kconnect/data/scope.js');
  _clearScopeCaches();
  const admin = { id: 'u8', tenantId: 't1', role: 'ADMIN', name: 'Arun Admin', department: 'Leadership' };
  const scope = await getScope(admin);
  assert.ok(scope.above.has('u7'));
  assert.ok(!scope.team.has('u7'));
  assert.ok(JSON.stringify(scope.goalWhere).includes('"notIn":["u7"]'));
  assert.ok(JSON.stringify(scope.taskWhere).includes('"notIn":["u7"]'));
  const res = await answer({ user: admin, text: 'how is Chitra performing', tzOffset: -330 });
  assert.ok(!res.reply.includes('Chitra'), res.reply);
  const cmd = await getScope({ id: 'u7', tenantId: 't1', role: 'CMD', name: 'Chitra Chairperson' });
  assert.ok(cmd.team.has('u8'), 'seniors still see juniors');
});

test('learning insights are open to everyone but filtered by rank', async () => {
  const { storage } = await import('../../src/modules/kconnect/learning/storage.js');
  await storage().writeLessons([
    { tenantId: 't1', feature: 'w:sprint', intent: 'task.list', weight: 3, voters: ['a', 'b'], minRank: 40 },
    { tenantId: 't1', feature: 'w:acquisition', intent: 'goal.list', weight: 3, voters: ['c', 'd'], minRank: 95 },
  ]);
  const employee = { id: 'u2', tenantId: 't1', role: 'EMPLOYEE', name: 'Rohit Verma', department: 'Engineering' };
  const mine = await insights({ user: employee, tzOffset: -330 });
  const words = mine.learnedWords.map((w) => w.word);
  assert.ok(words.includes('sprint'));
  assert.ok(!words.includes('acquisition'), 'a word only the CMD taught is hidden from employees');
  assert.equal(mine.totals, null);
  assert.equal(mine.viewer.canReset, false);
  assert.deepEqual(mine.unansweredWords, []);
  assert.ok(mine.knowledge && Array.isArray(mine.knowledge.topics));
  const cmdView = await insights({ user: { id: 'u7', tenantId: 't1', role: 'CMD', name: 'Chitra' }, tzOffset: -330 });
  assert.ok(cmdView.learnedWords.some((w) => w.word === 'acquisition'));
  assert.equal(cmdView.viewer.canReset, true);
});
