/**
 * K-Connect ↔ rest-of-platform contract.
 *
 * Other modules change every day and new ones keep arriving. K-Connect reads
 * their data and sends people's confirmed changes to their endpoints, so this
 * test fails the moment something it relies on moves:
 *   - a new route file (module) that K-Connect hasn't classified,
 *   - an action endpoint that was renamed or removed,
 *   - a status, role list or database field K-Connect hard-codes,
 *   - a validation rule that would now reject what K-Connect sends.
 *
 * When it fails, follow AGENTS.md → "Keeping K-Connect in sync".
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');

const { MODULE_COVERAGE, ACTION_ENDPOINTS, SCHEMA_DEPENDENCIES } = await import('../../src/modules/kconnect/coverage.js');
const STATUSES = new Set(['actions', 'answers', 'partial', 'todo', 'dependency', 'not-applicable']);

test('contract: every module (route file) is classified in kconnect/coverage.js', () => {
  const files = readdirSync(path.join(root, 'src/routes')).filter((f) => f.endsWith('.routes.js'));
  const missing = files.filter((f) => !MODULE_COVERAGE[f]);
  assert.deepEqual(missing, [], `New module(s) ${missing.join(', ')}: add them to src/modules/kconnect/coverage.js `
    + "(status 'todo' if K-Connect should support them later, 'not-applicable' if nobody would ask about them). See AGENTS.md.");
  const stale = Object.keys(MODULE_COVERAGE).filter((f) => !files.includes(f));
  assert.deepEqual(stale, [], `Removed module(s) ${stale.join(', ')}: remove them from coverage.js and any K-Connect resolver using them.`);
  for (const [f, c] of Object.entries(MODULE_COVERAGE)) assert.ok(STATUSES.has(c.status), `${f}: unknown status ${c.status}`);
});

test('contract: every endpoint chat actions call is still registered with the same method', () => {
  for (const [method, route, file] of ACTION_ENDPOINTS) {
    const src = read(`src/routes/${file}`);
    const re = new RegExp(`router\\.${method.toLowerCase()}\\(\\s*['"]${route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`);
    assert.match(src, re, `${method} ${route} is no longer in src/routes/${file} — update kconnect/actions/plan.js, coverage.js and the client allowlist (ueibi-new/src/modules/kconnect/actions.js).`);
  }
});

test('contract: the roles K-Connect routes leave approvals by still match the leave routes', async () => {
  const { HR_ROLES, ELEVATED_ROLES } = await import('../../src/lib/roles.js');
  const src = read('src/routes/leave.routes.js');
  const list = (name) => JSON.parse(src.match(new RegExp(`const ${name} = (\\[[^\\]]*\\])`))[1].replace(/'/g, '"'));
  const hrRoles = list('hrRoles');
  const managerRoles = list('managerRoles');
  // scope.isHr → /leaves/:id/admin/*, everyone else who leads people → /leaves/:id/manager/*
  for (const r of HR_ROLES) assert.ok(hrRoles.includes(r), `${r} is HR in lib/roles.js but can't use /leaves/:id/admin/* — fix kconnect/actions/plan.js leaveItems()`);
  assert.ok(managerRoles.includes('MANAGER'), 'managers can no longer use /leaves/:id/manager/* — fix kconnect/actions/plan.js leaveItems()');
  assert.ok(ELEVATED_ROLES.length > 0);
});

test('contract: statuses K-Connect hard-codes still exist', async () => {
  const { TASK_STATUSES, GOAL_STATUSES } = await import('../../src/lib/workflowStatus.js');
  const { OPEN_TASK_STATUSES, CLOSED_GOAL_STATUSES } = await import('../../src/modules/kconnect/lib/format.js');
  const { TASK_STATUS_OPTIONS, GOAL_STAGES } = await import('../../src/modules/kconnect/actions/plan.js');
  for (const s of [...OPEN_TASK_STATUSES, ...TASK_STATUS_OPTIONS.map((o) => o.value)]) {
    assert.ok(TASK_STATUSES.includes(s), `task status '${s}' used by K-Connect is gone from lib/workflowStatus.js`);
  }
  // Goal statuses live partly in workflowStatus.js and partly in the schema comment / controllers.
  const goalComment = read('prisma/schema.prisma').match(/model Goal \{[\s\S]*?\n\s+status\s+String[^\n]*\/\/([^\n]*)/)[1];
  const known = new Set([...GOAL_STATUSES, ...goalComment.split('|').map((s) => s.trim())]);
  const LEGACY = new Set(['SUBMITTED']);
  for (const s of [...Object.keys(GOAL_STAGES), ...CLOSED_GOAL_STATUSES]) {
    if (!LEGACY.has(s)) assert.ok(known.has(s), `goal status '${s}' used by K-Connect is no longer a known goal status`);
  }
  assert.match(read('src/services/taskReview.service.js'), /SUBMITTED:\s*'SUBMITTED'/, "task review status 'SUBMITTED' changed — update kconnect/actions/plan.js reviewItems()");
});

test('contract: database fields K-Connect reads still exist', () => {
  const schema = read('prisma/schema.prisma');
  for (const [model, fields] of Object.entries(SCHEMA_DEPENDENCIES)) {
    const block = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`));
    assert.ok(block, `model ${model} is gone from prisma/schema.prisma`);
    const names = new Set(block[1].split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean));
    for (const f of fields) assert.ok(names.has(f), `${model}.${f} is gone — update the K-Connect resolvers/planner that select it`);
  }
});

/* ── what K-Connect sends must still pass each endpoint's own validation ── */

const soon = new Date(Date.now() + 4 * 86_400_000);
const people = [
  { id: 'u1', name: 'Asha Manager', role: 'MANAGER', status: 'ACTIVE', department: 'Engineering', designation: 'Eng Manager', managerId: null },
  { id: 'u2', name: 'Rohit Verma', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'Developer', managerId: 'u1' },
  { id: 'u3', name: 'Anita Desai', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'QA', managerId: 'u1' },
  { id: 'u7', name: 'Chitra Chairperson', role: 'CMD', status: 'ACTIVE', department: 'Leadership', designation: 'CMD', managerId: null },
];
const fixtures = {
  tenantUser: people,
  leaveRequest: [{ id: 'leave0001', employeeId: 'u2', type: 'Casual Leave', requestType: 'LEAVE', startDate: soon, endDate: soon, totalDays: 1, status: 'PENDING', managerStatus: 'Pending', hrStatus: 'Pending', leaveType: { name: 'Casual Leave' } }],
  goal: [{ id: 'goal0001', title: 'CRM Data Migration', status: 'PENDING_APPROVAL', priority: 'high', dueDate: soon, targetDate: soon, employeeId: 'u2', updatedAt: soon, assignments: [{ employeeId: 'u2' }] }],
  userCapability: [{ title: 'Chairperson', createdAt: soon, user: { id: 'u7', name: 'Chitra Chairperson', role: 'CMD', designation: 'CMD', department: 'Leadership' } }],
  performanceReview: [{ id: 'rev00001', status: 'DRAFT', selfSubmittedAt: null, hrSignoffStatus: 'PENDING', selfAccomplishments: null, selfWeaknesses: null, selfRating: null, dueDate: soon, cycle: { id: 'cyc00001', name: 'Annual FY 2026-27', frequency: 'ANNUAL', startDate: new Date('2026-04-01'), endDate: soon, status: 'ACTIVE' }, scores: [] }],
  appraisalParameter: [{ id: 'par00001', name: 'Technical Skills' }, { id: 'par00002', name: 'Teamwork' }],
  peerNomination: [{ id: 'nom00001', revieweeId: 'u3', reviewerId: 'u2', status: 'PENDING', cycle: { name: 'Annual FY 2026-27' } }],
  policyAssignment: [{ status: 'PENDING', dueAt: soon, policyVersion: 1, policyVersionLabel: 'v1.0', policy: { id: 'pol00001', title: 'Leave & Attendance Policy' } }],
  notification: [{ id: 'n1', isRead: false }],
  profileChangeRequest: [{ id: 'pcr00001', employeeId: 'u2', sectionLabel: 'Bank details', section: 'bank', action: 'UPDATE', submittedAt: soon, assignedApproverId: 'u1', delegatedToId: null }],
  task: [{ id: 'task0001', title: 'Run test import', status: 'in_progress', progress: 40, priority: 'high', dueDate: soon, employeeId: 'u2', assigneeIds: ['u2'], updatedAt: soon, goalId: 'goal0001' }],
};
const model = (name) => ({
  findMany: async (a = {}) => (fixtures[name] || []).slice(0, a.take ?? 100),
  findFirst: async () => (fixtures[name] || [])[0] ?? null,
  findUnique: async () => (fixtures[name] || [])[0] ?? null,
  count: async () => (fixtures[name] || []).length,
  groupBy: async () => [],
  upsert: async ({ create } = {}) => ({ id: 'new', ...create }),
});
const cache = {};
globalThis.prisma = new Proxy(cache, { get: (t, k) => (typeof k === 'string' && !k.startsWith('$') ? (t[k] ||= model(k)) : t[k]) });

/** Same token rules as the browser (ueibi-new/src/modules/kconnect/actions.js resolveBody). */
function fill(template, values, fields) {
  const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));
  const empty = (v) => v == null || v === '' || (Array.isArray(v) && !v.length);
  const OMIT = Symbol('omit');
  const val = (k) => (empty(values[k]) || (byKey[k]?.initial !== undefined && JSON.stringify(values[k]) === JSON.stringify(byKey[k].initial)) ? OMIT : values[k]);
  const tok = (s) => {
    let m;
    if ((m = s.match(/^\$!(\w+)$/))) return empty(values[m[1]]);
    if ((m = s.match(/^\$num:(\w+)$/))) { const x = val(m[1]); return x === OMIT ? OMIT : Number(x); }
    if ((m = s.match(/^\$iso:(\w+)$/))) { const x = val(m[1]); return x === OMIT ? OMIT : new Date(x).toISOString(); }
    if ((m = s.match(/^\$fy:(\w+)$/))) { const [y, mo] = String(values[m[1]]).split('-').map(Number); return mo >= 4 ? `FY ${y}-${String(y + 1).slice(-2)}` : `FY ${y - 1}-${String(y).slice(-2)}`; }
    if ((m = s.match(/^\$(\w+)\[0\]$/))) { const x = val(m[1]); return x === OMIT ? OMIT : [].concat(x)[0]; }
    if ((m = s.match(/^\$(\w+)$/))) return val(m[1]);
    return s;
  };
  const walk = (n) => {
    if (typeof n === 'string') return n.startsWith('$') ? tok(n) : n;
    if (Array.isArray(n)) { const out = n.flatMap((x) => { const r = walk(x); return r === OMIT ? [] : [].concat(r); }); return out.length ? out : OMIT; }
    if (n && typeof n === 'object') return Object.fromEntries(Object.entries(n).map(([k, v]) => [k, walk(v)]).filter(([, v]) => v !== OMIT));
    return n;
  };
  return walk(template);
}

let answer;
let schemas;
before(async () => {
  process.env.KCONNECT_LEARNING = 'false';
  ({ answer } = await import('../../src/modules/kconnect/engine.js'));
  // Leave balances are leave.service's own computation; stub it so the in-memory DB needn't model it.
  const { leaveService } = await import('../../src/services/leave.service.js');
  leaveService.getBalances = async () => ({
    leaveTypes: [
      { id: 'lt000001', name: 'Casual Leave', code: 'CL', remaining: 8, allowHalfDay: true, allowNegativeBalance: false, maxConsecutiveDays: null, minNoticeDays: 0, requiresDocument: false },
      { id: 'lt000002', name: 'Sick Leave', code: 'SL', remaining: 6, allowHalfDay: true, allowNegativeBalance: false, maxConsecutiveDays: null, minNoticeDays: 0, requiresDocument: true, documentRequiredAfterDays: 3 },
    ],
    wfh: { isEnabled: true, remaining: 20, maxConsecutiveDays: 5 },
  });
  const [T, G, L, C, TM, A, P] = await Promise.all([
    import('../../src/validations/task.schema.js'),
    import('../../src/validations/goal.schema.js'),
    import('../../src/validations/leave.schema.js'),
    import('../../src/validations/cxo.schema.js'),
    import('../../src/validations/team.schema.js'),
    import('../../src/validations/appraisal.schema.js'),
    import('../../src/validations/policy.schema.js'),
  ]);
  schemas = { T, G, L, C, TM, A, P };
});

/** What the controllers without a zod schema check (profile.controller / profileChangeRequest / follower). */
const ok = (cond, message) => (cond ? { success: true } : { success: false, error: { issues: [{ path: [], message }] } });

function validatorFor(method, p) {
  const { T, G, L, C, TM, A, P } = schemas;
  if (method === 'POST' && p === '/leaves') return (b) => L.createLeaveRequestSchema.safeParse(b);
  if (method === 'POST' && /^\/leaves\/[^/]+\/cancel$/.test(p)) return (b) => ok(Object.keys(b).length === 0, 'cancel takes no body');
  if (method === 'PATCH' && /^\/performance-reviews\/[^/]+\/self$/.test(p)) return (b) => A.selfAssessmentSchema.safeParse(b);
  if (method === 'POST' && p === '/appraisals/submit') return (b) => A.submitSelfRatingSchema.safeParse(b);
  if (method === 'POST' && /^\/peer-nominations\/[^/]+\/feedback$/.test(p)) return (b) => A.peerFeedbackSchema.safeParse(b);
  if (method === 'POST' && /^\/policies\/[^/]+\/sign$/.test(p)) return (b) => P.signPolicySchema.safeParse(b);
  if (method === 'POST' && /^\/tasks\/[^/]+\/comments$/.test(p)) return (b) => T.createTaskCommentSchema.safeParse(b);
  if (method === 'POST' && /^\/goals\/[^/]+\/comments$/.test(p)) return (b) => G.goalCommentSchema.safeParse(b);
  if (method === 'PATCH' && p === '/notifications/read-all') return (b) => ok(Object.keys(b).length === 0, 'read-all takes no body');
  if (method === 'POST' && p === '/cxo/messages') return (b) => C.createCxoMessageSchema.safeParse(b);
  if (method === 'POST' && /^\/team\/[^/$]+\/one-on-ones$/.test(p)) return (b) => TM.oneOnOneCreateSchema.safeParse(b);
  if (method === 'POST' && /^\/team\/[^/$]+\/achievements$/.test(p)) return (b) => TM.achievementCreateSchema.safeParse(b);
  if (method === 'POST' && /^\/profile\/[^/]+\/appreciations$/.test(p)) return (b) => ok(typeof b.details === 'string' && b.details.trim(), 'details is required');
  if (/^\/profile\/change-requests\/[^/]+\/approve$/.test(p)) return (b) => ok(b.remarks === undefined || typeof b.remarks === 'string', 'remarks must be text');
  if (/^\/profile\/change-requests\/[^/]+\/reject$/.test(p)) return (b) => ok(typeof b.rejectionReason === 'string' && b.rejectionReason.trim(), 'rejectionReason is required');
  if (method === 'POST' && p === '/followers') return (b) => ok(['GOAL', 'TASK', 'CHECKPOINT'].includes(b.entityType) && typeof b.entityId === 'string' && !('userId' in b), 'entityType/entityId');
  if (/^\/leaves\/[^/]+\/(admin|manager)\/(approve|reject)$/.test(p)) {
    // The leave controllers build { action, comment } themselves from the body's comment.
    return (b) => L.approvalActionSchema.safeParse({ action: p.endsWith('approve') ? 'APPROVE' : 'REJECT', comment: b.comment });
  }
  if (p.endsWith('/activate-approve')) return (b) => G.activateApproveSchema.safeParse(b);
  if (/\/goals\/[^/]+\/(approve|hr-approve)$/.test(p)) return (b) => G.goalApproveSchema.safeParse(b);
  if (/\/goals\/[^/]+\/(reject|hr-reject)$/.test(p)) return (b) => G.goalRejectSchema.safeParse(b);
  if (method === 'POST' && p === '/goals') return (b) => G.createGoalSchema.safeParse(b);
  if (method === 'PATCH' && /^\/goals\/[^/]+$/.test(p)) return (b) => G.updateGoalSchema.safeParse(b);
  if (method === 'POST' && p === '/tasks') return (b) => T.createTaskSchema.safeParse(b);
  if (p.endsWith('/status')) return (b) => T.updateTaskStatusSchema.safeParse(b);
  if (method === 'PATCH' && /^\/tasks\/[^/]+$/.test(p)) return (b) => T.updateTaskSchema.safeParse(b);
  return null;
}

test('contract: every body chat actions send passes the endpoint\'s own validation', async () => {
  const cases = [
    ['u1', 'approve all pending leaves', {}],
    ['u7', "reject Rohit's leave", { comment: 'Release week' }],
    ['u1', 'approve all pending goals', {}],
    ['u1', 'reject all pending goals', { comment: 'Please tighten the scope' }],
    ['u1', 'mark run test import as done', {}],
    ['u1', 'set progress of run test import to 60%', {}],
    ['u1', 'push run test import by 3 days', {}],
    ['u1', 'change priority of run test import to critical', {}],
    ['u1', 'reassign run test import to Anita', {}],
    ['u1', 'create a task Prepare deck for Rohit by friday with high priority', { description: 'For the review' }],
    ['u1', 'create a goal "Ship v2" for Rohit and Anita by 31 March', {}],
    ['u7', 'extend CRM Data Migration goal by 5 days', {}],
    ['u7', 'add Anita to the CRM Data Migration goal', {}],
    ['u2', 'tell the CMD that the cafeteria needs better lunch options', {}],
    ['u2', 'send an anonymous concern to leadership about late night calls every week', {}],
    ['u1', 'schedule a 1:1 with Rohit tomorrow at 4pm about the release plan', {}],
    ['u1', 'record an achievement for Rohit: won the internal hackathon', {}],
    ['u1', 'appreciate Rohit for fixing the search bug before the release', {}],
    ['u1', 'approve all profile change requests', {}],
    ['u1', 'reject all profile change requests', { comment: 'Please attach a cancelled cheque' }],
    ['u1', 'follow the task run test import', {}],
    ['u2', 'apply for casual leave from 15 dec to 17 dec for a family function', {}],
    ['u2', 'wfh tomorrow for a plumber visit', {}],
    ['u2', 'request a half day tomorrow afternoon for a bank visit', {}],
    ['u2', 'withdraw my leave request', {}],
    ['u2', 'submit my self appraisal', { p0: 4, p1: 3.5, growth: 'Public speaking' }],
    ['u2', 'give feedback to Anita: great at catching edge cases early', { rating: 4, growth: 'Could share test plans sooner' }],
    ['u2', 'accept the leave policy', { ack: true }],
    ['u2', 'comment on run test import: waiting for the vendor file', {}],
    ['u2', 'mark all notifications as read', {}],
  ];
  let checked = 0;
  for (const [who, text, extra] of cases) {
    const res = await answer({ user: { ...people.find((p) => p.id === who), tenantId: 'ten1' }, text, tzOffset: -330 });
    const card = res.cards.find((c) => c.type === 'action');
    assert.ok(card, `"${text}" no longer produces a confirmation card: ${res.reply}`);
    const values = { ...Object.fromEntries(card.fields.map((f) => [f.key, f.value])), ...extra };
    const steps = [...(card.steps || []), ...(card.items || []).flatMap((i) => i.steps)];
    for (const s of steps) {
      const body = fill(s.body, values, card.fields);
      // Path placeholders ("/team/$participant/…") must resolve to an id, like the browser does.
      s.path = s.path.replace(/\$(\w+)/g, (_, k) => { assert.match(String(values[k] ?? ''), /^[A-Za-z0-9_-]{2,64}$/, `"${text}": path field ${k} is empty`); return values[k]; });
      if (s.optional && !Object.keys(body).length) continue;
      const v = validatorFor(s.method, s.path);
      assert.ok(v, `${s.method} ${s.path} has no validator mapping in this test`);
      const r = v(body);
      assert.ok(r.success, `"${text}" → ${s.method} ${s.path} ${JSON.stringify(body)} is now rejected: ${JSON.stringify(r.error?.issues?.map((i) => `${i.path.join('.')}: ${i.message}`))}`);
      checked += 1;
    }
  }
  assert.ok(checked >= 30);
});
