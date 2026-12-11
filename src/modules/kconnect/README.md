# K-Connect (Karyam Assistant): backend module

Ask-for-updates assistant. It is rule-based (no LLM and no external AI service) and it learns from usage.
The module is self-contained. Its only shared touch points are 2 lines in `src/app.js` and the `kconnect`
entry in `roleHierarchy.service.js`, which the sidebar visibility needs.

## API (all routes require auth, a tenant and the `kconnect` module visibility)
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/kconnect/ask` | `{ text, refs?, context?, tzOffset, source?, replyTo? }` → answer + cards + follow-ups |
| GET | `/api/kconnect/summary?tzOffset=` | Launcher badge, welcome counts, "You often ask" and "Popular" chips |
| GET | `/api/kconnect/suggest?type=work\|person\|policy&q=` | Composer `#` / `@` typeahead |
| POST | `/api/kconnect/feedback` | `{ answerId, helpful }`, the 👍/👎 learning signal |
| GET | `/api/kconnect/insights?tzOffset=` | What has been learned, for every member, filtered by rank and scope |
| DELETE | `/api/kconnect/learning` | Forget the tenant's lessons (SUPER_ADMIN, ADMIN, CMD) |
| POST | `/api/kconnect/refresh` | After a confirmed chat action: drop the tenant's short-lived caches |

## Layout
- `nlu/`: parse → concepts → intent scoring, with typo tolerance and fuzzy title matching
- `data/`: scope (RBAC, mirrors the Goals/Tasks rules), directory, search index (all cached)
- `resolvers/`: one function per topic. Every query is ANDed with the caller's scope.
- `learning/`: the self-learning loop (described below)
- `analytics/`: learned working profiles and the performance, availability and delivery-forecast models (pure)
- `knowledge/`: platform knowledge trained on goals, tasks, milestones and comments
- `actions/`: chat actions. `detect.js` parses commands, `dates.js` reads dates, `plan.js` builds confirmation cards for goals/tasks/leave/approvals, `engagePlan.js` for CXO Connect, 1:1s, appreciation, achievements and following, `common.js` holds the shared card helpers
- `resolvers/engage.js`: CXO Connect, 360 feedback, 1:1s, profile change requests, disputes, Hub events, achievements & training, followed work, reports, appraisal parameters
- `engine.js`: orchestration. `answer()` is the only entry point.

## Company lexicon (learned from live data)
`data/lexicon.js` reads each tenant's active leave types and published policies every 10 minutes. It maps their
words to topics:
- leave codes, and the initials of multi-word names (e.g. Casual Leave → `cl`), map to leave
- policy title words and acronyms (e.g. `posh`, `travel`) map to policy

Lexicon words are applied only when a question has no topic of its own, so they never override normal understanding.

## Leadership analytics
| Ask | Intent | How it's worked out |
|---|---|---|
| "How many ongoing projects?" | `project.portfolio` | Goals in scope, each forecast from its open tasks |
| "Which projects will be delivered next week?" | `project.delivery` | Goals due in the window (next week, next N days…), with forecasts |
| "Which projects will slip?" | `project.forecast` | Goals forecast to finish after their due date |
| "Who is performing best / poorly?", "How am I performing?" | `team.performance` | Score 0–100: 40% on-time delivery, 25% manager rating, 20% output vs team, 15% overdue backlog. Small samples are shrunk toward the team. Trend compares the two halves of the window. |
| "Who will be free in the next 15 days?", "When will Rohit be free?" | `team.availability` | Open tasks projected with each person's learned pace and parallel load, spread over working days, minus approved leave and company holidays. When nobody has room, says who frees up first. |

Learned per person, from completed tasks (`analytics/model.js`):
- pace: actual vs planned duration
- parallel load: overlapping actual spans, or the current plan's overlap if that is higher
- on-time rate and average rating

Working days and holidays come from Company Settings. Goal detail answers include a delivery forecast.

## Platform knowledge (`knowledge/corpus.js`)
Retrained every `KCONNECT_KNOWLEDGE_TTL_MS` from goal and task titles, descriptions, tags, milestones and comments:
- TF-IDF document vectors: a question can find work by its description or comments, not only by its title
- associations from co-occurrence (PMI), used for query expansion
- typo correction toward the company's own vocabulary

Colleague names and numbers are dropped, and text stays in memory only.

## Chat actions (`actions/`)
Commands such as "approve all pending leaves", "reject Tanvi's leave because of the release", "mark the KYC task as done", "set progress of X to 60%", "push X by 3 days", "reassign X to Karthik", "create a task … for Rohan by Friday", "create a goal "…" for Arjun and Karthik by 31 March" and "add Karthik to the X goal".

**K-Connect never writes.** The engine spots a sentence that starts with an instruction (`detect.js`). The planner (`plan.js`) then finds the records within the caller's scope (same rules as answers, including the rank ceiling) and returns an `action` card. The card holds editable fields and the exact request(s) to send. On **Confirm**, the browser calls the same endpoints the screens use, with the person's own session. So permissions, leave balances, weightage gates, workflow states, audit logs and notifications all apply unchanged.

| Command | Endpoint (same as the screen) |
|---|---|
| Approve/reject leave & WFH | `PATCH /leaves/:id/admin/…` for HR, Admin, CMD and Super Admin; `PATCH /leaves/:id/manager/…` for managers |
| Approve/reject goal | `POST /goals/:id/activate-approve`, `/approve`, `/hr-approve` (by stage); `/reject` or `/hr-reject` |
| Approve/reject task sign-off | `POST /tasks/:id/review/approve\|reject` |
| Create task / goal | `POST /tasks`, `POST /goals` (caller owns the goal, `AUTO_APPROVE`, like GoalForm) |
| Edit task | `PATCH /tasks/:id` (progress, due date, priority, owner) and `PATCH /tasks/:id/status` |
| Edit goal | `PATCH /goals/:id` (target date, priority, `addEmployeeIds`) |
| Approve/reject profile changes | `POST /profile/change-requests/:id/approve` (`remarks`) / `reject` (`rejectionReason`) |
| Message leadership ("tell the CMD that…", "send an anonymous concern to management…") | `POST /cxo/messages`. Messages to colleagues are pointed to Messages |
| Schedule a 1:1 ("book a 30 min 1:1 with my manager tomorrow at 4pm about …") | `POST /team/:employeeId/one-on-ones` (`scheduledAt` sent as an ISO time from the browser's timezone) |
| Appreciate someone in your team | `POST /profile/:id/appreciations` (pending approval unless you are their manager or HR) |
| Record an achievement | `POST /team/:employeeId/achievements` |
| Follow a goal or task | `POST /followers` (the server adds the user) |
| Apply for leave / WFH ("apply for casual leave 15–17 Dec for a family function", "wfh tomorrow", "half day tomorrow afternoon", "take next week off") | `POST /leaves`. Preview uses leave.service's own duration and balance; warns on low balance (and suggests a type that covers it), notice period, half-day rules, max consecutive days and your own overlapping requests; managers see which reports are away. Leave needing a document is sent to the screen |
| Withdraw a pending leave / WFH | `POST /leaves/:id/cancel` (approved leave → ask the manager to revoke) |
| Guided self-appraisal ("fill my self appraisal", "start…" = draft) | `PATCH /performance-reviews/:id/self` (or `POST /appraisals/submit` when no review exists yet). One 1–5 rating per active parameter of the review's cycle, prior scores kept, accomplishments drafted from tasks/goals/achievements of the period, "Submit now" tick switches Submit ↔ Save draft. Locked reviews and unopened periodic windows (`lib/appraisalPeriods.js`) get no card |
| Give peer feedback | `POST /peer-nominations/:id/feedback`. Names are matched only against people who asked *you* |
| Accept a policy | `POST /policies/:id/sign` with an explicit, required read-and-agree tick; one policy per acceptance |
| Comment on a task / goal | `POST /tasks/:id/comments`, `POST /goals/:id/comments` |
| Mark notifications read | `PATCH /notifications/read-all` |

Cards can carry `next` chips shown after a successful confirm, and detail answers offer quick actions ("Mark it done", "Push by 3 days", "Approve it", "Schedule a 1:1", "Appreciate …"). Field types: text, textarea, date, datetime, percent, select, multiselect, checkbox (a `required` checkbox must be ticked) and rating (1–5 in half steps). `help` shows under a field; `confirmBy` / `successBy` switch the button and result text on a checkbox (Submit ↔ Save draft). Body tokens: `$key`, `$key[0]`, `$!key`, `$fy:key`, `$iso:key`, `$num:key`. Path placeholders such as `/team/$participant/one-on-ones` are filled in the browser and must be id-shaped.

Privacy in the engagement answers: anonymous CXO senders are shown as "Anonymous"; peer feedback goes through `lib/privacy.js` like the Feedback screen (someone else's 360 is CMD/Super Admin only); a name outside the caller's view gets a neutral "not in your view" answer that never confirms the person exists.

Safety:
- The client (`ueibi-new/src/modules/kconnect/actions.js`) only calls the endpoints listed above (method + path allowlist).
- Fields the person didn't change are never sent.
- Rejections require a reason.
- Bulk cards list every record with a checkbox, and each record's result (including refusals) is shown.
- A confirmed or cancelled card can't be re-run, even after a reload.
- Goal status and progress can't be set directly: they come from tasks and reviews, as on the screen.
- Employees can't reassign work.
- A command that only *sounds* like one ("update me on…", "give me…", "how do I approve…") is still answered as a question.

## Hierarchy
- **Rank ceiling** (`data/scope.js`, `KCONNECT_RANK_CEILING`): K-Connect never answers about people ranked above the asker in Role Hierarchy (custom ranks respected). For example, an Admin or HR never sees the CMD's goals, tasks, performance or availability through the assistant. Work the asker is personally part of stays visible.
- Knowledge lookups, topics and associations use only records the asker can open.
- Each lesson records the most junior rank that taught it (`minRank`). Learned words are shown only to people at or above that rank, and lessons with no rank are shown to administrators only.
- Usage totals and unanswered words are for administrators and HR. Reset is for SUPER_ADMIN, ADMIN and CMD.
- Team performance and availability need people to lead and Task Board reach. Everyone else gets their own numbers.

## Self-learning
| Signal | Lesson |
|---|---|
| Unsure answer, then the user taps "Did you mean" | words of the first question → the picked topic (strong) |
| Miss or unsure answer, then the user rephrases and gets a confident answer | words of the first question → the new topic (medium) |
| 👍 / 👎 | reinforces / weakens words → that topic |
| "I didn't understand" | unknown words are listed for admins (never auto-used) |
| Every answer | company "popular" topics and personal habits |
| Rule-confident typed question (self-training) | its unknown words → that topic (weak, `KCONNECT_SELF_TRAIN_WEIGHT`) |

How the model works: a per-tenant Naive Bayes over concept and unknown-word features, blended with the rules.
Confident rules always win. Learning decides only the unsure cases and near-ties.

Guardrails:
- Learning only picks *which topic* answers. Resolvers still enforce permissions.
- A lesson is used only after `KCONNECT_LEARN_MIN_VOTERS` distinct people have taught it.
- Each person has a daily cap on lessons.
- Lessons fade over time (half-life).
- Lessons are per tenant.
- Only short tokens and hashed user keys are stored. Raw questions, names, quoted titles and numbers are never stored.

Storage: MongoDB collections `kconnect_lessons`, `kconnect_intent_stats` and `kconnect_user_habits`.
There is no Prisma migration. If Mongo is offline, learning pauses and answers keep working.

## Environment (all optional)
| Variable | Default | Meaning |
|---|---|---|
| `KCONNECT_ENABLED` | `true` | Kill switch for every route |
| `KCONNECT_ASK_LIMIT_PER_MIN` | `40` | Questions per user per minute |
| `KCONNECT_LOOKUP_LIMIT_PER_MIN` | `180` | Summary, typeahead and feedback calls per user per minute |
| `KCONNECT_SCOPE_TTL_MS` / `KCONNECT_SUMMARY_TTL_MS` | `60000` / `30000` | Cache lifetimes |
| `KCONNECT_SLOW_LOG_MS` | `800` | Answers slower than this are logged (intent only) |
| `KCONNECT_LEARNING` | `true` | Turn learning on or off |
| `KCONNECT_LEARN_MIN_VOTERS` | `2` | Distinct people needed before a lesson is used |
| `KCONNECT_LEARN_HALF_LIFE_DAYS` | `90` | How fast old lessons fade |
| `KCONNECT_LEARN_DAILY_CAP` | `40` | Max lessons per person per day |
| `KCONNECT_LEARN_MODEL_TTL_MS` | `300000` | How long a tenant model is kept before it is reloaded |
| `KCONNECT_SELF_TRAIN_WEIGHT` | `0.2` | Weight of self-training lessons (0 turns it off) |
| `KCONNECT_RANK_CEILING` | `true` | Hide people ranked above the asker |
| `KCONNECT_ACTIONS` | `true` | Chat actions (`false` answers commands as questions) |
| `KCONNECT_ACTION_BATCH_LIMIT` | `25` | Most records one confirmation card offers |
| `KCONNECT_KNOWLEDGE_TTL_MS` | `900000` | How often platform knowledge is retrained |
| `KCONNECT_PERFORMANCE_DAYS` / `KCONNECT_PACE_DAYS` | `90` / `180` | History used for scores and pace learning |
| `KCONNECT_AVAILABILITY_DAYS` | `15` | Default "who will be free" window |

Frontend: set `VITE_KCONNECT_ENABLED=false` to hide the launcher, page and route.

## Tests
`node --test tests/unit/kconnect.*.test.js` (217 tests): NLU, engine, scoping and hierarchy, learning, analytics models, platform knowledge, chat actions, the engagement modules (`kconnect.engage.test.js`: anonymity, scope, planners), self-service (`kconnect.selfservice.test.js`: date ranges, leave rules, appraisal locks/windows, feedback privacy, policy acknowledgement) and the platform contract. `kconnect.actions.test.js` also checks that every planned request is on the client allowlist. A read-only smoke test against the live DB is described in the PR.

## Staying in sync with other modules
`coverage.js` lists every backend module (route file) and how K-Connect handles it: actions, answers, partial, todo, dependency or not-applicable. It also lists the endpoints, statuses and DB fields K-Connect depends on. `tests/unit/kconnect.contract.test.js` fails when:
- a new module appears unclassified,
- an action endpoint moves,
- a hard-coded status, role list or field disappears,
- a body K-Connect sends would now fail the endpoint's validation.

What to update for each kind of change is in the repo-root `AGENTS.md`.
