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
  const [T, G, L] = await Promise.all([
    import('../../src/validations/task.schema.js'),
    import('../../src/validations/goal.schema.js'),
    import('../../src/validations/leave.schema.js'),
  ]);
  schemas = { T, G, L };
});

function validatorFor(method, p) {
  const { T, G, L } = schemas;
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
      if (s.optional && !Object.keys(body).length) continue;
      const v = validatorFor(s.method, s.path);
      assert.ok(v, `${s.method} ${s.path} has no validator mapping in this test`);
      const r = v(body);
      assert.ok(r.success, `"${text}" → ${s.method} ${s.path} ${JSON.stringify(body)} is now rejected: ${JSON.stringify(r.error?.issues?.map((i) => `${i.path.join('.')}: ${i.message}`))}`);
      checked += 1;
    }
  }
  assert.ok(checked >= 13);
});
