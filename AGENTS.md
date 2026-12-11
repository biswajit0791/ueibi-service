# Agent notes — ueibi-service (Karyam backend)

Node/Express + Prisma (PostgreSQL), MongoDB for chat/K-Connect learning. Routes live in `src/routes/*.routes.js`, controllers in `src/controllers`, validation (zod) in `src/validations`. Several people work on different modules in parallel. Keep changes inside the module you are working on, and keep shared-file edits small.

## Keeping K-Connect in sync

K-Connect (`src/modules/kconnect`, the in-app assistant) answers questions about other modules' data. It also prepares changes in them (apply for / withdraw leave, self-appraisal, peer feedback, accept policies, comments, approve leave/goals/profile changes, create/update goals and tasks, message leadership, schedule 1:1s, appreciate, record achievements, follow work) that people confirm. Those changes go through the **same endpoints the screens use**. So when another module changes, K-Connect must follow.

**After pulling or changing any module, run:**

```bash
node --test tests/unit/kconnect.*.test.js
```

`tests/unit/kconnect.contract.test.js` fails when something K-Connect relies on moved. The failure message names the file to fix.

### What to update when you…

| You change | Update in K-Connect |
|---|---|
| **Add a new module** (a new `src/routes/*.routes.js`) | Add it to `src/modules/kconnect/coverage.js`: `todo` if people will ask about it, `not-applicable` if not. To support it, add a resolver in `resolvers/`, words in `nlu/vocabulary.js`, an intent in `nlu/classify.js` + `engine.js` HANDLERS, examples in `resolvers/conversation.js`. Every query must be AND-ed with the caller's scope from `data/scope.js` |
| **Rename/move/remove an endpoint** K-Connect sends to (goals, tasks, leave apply/cancel/decide, self-appraisal, peer feedback, policy sign, comments, notifications, profile change requests/appreciations, CXO messages, 1:1s, achievements, followers — see `ACTION_ENDPOINTS`) | `actions/plan.js`, `actions/engagePlan.js` or `actions/selfService.js` (paths and bodies), `ACTION_ENDPOINTS` in `coverage.js`, **and** the client allowlist in `ueibi-new/src/modules/kconnect/actions.js` |
| **Change a request body / zod schema** (`src/validations/{goal,task,leave,cxo,team,appraisal,policy}.schema.js`, or the profile/follower controllers) | `actions/plan.js` / `engagePlan.js` / `selfService.js` card `steps[].body`. The contract test validates every body K-Connect sends against these schemas |
| **Add/rename a status** (task, goal, leave, review) | `lib/format.js` (`OPEN_TASK_STATUSES`, `CLOSED_GOAL_STATUSES`, pills), `actions/plan.js` (`GOAL_STAGES`, `TASK_STATUS_OPTIONS`), `analytics/` if it changes "done"/"open" |
| **Change roles, approval rules, reporting lines, role ranks** (`src/lib/roles.js`, Role Hierarchy, department heads) | `data/scope.js` (who can see whom, the rank ceiling), `actions/plan.js` `leaveItems()` / `goalItems()` (which queue and route a role uses) |
| **Change a Prisma model K-Connect reads** (Goal, Task, LeaveRequest, TenantUser, …) | The resolver `select`s, and `SCHEMA_DEPENDENCIES` in `coverage.js` |
| **Change a frontend route** (`/uer/...`) | `LINKS` in `src/modules/kconnect/lib/format.js` |
| **Change working days / holidays settings** | `lib/workdays.js` |
| **Change leave rules** (balances, notice, half-day, documents) or **appraisal windows** | Nothing to copy — `actions/selfService.js` calls `leave.service` (`getBalances`, `calculateLeaveDuration`) and `lib/appraisalPeriods.js` directly. Keep those exported |

### K-Connect rules (don't break these)

- **K-Connect never writes to the database itself.** Changes are returned as an `action` card, and the person's browser calls the regular endpoint on Confirm. Don't add server-side shortcuts that bypass a module's controller.
- **Everything is scoped.** A person never sees, or acts on, anything outside their own scope. That includes anything about people ranked above them (e.g. the CMD).
- **No external LLM.** NLU is rule-based plus per-tenant learning (Mongo).
- Keep K-Connect code inside `src/modules/kconnect`. No Prisma schema changes for it.
- Data is live: answers read the DB on every question (≤60 s caches, cleared after confirmed actions). Platform knowledge retrains every 15 min. So new *records* need no work; only new *modules, fields, statuses or endpoints* do.

Details: `src/modules/kconnect/README.md`.
