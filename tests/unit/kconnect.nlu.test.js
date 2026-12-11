import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuestion } from '../../src/modules/kconnect/nlu/parse.js';
import { classify } from '../../src/modules/kconnect/nlu/classify.js';
import { titleScore, editDistance, rankByTitle } from '../../src/modules/kconnect/nlu/fuzzy.js';
import { makeClock } from '../../src/modules/kconnect/lib/clock.js';
import { TtlCache } from '../../src/modules/kconnect/lib/ttlCache.js';

const top = (text, hints) => classify(parseQuestion(text), hints)[0]?.id;

// [question, expected intent, hints?]
const CASES = [
  ['hi', 'smalltalk.greeting'],
  ['who is in my team', 'team.members'],
  ['who reports to me', 'team.members'],
  ['show my team members', 'team.members'],
  ['list my direct reports', 'team.members'],
  ['my cxo messages', 'cxo.inbox'],
  ['any messages to leadership pending?', 'cxo.inbox'],
  ['show my 360 feedback', 'feedback.mine'],
  ['peer feedback i need to give', 'feedback.mine'],
  ['my upcoming 1:1s', 'oneonone.list'],
  ['one on ones this week', 'oneonone.list'],
  ['profile change requests to approve', 'profile.requests'],
  ['open disputes', 'dispute.list'],
  ['upcoming company events', 'hub.events'],
  ['my achievements and trainings', 'person.records'],
  ['what am i following', 'follow.list'],
  ['which reports can i run', 'reports.catalog'],
  ['what am i rated on', 'appraisal.parameters'],
  ['appraisal parameters', 'appraisal.parameters'],
  ['Good morning!', 'smalltalk.greeting'],
  ['thanks', 'smalltalk.thanks'],
  ['thank you so much', 'smalltalk.thanks'],
  ['what can you do?', 'help'],
  ["what's new", 'digest'],
  ['Any updates for me today?', 'digest'],
  ['catch me up', 'digest'],
  ['give me a quick update', 'digest'],
  ["What's the update on CRM migration project?", 'entity.detail'],
  ['status of API integration task', 'entity.detail'],
  ['how is project phoenix going', 'entity.detail'],
  ['update on "Q4 Sales Deck"', 'entity.detail'],
  ['status', 'entity.detail', { ref: 'goal' }],
  ["what's the progress on it", 'entity.detail', { context: 'goal' }],
  ['show my goals', 'goal.list'],
  ['which projects are delayed', 'goal.list'],
  ['my team goals', 'goal.list'],
  ['what is due today', 'task.list'],
  ['tasks due this week', 'task.list'],
  ['my overdue tasks', 'task.list'],
  ['show my pending tasks', 'task.list'],
  ['tasks of Rohit', 'task.list', { person: true }],
  ['show its tasks', 'task.list', { context: 'goal' }],
  ["what's blocking my work", 'task.blocked'],
  ['show all dependent task holding my task', 'task.blocked'],
  ["what's blocking it", 'task.blocked', { context: 'goal' }],
  ['upcoming milestones', 'milestone.upcoming'],
  ['Who in my team has high pending tasks?', 'team.load'],
  ['team workload', 'team.load'],
  ['show my team risk areas', 'team.risk'],
  ['what is at risk', 'team.risk'],
  ['who is on leave today', 'team.onleave'],
  ['who is out of office tomorrow', 'team.onleave'],
  ['how much casual leave do I have?', 'leave.balance'],
  ['my leave balance', 'leave.balance'],
  ['wfh balance', 'leave.balance'],
  ['status of my leave request', 'leave.requests'],
  ['apply for wfh tomorrow', 'leave.apply'],
  ['I want to apply leave', 'leave.apply'],
  ['show my pending approvals', 'approvals'],
  ['what is waiting for my approval', 'approvals'],
  ['what is pending with me', 'approvals'],
  ['my onboarding progress', 'onboarding'],
  ['new joiners status', 'onboarding'],
  ['exit status of Rahul', 'exit', { person: true }],
  ['pending exit clearances', 'exit'],
  ['my appraisal status', 'appraisal'],
  ["who hasn't submitted self appraisal", 'appraisal.pendingSelf'],
  ['pending self-appraisals in my team', 'appraisal.pendingSelf'],
  ['show me travel policy', 'policy.find'],
  ['policies I have not accepted', 'policy.pending'],
  ['pending policy acceptance', 'policy.pending'],
  ["summarize this month's performance", 'insights.highlights'],
  ['delayed goals across departments', 'insights.delayedByDept'],
  ['How is my sales target progress', 'comingsoon'],
  ['show support SLAs and CSAT', 'comingsoon'],
  ['remind me to update the client at 5pm', 'comingsoon'],
  // typos
  ['my apprisal status', 'appraisal'],
  ['show my polcies', 'policy.find'],
  ['onbording progress', 'onboarding'],
  ['mileston updates', 'milestone.upcoming'],
];

for (const [question, expected, hints] of CASES) {
  test(`classifies "${question}" → ${expected}`, () => {
    assert.equal(top(question, hints), expected, JSON.stringify(classify(parseQuestion(question), hints).slice(0, 3)));
  });
}

test('extracts the subject phrase', () => {
  assert.equal(parseQuestion("What's the update on the CRM migration project?").phrase, 'crm migration');
  assert.equal(parseQuestion('status of API integration task').phrase, 'api integration');
  assert.equal(parseQuestion('update on "Q4 Sales Deck"').phrase, 'q4 sales deck');
  assert.equal(parseQuestion('show my tasks for this week').phrase, null);
  assert.equal(parseQuestion('my leave balance').phrase, null);
});

test('detects time windows and pronouns', () => {
  assert.equal(parseQuestion('tasks due this week').timeKey, 'thisweek');
  assert.equal(parseQuestion('what is due today').timeKey, 'today');
  assert.equal(parseQuestion("what's blocking it").pronoun, true);
  assert.equal(parseQuestion('show my goals').pronoun, false);
});

test('fuzzy title scoring', () => {
  assert.ok(titleScore('crm migration', 'CRM Data Migration – Phase 2') > 0.6);
  assert.ok(titleScore('crm migraton', 'CRM Migration') > 0.6);
  assert.ok(titleScore('payroll', 'CRM Migration') < 0.3);
  assert.equal(editDistance('apprisal', 'appraisal', 2), 1);
  const ranked = rankByTitle('api integration', [
    { t: 'Payment API integration' }, { t: 'Website redesign' }, { t: 'API docs' },
  ], (x) => x.t);
  assert.equal(ranked[0].item.t, 'Payment API integration');
});

test('clock uses the user timezone for day boundaries', () => {
  // 2026-12-10 20:00 UTC is already 11 Dec 01:30 in IST (offset -330).
  const clock = makeClock(-330, new Date('2026-12-10T20:00:00Z'));
  assert.equal(clock.todayStart.toISOString(), '2026-12-10T18:30:00.000Z');
  assert.equal(clock.dayDiff(new Date('2026-12-11T10:00:00Z')), 0);
  assert.equal(clock.relativeDue(new Date('2026-12-12T10:00:00Z')), 'tomorrow');
  assert.equal(clock.relativeDue(new Date('2026-12-08T10:00:00Z')), '3 days overdue');
});

test('ttl cache coalesces concurrent loads and expires', async () => {
  const cache = new TtlCache({ ttlMs: 20 });
  let calls = 0;
  const loader = async () => { calls += 1; return 'v'; };
  await Promise.all([cache.getOrLoad('k', loader), cache.getOrLoad('k', loader), cache.getOrLoad('k', loader)]);
  assert.equal(calls, 1);
  await new Promise((r) => setTimeout(r, 30));
  await cache.getOrLoad('k', loader);
  assert.equal(calls, 2);
});

test('picked goal + "open tasks" lists the goal tasks; person questions summarise the person', () => {
  assert.equal(top('show its open tasks', { ref: 'goal' }), 'task.list');
  assert.equal(top('upcoming milestones for it', { ref: 'goal' }), 'milestone.upcoming');
  assert.equal(top("what's blocking it", { ref: 'task' }), 'task.blocked');
  assert.equal(top('how is Rohit doing', { person: true }), 'person.summary');
  assert.equal(top('update on Rohit', { person: true }), 'person.summary');
  assert.equal(top('leave balance of Rohit', { person: true }), 'leave.balance');
});

test('company lexicon: learns leave codes and policy words from live data, only rescues misses', async () => {
  const { buildLexicon, applyLexicon } = await import('../../src/modules/kconnect/data/lexicon.js');
  const { parseQuestion: parse } = await import('../../src/modules/kconnect/nlu/parse.js');
  const lex = buildLexicon({
    leaveTypes: [{ name: 'Casual Leave', code: 'CL' }, { name: 'Comp Off', code: 'CO' }, { name: 'Bereavement Leave', code: 'BRV' }],
    policies: [{ title: 'POSH Policy' }, { title: 'Travel & Expense Policy' }],
  });
  assert.equal(lex.get('cl'), 'leave');
  assert.equal(lex.get('bereavement'), 'leave');
  assert.equal(buildLexicon({ leaveTypes: [{ name: 'Sick Leave', code: 'SICK' }] }).get('sl'), 'leave');
  assert.equal(lex.get('posh'), 'policy');
  assert.equal(lex.get('travel'), 'policy');
  assert.ok(!lex.has('policy') && !lex.has('employee'));
  assert.ok(applyLexicon(parse('how many bereavement days left'), lex).concepts.has('leave'));
  // A question that already has a topic is left alone.
  const goalQ = applyLexicon(parse('show my goals about travel'), lex);
  assert.ok(!goalQ.concepts.has('policy'));
});
