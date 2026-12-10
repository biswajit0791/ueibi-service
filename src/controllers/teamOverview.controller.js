/**
 * @file teamOverview.controller.js
 * @description Dynamic Organization Overview, People Directory, Department Details,
 * Team Updates, and Office Image management for the redesigned /uer/team module.
 */
import { prisma } from '../lib/prisma.js';
import { ELEVATED_ROLES, hasRole } from '../lib/roles.js';
import { buildTeamScopeWhere } from '../services/teamScope.service.js';
import { buildDynamicOrgForest, ROLE_AUTHORITY_RANK } from '../services/roleHierarchy.service.js';

const LEADERSHIP_ROLES = new Set(['SUPER_ADMIN', 'CMD', 'ADMIN', 'HR', 'FINANCE']);

const SAFE_DIRECTORY_SELECT = {
  id: true,
  name: true,
  email: true,
  employeeId: true,
  designation: true,
  department: true,
  departmentId: true,
  role: true,
  profilePhoto: true,
  officeLocation: true,
  primarySkills: true,
  secondarySkills: true,
  joinDate: true,
  createdAt: true,
  managerId: true,
  status: true,
};

function isLeadership(u) {
  const r = String(u?.role || '').toUpperCase();
  const d = String(u?.designation || '').toLowerCase();
  return LEADERSHIP_ROLES.has(r) || /\b(ceo|cfo|cto|cpo|coo|cmo|vp|chief|director|head)\b/i.test(d);
}

/**
 * Computes manager-led teams across active tenant users safely (cycle-free).
 */
function buildReportingTeams(users) {
  const byId = new Map(users.map((u) => [u.id, u]));
  const teamsByManager = new Map();

  for (const u of users) {
    if (u.managerId && byId.has(u.managerId) && u.managerId !== u.id) {
      if (!teamsByManager.has(u.managerId)) {
        const mgr = byId.get(u.managerId);
        teamsByManager.set(u.managerId, {
          teamId: mgr.id,
          teamName: `${mgr.name}'s Team`,
          lead: {
            id: mgr.id,
            name: mgr.name,
            designation: mgr.designation || mgr.role,
            profilePhoto: mgr.profilePhoto || null,
            department: mgr.department || null,
          },
          members: [],
        });
      }
      teamsByManager.get(u.managerId).members.push(u);
    }
  }
  return Array.from(teamsByManager.values());
}

/**
 * Builds safe cycle-free organization preview (top leadership + direct reports)
 * using the exact same dynamic authority-ranked forest as GET /api/hierarchy/tree.
 */
function buildSafeOrgPreview(users) {
  const { roots, unassignedCount } = buildDynamicOrgForest(users);
  const primaryRoot = roots[0] || null;
  if (!primaryRoot) return { root: null, directReports: [], unassignedCount: 0 };

  const visited = new Set([primaryRoot.id]);
  const directReports = (primaryRoot.subordinates || [])
    .filter((c) => !visited.has(c.id))
    .slice(0, 6)
    .map((c) => {
      visited.add(c.id);
      return {
        id: c.id,
        name: c.name,
        designation: c.designation || c.role,
        department: c.department || null,
        profilePhoto: c.profilePhoto || null,
        reportCount: (c.subordinates || []).length,
        hasAssignedManager: Boolean(c.hasAssignedManager),
      };
    });

  return {
    root: {
      id: primaryRoot.id,
      name: primaryRoot.name,
      designation: primaryRoot.designation || primaryRoot.role,
      department: primaryRoot.department || null,
      profilePhoto: primaryRoot.profilePhoto || null,
      reportCount: (primaryRoot.subordinates || []).length,
    },
    directReports,
    unassignedCount,
  };
}

function computeRecentUpdates(users, recentAchievements = []) {
  const now = new Date();
  const updates = [];

  // 1. Recent joiners (last 30 days)
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000);
  for (const u of users) {
    const joined = u.joinDate || u.createdAt;
    if (joined && new Date(joined) >= thirtyDaysAgo) {
      updates.push({
        id: `join-${u.id}`,
        type: 'NEW_JOINER',
        userId: u.id,
        userName: u.name,
        profilePhoto: u.profilePhoto || null,
        department: u.department || null,
        title: `${u.name} joined ${u.department ? `the ${u.department} team` : 'your organization'}`,
        date: joined,
      });
    }
  }

  // 2. Work anniversaries (within +-14 days of today's month/day, tenure >= 1 year)
  for (const u of users) {
    if (!u.joinDate) continue;
    const j = new Date(u.joinDate);
    const years = now.getFullYear() - j.getFullYear();
    if (years < 1) continue;
    const thisYearAnniv = new Date(now.getFullYear(), j.getMonth(), j.getDate());
    const diffDays = Math.abs((now.getTime() - thisYearAnniv.getTime()) / 86400000);
    if (diffDays <= 14) {
      updates.push({
        id: `anniv-${u.id}`,
        type: 'ANNIVERSARY',
        userId: u.id,
        userName: u.name,
        profilePhoto: u.profilePhoto || null,
        department: u.department || null,
        title: `${u.name} completed ${years} ${years === 1 ? 'year' : 'years'} with us`,
        date: thisYearAnniv.toISOString(),
      });
    }
  }

  // 3. Recent achievements
  for (const ach of recentAchievements) {
    updates.push({
      id: `ach-${ach.id}`,
      type: 'ACHIEVEMENT',
      userId: ach.employeeId,
      userName: ach.employee?.name || 'Team Member',
      profilePhoto: ach.employee?.profilePhoto || null,
      department: ach.employee?.department || null,
      title: `${ach.employee?.name || 'Team Member'}: ${ach.title}`,
      date: ach.achievedOn || ach.createdAt,
    });
  }

  updates.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  return updates;
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/team/overview
// ─────────────────────────────────────────────────────────────────────────────
export async function getTeamOverview(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const callerId = req.user.id;
    const role = String(req.user.role || '').toUpperCase();
    const canEditOfficeImage = hasRole(role, ELEVATED_ROLES);

    const [tenant, settings, allActiveUsers, departments, currentUser, recentAchievements] = await Promise.all([
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { id: true, companyName: true, logoUrl: true, gstAddress: true },
      }),
      prisma.tenantSettings.findUnique({
        where: { tenantId },
        select: { logoUrl: true, officeImageUrl: true, orgDescription: true },
      }),
      prisma.tenantUser.findMany({
        where: {
          tenantId,
          isDeleted: false,
          status: { in: ['ACTIVE', 'INVITED'] },
          role: { notIn: ['PLATFORM_OWNER', 'PLATFORM_SALES'] },
        },
        orderBy: { name: 'asc' },
        select: SAFE_DIRECTORY_SELECT,
      }),
      prisma.department.findMany({
        where: { tenantId, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, description: true, color: true, headId: true, alternateHeadId: true },
      }),
      prisma.tenantUser.findUnique({
        where: { id: callerId },
        select: {
          id: true,
          name: true,
          department: true,
          departmentId: true,
          manager: { select: { id: true, name: true, designation: true, profilePhoto: true } },
        },
      }),
      prisma.achievement.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: { employee: { select: { id: true, name: true, profilePhoto: true, department: true } } },
      }),
    ]);

    const distinctLocations = new Set(
      allActiveUsers.map((u) => String(u.officeLocation || '').trim()).filter(Boolean)
    );
    const reportingTeams = buildReportingTeams(allActiveUsers);

    // Compute dynamic department counts (members + distinct reporting teams within department)
    const lower = (v) => String(v || '').trim().toLowerCase();
    const departmentCards = departments.map((dept) => {
      const deptMembers = allActiveUsers.filter(
        (u) => u.departmentId === dept.id || lower(u.department) === lower(dept.name)
      );
      const deptManagers = new Set(
        deptMembers.map((m) => m.managerId).filter(Boolean)
      );
      const teamCount = deptManagers.size > 0 ? deptManagers.size : (deptMembers.length > 0 ? 1 : 0);
      return {
        id: dept.id,
        name: dept.name,
        description: dept.description || null,
        color: dept.color || null,
        memberCount: deptMembers.length,
        teamCount,
      };
    });

    // Determine caller's My Team summary
    const myDirectReports = allActiveUsers.filter((u) => u.managerId === callerId);
    const myPeerMembers = currentUser?.manager?.id
      ? allActiveUsers.filter((u) => u.managerId === currentUser.manager.id)
      : [];
    const myTeamCount = myDirectReports.length > 0 ? myDirectReports.length : myPeerMembers.length;
    const myTeamName = myDirectReports.length > 0
      ? `${currentUser?.name || 'My'}'s Team`
      : currentUser?.department
        ? `${currentUser.department} Team`
        : 'Organization Team';

    const orgPreview = buildSafeOrgPreview(allActiveUsers);
    const allUpdates = computeRecentUpdates(allActiveUsers, recentAchievements);

    res.json({
      organization: {
        companyName: tenant?.companyName || 'Organization',
        logoUrl: settings?.logoUrl || tenant?.logoUrl || null,
        officeImageUrl: settings?.officeImageUrl || null,
        orgDescription:
          settings?.orgDescription || 'People, teams, and reporting structure across the company.',
        canEditOfficeImage,
      },
      stats: {
        totalEmployees: allActiveUsers.length,
        totalDepartments: departments.length,
        totalTeams: reportingTeams.length || (departments.length > 0 ? departments.length : 1),
        totalLocations: distinctLocations.size || (tenant?.gstAddress ? 1 : 0),
      },
      myTeam: {
        reportingManager: currentUser?.manager || null,
        teamName: myTeamName,
        teamMemberCount: myTeamCount,
        department: currentUser?.department || 'Unassigned',
      },
      orgPreview,
      recentUpdates: allUpdates.slice(0, 20),
      departments: departmentCards,
    });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/team/people
// Who's Who People Directory (supports name, email, employeeId, designation, department, skills)
// ─────────────────────────────────────────────────────────────────────────────
export async function getPeopleDirectory(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { search = '', department = 'all', role = 'all', page = '1', limit = '8' } = req.query;

    const p = Math.max(1, Number(page) || 1);
    const l = Math.min(50, Math.max(1, Number(limit) || 8));

    const { where } = buildTeamScopeWhere(req.user, tenantId, {
      department,
      role,
      includeSelf: true,
    });

    if (search && String(search).trim()) {
      const s = String(search).trim();
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { name: { contains: s, mode: 'insensitive' } },
            { email: { contains: s, mode: 'insensitive' } },
            { employeeId: { contains: s, mode: 'insensitive' } },
            { designation: { contains: s, mode: 'insensitive' } },
            { department: { contains: s, mode: 'insensitive' } },
            { primarySkills: { hasSome: [s] } },
            { secondarySkills: { hasSome: [s] } },
          ],
        },
      ];
    }

    const allMatching = await prisma.tenantUser.findMany({
      where,
      orderBy: [{ name: 'asc' }],
      select: {
        ...SAFE_DIRECTORY_SELECT,
        manager: { select: { id: true, name: true, designation: true, profilePhoto: true } },
      },
    });

    allMatching.sort((a, b) => {
      const rA = ROLE_AUTHORITY_RANK[String(a.role || '').toUpperCase()] || 0;
      const rB = ROLE_AUTHORITY_RANK[String(b.role || '').toUpperCase()] || 0;
      if (rB !== rA) return rB - rA;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });

    const total = allMatching.length;
    const items = allMatching.slice((p - 1) * l, p * l);

    res.json({
      items: items.map((u) => ({
        ...u,
        isLeadership: isLeadership(u),
      })),
      pagination: {
        page: p,
        limit: l,
        total,
        totalPages: Math.max(1, Math.ceil(total / l)),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/team/departments/:departmentId
// Department-wise teams & employee listing
// ─────────────────────────────────────────────────────────────────────────────
export async function getDepartmentDetail(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { departmentId } = req.params;

    const dept = await prisma.department.findFirst({
      where: { id: departmentId, tenantId, isActive: true },
      select: { id: true, name: true, description: true, color: true, headId: true, alternateHeadId: true },
    });
    if (!dept) return res.status(404).json({ error: 'Department not found' });

    const { where: scopeWhere } = buildTeamScopeWhere(req.user, tenantId, { includeSelf: true });
    const members = await prisma.tenantUser.findMany({
      where: {
        ...scopeWhere,
        OR: [
          { departmentId: dept.id },
          { department: { equals: dept.name, mode: 'insensitive' } },
        ],
      },
      orderBy: { name: 'asc' },
      select: {
        ...SAFE_DIRECTORY_SELECT,
        manager: { select: { id: true, name: true, designation: true, profilePhoto: true } },
      },
    });

    const teams = buildReportingTeams(members);

    res.json({
      department: dept,
      employees: members,
      teams,
    });
  } catch (err) {
    next(err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/team/office-image
// Update organization banner image & description (HR/Admin/Leadership only)
// ─────────────────────────────────────────────────────────────────────────────
export async function updateOfficeImage(req, res, next) {
  try {
    const tenantId = req.tenantId;
    const { officeImageUrl, orgDescription } = req.body || {};

    if (!officeImageUrl && orgDescription === undefined) {
      return res.status(400).json({ error: 'officeImageUrl or orgDescription is required' });
    }

    const updated = await prisma.tenantSettings.upsert({
      where: { tenantId },
      update: {
        ...(officeImageUrl !== undefined ? { officeImageUrl: officeImageUrl || null } : {}),
        ...(orgDescription !== undefined ? { orgDescription: orgDescription || null } : {}),
      },
      create: {
        tenantId,
        officeImageUrl: officeImageUrl || null,
        orgDescription: orgDescription || null,
      },
      select: { officeImageUrl: true, orgDescription: true },
    });

    res.json({ message: 'Organization banner updated', ...updated });
  } catch (err) {
    next(err);
  }
}
