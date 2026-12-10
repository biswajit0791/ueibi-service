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
| GET | `/api/kconnect/insights` | What has been learned (SUPER_ADMIN, ADMIN, CMD, HR) |
| DELETE | `/api/kconnect/learning` | Forget the tenant's lessons (SUPER_ADMIN, ADMIN, CMD) |

## Layout
- `nlu/`: parse → concepts → intent scoring, with typo tolerance and fuzzy title matching
- `data/`: scope (RBAC, mirrors the Goals/Tasks rules), directory, search index (all cached)
- `resolvers/`: one function per topic. Every query is ANDed with the caller's scope.
- `learning/`: the self-learning loop (described below)
- `engine.js`: orchestration. `answer()` is the only entry point.

## Self-learning
| Signal | Lesson |
|---|---|
| Unsure answer, then the user taps "Did you mean" | words of the first question → the picked topic (strong) |
| Miss or unsure answer, then the user rephrases and gets a confident answer | words of the first question → the new topic (medium) |
| 👍 / 👎 | reinforces / weakens words → that topic |
| "I didn't understand" | unknown words are listed for admins (never auto-used) |
| Every answer | company "popular" topics and personal habits |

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

Frontend: set `VITE_KCONNECT_ENABLED=false` to hide the launcher, page and route.

## Tests
`node --test tests/unit/kconnect.*.test.js`: NLU (68), engine and scoping (33), learning (8).
