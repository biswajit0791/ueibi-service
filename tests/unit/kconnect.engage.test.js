/**
 * K-Connect engagement modules: CXO Connect, 360 feedback, 1:1s, profile
 * change requests, appreciation, achievements, following — against an
 * in-memory Prisma stand-in.
 *
 * What matters most here is privacy and scope: anonymous senders stay
 * anonymous, peer feedback stays hidden below the anonymity threshold, and
 * people only see or act on what the owning module would show them.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const soon = new Date(Date.now() + 4 * 86_400_000);
const people = [
  { id: 'u1', name: 'Asha Manager', role: 'MANAGER', status: 'ACTIVE', department: 'Engineering', designation: 'Eng Manager', managerId: null },
  { id: 'u2', name: 'Rohit Verma', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'Developer', managerId: 'u1' },
  { id: 'u3', name: 'Anita Desai', role: 'EMPLOYEE', status: 'ACTIVE', department: 'Engineering', designation: 'QA', managerId: 'u1' },
  { id: 'u7', name: 'Chitra Chairperson', role: 'CMD', status: 'ACTIVE', department: 'Leadership', designation: 'CMD', managerId: null },
];
const fixtures = {
  tenantUser: people,
  cxoMessage: [{ id: 'cxo00001', ticketNumber: 'CXO-0001', subject: 'Night shifts are exhausting', category: 'CONCERN', status: 'PENDING', isAnonymous: true, raisedById: 'u2', dueAt: soon, createdAt: new Date(), lastReplyAt: null, readByLeadershipAt: null, readByEmployeeAt: null }],
  peerNomination: [],
  userCapability: [{ title: 'Chairperson', createdAt: soon, user: { id: 'u7', name: 'Chitra Chairperson', role: 'CMD', designation: 'CMD', department: 'Leadership' } }],
  profileChangeRequest: [{ id: 'pcr00001', employeeId: 'u2', sectionLabel: 'Bank details', section: 'bank', action: 'UPDATE', submittedAt: soon, assignedApproverId: 'u1', delegatedToId: null, status: 'PENDING' }],
  achievement: [],
  trainingRecord: [],
  task: [{ id: 'task0001', title: 'Run test import', status: 'in_progress', progress: 40, priority: 'high', dueDate: soon, employeeId: 'u2', assigneeIds: ['u2'], updatedAt: soon, goalId: null }],
};
const calls = [];
function model(name) {
  const rows = () => fixtures[name] || [];
  return {
    findMany: async (args = {}) => { calls.push({ model: name, op: 'findMany', args }); return rows().slice(0, args.take ?? 100); },
    findFirst: async (args = {}) => { calls.push({ model: name, op: 'findFirst', args }); return name === 'follower' ? null : rows()[0] ?? null; },
    findUnique: async () => rows()[0] ?? null,
    count: async (args = {}) => { calls.push({ model: name, op: 'count', args }); return rows().length; },
    groupBy: async () => [],
    create: async () => { throw new Error('K-Connect must never write'); },
    update: async () => { throw new Error('K-Connect must never write'); },
    upsert: async ({ create } = {}) => ({ id: 'new', ...create }),
  };
}
const cache = {};
globalThis.prisma = new Proxy(cache, { get: (t, k) => (typeof k === 'string' && !k.startsWith('$') ? (t[k] ||= model(k)) : t[k]) });

let answer;
let detectCommand;
before(async () => {
  process.env.KCONNECT_LEARNING = 'false';
  ({ answer } = await import('../../src/modules/kconnect/engine.js'));
  ({ detectCommand } = await import('../../src/modules/kconnect/actions/detect.js'));
});

const user = (id) => ({ ...people.find((p) => p.id === id), tenantId: 'ten1' });
const ask = async (id, text) => {
  calls.length = 0;
  const res = await answer({ user: user(id), text, tzOffset: -330 });
  return { res, card: res.cards?.find((c) => c.type === 'action'), all: JSON.stringify(res) };
};

/* ───────────────────────── CXO Connect ───────────────────────── */

test('cxo: leadership sees its inbox, but an anonymous sender is never named', async () => {
  const { res, all } = await ask('u7', 'my cxo messages');
  assert.equal(res.intent, 'cxo.inbox');
  assert.match(all, /Anonymous/);
  assert.doesNotMatch(all, /Rohit/);
});

test('cxo: an employee only sees what they raised', async () => {
  await ask('u2', 'my cxo messages');
  const q = calls.find((c) => c.model === 'cxoMessage' && c.op === 'findMany');
  assert.equal(q.args.where.raisedById, 'u2');
  assert.equal(q.args.where.OR, undefined);
});

test('cxo: "tell leadership …" prepares a message; a message to a colleague points to Messages', async () => {
  const { card } = await ask('u2', 'tell leadership that we need a quiet room for calls');
  assert.equal(card.kind, 'cxo.send');
  assert.equal(card.steps[0].path, '/cxo/messages');
  assert.match(card.fields.find((f) => f.key === 'body').value, /quiet room/);
  assert.equal(card.fields.find((f) => f.key === 'anonymous').value, false);

  const anon = await ask('u2', 'send an anonymous concern to management about unfair shift rotation');
  assert.equal(anon.card.fields.find((f) => f.key === 'anonymous').value, true);
  assert.equal(anon.card.fields.find((f) => f.key === 'category').value, 'CONCERN');

  const dm = await ask('u2', 'send a message to Anita about the build');
  assert.equal(dm.card, undefined);
  assert.match(dm.res.reply, /Messages/);
});

/* ───────────────────────── 360 feedback ───────────────────────── */

test('feedback: the recipient view never names a reviewer, and follows the platform threshold', async () => {
  fixtures.peerNomination = [{ id: 'n1', reviewerId: 'u3', revieweeId: 'u2', status: 'COMPLETED', createdAt: new Date(), feedback: { id: 'f1', rating: 2, strengths: 'SECRET-STRENGTH', growthAreas: 'SECRET-GROWTH', createdAt: new Date() } }];
  try {
    const { res, all } = await ask('u2', 'show my 360 feedback');
    assert.equal(res.intent, 'feedback.mine');
    assert.doesNotMatch(all, /Anita|u3/);
    const { ANONYMITY_THRESHOLD } = await import('../../src/lib/privacy.js');
    if (ANONYMITY_THRESHOLD > 1) {
      assert.doesNotMatch(all, /SECRET/);
      assert.match(res.reply, /unlock/);
    } else {
      assert.match(all, /SECRET-STRENGTH/); // same as the Feedback screen
    }
  } finally {
    fixtures.peerNomination = [];
  }
});

test("feedback: someone else's 360 is CMD-only, like the screen", async () => {
  const mgr = await ask('u1', '360 feedback of Rohit');
  assert.equal(mgr.res.intent, 'feedback.person');
  assert.doesNotMatch(mgr.all, /Average rating/);
  assert.ok(mgr.res.cards.some((c) => c.type === 'notice'));
  const cmd = await ask('u7', '360 feedback of Rohit');
  assert.equal(cmd.res.intent, 'feedback.person');
  assert.ok(!cmd.res.cards.some((c) => c.type === 'notice'));
});

/* ───────────────────────── records & profile ───────────────────────── */

test("records: an employee can't read a colleague's achievements", async () => {
  const { res } = await ask('u2', 'achievements of Anita');
  assert.equal(res.intent, 'person.records');
  assert.ok(res.cards.some((c) => c.type === 'notice'));
  assert.ok(!calls.some((c) => c.model === 'achievement'));
});

test('profile: approvals go through the profile change-request endpoints', async () => {
  const { res, card } = await ask('u1', "approve Rohit's profile update");
  assert.equal(res.intent, 'action.profile.decide');
  assert.equal(card.items[0].steps[0].path, '/profile/change-requests/pcr00001/approve');
  assert.deepEqual(card.items[0].steps[0].body, { remarks: '$comment' });
  const rej = await ask('u1', "reject Rohit's profile update because the IFSC is wrong");
  assert.deepEqual(rej.card.items[0].steps[0].body, { rejectionReason: '$comment' });
});

test('profile: someone outside the approver roles only gets requests routed to them', async () => {
  await ask('u2', 'profile change requests to approve');
  const q = calls.find((c) => c.model === 'profileChangeRequest' && c.op === 'findMany');
  assert.ok(q, 'reads profile change requests');
  assert.deepEqual(q.args.where.OR, [{ assignedApproverId: 'u2' }, { delegatedToId: 'u2' }]);
});

/* ───────────────────────── 1:1s, appreciation, follow ───────────────────────── */

test('1:1: date, time, duration and agenda are prefilled', async () => {
  const { card } = await ask('u1', 'book a 45 min 1:1 with Rohit tomorrow at 11:30 am about career growth');
  assert.equal(card.kind, 'oneonone.create');
  const v = Object.fromEntries(card.fields.map((f) => [f.key, f.value]));
  assert.equal(v.participant, 'u2');
  assert.match(v.when, /T11:30$/);
  assert.equal(v.duration, '45');
  assert.equal(v.agenda, 'Career growth');
  assert.equal(card.steps[0].path, '/team/$participant/one-on-ones');
  assert.equal(card.steps[0].body.scheduledAt, '$iso:when');
});

test('appreciation needs a person; "thank you" stays small talk', async () => {
  const { card } = await ask('u1', 'appreciate Rohit for the clean release');
  assert.equal(card.steps[0].path, '/profile/u2/appreciations');
  assert.match(card.fields[0].value, /^(?:The c|C)lean release$/);
  assert.equal(detectCommand('thank you so much', { shiftMs: 0, todayStart: new Date() }), null);
  const thanks = await ask('u1', 'thank you so much');
  assert.equal(thanks.card, undefined);
  assert.equal(thanks.res.intent, 'smalltalk.thanks');
});

test('follow: offers a follow card with only the entity (the server adds the user)', async () => {
  const { card } = await ask('u2', 'follow the task run test import');
  assert.deepEqual(card.steps[0], { method: 'POST', path: '/followers', body: { entityType: 'TASK', entityId: 'task0001' } });
  assert.ok(card.next?.length, 'offers next steps after following');
});

test('digest: profile requests and feedback to give count as waiting on you', async () => {
  const { res } = await ask('u1', 'show my pending approvals');
  const labels = res.cards.flatMap((c) => c.sections || []).map((s) => s.label);
  assert.ok(labels.includes('Profile change requests'), labels.join(', '));
  assert.ok(calls.some((c) => c.model === 'peerNomination' && c.args.where?.reviewerId === 'u1'));
});
