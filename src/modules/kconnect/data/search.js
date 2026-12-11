/**
 * Name lookup for goals, tasks, policies and people — the "#CRM migration" and
 * "@Rohit" resolution behind both free-text questions and the composer pickers.
 *
 * Titles are loaded once per user (scoped by the same where clauses as every
 * answer) and cached briefly, so typeahead keystrokes never hit the database.
 */
import { prisma } from '../../../lib/prisma.js';
import { TtlCache } from '../lib/ttlCache.js';
import { kconnectConfig } from '../config.js';
import { rankByTitle, titleScore, editDistance } from '../nlu/fuzzy.js';
import { getDirectory, canSeePerson } from './scope.js';

const indexCache = new TtlCache({ ttlMs: kconnectConfig.scopeTtlMs, max: 3000 });

const GOAL_LIMIT = 600;
const TASK_LIMIT = 1200;

function loadIndex(scope) {
  return indexCache.getOrLoad(`${scope.tenantId}:${scope.userId}:${scope.role}`, async () => {
    const [goals, tasks, policies] = await Promise.all([
      prisma.goal.findMany({
        where: scope.goalWhere,
        select: { id: true, title: true, status: true },
        orderBy: { updatedAt: 'desc' },
        take: GOAL_LIMIT,
      }),
      prisma.task.findMany({
        where: scope.taskWhere,
        select: { id: true, title: true, status: true },
        orderBy: { updatedAt: 'desc' },
        take: TASK_LIMIT,
      }),
      scope.isHr
        ? prisma.policy.findMany({
          where: { tenantId: scope.tenantId, status: 'PUBLISHED' },
          select: { id: true, title: true, category: true },
          orderBy: { updatedAt: 'desc' },
          take: 300,
        })
        : prisma.policyAssignment.findMany({
          where: { tenantId: scope.tenantId, userId: scope.userId, status: { not: 'REVOKED' }, policy: { status: 'PUBLISHED' } },
          select: { policy: { select: { id: true, title: true, category: true } } },
          take: 300,
        }).then((rows) => {
          const seen = new Map();
          for (const r of rows) if (r.policy) seen.set(r.policy.id, r.policy);
          return [...seen.values()];
        }),
    ]);
    return { goals, tasks, policies };
  });
}

/** 'goal:id' / 'task:id' keys of every goal and task the caller may open. */
export async function visibleKeys(scope) {
  const index = await loadIndex(scope);
  const keys = new Set();
  for (const g of index.goals) keys.add(`goal:${g.id}`);
  for (const t of index.tasks) keys.add(`task:${t.id}`);
  return { keys, titles: new Map([...index.goals.map((g) => [`goal:${g.id}`, g.title]), ...index.tasks.map((t) => [`task:${t.id}`, t.title])]) };
}

/** Ranked goal/task matches for a phrase. types: ['goal','task'] */
export async function searchWork(scope, phrase, types = ['goal', 'task'], limit = 5) {
  const index = await loadIndex(scope);
  const out = [];
  if (types.includes('goal')) {
    for (const m of rankByTitle(phrase, index.goals, (g) => g.title, { limit })) out.push({ type: 'goal', id: m.item.id, label: m.item.title, status: m.item.status, score: m.score });
  }
  if (types.includes('task')) {
    for (const m of rankByTitle(phrase, index.tasks, (t) => t.title, { limit })) out.push({ type: 'task', id: m.item.id, label: m.item.title, status: m.item.status, score: m.score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

export async function searchPolicies(scope, phrase, limit = 5) {
  const index = await loadIndex(scope);
  if (!phrase) return index.policies.slice(0, limit).map((p) => ({ type: 'policy', id: p.id, label: p.title, sub: p.category, score: 1 }));
  return rankByTitle(phrase, index.policies, (p) => `${p.title} ${p.category || ''}`, { limit, min: 0.35 })
    .map((m) => ({ type: 'policy', id: m.item.id, label: m.item.title, sub: m.item.category, score: m.score }));
}

/**
 * Colleagues named in the question, restricted to people the caller may see —
 * a name outside scope is simply not recognised, so the assistant never
 * confirms that someone exists in another team.
 */
export async function findPeopleInText(scope, nameWords, text) {
  if (!nameWords.length) return [];
  const directory = await getDirectory(scope.tenantId);
  const hits = [];
  for (const person of directory.people) {
    if (!canSeePerson(scope, person.id) || person.id === scope.userId || !person.nameLower) continue;
    const parts = person.nameLower.split(/\s+/).filter((p) => p.length >= 3);
    let score = 0;
    if (person.nameLower.length >= 4 && text.includes(person.nameLower)) score = 1;
    else {
      for (const w of nameWords) {
        for (const part of parts) {
          if (w === part) score = Math.max(score, parts.indexOf(part) === 0 ? 0.8 : 0.7);
          else if (w.length >= 5 && editDistance(w, part, 1) <= 1) score = Math.max(score, 0.6);
        }
      }
    }
    if (score > 0) hits.push({ type: 'person', id: person.id, label: person.name, sub: person.designation || person.department || '', score });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, 5);
}

/** Typeahead for the composer's # and @ menus. */
export async function suggest(scope, type, query, limit = 8) {
  const q = String(query || '').trim();
  if (type === 'person') {
    const directory = await getDirectory(scope.tenantId);
    const visible = directory.people.filter((p) => p.id !== scope.userId && canSeePerson(scope, p.id) && p.status !== 'EXITED');
    const ranked = q
      ? visible.map((p) => ({ p, s: Math.max(titleScore(q, p.name), p.nameLower.startsWith(q.toLowerCase()) ? 0.95 : 0) })).filter((x) => x.s >= 0.4).sort((a, b) => b.s - a.s)
      : visible.slice(0, limit).map((p) => ({ p, s: 1 }));
    return ranked.slice(0, limit).map(({ p }) => ({ type: 'person', id: p.id, label: p.name, sub: p.designation || p.department || '' }));
  }
  if (type === 'policy') return searchPolicies(scope, q, limit);

  const index = await loadIndex(scope);
  const pool = [
    ...index.goals.map((g) => ({ type: 'goal', id: g.id, label: g.title, sub: 'Goal' })),
    ...index.tasks.map((t) => ({ type: 'task', id: t.id, label: t.title, sub: 'Task' })),
  ];
  if (!q) return pool.slice(0, limit);
  return rankByTitle(q, pool, (x) => x.label, { limit, min: 0.3 }).map((m) => m.item);
}

/** After a change made through K-Connect: titles and statuses are re-read. */
export function forgetTenantIndex(tenantId) {
  indexCache.deletePrefix(`${tenantId}:`);
}
