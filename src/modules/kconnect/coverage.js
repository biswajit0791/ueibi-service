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
  'leave.routes.js': { status: 'actions', topics: 'balances, requests, who is on leave; apply for leave/WFH (balance, overlap, notice, half-day previews), withdraw pending requests, approve/reject', gaps: 'leave needing a supporting document (upload on the screen)' },
  'activity.routes.js': { status: 'actions', topics: 'goal/task comments feed platform knowledge; notifications feed the digest; comment on a task/goal, mark notifications read' },
  'appraisal.routes.js': { status: 'actions', topics: 'my appraisal status, pending self-appraisals, peer / 360 feedback (anonymised), appraisal parameters; guided self-appraisal (draft or submit), give peer feedback', gaps: 'manager / HR review screens' },
  'onboarding.routes.js': { status: 'answers', topics: 'onboarding progress, new joiners' },
  'exit.routes.js': { status: 'answers', topics: 'exit status, active exits, clearance steps' },
  'policy.routes.js': { status: 'actions', topics: 'policies to accept, find a policy; accept a policy (explicit read-and-agree tick)' },
  'employee.routes.js': { status: 'answers', topics: 'people directory, person summary, achievements & training records' },
  'team.routes.js': { status: 'actions', topics: 'team workload, one-on-ones, achievements; schedule a 1:1, record an achievement' },
  'cxo.routes.js': { status: 'actions', topics: 'CXO Connect inbox / my messages (anonymous senders stay hidden); message leadership' },
  'profile.routes.js': { status: 'actions', topics: 'profile change requests; approve/reject them, appreciate a colleague', gaps: 'editing your own profile (Profile screen)' },
  'hr.routes.js': { status: 'not-applicable', topics: 'public HR registration activation links' },
  'dispute.routes.js': { status: 'answers', topics: 'open disputes in your scope' },
  'exReview.routes.js': { status: 'not-applicable', topics: 'ex-employer reviews by external guests (public token flow)' },
  'follower.routes.js': { status: 'actions', topics: 'what I follow; follow a goal or task' },
  'hub.routes.js': { status: 'answers', topics: 'upcoming company events' },
  'reports.routes.js': { status: 'answers', topics: 'which reports you can run (opens the Reports screen)' },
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
  ['POST', '/cxo/messages', 'cxo.routes.js'],
  ['POST', '/team/:employeeId/one-on-ones', 'team.routes.js'],
  ['POST', '/team/:employeeId/achievements', 'team.routes.js'],
  ['POST', '/profile/change-requests/:requestId/approve', 'profile.routes.js'],
  ['POST', '/profile/change-requests/:requestId/reject', 'profile.routes.js'],
  ['POST', '/profile/:id/appreciations', 'profile.routes.js'],
  ['POST', '/followers', 'follower.routes.js'],
  ['POST', '/leaves', 'leave.routes.js'],
  ['POST', '/leaves/:id/cancel', 'leave.routes.js'],
  ['PATCH', '/performance-reviews/:id/self', 'appraisal.routes.js'],
  ['POST', '/appraisals/submit', 'appraisal.routes.js'],
  ['POST', '/peer-nominations/:id/feedback', 'appraisal.routes.js'],
  ['POST', '/policies/:id/sign', 'policy.routes.js'],
  ['POST', '/tasks/:id/comments', 'activity.routes.js'],
  ['POST', '/goals/:id/comments', 'activity.routes.js'],
  ['PATCH', '/notifications/read-all', 'activity.routes.js'],
];

/** Database fields K-Connect reads or writes through actions (model → fields). */
export const SCHEMA_DEPENDENCIES = {
  Goal: ['title', 'status', 'priority', 'progress', 'dueDate', 'targetDate', 'employeeId', 'ownerManagerId', 'assignments', 'updatedAt'],
  Task: ['title', 'status', 'progress', 'priority', 'dueDate', 'startDate', 'goalId', 'isStandalone', 'employeeId', 'assigneeIds', 'reviewStatus', 'updatedAt', 'actualCompletionDate'],
  LeaveRequest: ['employeeId', 'requestType', 'type', 'startDate', 'endDate', 'totalDays', 'reason', 'status', 'managerStatus', 'hrStatus', 'leaveType'],
  TenantUser: ['name', 'role', 'status', 'department', 'designation', 'managerId'],
  CxoMessage: ['ticketNumber', 'subject', 'category', 'status', 'isAnonymous', 'raisedById', 'targetLeaderId', 'assignedToId', 'dueAt', 'readByLeadershipAt', 'readByEmployeeAt'],
  PeerNomination: ['reviewerId', 'revieweeId', 'status', 'cycle', 'feedback'],
  OneOnOneMeeting: ['organiserId', 'participantId', 'scheduledAt', 'durationMins', 'agenda', 'location', 'status'],
  ProfileChangeRequest: ['employeeId', 'sectionLabel', 'section', 'action', 'status', 'submittedAt', 'assignedApproverId', 'delegatedToId', 'rejectionReason'],
  Dispute: ['raisedById', 'subjectEmployeeId', 'assignedToId', 'status', 'priority'],
  HubEvent: ['date'],
  Achievement: ['title', 'category', 'occurredOn'],
  TrainingRecord: ['name', 'status', 'completedAt'],
  Follower: ['entityType', 'entityId', 'userId'],
  AppraisalParameter: ['cycleId', 'name', 'order', 'isActive'],
  PerformanceReview: ['employeeId', 'cycleId', 'status', 'selfSubmittedAt', 'hrSignoffStatus', 'selfAccomplishments', 'selfWeaknesses', 'selfRating', 'dueDate', 'scores'],
  ReviewScore: ['reviewId', 'parameterId', 'selfScore'],
  AppraisalCycle: ['name', 'frequency', 'startDate', 'endDate', 'status'],
  PolicyAssignment: ['userId', 'policyId', 'status', 'dueAt', 'policyVersion', 'policyVersionLabel'],
  Notification: ['recipientId', 'isRead'],
};
