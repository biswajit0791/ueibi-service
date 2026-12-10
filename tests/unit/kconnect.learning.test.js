/**
 * Self-learning loop: features, model, blending, and the learner's signals,
 * guardrails (min distinct people, daily cap, ownership, tenant isolation)
 * against the in-memory storage adapter.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuestion } from '../../src/modules/kconnect/nlu/parse.js';
import { extractFeatures } from '../../src/modules/kconnect/learning/features.js';
import { buildModel, predict, blend } from '../../src/modules/kconnect/learning/model.js';
import { _setAdapter, memoryAdapter } from '../../src/modules/kconnect/learning/storage.js';
import * as learner from '../../src/modules/kconnect/learning/learner.js';

const directory = { people: [{ id: 'u2', name: 'Rohit Verma', nameLower: 'rohit verma' }] };
const feats = (text) => extractFeatures(parseQuestion(text), directory);
const user = (id, tenantId = 't1') => ({ id, tenantId, name: 'Test User' });
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

/** A miss followed by a confident rephrase — the most common real-world lesson. */
function missThenRephrase(u, missText, intent) {
  learner.observe({ user: u, answerId: uuid(), features: feats(missText), intent: 'fallback', confidence: 0, ranked: [], source: 'typed' });
  learner.observe({ user: u, answerId: uuid(), features: feats('team risk areas'), intent, confidence: 0.9, ranked: [{ id: intent, score: 0.9 }], source: 'typed' });
}

beforeEach(() => {
  _setAdapter(memoryAdapter());
  learner._resetLearner();
});

test('features: unknown words and concepts kept; names, numbers, quoted titles dropped', () => {
  const f = feats('show attrition for rohit in "Phoenix Rollout" 2026');
  assert.ok(f.includes('w:attrition'));
  assert.ok(!f.some((x) => x.includes('rohit')));
  assert.ok(!f.some((x) => x.includes('phoenix') || x.includes('2026')));
  assert.ok(feats("who's on leave today").some((x) => x.startsWith('c:')));
});

test('model: needs enough distinct people, prefers taught intent, fades old evidence', () => {
  const now = Date.now();
  const rows = [
    { feature: 'w:attrition', intent: 'team.risk', weight: 3, voters: 3, updatedAt: new Date(now) },
    { feature: 'w:attrition', intent: 'leave.balance', weight: 0.5, voters: 1, updatedAt: new Date(now) },
  ];
  const m = buildModel(rows, { now, minVoters: 2 });
  const p = predict(m, ['w:attrition']);
  assert.equal(p.intent, 'team.risk');
  assert.ok(p.prob > 0.5);
  assert.equal(predict(buildModel(rows, { now, minVoters: 4 }), ['w:attrition']), null);
  const old = buildModel([{ ...rows[0], updatedAt: new Date(now - 3650 * 86_400_000) }], { now, halfLifeDays: 90 });
  assert.equal(old.total, 0);
});

test('blend: confident rules win; learning decides unsure questions and near-ties', () => {
  const learned = { intent: 'team.risk', prob: 0.9, support: 3 };
  assert.equal(blend([{ id: 'goal.list', score: 0.9 }], learned).intent, 'goal.list');
  const unsure = blend([{ id: 'goal.list', score: 0.3 }], learned);
  assert.equal(unsure.intent, 'team.risk');
  assert.ok(unsure.learned && unsure.confidence >= 0.6);
  assert.equal(blend([{ id: 'goal.list', score: 0.8 }, { id: 'team.risk', score: 0.78 }], learned).intent, 'team.risk');
  assert.equal(blend([{ id: 'goal.list', score: 0.3 }], { ...learned, support: 0.2 }).intent, 'goal.list');
});

test('learner: a rephrase after a miss teaches the unknown word once two people agree', async () => {
  missThenRephrase(user('a'), 'attrition hotspots', 'team.risk');
  await learner.flush();
  assert.equal(await learner.predictIntent('t1', feats('attrition hotspots')), null, 'one person is not enough');

  missThenRephrase(user('b'), 'attrition hotspots', 'team.risk');
  await learner.flush();
  const p = await learner.predictIntent('t1', feats('any attrition?'));
  assert.equal(p?.intent, 'team.risk');
  assert.equal(await learner.predictIntent('t2', feats('any attrition?')), null, 'other tenants unaffected');
});

test('learner: "Did you mean" chip teaches strongly; unrelated chips do not', async () => {
  for (const id of ['a', 'b']) {
    const u = user(id);
    const first = uuid();
    learner.observe({ user: u, answerId: first, features: feats('burn down chart'), intent: 'goal.list', confidence: 0.45,
      ranked: [{ id: 'goal.list', score: 0.45 }, { id: 'task.list', score: 0.4 }], source: 'typed' });
    learner.observe({ user: u, answerId: uuid(), features: feats('My open tasks'), intent: 'task.list', confidence: 0.9,
      ranked: [{ id: 'task.list', score: 0.9 }], source: 'chip', replyTo: first });
  }
  await learner.flush();
  assert.equal((await learner.predictIntent('t1', feats('burn down chart')))?.intent, 'task.list');
});

test('learner: feedback only from the recipient, once; thumbs-down weakens', async () => {
  const a = user('a');
  const id = uuid();
  learner.observe({ user: a, answerId: id, features: feats('attrition'), intent: 'team.risk', confidence: 0.9, ranked: [], source: 'typed' });
  assert.equal(learner.feedback({ user: user('b'), answerId: id, helpful: true }).ok, false);
  assert.equal(learner.feedback({ user: a, answerId: id, helpful: false }).ok, true);
  assert.equal(learner.feedback({ user: a, answerId: id, helpful: true }).already, true);
  const ins = await learner.insights('t1');
  assert.equal(ins.topics.find((t) => t.intent === 'team.risk').unhelpful, 1);
});

test('learner: per-person daily cap limits poisoning', async () => {
  for (let i = 0; i < 60; i += 1) missThenRephrase(user('spammer'), `zzword${String.fromCharCode(97 + (i % 26))}x`, 'team.risk');
  await learner.flush();
  const ins = await learner.insights('t1');
  const taught = ins.learnedWords.length;
  assert.ok(taught <= 40, `taught ${taught}`);
  assert.ok(ins.learnedWords.every((w) => !w.active), 'single person never activates a lesson');
});

test('learner: misses surface unanswered words for admins; popular + habits; reset', async () => {
  for (const id of ['a', 'b', 'c']) {
    learner.observe({ user: user(id), answerId: uuid(), features: feats('payslip download'), intent: 'fallback', confidence: 0, ranked: [], source: 'typed' });
    for (let i = 0; i < 2; i += 1) learner.observe({ user: user(id), answerId: uuid(), features: feats('my leave balance'), intent: 'leave.balance', confidence: 0.9, ranked: [], source: 'typed' });
  }
  await new Promise((r) => setTimeout(r, 10));
  const ins = await learner.insights('t1');
  assert.ok(ins.unansweredWords.some((w) => w.word === 'payslip'));
  assert.equal(ins.totals.questions, 9);
  assert.equal(ins.totals.understoodPct, 67);
  assert.equal((await learner.popular('t1'))[0]?.intent, 'leave.balance');
  assert.equal((await learner.habits(user('a')))[0]?.intent, 'leave.balance');

  await learner.reset('t1');
  assert.equal((await learner.insights('t1')).totals.questions, 0);
});
