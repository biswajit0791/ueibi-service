import {
  AUTH_SECURITY,
  PUBLIC_SECURITY,
  idPathParam,
  queryParam,
  jsonBody,
  jsonResp,
  stdErrors,
} from './_helpers.js';

/**
 * Helper generating a consistent OpenAPI definition for leave approval/revocation endpoints.
 */
const makeLeaveRevokeOp = (summary, operationId, description) => ({
  tags: ['Leaves & WFH'],
  summary,
  description,
  operationId,
  security: AUTH_SECURITY,
  parameters: [idPathParam('id', 'Leave or WFH request ID')],
  requestBody: jsonBody({
    type: 'object',
    properties: {
      reason: { type: 'string', description: 'Optional reason / remarks for revocation' },
      remarks: { type: 'string', description: 'Alternate remarks field' },
    },
  }, false),
  responses: {
    200: jsonResp('Updated leave request record'),
    ...stdErrors(true),
  },
});

/**
 * OpenAPI definitions for Tasks, Dependencies, Milestones, Followers,
 * Goals, Team Downlines/Contributions, Leaves, and Appraisals/Concerns.
 */
export const workforceAndPerformanceSwagger = {
  tags: [
    { name: 'Dependencies', description: 'Cross-team task dependency requests, approvals, deliverable submissions & verification' },
    { name: 'Followers', description: 'Entity follower subscriptions for Tasks & Goals notifications' },
  ],
  schemas: {},
  paths: {
    // ── Tasks, Review & Milestones ──────────────────────────────────────────
    '/tasks/{id}': {
      get: {
        tags: ['Tasks'],
        summary: 'Get Single Task with Timing Details',
        description: 'Returns a single accessible task along with calculated schedule/timing metrics.',
        operationId: 'getTaskById',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Task ID')],
        responses: {
          200: jsonResp('Task object with timing breakdown'),
          ...stdErrors(true),
        },
      },
    },
    '/tasks/{id}/review/submit': {
      post: {
        tags: ['Tasks'],
        summary: 'Submit Goal Task for Completion Review',
        description: 'Marks a completed goal task as SUBMITTED so the goal owner or reporting manager can approve or reject it.',
        operationId: 'submitTaskForReview',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Task ID')],
        responses: {
          200: jsonResp('Submitted task record'),
          409: jsonResp('Task incomplete, already submitted/approved, or goal inactive'),
          ...stdErrors(true),
        },
      },
    },
    '/tasks/{id}/review/approve': {
      post: {
        tags: ['Tasks'],
        summary: 'Approve Submitted Goal Task',
        description: 'Approves a task submitted for completion review; auto-completes the parent goal once all tasks are approved.',
        operationId: 'approveTaskReview',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Task ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            comment: { type: 'string', description: 'Optional approval note' },
          },
        }, false),
        responses: {
          200: jsonResp('Approved task with goalCompleted flag'),
          409: jsonResp('Task not complete or already approved'),
          ...stdErrors(true),
        },
      },
    },
    '/tasks/{id}/review/reject': {
      post: {
        tags: ['Tasks'],
        summary: 'Request Changes on Submitted Task',
        description: 'Sends a submitted task back to the assignee for revision with mandatory comment feedback.',
        operationId: 'rejectTaskReview',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Task ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['comment'],
          properties: {
            comment: { type: 'string', description: 'Required explanation of requested changes' },
          },
        }),
        responses: {
          200: jsonResp('Task returned with REJECTED review status'),
          409: jsonResp('Task is not in SUBMITTED state'),
          ...stdErrors(true),
        },
      },
    },
    '/milestones/assigned-to-me': {
      get: {
        tags: ['Tasks'],
        summary: 'List Milestones Assigned to Current User',
        description: 'Returns milestones across accessible or cross-team tasks directly assigned to the authenticated user.',
        operationId: 'listMyAssignedMilestones',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Assigned milestones list'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/tasks/{id}/milestones/{mid}/live-status.svg': {
      get: {
        tags: ['Tasks'],
        summary: 'Render Public Live-Status SVG Badge for Milestone',
        description: 'Public image endpoint returning a live checkpoint SVG visualization embedded in milestone escalation emails.',
        operationId: 'getMilestoneLiveStatusSvg',
        security: PUBLIC_SECURITY,
        parameters: [
          idPathParam('id', 'Task ID'),
          idPathParam('mid', 'Milestone ID'),
        ],
        responses: {
          200: {
            description: 'Live SVG progress card',
            content: {
              'image/svg+xml': { schema: { type: 'string' } },
            },
          },
          404: { $ref: '#/components/responses/NotFound' },
        },
      },
    },

    // ── Dependencies ────────────────────────────────────────────────────────
    '/tasks/{taskId}/dependency': {
      post: {
        tags: ['Dependencies'],
        summary: 'Create Cross-Team Task Dependency',
        description: 'Requests a pre or post dependency from a target manager on behalf of a source task.',
        operationId: 'createTaskDependency',
        security: AUTH_SECURITY,
        parameters: [idPathParam('taskId', 'Source Task ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['title', 'targetManagerId'],
          properties: {
            dependencyType: { type: 'string', enum: ['pre', 'post'], default: 'pre' },
            targetManagerId: { type: 'string', description: 'Manager user ID responsible for fulfilling dependency' },
            title: { type: 'string' },
            description: { type: 'string' },
            dueDate: { type: 'string', format: 'date-time' },
            weight: { type: 'number', default: 10 },
          },
        }),
        responses: {
          201: jsonResp('Created dependency object'),
          400: { $ref: '#/components/responses/ValidationError' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/tasks/{taskId}/dependencies': {
      get: {
        tags: ['Dependencies'],
        summary: 'List Task Dependencies',
        description: 'Returns all upstream and downstream dependencies linked to a task.',
        operationId: 'getTaskDependencies',
        security: AUTH_SECURITY,
        parameters: [idPathParam('taskId', 'Task ID')],
        responses: {
          200: jsonResp('Array of dependencies'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/dependencies/pending-approvals': {
      get: {
        tags: ['Dependencies'],
        summary: 'Get Pending Dependency Approvals',
        description: 'Returns incoming dependency requests awaiting the authenticated manager approval.',
        operationId: 'getPendingDependencyApprovals',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Pending dependency approval items'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/dependencies/{id}/approve': {
      post: {
        tags: ['Dependencies'],
        summary: 'Approve Task Dependency Request',
        description: 'Approves a dependency request and assigns downline employee(s) to execute its deliverable.',
        operationId: 'approveTaskDependency',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Dependency ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            downlineEmployeeIds: { type: 'array', items: { type: 'string' } },
            notes: { type: 'string' },
          },
        }, false),
        responses: {
          200: jsonResp('Approved dependency'),
          400: { $ref: '#/components/responses/ValidationError' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/dependencies/{id}/reject': {
      post: {
        tags: ['Dependencies'],
        summary: 'Reject Task Dependency Request',
        description: 'Rejects an incoming dependency request with a required explanation.',
        operationId: 'rejectTaskDependency',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Dependency ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['reason'],
          properties: {
            reason: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Rejected dependency'),
          400: { $ref: '#/components/responses/ValidationError' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/dependencies/{id}/submit': {
      post: {
        tags: ['Dependencies'],
        summary: 'Submit Dependency Deliverable',
        description: 'Submits completed work notes for an approved dependency deliverable.',
        operationId: 'submitDependencyDeliverable',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Dependency ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            deliverableNotes: { type: 'string' },
          },
        }, false),
        responses: {
          200: jsonResp('Submitted deliverable state'),
          400: { $ref: '#/components/responses/ValidationError' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/dependencies/{id}/verify': {
      post: {
        tags: ['Dependencies'],
        summary: 'Verify Completed Dependency Deliverable',
        description: 'Verifies and accepts a submitted dependency deliverable, unblocking dependent work.',
        operationId: 'verifyDependencyDeliverable',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Dependency ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            verificationNotes: { type: 'string' },
          },
        }, false),
        responses: {
          200: jsonResp('Verified dependency result'),
          400: { $ref: '#/components/responses/ValidationError' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/dependencies/{id}/rework': {
      post: {
        tags: ['Dependencies'],
        summary: 'Request Dependency Rework',
        description: 'Sends a submitted dependency deliverable back for rework with mandatory reason.',
        operationId: 'requestDependencyRework',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Dependency ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['reworkReason'],
          properties: {
            reworkReason: { type: 'string' },
          },
        }),
        responses: {
          200: jsonResp('Dependency returned for rework'),
          400: { $ref: '#/components/responses/ValidationError' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },

    // ── Team Downlines & Contributions ──────────────────────────────────────
    '/team/my-downlines': {
      get: {
        tags: ['Team'],
        summary: 'List My Reporting Downlines',
        description: 'Returns employees reporting directly/indirectly under the authenticated manager.',
        operationId: 'getMyDownlines',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Downline employees array'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/team/managers/{managerId}/downlines': {
      get: {
        tags: ['Team'],
        summary: 'List Manager Downlines',
        description: 'Returns reporting downlines under a specified manager ID.',
        operationId: 'getManagerDownlines',
        security: AUTH_SECURITY,
        parameters: [idPathParam('managerId', 'Manager User ID')],
        responses: {
          200: jsonResp('Downline employees array'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/team/{id}/milestone-contributions': {
      get: {
        tags: ['Team'],
        summary: 'Get Employee Milestone Contributions',
        description: 'Lists completed task milestones (including external/cross-goal work) for an employee, optionally filtered by FY.',
        operationId: 'getTeamMilestoneContributions',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'Employee User ID'),
          queryParam('fy', 'string', 'Financial year filter (e.g. FY 2026-27)'),
        ],
        responses: {
          200: jsonResp('Milestone contributions summary with on-time/external breakdown'),
          ...stdErrors(true),
        },
      },
    },

    // ── Followers & Goals Owners ────────────────────────────────────────────
    '/followers': {
      get: {
        tags: ['Followers'],
        summary: 'List Followers of an Entity',
        description: 'Lists users following a specified entity (goal, task, etc.) within the tenant.',
        operationId: 'listEntityFollowers',
        security: AUTH_SECURITY,
        parameters: [
          { name: 'entityType', in: 'query', required: true, schema: { type: 'string' }, description: 'Entity type (e.g. goal, task)' },
          { name: 'entityId', in: 'query', required: true, schema: { type: 'string' }, description: 'Target entity ID' },
        ],
        responses: {
          200: jsonResp('Followers list'),
          400: { $ref: '#/components/responses/ValidationError' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
      post: {
        tags: ['Followers'],
        summary: 'Add Follower to Entity',
        description: 'Subscribes the caller or specified userId as a follower of a goal/task entity.',
        operationId: 'addEntityFollower',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['entityType', 'entityId'],
          properties: {
            entityType: { type: 'string' },
            entityId: { type: 'string' },
            userId: { type: 'string', description: 'Optional target userId (defaults to caller)' },
          },
        }),
        responses: {
          201: jsonResp('Follower record created'),
          ...stdErrors(true),
        },
      },
      delete: {
        tags: ['Followers'],
        summary: 'Remove Follower from Entity',
        description: 'Unsubscribes the caller or specified userId from an entity.',
        operationId: 'removeEntityFollower',
        security: AUTH_SECURITY,
        requestBody: jsonBody({
          type: 'object',
          required: ['entityType', 'entityId'],
          properties: {
            entityType: { type: 'string' },
            entityId: { type: 'string' },
            userId: { type: 'string', description: 'Optional target userId (defaults to caller)' },
          },
        }),
        responses: {
          200: jsonResp('Follower removed'),
          ...stdErrors(true),
        },
      },
    },
    '/goals/eligible-owners': {
      get: {
        tags: ['Goals'],
        summary: 'Get Eligible Goal Owners',
        description: 'Returns leadership/management users eligible to act as Goal Owner based on caller role and reporting upline.',
        operationId: 'getEligibleGoalOwners',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Eligible goal owner users'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/goals/owners': {
      get: {
        tags: ['Goals'],
        summary: 'Get Eligible Goal Owners (Alias)',
        description: 'Alias of /goals/eligible-owners returning users eligible to own goals.',
        operationId: 'getGoalOwnersAlias',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Eligible goal owner users'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },

    // ── Leaves & WFH Timing / Revoke Actions ────────────────────────────────
    '/leaves/timing-policy': {
      get: {
        tags: ['Leaves & WFH'],
        summary: 'Get Leave Application Timing Policy',
        description: 'Returns company working-hours timing cutoffs and leave submission rules for a given target date.',
        operationId: 'getLeaveTimingPolicy',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('date', 'string', 'Target leave date (YYYY-MM-DD)', { format: 'date' }),
        ],
        responses: {
          200: jsonResp('Leave timing cutoff policy'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/leaves/{id}/revoke': {
      patch: makeLeaveRevokeOp(
        'Revoke Approved Leave Request (Role-Routed)',
        'revokeLeaveRequest',
        'Revokes a previously approved leave/WFH request, routing automatically by caller authority (Admin/HR/Manager).',
      ),
    },
    '/leaves/{id}/admin/revoke': {
      patch: makeLeaveRevokeOp(
        'Admin Revoke Approved Leave Request',
        'adminRevokeLeaveRequest',
        'Revokes an approved leave/WFH request with Super Admin / Admin / HR / Leadership privileges.',
      ),
    },
    '/leaves/{id}/hr/revoke': {
      patch: makeLeaveRevokeOp(
        'HR Revoke Approved Leave Request',
        'hrRevokeLeaveRequest',
        'Revokes an approved leave/WFH request at HR approval level.',
      ),
    },
    '/leaves/{id}/manager/revoke': {
      patch: makeLeaveRevokeOp(
        'Manager Revoke Approved Leave Request',
        'managerRevokeLeaveRequest',
        'Revokes an approved leave/WFH request for a reporting direct report.',
      ),
    },

    // ── Appraisals, Periodic Reviews & Review Concerns ──────────────────────
    '/appraisal-periods/tracker': {
      get: {
        tags: ['Appraisals'],
        summary: 'Get Financial Year Appraisal Completion Tracker',
        description: 'Returns employee submission/review status matrix across monthly or quarterly periods of a financial year (HR/Admin).',
        operationId: 'getAppraisalPeriodTracker',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('frequency', 'string', 'Review frequency', { enum: ['MONTHLY', 'QUARTERLY'], default: 'MONTHLY' }),
          { name: 'fiscalYearStartYear', in: 'query', required: true, schema: { type: 'integer', minimum: 2000, maximum: 2100 }, description: 'Starting year of the fiscal year (e.g. 2026)' },
          queryParam('department', 'string', 'Optional department filter'),
        ],
        responses: {
          200: jsonResp('Period-by-employee review status matrix'),
          ...stdErrors(true),
        },
      },
    },
    '/appraisals/periodic-submissions': {
      get: {
        tags: ['Appraisals'],
        summary: 'List Periodic Monthly/Quarterly Submissions',
        description: 'Lists monthly/quarterly appraisal submissions and team-table metrics for HR or reporting managers.',
        operationId: 'listPeriodicAppraisalSubmissions',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('fiscalYear', 'integer', 'Financial year start year (e.g. 2026)'),
          queryParam('period', 'string', 'Period key filter (e.g. MONTHLY:April 2026)'),
        ],
        responses: {
          200: jsonResp('Periodic appraisal timeline and employee submissions'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/appraisals/{id}/hr-review': {
      patch: {
        tags: ['Appraisals'],
        summary: 'HR Review & Lock Periodic Appraisal',
        description: 'Adds HR remarks on a monthly/quarterly appraisal and optionally locks it (COMPLETED).',
        operationId: 'hrReviewPeriodicAppraisal',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Performance Review ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            hrRemarks: { type: 'string', maxLength: 5000 },
            lock: { type: 'boolean', default: false, description: 'Lock appraisal permanently (requires hrRemarks)' },
          },
        }),
        responses: {
          200: jsonResp('Updated periodic appraisal review'),
          409: jsonResp('Appraisal not submitted or already locked'),
          ...stdErrors(true),
        },
      },
    },
    '/peer-feedback/submitted-by-me': {
      get: {
        tags: ['Appraisals'],
        summary: 'List 360 Peer Feedback Submitted by Me',
        description: 'Returns completed peer feedback reviews submitted by the authenticated reviewer.',
        operationId: 'getSubmittedPeerFeedback',
        security: AUTH_SECURITY,
        responses: {
          200: jsonResp('Submitted peer feedback items'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/performance-reviews/mine/periods': {
      get: {
        tags: ['Appraisals'],
        summary: 'Get Current User Periodic Appraisal Timeline',
        description: 'Returns monthly and quarterly appraisal slots for a financial year with availability and submission state.',
        operationId: 'getMyAppraisalPeriods',
        security: AUTH_SECURITY,
        parameters: [
          queryParam('fiscalYear', 'integer', 'Financial year start year (defaults to current FY)'),
        ],
        responses: {
          200: jsonResp('User periodic appraisal slots'),
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/performance-reviews/{id}/link': {
      get: {
        tags: ['Appraisals'],
        summary: 'Resolve UI Navigation Target for Review',
        description: 'Resolves frequency, fiscalYear, period, and viewer perspective (SELF/MANAGER/HR) for a review ID.',
        operationId: 'getPerformanceReviewLink',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Performance Review ID')],
        responses: {
          200: jsonResp('Review deep-link descriptor'),
          ...stdErrors(true),
        },
      },
    },
    '/performance-reviews/{id}/share-results': {
      post: {
        tags: ['Appraisals'],
        summary: 'Share Final Appraisal Results with Employee',
        description: 'Computes/records Work Score, Average Manager Rating, HR Rating & remarks and releases results to the employee.',
        operationId: 'shareReviewResults',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Performance Review ID')],
        requestBody: jsonBody({
          type: 'object',
          properties: {
            hrRating: { type: 'number', minimum: 1, maximum: 5 },
            hrRemarks: { type: 'string' },
            workScore: { type: 'number', description: 'Optional manual override for workScore' },
            averageManagerRating: { type: 'number', description: 'Optional manual override for averageManagerRating' },
          },
        }, false),
        responses: {
          200: jsonResp('Released performance review results'),
          409: jsonResp('Review not ready or already finalised'),
          ...stdErrors(true),
        },
      },
    },
    '/performance-reviews/{id}/concerns': {
      get: {
        tags: ['Appraisals'],
        summary: 'List Review Concerns',
        description: 'Lists all concern tickets raised on a performance review.',
        operationId: 'listReviewConcerns',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Performance Review ID')],
        responses: {
          200: jsonResp('Review concern items'),
          ...stdErrors(true),
        },
      },
      post: {
        tags: ['Appraisals'],
        summary: 'Raise Concern on Performance Review Ratings',
        description: 'Allows the reviewed employee to raise an appraisal concern after manager rating and before finalisation.',
        operationId: 'raiseReviewConcern',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Performance Review ID')],
        requestBody: jsonBody({
          type: 'object',
          required: ['comment'],
          properties: {
            comment: { type: 'string', minLength: 5, description: 'Detailed reason for raising the rating concern' },
          },
        }),
        responses: {
          201: jsonResp('Created review concern ticket'),
          409: jsonResp('Review already finalised or not yet manager-rated'),
          ...stdErrors(true),
        },
      },
    },
    '/performance-reviews/{id}/concerns/{cid}/respond': {
      post: {
        tags: ['Appraisals'],
        summary: 'Respond to Appraisal Concern',
        description: 'Allows HR, reporting manager, or skip-level manager (on escalated tickets) to respond to a concern.',
        operationId: 'respondToReviewConcern',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'Performance Review ID'),
          idPathParam('cid', 'Concern ID'),
        ],
        requestBody: jsonBody({
          type: 'object',
          required: ['response'],
          properties: {
            response: { type: 'string', minLength: 1 },
            markResolved: { type: 'boolean', default: true },
          },
        }),
        responses: {
          200: jsonResp('Updated review concern'),
          409: jsonResp('Concern closed or awaiting employee decision'),
          ...stdErrors(true),
        },
      },
    },
    '/performance-reviews/{id}/concerns/{cid}/decision': {
      post: {
        tags: ['Appraisals'],
        summary: 'Employee Decision on HR Concern Answer',
        description: 'Allows the employee to ACCEPT (closes concern) or DISPUTE (escalates to skip-level & HR) an answer.',
        operationId: 'decideReviewConcern',
        security: AUTH_SECURITY,
        parameters: [
          idPathParam('id', 'Performance Review ID'),
          idPathParam('cid', 'Concern ID'),
        ],
        requestBody: jsonBody({
          type: 'object',
          required: ['decision'],
          properties: {
            decision: { type: 'string', enum: ['ACCEPT', 'DISPUTE'] },
            note: { type: 'string', description: 'Required (min 5 chars) when decision is DISPUTE' },
          },
        }),
        responses: {
          200: jsonResp('Concern decision recorded'),
          409: jsonResp('No resolved answer awaiting decision or review finalised'),
          ...stdErrors(true),
        },
      },
    },
    '/performance-reviews/{id}/finalise': {
      post: {
        tags: ['Appraisals'],
        summary: 'Finalise and Lock Performance Review',
        description: 'HR final sign-off locking the review permanently once no OPEN/ESCALATED concerns remain.',
        operationId: 'finalisePerformanceReview',
        security: AUTH_SECURITY,
        parameters: [idPathParam('id', 'Performance Review ID')],
        responses: {
          200: jsonResp('Finalised review record'),
          400: jsonResp('Open or escalated concerns remain unresolved'),
          ...stdErrors(true),
        },
      },
    },
  },
};
