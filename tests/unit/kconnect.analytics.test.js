/**
 * K-Connect analytics + platform knowledge: pure models (no database).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeClock } from '../../src/modules/kconnect/lib/clock.js';
import { makeCalendar } from '../../src/modules/kconnect/lib/workdays.js';
import {
  learnProfiles, profileFor, projectTask, scorePerformance, forecastAvailability, forecastGoal,
} from '../../src/modules/kconnect/analytics/model.js';
import { buildCorpus, searchCorpus, topicsFor, terms } from '../../src/modules/kconnect/knowledge/corpus.js';
import { parseQuestion, horizonOf } from '../../src/modules/kconnect/nlu/parse.js';
import { classify } from '../../src/modules/kconnect/nlu/classify.js';

// Wednesday 10 Dec 2025, 10:00 IST.
const NOW = new Date('2025-12-10T04:30:00Z');
const clock = makeClock(-330, NOW);
const cal = makeCalendar(clock, { workingDays: [1, 2, 3, 4, 5], holidays: ['2025-12-25'] });
const day = (n) => clock.daysFromNow(n);

test('calendar skips weekends and company holidays', () => {
  assert.equal(cal.isWorkday(0), true); // Wed
  assert.equal(cal.isWorkday(3), false); // Sat
  assert.equal(cal.isWorkday(4), false); // Sun
  assert.equal(cal.isWorkday(15), false); // 25 Dec holiday
  assert.equal(cal.workdaysBetween(0, 6), 5); // Wed..Tue
  assert.equal(cal.addWorkdays(0, 3), 2); // Wed, Thu, Fri
  assert.equal(cal.addWorkdays(2, 2), 5); // Fri → Mon
});

test('horizon parsing understands days, weeks, working days and fortnight', () => {
  assert.equal(horizonOf('who will be free in next 15 days').days, 15);
  assert.equal(horizonOf('within 2 weeks').days, 14);
  assert.equal(horizonOf('in the next 10 working days').days, 14);
  assert.equal(horizonOf('next fortnight').days, 14);
  assert.equal(horizonOf('show my tasks'), null);
});

const doneTask = (who, startOff, dueOff, endOff, extra = {}) => ({
  employeeId: who, startDate: day(startOff), dueDate: day(dueOff), actualStartDate: day(startOff), actualCompletionDate: day(endOff), weight: 1, ...extra,
});

test('profiles learn pace and on-time rate from history, shrunk toward the team', () => {
  const done = [
    // fast: finishes on plan
    ...[0, 1, 2, 3, 4, 5].map((i) => doneTask('fast', -40 + i * 5, -36 + i * 5, -36 + i * 5, { managerRating: 4.5 })),
    // slow: takes ~double and is late
    ...[0, 1, 2, 3, 4, 5].map((i) => doneTask('slow', -40 + i * 5, -36 + i * 5, -31 + i * 5, { managerRating: 3 })),
  ];
  const p = learnProfiles(done, cal);
  const fast = profileFor(p, 'fast');
  const slow = profileFor(p, 'slow');
  assert.ok(fast.pace < slow.pace, `pace ${fast.pace} vs ${slow.pace}`);
  assert.equal(Math.round(fast.onTimeRaw * 100), 100);
  assert.equal(slow.onTimeRaw, 0);
  assert.ok(slow.onTime > 0, 'shrinkage keeps a small sample from reading as exactly 0');
  const unknown = profileFor(p, 'nobody');
  assert.equal(unknown.n, 0);
  assert.equal(unknown.pace, p.team.pace);
});

test('performance ranks reliable, well-rated delivery above late work and overdue backlog', () => {
  const good = { id: 'good', done: [0, 1, 2, 3, 4].map((i) => doneTask('good', -30 + i * 5, -26 + i * 5, -27 + i * 5, { managerRating: 4.5 })), open: [] };
  const weak = {
    id: 'weak',
    done: [0, 1, 2].map((i) => doneTask('weak', -30 + i * 5, -26 + i * 5, -20 + i * 5, { managerRating: 2.5 })),
    open: [{ dueDate: day(-5), startDate: day(-15), progress: 20, status: 'in_progress' }, { dueDate: day(-2), startDate: day(-12), progress: 10, status: 'todo' }],
  };
  const rows = scorePerformance([weak, good], cal);
  assert.equal(rows[0].id, 'good');
  assert.ok(rows[0].score > rows[1].score + 20, `${rows[0].score} vs ${rows[1].score}`);
  assert.equal(rows[1].overdueOpen, 2);
  assert.ok(rows[1].reasons.some((r) => !r.good && r.text.includes('overdue')));
  assert.ok(['Watch', 'Needs support'].includes(rows[1].band.label));
});

test('task projection uses learned pace: a slow person finishes later than plan', () => {
  const task = { startDate: day(-4), dueDate: day(4), progress: 30, status: 'in_progress' };
  const onPlan = projectTask(task, { pace: 1, parallel: 2 }, cal);
  const slow = projectTask(task, { pace: 2, parallel: 2 }, cal);
  assert.ok(slow.end > onPlan.end);
  assert.equal(slow.late, true);
  const review = projectTask({ ...task, status: 'in_review' }, { pace: 2, parallel: 2 }, cal);
  assert.ok(review.effort < 0.5);
});

test('availability: idle people are free now, booked people are not, leave removes days', () => {
  const heavyTasks = [0, 1, 2, 3].map(() => ({ startDate: day(-2), dueDate: day(20), progress: 0, status: 'in_progress' }));
  const rows = forecastAvailability([
    { id: 'idle', open: [], profile: { pace: 1, parallel: 2 } },
    { id: 'heavy', open: heavyTasks, profile: { pace: 1.2, parallel: 1 } },
    { id: 'away', open: [], profile: { pace: 1, parallel: 2 }, leave: new Set([0, 1, 2, 5, 6]) },
  ], cal, { horizon: 15 });
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(rows[0].id, 'idle');
  assert.equal(by.idle.freeFrom, 0);
  assert.equal(by.heavy.freeFrom, null);
  assert.ok(by.heavy.loadPct >= 90);
  assert.equal(by.away.leaveDays, 5);
  assert.ok(by.away.freeDays < by.idle.freeDays);
  assert.equal(by.away.freeFrom, 7); // first working day back after leave
});

test('goal forecast: overdue, likely late and on track', () => {
  assert.equal(forecastGoal({ status: 'ACTIVE', progress: 40, dueDate: day(-3) }, [], cal).status, 'overdue');
  const late = forecastGoal({ status: 'ACTIVE', progress: 40, startDate: day(-20), dueDate: day(5) }, [{ end: 15 }], cal);
  assert.equal(late.status, 'late');
  assert.ok(late.slip > 3);
  assert.equal(forecastGoal({ status: 'ACTIVE', progress: 60, startDate: day(-10), dueDate: day(10) }, [{ end: 7 }], cal).status, 'on_track');
  assert.equal(forecastGoal({ status: 'COMPLETED' }, [], cal).status, 'done');
});

/* ───────────────────────── platform knowledge ───────────────────────── */

const DOCS = [
  { key: 'task:1', type: 'task', id: '1', title: 'Vendor onboarding', text: 'Collect KYC documents and PAN from each vendor. KYC verification with compliance.' },
  { key: 'task:2', type: 'task', id: '2', title: 'Salesforce sync job', text: 'Nightly CRM sync between Salesforce and the billing system.' },
  { key: 'goal:3', type: 'goal', id: '3', title: 'CRM data migration', text: 'Move CRM accounts to Salesforce. CRM cleanup before Salesforce import.' },
  { key: 'goal:4', type: 'goal', id: '4', title: 'Board acquisition plan', text: 'Confidential acquisition shortlist for the board. Acquisition due diligence.' },
  { key: 'task:5', type: 'task', id: '5', title: 'Rohit review notes', text: 'Rohit to check payroll export. Payroll export for March.' },
];
const names = new Set(['rohit']);
const model = buildCorpus(DOCS, { nameWords: names });

test('knowledge finds work by its description, not just its title', () => {
  const hits = searchCorpus(model, 'status of the vendor kyc thing', new Set(DOCS.map((d) => d.key)), { nameWords: names });
  assert.equal(hits[0].key, 'task:1');
  assert.ok(hits[0].matched.includes('kyc'));
});

test('knowledge corrects typos toward company vocabulary', () => {
  const hits = searchCorpus(model, 'acquisiton shortlist', new Set(DOCS.map((d) => d.key)));
  assert.equal(hits[0].key, 'goal:4');
});

test('knowledge never returns records the asker cannot open', () => {
  const juniorCanSee = new Set(['task:1', 'task:2', 'goal:3', 'task:5']);
  const hits = searchCorpus(model, 'acquisition shortlist board', juniorCanSee);
  assert.ok(hits.every((h) => h.key !== 'goal:4'));
  const { topics } = topicsFor(model, juniorCanSee);
  assert.ok(!topics.some((t) => t.term.includes('acquisition')), 'senior-only topics must not surface');
});

test('knowledge vocabulary drops colleague names and numbers', () => {
  assert.ok(!terms('Rohit to check payroll 2024', names).includes('rohit'));
  assert.ok(!terms('Rohit to check payroll 2024', names).some((t) => /\d/.test(t)));
  assert.ok(!model.idf.has('rohit'));
});

test('knowledge learns associations from co-occurrence', () => {
  const near = (model.neighbours.get('crm') || []).map((n) => n.term);
  assert.ok(near.includes('salesforce'), JSON.stringify(near));
});

/* ───────────────────────────── language ───────────────────────────── */

const ASK = [
  ['how many ongoing projects are in progress', 'project.portfolio'],
  ['project overview', 'project.portfolio'],
  ['which projects will be delivered next week', 'project.delivery'],
  ['projects due this week', 'project.delivery'],
  ['which projects will slip', 'project.forecast'],
  ['which team member is performing better', 'team.performance'],
  ['who is performing poor', 'team.performance'],
  ['top performers this month', 'team.performance'],
  ['how am I performing', 'team.performance'],
  ['in next 15 days which employee will be free for new work', 'team.availability'],
  ['who has bandwidth for new work', 'team.availability'],
  ['when will the CRM migration be done', 'entity.detail'],
  // unchanged behaviour
  ["summarize this month's performance", 'insights.highlights'],
  ['performance review status', 'appraisal'],
  ['how many goals do i have', 'goal.list'],
  ['who in my team has high pending tasks', 'team.load'],
];
for (const [text, intent] of ASK) {
  test(`understands "${text}"`, () => {
    assert.equal(classify(parseQuestion(text), {})[0]?.id, intent);
  });
}
