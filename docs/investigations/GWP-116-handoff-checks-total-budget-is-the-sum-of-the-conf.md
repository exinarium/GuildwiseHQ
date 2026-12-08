# GWP-116: Handoff checks: the total budget is the sum of the confirmed suites' handoff timeouts, capped by a project setting

## Question

All checks of one handoff share a fixed total of 8 minutes (`HANDOFF_WORK_BUDGET_MS`, `packages/shared/src/cards/lean-v6.ts:40`).
So a unit suite's `handoffTimeoutMin` (owner-editable up to 10) can never use more than what is left of those 8 minutes.
GWP-78 and GWP-79 timed out at "the 7-minute" and "6-minute budget" with only passing tests in the log.

The card asks for:
- a total of `min(sum of the confirmed suites' handoff timeouts, project cap)`,
- a new owner setting "Handoff budget cap (minutes)": default 20, whole minutes, 8 to 60,
- the total shown on the Environments page,
- deadline messages that name the real total.

The planner left one question open: where the project's test settings live on the server.

## Findings

### Where the time limits are today

| Limit | Where | Value |
| --- | --- | --- |
| Whole handoff deadline | `HANDOFF_WORK_BUDGET_MS`, used at `apps/runner/src/shifts/supervisor.ts:4795` (prep) and `:4822` (`totalBudgetMs = 8 min - elapsed`) | 8 min |
| Dependency refresh | `HANDOFF_PREP_BUDGET_MS` (`lean-v6.ts:42`) | 1 min |
| Check group (format, lint, typecheck together) | `CHECKS_BUDGET_MS` (`lean-v6.ts:32`), `run.ts:717` | 6 min |
| Unit group (all unit runs together) | `UNIT_BUDGET_MS` (`lean-v6.ts:34`), `run.ts:719` | **10 min** |
| One check | `suite.timeoutMin` (validated at most `CHECK_TIMEOUT_MAX_MIN` = 10) | per suite |
| One unit run | `suite.handoffTimeoutMin ?? UNIT_HANDOFF_TIMEOUT_MIN` (`run.ts:526`; schema 1 to 10, default 5) | per suite |

**Finding 1: the unit group cap would undo the fix.** `run.ts:719-721` gives the unit runs `min(UNIT_BUDGET_MS, left of total)`.
Raising only the total to 20 minutes would still stop three 10-minute unit suites at 10 minutes together.
The group caps must follow the total when one is given.

**Finding 2: per-suite limits already work.** `run.ts:591` runs each job with `min(job.timeoutMin, remaining)`.
`budgetCut` (`run.ts:606`) already tells "own limit" apart from "the budget ran out".
Only the message text (`run.ts:568-570`, `:607`) names the *group* budget, which is a stale number. It must name the total.

**Finding 3: where the settings are stored (the planner's open question).** The project's test settings are one JSON column, `projects.integration_tests`:
- parsed with `IntegrationTestsSchema` (`packages/shared/src/runs/integration.ts:62`),
- written by `setIntegrationTests` (`apps/server/src/commands/integration-tests.ts:114`, owner only, event `ProjectIntegrationTestsSet`, projection `apps/server/src/projections/runs.ts`),
- read with `integrationTestsOf()` (safeParse with defaults).

`handoffTimeoutMin` sits in each suite of that object. So the cap belongs in the same object as a top-level field next to `keepOnFailureMin` and `flakyRetry`.

A zod `.default(20)` gives every existing project, and every stored event payload, the value 20 when parsed. No SQL migration is needed. The web page saves the whole object through the same request (`SetIntegrationTestsRequestSchema`).

**Finding 4: how the setting reaches the runner.** `checksBrief()` (`apps/server/src/runner-gateway/brief.ts:487`) builds `brief.checks` (`packages/shared/src/protocol/runner.ts:654`: `suites`, `detect`, `units`, `detectUnits`).
The ShiftBrief schema is a plain (non-strict) `z.object`:
- an older runner drops an added field without error;
- a newer runner that gets no field (an older server) uses the default 20.

**Finding 5 (blocking for a total over about 13 minutes): the agent's command limit.** `aom handoff` blocks until the runner has run the checks and the server has answered (up to 2 min, `reportWaitMs`).
Claude Code shells have a hard per-command cap, `BASH_MAX_TIMEOUT_MS` = 15 min (`apps/runner/src/adapters/claude-code.ts:200`). It is there on purpose, so an agent cannot park a hung run for an hour. Agents are told to give `aom handoff` 15 minutes (`packages/shared/src/prompt/shift-prompt.ts:488`, `packages/shared/src/roles/builtin.ts:29`), and the card default is 11 min.

The 8-minute constant exists exactly for this (`lean-v6.ts:35-39`: 8 + 2 = 10 min, inside the 11-minute default).
With a 20-minute default (up to 60), the agent's command is killed at 15 minutes while the runner keeps going:
- If the checks then pass, the runner still sends the handoff behind the agent's back. Today the report path continues after the client is gone.
- If they refuse, the agent never sees why. Its next `aom handoff` is refused with "the checks of an earlier `aom handoff` are still running".

AC 4 ("GWP-79-like changes hand off without owner help") cannot hold unless this is solved.

**Finding 6: the idle watchdog.** `IDLE_LIMITS.turnMs` (20 min, `supervisor.ts:875`) kills the running command after 20 minutes without runtime events. A single blocking `aom handoff` of more than 20 minutes would hit it. The design below keeps every single `aom handoff` call under 10 minutes, so this never triggers.

**Finding 7: results at the same head are cached.** `s.checkCache` holds results by head and check, except `error` and `timeout` (`run.ts:84`, `:710`). A second `aom handoff` at the same head does not run a finished check again. The design below builds on this.

## Options for the command limit (Finding 5)

| Option | What | Pro | Con |
| --- | --- | --- | --- |
| A. Raise the shell cap | `BASH_MAX_TIMEOUT_MS` to cap + 5 min (up to 65) and tell the agent the per-shift number | Small change | Removes a deliberate guard for every command of every card shift. Agents must pass a number that changes per project. A slow handoff also blocks the agent's turn for up to an hour. |
| B. Keep the cap low, ask the owner to keep the cap at 10 or less | Clamp the cap max to 10 | No runner work | Contradicts the card (default 20, max 60). GWP-79 is not fixed. |
| **C. One handoff run, many short waits (recommended)** | One `aom handoff` call waits at most 8 minutes for the checks. If they are still running it answers "still running, run the same command again". The repeat call **joins the same run** instead of refusing. | Every call stays within today's 10 minutes. The shell cap and idle watchdog stay as they are. Works for every runtime. Nothing is handed on behind the agent's back. | About 60 lines in `handoffChecks`, plus tests. |

**Recommendation: C.** The checks then run up to the real total in the background of the shift. Each `aom handoff` call waits up to `HANDOFF_CALL_WAIT_MS` (8 minutes, today's figure) and returns. The handoff is sent only by a call that sees the finished, passing result.

## Design

### 1. Shared (`packages/shared`)

`src/runs/integration.ts`:

```ts
export const HANDOFF_BUDGET_CAP_DEFAULT_MIN = 20;
export const HANDOFF_BUDGET_CAP_MIN_MIN = 8;   // today's fixed total
export const HANDOFF_BUDGET_CAP_MAX_MIN = 60;

// in IntegrationTestsSchema, next to flakyRetry:
/** The most one handoff's checks and unit runs may take together (minutes); the total is the sum of their own limits, at most this. */
handoffBudgetCapMin: z.number().int().min(HANDOFF_BUDGET_CAP_MIN_MIN).max(HANDOFF_BUDGET_CAP_MAX_MIN)
  .default(HANDOFF_BUDGET_CAP_DEFAULT_MIN),
```

`src/cards/lean-v6.ts`:
- Keep `HANDOFF_WORK_BUDGET_MS` (8 min), with its comment rewritten: it is now only the fallback total when no confirmed suite has a limit.
- Add `HANDOFF_CALL_WAIT_MS = 8 * 60_000`: the most one `aom handoff` call waits for the checks. With the 2-minute verdict wait the call ends within 10 minutes, inside the 11-minute default command wait. Move today's command-wait reasoning from `HANDOFF_WORK_BUDGET_MS` onto this constant.
- Add the pure computation. The runner and the web page both use it, so they cannot disagree:

```ts
export interface HandoffBudget { totalMin: number; sumMin: number; capMin: number; capped: boolean; fallback: boolean }

/**
 * The whole deadline of one handoff: the sum of the own limits of the suites that run at it (each check's timeoutMin,
 * each unit suite with a handoff command: handoffTimeoutMin ?? UNIT_HANDOFF_TIMEOUT_MIN), at most the project's cap.
 * No such suite: the fallback HANDOFF_WORK_BUDGET_MS.
 */
export function handoffBudget(
  s: { checks: readonly Pick<IntegrationSuite, 'timeoutMin'>[];
       units: readonly Pick<IntegrationSuite, 'handoffCmd' | 'handoffTimeoutMin'>[] },
  capMin: number = HANDOFF_BUDGET_CAP_DEFAULT_MIN,
): HandoffBudget {
  const sumMin = s.checks.reduce((n, c) => n + c.timeoutMin, 0)
    + s.units.filter((u) => u.handoffCmd?.length).reduce((n, u) => n + (u.handoffTimeoutMin ?? UNIT_HANDOFF_TIMEOUT_MIN), 0);
  if (sumMin === 0) { const f = HANDOFF_WORK_BUDGET_MS / 60_000; return { totalMin: f, sumMin, capMin, capped: false, fallback: true }; }
  return { totalMin: Math.min(sumMin, capMin), sumMin, capMin, capped: sumMin > capMin, fallback: false };
}
```

`lean-v6.ts` imports only the *type* `IntegrationSuite` and the constants from `runs/integration.ts`, so there is no import cycle.

**Which suites count, and why checks are included.** The card says "the suites confirmed for that handoff". The deadline covers the checks *and* the unit runs, in that order.

If only unit suites counted, a project with lint + typecheck at 5 min each and one 3-minute unit suite would get a 3-minute total. That is far less than today's 8, and the checks alone could use it up: a regression.

A check runs only at handoff, so its `timeoutMin` is its handoff timeout. With no checks, the card's examples hold exactly: 3 × 10 → 20, 3 + 4 → 7, 3 × 10 with cap 40 → 30. Unit suites without a handoff command do not run at handoff and count 0.

The suites that count, per handoff:
- the brief's `checks.suites`, which are already confirmed and for the card's repository;
- for a builder, also `checks.units`;
- a tester or writer handoff runs checks only, so only checks count.

`src/protocol/runner.ts`, in `ShiftBrief.checks`:

```ts
/** The project's handoff budget cap in minutes (absent: an older server; the runner uses HANDOFF_BUDGET_CAP_DEFAULT_MIN). */
handoffBudgetCapMin: z.number().int().min(1).max(HANDOFF_BUDGET_CAP_MAX_MIN).optional(),
```

### 2. Server (`apps/server`)

- `runner-gateway/brief.ts` `checksBrief()`: add `handoffBudgetCapMin: s.handoffBudgetCapMin` to the `checks` object. `s` is `integrationTestsOf(project)`, which already applies the default.
- `commands/integration-tests.ts`: no logic change. The request schema rejects 7 and 61 with a 400 from route validation, and the owner-only rule already applies. Make sure the server-owned fields block (`checkDetection`, `unitDetection`) does **not** override the cap: it is the owner's value.
- No migration. Existing rows parse to 20 (Finding 3).

### 3. Runner (`apps/runner`)

**`checks/run.ts`, `runHandoffChecks`:**

1. New optional input `handoffBudgetMs?: number`: the full total before preparation time, used only to *name* the budget in messages. `totalBudgetMs` stays the deadline left.
2. The group caps follow the total when one is given (Finding 1):
   ```ts
   const total = i.totalBudgetMs ?? Number.POSITIVE_INFINITY;
   const hasTotal = i.totalBudgetMs !== undefined;
   const checksOwn = i.budgetMs ?? (hasTotal ? total : CHECKS_BUDGET_MS);
   const unitsOwn = i.unitBudgetMs ?? (hasTotal ? total : UNIT_BUDGET_MS);
   ```
   The `budgetMs`/`unitBudgetMs` test hooks (`deps.checksBudgetMs`) keep working. A caller with no total keeps today's behaviour.
3. Messages name the real total when `handoffBudgetMs` is given (`M = Math.round(handoffBudgetMs / 60_000)`):
   - A job not started because the deadline passed: `not run: the handoff deadline was reached (the M-minute handoff budget was used up)`.
   - A job cut by the deadline (`budgetCut`): `timed out: the M-minute handoff budget ran out`.
   - A job that hit its **own** limit keeps `noVerdict`/`judgeUnit`'s own-limit text. That logic is unchanged: `budgetCut` is false when `remaining >= job.timeoutMin`.
   - Without `handoffBudgetMs`, the texts stay exactly as today.

   The deadline-cut test (`handoff-checks-offline.test.ts:407`, `toBe`) gets a case with `handoffBudgetMs`, and its existing case still passes. The 'budget for these runs ran out' test (`:567`) keeps passing without `handoffBudgetMs`.

**`shifts/supervisor.ts`, `handoffChecks` (`:4747-4870`), budget part:**

```ts
const budget = handoffBudget({ checks: cb.suites, units }, cb.handoffBudgetCapMin ?? HANDOFF_BUDGET_CAP_DEFAULT_MIN);
const totalMs = budget.totalMin * 60_000;
// log + progress line, e.g. "handoff checks: total budget 20 min (sum 30 min, capped at 20)"
await this.refreshDependencies(s, Math.min(HANDOFF_PREP_BUDGET_MS, totalMs));
... runHandoffChecks({ ..., totalBudgetMs: Math.max(0, totalMs - (Date.now() - startedAt)), handoffBudgetMs: totalMs })
```

Preparation still counts against the total, as the card asks. Put the shared `budgetLine(b)` text helper in `lean-v6.ts` so the log, the progress line and the web page say the same thing:
- `sum S min, capped at C` when capped;
- `sum of the suites' limits` when not;
- `no suite limits: fallback` for the fallback.

**`shifts/supervisor.ts`, the run and the call (Option C):**

- New field on `ActiveShift`: `checksInFlight?: { headSha: string; startedAt: number; totalMs: number; promise: Promise<RunChecksResult> }`.
- The task is everything that runs today between `s.checksRunning = true` and the `finally` block: the dependency refresh, `runHandoffChecks` and the temp cleanup. It is started once and stored in `s.checksInFlight`. Its own `finally` clears `checksRunning`, `checksInFlight` and the temp folders. **Move this out of the call's `finally`**: the call may return before the task ends.
- The call: `const r = await Promise.race([inflight.promise, delay(HANDOFF_CALL_WAIT_MS - (Date.now() - callStartedAt))])`.
  - On the wait running out: return `{ refused: 'the handoff checks are still running (started N min ago; the handoff budget is M min, so at most K more minutes). Nothing was handed on yet. Run the same command again to keep waiting: the running checks are not started again.' }`.
  - Do **not** `postRefusal` this, so the card thread gets no notice. Use a non-refusal wording, because GWP-118 counts real refusals.
- At the start of a call, where `if (s.checksRunning)` is today:
  - If `s.checksInFlight` exists and `git rev-parse HEAD` equals its `headSha`, **join it**: skip the leftovers commit and the start, and go straight to the wait.
  - If the head differs, refuse as today, with better text: `the checks of an earlier aom handoff (commit abc12345) are still running, at most K more minutes: wait, then run aom handoff again`.
  - Do not abort the stale run here. That keeps the change small, and the shift-level `checkAbort` still stops it at shift end.
- After the result arrives, everything goes on exactly as today: the head-moved check, `blocking` → `postRefusal` + refusal, else attach the evidence and send. A failing check still refuses exactly as before (the constraint).
- If a run ends while no call waits, nothing is sent. The next `aom handoff` at the same head starts a fresh run, which finds every `passed`/`failed`/`deferred` result in `s.checkCache` at once. Only `error`/`timeout` results run again; GWP-118 owns what happens to those.
- The suite card regression path (`:4948`, `checkAbort`/`checksRunning`) is unchanged. Keep its `checksRunning` guard meaning the same.

Agent-facing text: change only `shift-prompt.ts:488` (the "Checks on handoff" section). Add one sentence: *"When it answers that the checks are still running, run the same command again; it waits for the same run."* Leave the built-in role text (`roles/builtin.ts:29`) alone: the refusal message already tells the agent what to do.

### 4. Web (`apps/web/src/components/runs/IntegrationTestsSettings.tsx`)

- State `cap` from `data.settings.handoffBudgetCapMin`. Include `handoffBudgetCapMin: cap` in the `settings` object in `submit`.
- A new fieldset `data-testid="handoff-budget"` after the "Unit tests" fieldset. It is always shown, like Checks and Unit tests, also when the mode is off. Its parts:
  - **The cap input**: label `Handoff budget cap (minutes)`, `type=number min=8 max=60`, `data-testid="handoff-budget-cap"`, disabled when `!canEdit`. Keep the typed value as is and clamp on blur, not on every keystroke. With min 8, clamping per keystroke turns a typed "2" (on the way to "20") into 8. `validateIntegrationTests` or the schema range catches anything left out of range before saving.
  - **The total**, recomputed on every render from `rows` and `cap` with `handoffBudget()`:
    - checks: confirmed rows, kind `check`, of that repository;
    - units: confirmed rows, kind `unit`, of that repository, with a non-empty handoff command.
  - Output `data-testid="handoff-budget-total"`. For example `Total handoff budget: 20 min (sum 30 min, capped at 20)`, or `Total handoff budget: 7 min (sum of the confirmed checks' and unit suites' handoff limits; cap 20)`.
  - With several repositories that have suites, show one line per repository, prefixed with its name. With no counted suite, show `Total handoff budget: 8 min (no confirmed check or unit suite with a handoff command)`.
  - **The hint**: "A handoff runs the confirmed checks, then the unit tests of the changed files. Each has its own limit; together they get the sum of those limits, at most this cap. A builder's `aom handoff` keeps waiting for longer runs."

### 5. Docs

- `docs/RUNNER.md` "Handoff checks":
  - Rewrite the intro sentence at `:2337-2338`: it says "6-minute budget" and "own 10-minute budget".
  - Rewrite the "Time bound" bullet at `:2340-2345` to cover: the total = min(sum of the checks' `timeoutMin` and the builder's unit suites' `handoffTimeoutMin`, the project cap `handoffBudgetCapMin`, default 20, 8 to 60); the 8-minute fallback; preparation counting against the total; per-suite limits; the message naming the total; and `HANDOFF_CALL_WAIT_MS` with the "still running, run again" join and why (the 15-minute shell cap, the idle watchdog).
- New `apps/web/src/whats-new/entries/2026-12-06-handoff-budget.md`, audience `owner`. For example:

  > title: Longer handoff checks for large suites
  >
  > The checks and unit tests at a handoff now get the sum of their own time limits instead of a fixed 8 minutes, up to a cap you set under Environments (default 20 minutes). The page shows the total.

## Acceptance criteria → design

| AC | Where | Test |
| --- | --- | --- |
| 3 × 10-min suites, default cap → 20 min | `handoffBudget()` | `packages/shared/test` (new `handoff-budget.test.ts`): `totalMin 20, sumMin 30, capped`. Runner: supervisor-level test (or a `runHandoffChecks` input check) that `totalBudgetMs` is ≤ 20 × 60 000 and `handoffBudgetMs` = 20 × 60 000 |
| 3 + 4 → 7 | `handoffBudget()` | shared unit test |
| cap 40, 3 × 10 → 30 | `handoffBudget()` | shared unit test, plus a schema test that 40 parses |
| default 20 for existing and new projects, 7 and 61 rejected, in the brief | schema default; `checksBrief` | shared: `IntegrationTestsSchema.parse({}).handoffBudgetCapMin === 20`, 7 and 61 fail. Server (`apps/server/test/handoff-checks-units.test.ts` or a sibling): `checksBrief(...).checks.handoffBudgetCapMin === 20` for a project row without the field, 35 when set; PUT with 7 → 400 |
| Web shows the total and updates it | `IntegrationTestsSettings` | `apps/web/src/test/integration-tests-ui.test.tsx`: three confirmed unit rows at 10 → "20 min (sum 30 min, capped at 20)". Change one row to 4 → "Total handoff budget: 20 min (sum 24 ...)". Change the cap to 40 → "24 min". Save sends `handoffBudgetCapMin` |
| own limit still ends a suite while the total has time left | `run.ts` (unchanged logic, `min(own, remaining)`) | `handoff-checks-offline.test.ts`: `totalBudgetMs: 60_000, handoffBudgetMs: 60_000`, a unit with a short own limit. The test hook needs sub-minute limits: the existing tests use `unitBudgetMs`; add the same for `timeoutMin` only if needed. Expect `status timeout` and the summary **not** naming the handoff budget |
| docs + What's new | §5 | review |

Option C also needs tests in the runner's supervisor tests, with a short `HANDOFF_CALL_WAIT_MS` injected through a deps test hook (like `reportWaitMs`):
1. A slow check makes the first call return "still running" with nothing sent. A second call joins and, after the check passes, sends one report.
2. A second call at a different head is refused with the commit named.
3. A failing check still refuses and posts the refusal once.

## Risks

- **Overlap with GWP-117, GWP-118 and GWP-119**, which all edit `runHandoffChecks` and `handoffChecks`. Land this card first: GWP-118 and GWP-119 read the total this card computes, and GWP-118's "timeout with no failures" must not count the "still running" answer as a refusal. Keep that answer a distinct code path, not a check status.
- **Shift length.** A 60-minute cap eats a large part of a 90-minute card shift. The page hint and the docs should say that the cap above 20 is for large suites only.
- **Preparation inside a small total.** With a 3-minute total, a first-time dependency refresh (up to 1 min) leaves 2 minutes. The card asks for this explicitly (AC "7-minute total", preparation counts). Note it in the docs.
- **Joining by head only.** A repeat call with uncommitted leftovers joins the run on the committed head. The leftovers are committed at the next call after the run ends, which then runs the checks at the new head. That is correct, just slower.
- **An older runner** ignores `handoffBudgetCapMin` and keeps 8 minutes. **An older server** sends no cap, and a new runner uses 20.

## Out of scope

Scope narrowing when `vitest related` picks most of a suite (GWP-117), the timeout-with-no-failures outcome (GWP-118), parallel runs (GWP-119), and `BASH_MAX_TIMEOUT_MS` / `IDLE_LIMITS`, which stay unchanged.
