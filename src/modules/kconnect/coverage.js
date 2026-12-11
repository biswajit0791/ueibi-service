/**
 * What K-Connect knows about every module of the platform — and what it
 * depends on, so a change elsewhere can't silently break it.
 *
 * Kept honest by tests/unit/kconnect.contract.test.js:
 *   - a new file in src/routes/ fails the test until it is listed here
 *     (use status 'todo' if K-Connect doesn't support it yet);
 *   - every endpoint in ACTION_ENDPOINTS must still be registered;
 *   - every status, role and database field below must still exist.
 *
 * See AGENTS.md ("Keeping K-Connect in sync") for what to change when it fails.
 *
 * status:
 *   'actions'        answers questions AND prepares changes (confirm cards)
 *   'answers'        answers questions only
 *   'partial'        some of the module is covered — `gaps` says what isn't
 *   'todo'           people will ask about it; not supported yet
 *   'dependency'     not a topic, but K-Connect reads it (scope, ranks, …)
 *   'not-applicable' platform plumbing, auth, billing, public pages, etc.
 */
export const MODULE_COVERAGE = {
  'goal.routes.js': { status: 'actions', topics: 'goal lists/detail, portfolio, delivery, forecasts; approve/reject, create, update target date/priority/people' },
  'task.routes.js': { status: 'actions', topics: 'tasks, blockers, milestones, workload, availability; status/progress/due/priority/owner, create, sign-off' },
  'leave.routes.js': { status: 'actions', topics: 'balances, requests, who is on leave; approve/reject leave & WFH', gaps: 'applying for leave from chat' },
  'activity.routes.js': { status: 'answers', topics: 'goal/task comments feed platform knowledge; notifications feed the digest' },
  'appraisal.routes.js': { status: 'partial', topics: 'my appraisal status, pending self-appraisals', gaps: 'peer / 360 feedback, nominations, appraisal parameters' },
  'onboarding.routes.js': { status: 'answers', topics: 'onboarding progress, new joiners' },
  'exit.routes.js': { status: 'answers', topics: 'exit status, active exits, clearance steps' },
  'policy.routes.js': { status: 'answers', topics: 'policies to accept, find a policy' },
  'employee.routes.js': { status: 'partial', topics: 'people directory, person summary', gaps: 'employee profile details' },
  'team.routes.js': { status: 'partial', topics: 'team workload', gaps: 'one-on-ones' },
  'cxo.routes.js': { status: 'todo', gaps: 'CXO Connect' },
  'profile.routes.js': { status: 'todo', gaps: 'profile setup / profile projects approvals' },
  'hr.routes.js': { status: 'todo', gaps: 'HR admin screens' },
  'dispute.routes.js': { status: 'todo', gaps: 'disputes' },
  'exReview.routes.js': { status: 'todo', gaps: 'ex-employer reviews' },
  'follower.routes.js': { status: 'todo', gaps: 'followers' },
  'hub.routes.js': { status: 'todo', gaps: 'hub' },
  'reports.routes.js': { status: 'todo', gaps: 'reports' },
  'department.routes.js': { status: 'dependency', topics: 'departments and department heads drive scope and "by department" answers' },
  'roleHierarchy.routes.js': { status: 'dependency', topics: 'custom role ranks drive the hierarchy rank ceiling' },
  'organizationStructure.routes.js': { status: 'dependency', topics: 'reporting lines drive scope' },
  'companySettings.routes.js': { status: 'dependency', topics: 'working days and holidays drive availability and forecasts' },
  'goalOption.routes.js': { status: 'dependency', topics: 'goal categories' },
  'message.routes.js': { status: 'not-applicable', topics: 'K-Connect must not replace Messages' },
  'dashboard.routes.js': { status: 'not-applicable', topics: 'dashboards (K-Connect computes its own)' },
  'dashboardSummary.routes.js': { status: 'not-applicable' },
  'finance.routes.js': { status: 'not-applicable', topics: 'tenant billing/finance' },
  'admin.routes.js': { status: 'not-applicable' },
  'auth.routes.js': { status: 'not-applicable' },
  'billing.routes.js': { status: 'not-applicable' },
  'bloodGroup.routes.js': { status: 'not-applicable' },
  'designation.routes.js': { status: 'not-applicable' },
  'dev.routes.js': { status: 'not-applicable' },
  'documentTemplate.routes.js': { status: 'not-applicable' },
  'gallery.routes.js': { status: 'not-applicable' },
  'health.routes.js': { status: 'not-applicable' },
  'legal.routes.js': { status: 'not-applicable' },
  'masterData.routes.js': { status: 'not-applicable' },
  'media.routes.js': { status: 'not-applicable' },
  'platform.routes.js': { status: 'not-applicable' },
  'registration.routes.js': { status: 'not-applicable' },
  'registrationConfig.routes.js': { status: 'not-applicable' },
  'subLogin.routes.js': { status: 'not-applicable' },
  'upload.routes.js': { status: 'not-applicable' },
  'webhook.routes.js': { status: 'not-applicable' },
};

/**
 * Endpoints chat actions send people's confirmed changes to. Mirrored by the
 * client allowlist in ueibi-new/src/modules/kconnect/actions.js — change both.
 */
export const ACTION_ENDPOINTS = [
  ['PATCH', '/leaves/:id/admin/approve', 'leave.routes.js'],
  ['PATCH', '/leaves/:id/admin/reject', 'leave.routes.js'],
  ['PATCH', '/leaves/:id/manager/approve', 'leave.routes.js'],
  ['PATCH', '/leaves/:id/manager/reject', 'leave.routes.js'],
  ['POST', '/goals/:id/activate-approve', 'goal.routes.js'],
  ['POST', '/goals/:id/approve', 'goal.routes.js'],
  ['POST', '/goals/:id/reject', 'goal.routes.js'],
  ['POST', '/goals/:id/hr-approve', 'goal.routes.js'],
  ['POST', '/goals/:id/hr-reject', 'goal.routes.js'],
  ['POST', '/goals', 'goal.routes.js'],
  ['PATCH', '/goals/:id', 'goal.routes.js'],
  ['POST', '/tasks', 'task.routes.js'],
  ['PATCH', '/tasks/:id', 'task.routes.js'],
  ['PATCH', '/tasks/:id/status', 'task.routes.js'],
  ['POST', '/tasks/:id/review/approve', 'task.routes.js'],
  ['POST', '/tasks/:id/review/reject', 'task.routes.js'],
];

/** Database fields K-Connect reads or writes through actions (model → fields). */
export const SCHEMA_DEPENDENCIES = {
  Goal: ['title', 'status', 'priority', 'progress', 'dueDate', 'targetDate', 'employeeId', 'ownerManagerId', 'assignments', 'updatedAt'],
  Task: ['title', 'status', 'progress', 'priority', 'dueDate', 'startDate', 'goalId', 'isStandalone', 'employeeId', 'assigneeIds', 'reviewStatus', 'updatedAt'],
  LeaveRequest: ['employeeId', 'requestType', 'type', 'startDate', 'endDate', 'totalDays', 'reason', 'status', 'managerStatus', 'hrStatus', 'leaveType'],
  TenantUser: ['name', 'role', 'status', 'department', 'designation', 'managerId'],
};
