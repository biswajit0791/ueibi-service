/**
 * "What may this user see?" for the assistant.
 *
 * Every answer is built from three scopes, all derived from the rules the rest
 * of the product already enforces — never widened here:
 *
 *   people   — colleagues the caller may ask about. Mirrors goalService.canAccessGoal:
 *              elevated roles see the tenant; a manager sees their downline plus
 *              same-department / unmanaged staff below manager level; everyone
 *              else sees their own downline (usually nobody).
 *   goals    — a bulk Prisma `where` equivalent to canAccessGoal (which is per-goal
 *              and would cost one query per goal).
 *   tasks    — exactly visibleTaskWhere({ employeeId: 'all' }), the Task Board rule.
 *
 * Rank ceiling (hierarchy): on top of those rules, K-Connect never answers
 * about people ranked ABOVE the asker in the company's Role Hierarchy (e.g. an
 * Admin or HR never sees the CMD's goals, tasks, performance or availability
 * through the assistant). Work the asker is personally part of (assigned,
 * created, owns as manager) stays visible. Toggle: KCONNECT_RANK_CEILING.
 *
 * The tenant directory and each user's scope are cached for a few seconds so a
 * conversation doesn't recompute org-chart traversals on every question.
 */
import { prisma } from '../../../lib/prisma.js';
import { ELEVATED_ROLES, HR_ROLES, MANAGER_OR_ELEVATED_ROLES, PLATFORM_ROLES, hasRole } from '../../../lib/roles.js';
import { visibleTaskWhere } from '../../../services/taskVisibility.service.js';
import { getRoleRank, getProfileApprovalPolicy } from '../../../services/profileApproval.service.js';
import { TtlCache } from '../lib/ttlCache.js';
import { kconnectConfig } from '../config.js';

const directoryCache = new TtlCache({ ttlMs: kconnectConfig.scopeTtlMs, max: 300 });
const scopeCache = new TtlCache({ ttlMs: kconnectConfig.scopeTtlMs, max: 5000 });

/** Tenant people, indexed for org-chart walks and name matching. */
export function getDirectory(tenantId) {
  return directoryCache.getOrLoad(tenantId, async () => {
    const rows = await prisma.tenantUser.findMany({
      where: { tenantId, isDeleted: false, role: { notIn: PLATFORM_ROLES } },
      select: { id: true, name: true, role: true, status: true, department: true, designation: true, managerId: true },
    });
    const byId = new Map();
    const childrenOf = new Map();
    for (const row of rows) {
      const person = { ...row, nameLower: String(row.name || '').toLowerCase().trim() };
      byId.set(row.id, person);
      if (row.managerId) {
        if (!childrenOf.has(row.managerId)) childrenOf.set(row.managerId, []);
        childrenOf.get(row.managerId).push(row.id);
      }
    }
    return { byId, childrenOf, people: [...byId.values()] };
  });
}

function downline(directory, userId) {
  const seen = new Set();
  const queue = [userId];
  while (queue.length) {
    const current = queue.shift();
    for (const child of directory.childrenOf.get(current) || []) {
      if (!seen.has(child) && child !== userId) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return seen;
}

/**
 * Build (or reuse) the caller's scope.
 * @param {{ id, tenantId, role, department, name }} user  req.user from requireAuth
 */
export function getScope(user) {
  return scopeCache.getOrLoad(`${user.tenantId}:${user.id}:${user.role}`, async () => {
    const [directory, taskVisibility, customRanks] = await Promise.all([
      getDirectory(user.tenantId),
      visibleTaskWhere({ user, tenantId: user.tenantId, employeeId: 'all' }),
      loadCustomRanks(user.tenantId),
    ]);

    const role = String(user.role || '').toUpperCase();
    const isElevated = hasRole(role, ELEVATED_ROLES);
    const isHr = hasRole(role, HR_ROLES);
    const reports = downline(directory, user.id);
    const rank = getRoleRank(role, customRanks);
    const rankOf = (r) => getRoleRank(r, customRanks);

    // People ranked above the asker: never surfaced by the assistant.
    const above = new Set(kconnectConfig.rankCeiling
      ? directory.people.filter((p) => p.id !== user.id && rankOf(p.role) > rank).map((p) => p.id)
      : []);

    let team;
    if (isElevated) {
      team = new Set(directory.people.filter((p) => p.id !== user.id && p.status !== 'EXITED').map((p) => p.id));
    } else if (role === 'MANAGER') {
      team = new Set(reports);
      for (const p of directory.people) {
        if (p.id === user.id || p.status === 'EXITED' || hasRole(p.role, MANAGER_OR_ELEVATED_ROLES)) continue;
        const sameDept = user.department && p.department === user.department;
        if (sameDept || !p.managerId) team.add(p.id);
      }
    } else {
      team = new Set(reports);
    }

    for (const id of above) team.delete(id);

    const teamIds = [...team];
    const aboveIds = [...above];
    const mineGoal = [{ employeeId: user.id }, { ownerManagerId: user.id }, { createdById: user.id }, { assignments: { some: { employeeId: user.id } } }];
    const goalWhere = isElevated
      ? (aboveIds.length
        ? { tenantId: user.tenantId, OR: [{ employeeId: null, assignments: { none: { employeeId: { in: aboveIds } } } }, { employeeId: { notIn: aboveIds } }, ...mineGoal] }
        : { tenantId: user.tenantId })
      : {
        tenantId: user.tenantId,
        OR: [
          { employeeId: user.id },
          { ownerManagerId: user.id },
          { createdById: user.id },
          { assignments: { some: { employeeId: user.id } } },
          ...(teamIds.length
            ? [{ employeeId: { in: teamIds } }, { assignments: { some: { employeeId: { in: teamIds } } } }]
            : []),
        ],
      };

    // visibleTaskWhere only refuses a named *other* person; 'all' always yields a where.
    const baseTaskWhere = taskVisibility.where || { tenantId: user.tenantId, employeeId: user.id };
    const taskWhere = aboveIds.length
      ? and(baseTaskWhere, { OR: [{ employeeId: { notIn: aboveIds } }, { assigneeIds: { has: user.id } }] })
      : baseTaskWhere;

    return {
      userId: user.id,
      tenantId: user.tenantId,
      role,
      /** Role Hierarchy rank (higher = more senior). */
      rank,
      rankOf,
      /** People ranked above the asker (hidden by the rank ceiling). */
      above,
      isElevated,
      isHr,
      /** Has people to manage (direct/indirect reports or manager-level reach). */
      leadsPeople: team.size > 0 && (isElevated || role === 'MANAGER' || reports.size > 0),
      /**
       * Other people's tasks are visible. Mirrors visibleTaskWhere: EMPLOYEE and
       * HR are always limited to their own Task Board.
       */
      seesTeamTasks: !['HR', 'EMPLOYEE'].includes(role) && (isElevated || team.size > 0),
      reports,
      team,
      teamIds,
      goalWhere,
      taskWhere,
    };
  });
}

async function loadCustomRanks(tenantId) {
  try {
    return (await getProfileApprovalPolicy(tenantId)).customRoleRanks;
  } catch {
    return null;
  }
}

/** Colleagues the caller may ask about (self included). */
export function canSeePerson(scope, personId) {
  return personId === scope.userId || scope.team.has(personId);
}

/** AND-combine Prisma where clauses without clobbering their OR keys. */
export function and(...clauses) {
  const parts = clauses.filter((c) => c && Object.keys(c).length);
  if (parts.length === 1) return parts[0];
  return { AND: parts };
}

/** Only the caller's own tasks (owner or co-assignee). */
export function mineTaskWhere(userId) {
  return { OR: [{ employeeId: userId }, { assigneeIds: { has: userId } }] };
}

export function personTaskWhere(personId) {
  return { OR: [{ employeeId: personId }, { assigneeIds: { has: personId } }] };
}

/** Test hook. */
export function _clearScopeCaches() {
  directoryCache.clear();
  scopeCache.clear();
}
