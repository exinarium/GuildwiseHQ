# GWP-454: one timeout retry for handoff checks

## Question

On 2026-12-20 the GuildwiseHQ `typecheck` handoff check (`pnpm -r --no-bail --if-present typecheck`) hit its 5-minute
limit on a busy devbox (load about 36). It refused two handoffs, raised "Handoff check "typecheck" cannot run", and
blocked the board until the owner raised the limit to 10 minutes. On a quiet machine the check takes about 2.5 minutes.

A run stopped at its own limit should get one more run with `min(2 x limit, 10 min)` before it counts. Only a timeout
triggers this retry, and only at the handoff. When the retry also times out, the alert and the refusal must say so and
point to the limit field.

## Findings (code read at `cfd8efd59`)

### Where a timeout happens

- `apps/runner/src/checks/run.ts` `capture()` (l.196-290) spawns the command detached, in its own process group.
  - At `timeoutMs` it sets `timedOut`, sends SIGTERM to the group (`killGroup`, l.183), and schedules a SIGKILL after
    `KILL_GRACE_MS` (2 s).
  - **Gap:** `finish()` clears that SIGKILL timer (`if (kill) clearTimeout(kill)`, l.216). If the group leader exits on
    SIGTERM while a grandchild that ignores SIGTERM has closed its stdio (for example a tsc or pnpm worker), `close`
    fires, the SIGKILL is cancelled and the grandchild survives.
  - The constraint "kill the whole process group before the retry" therefore needs an explicit reap step. The existing
    kill is not enough.
  - Check runs are sandboxed with bwrap `--unshare-pid` and no `--new-session` (`runs/sandbox.ts` l.140-150). A SIGKILL
    to the group therefore reaches bwrap and the processes inside it, and when the namespace's init dies the kernel
    kills the rest.
- `runHandoffChecks` → `runJob` (l.798-1040) runs one job:
  - The limit is `Math.min(job.timeoutMin * 60_000, remaining)`, where `remaining` is what is left of the group budget.
  - `budgetCut = cap.timedOut && remaining < job.timeoutMin * 60_000` (l.913) separates "cut by the handoff budget" from
    "hit its own limit".
  - Checks are judged by `judge` / `judgePack`. Unit and guard runs are judged by `judgeUnit` (GWP-118: a timeout with no
    failure seen gives `status: 'timeout', unfinished: 'timed_out'`; a failure seen before the cut gives `failed`).
- The job kinds that go through `runJob`:
  - checks: the suite's `timeoutMin`, at most 10;
  - the built-in assistant pack check: 2 min;
  - guard runs: `GUARD_TIMEOUT_MIN` = 3, or the guard's own limit;
  - unit runs: `handoffTimeoutMin ?? UNIT_HANDOFF_TIMEOUT_MIN` (5).

### Who calls the shared run code (constraint: only the handoff retries)

| Caller | Path | Retry? |
| --- | --- | --- |
| `ShiftSupervisor.handoffChecks` (supervisor.ts l.6208) | `runHandoffChecks` | **yes** (opt-in flag) |
| Conflict pre-move (supervisor.ts l.6790) | `runHandoffChecks` | no: the flag is not passed |
| Writer's pack regeneration (supervisor.ts l.6126) | `capture` | no |
| Post-merge (`checks/post-merge.ts` l.439), regression units (`checks/regression-units.ts` l.136), CI jobs (`ci/run-jobs.ts` l.317), `toolchain/prepare-worktree.ts` l.276, runner.ts l.5122 | `capture` | no |

The retry lives in `runJob`, behind a new optional `RunChecksInput.timeoutRetry`. `capture` gains only an extra
read-only field (`pid`), so the paths that call `capture` directly behave exactly as before. The conflict pre-move step
stays without retries because it already treats a run with no verdict as "could not run" (`couldNotRun`, `aborted`) and
drops it. A retry there would only delay the merge it guards.

### The limits (planner's open question answered)

- **The GuildwiseHQ `typecheck` is a check, not a unit suite.** It uses `IntegrationSuite.timeoutMin`. The 5-minute value
  was the detected default (`checks/detect.ts` l.146, `timeoutMin: 5`), not `UNIT_HANDOFF_TIMEOUT_MIN`.
- The 10-minute maximum is `CHECK_TIMEOUT_MAX_MIN = 10` in `packages/shared/src/runs/integration.ts` l.141. It is
  enforced on save (l.201) and in the web form (`Math.min(10, ...)`).
- The unit suites' handoff limit has the same maximum, written as a literal: `handoffTimeoutMin ... .max(10)` (l.68).
- **Read the cap from `CHECK_TIMEOUT_MAX_MIN`.** Move the constant above `IntegrationSuiteSchema` and write the unit
  field as `.max(CHECK_TIMEOUT_MAX_MIN)`. The value stays the same, so this keeps one source of truth with no change in
  behaviour.

### The handoff budget

- `handoffBudget()` (`packages/shared/src/cards/lean-v6.ts` l.67) sets one deadline for the whole handoff: the sum of the
  suites' limits, at most the owner's cap (default 20, from 8 to 60).
- `runHandoffChecks` gets it as `totalBudgetMs`. The checks group runs first, then the unit group gets what is left.
- With GuildwiseHQ's setup today (checks of 1-2 min, typecheck at 10, unit suites; the sum is above 20, so the budget is
  20), a typecheck that hits its 10-minute limit does so at about minute 12. **Only about 8 minutes are left, which is
  less than the retry needs.**
- The unit runs after it would then get almost nothing and end as "not run: deadline reached".
- A retry squeezed into what is left would mostly time out again, which is the failure this card fixes. See the options
  below.

### The alert and the refusal

- **Correction to the card:** the "cannot run" desk alert is built in
  `apps/server/src/commands/handoff-checks.ts` `handoffRefusalEvents` (l.50-67), not in
  `packages/shared/src/devops/environment-problem.ts`. That file only builds keys for environment-problem Desk
  questions and is not involved.
  - The alert is raised when a check with status `error` or `timeout`, and without `unfinished`, refuses twice in a row
    on the project.
  - Its body is `"<name>" cannot run on <ws>: <summary>. ... Fix the tool or the command, or unconfirm the check
    (Environments > Test copies > Tests and settings).`
  - It never mentions the limit.
- The runner's refusal text is `refusalText()` in run.ts l.538. For a timeout it prints
  `did not produce a verdict (timed out): <summary>.` with no pointer to the limit.
- The UI names of the limit fields (`apps/web/src/components/runs/IntegrationTestsSettings.tsx`):
  - checks: section **Checks**, field **Longest run (minutes)**;
  - unit suites: section **Unit tests**, field **Longest handoff run (minutes)**;
  - the total: **Handoff budget cap (minutes)**.

## Options for the retry budget

| | A. Retry inside the remaining budget | B. The retry extends the deadline by its own limit (bounded) | C. Raise the budget up front for every handoff |
| --- | --- | --- | --- |
| GuildwiseHQ incident (10-min typecheck, 20-min budget) | retry gets about 8 min, less than the first run: likely to time out again; units then starve | retry gets the full 10 min; units keep their time | always waits longer, even when nothing times out |
| Owner's cap | kept | can be passed, but only after a timeout, by a bounded amount, and reported | changed for everyone |
| Complexity | low | medium (a mutable group deadline and a callback to update the "at most N more minutes" text) | low, but it changes `handoffBudget` and the Environments page |
| Fits the card | the planner's brief said "must fit inside the budget" | the card's constraint: "worst case becomes about limit plus retry limit; report it" | out of scope ("no scaling", "no new config") |

**Recommendation: B.** The point of the retry is to get through a busy machine. A retry with less time than the run that
just timed out does not do that. The cap bounds a normal handoff, and the retry is an exception that happens at most
once per check, with a bound, and is reported. The bound I chose:

- **The timeout retries of one handoff together add at most the handoff budget again**, so a handoff takes at most twice
  its budget. The shift's own end still aborts the checks, as today.
- A retry gets `min(retryLimit, allowance left)`, but only if that is **at least the first run's limit**.
- If the allowance left is smaller, there is no retry. The row keeps today's verdict, and its summary says why: "not
  retried: the timeout retries of this handoff already added 20 min".
- A run that was **cut by the handoff budget** (`budgetCut`) is **not retried**. It did not run past its own limit, and
  today's "the N-minute handoff budget ran out" text and handling stay.

## Design

### 1. `packages/shared`

`src/runs/integration.ts`:

- Move `CHECK_TIMEOUT_MAX_MIN` above `IntegrationSuiteSchema` and use it in `handoffTimeoutMin: ...max(CHECK_TIMEOUT_MAX_MIN)`.
  Update its doc comment to: "The longest a single handoff run (a check or a unit suite's handoff run) may take
  (minutes)".
- Add the retry limit:

  ```ts
  /** A handoff run stopped at its own limit runs once more with this limit (minutes): twice the limit, at most the maximum. */
  export const timeoutRetryMin = (limitMin: number): number =>
    Math.min(limitMin * 2, CHECK_TIMEOUT_MAX_MIN);
  ```

  This gives 5 → 10, 3 → 6, 2 → 4 and 10 → 10. A legacy check above 10 cannot be saved, and if one exists it gets 10:
  the retry never goes above the maximum.

`src/cards/lean-v6.ts`:

- Add an optional field to `CheckEvidenceSchema`. It is additive: an older server's zod object drops it.

  ```ts
  /**
   * The run hit its own limit (`firstLimitMin`) and was run once more with `retryLimitMin` (GWP-454); the row's other
   * fields are the retry's. `retryLimitMin` absent: it was not run again (no time left for retries in this handoff).
   */
  timeoutRetry: z.object({
    firstLimitMin: z.number().int().min(1),
    retryLimitMin: z.number().int().min(1).optional(),
    firstDurationMs: z.number().int().min(0),
  }).optional(),
  ```

- Add the shared wording, used by both the runner refusal and the server alert so the two never drift:

  ```ts
  /** Where the owner raises a handoff run's own limit (the Environments page wording). */
  export function checkTimeLimitHint(kind: 'check' | 'unit'): string {
    return kind === 'unit'
      ? `Environments > Test copies > Tests and settings > Unit tests, "Longest handoff run (minutes)", at most ${CHECK_TIMEOUT_MAX_MIN}`
      : `Environments > Test copies > Tests and settings > Checks, "Longest run (minutes)", at most ${CHECK_TIMEOUT_MAX_MIN}`;
  }
  ```

  (Import `CHECK_TIMEOUT_MAX_MIN` from `../runs/integration.ts`; lean-v6 already imports from there.)

### 2. `apps/runner/src/checks/run.ts`

`Captured` gains `pid?: number`. Set it in `capture()` right after the spawn, only when the child is detached
(non-win32) and has a pid. No other change to `capture`.

Add a reap helper (exported for the test):

```ts
/** Kills what is left of a timed-out run's process group and waits until it is gone (true) or `waitMs` passed (false). */
export async function reapGroup(pid: number | undefined, waitMs = 5000): Promise<boolean> {
  if (!pid || process.platform === 'win32') return true;
  try { process.kill(-pid, 'SIGKILL'); } catch { return true; } // ESRCH: already gone
  for (const end = Date.now() + waitMs; Date.now() < end; await delay(100))
    try { process.kill(-pid, 0); } catch { return true; }
  return false;
}
```

Extend `RunChecksInput`:

```ts
/**
 * A builder, tester or writer handoff only (never the conflict pre-move step): a run stopped at its own limit runs once
 * more (GWP-454). Absent: no retry.
 */
timeoutRetry?: {
  /** The most all retries of this handoff may add to the total, in ms (the supervisor passes the handoff budget). */
  allowanceMs: number;
  /** Called when a retry starts (progress line, and the in-flight deadline grows by `retryMs`). */
  onRetry?: (r: { name: string; kind: 'check' | 'unit'; firstLimitMin: number; retryLimitMin: number; retryMs: number }) => void;
};
/** Test seam: the length of one minute for the suites' own limits (production 60_000). */
minuteMs?: number;
```

In `runJob`:

1. Turn the launch → capture → write-log block into a local `attempt(limitMs, keySuffix)`. It returns `{ cap, l,
   durationMs, output, log }` and calls `l.forwards?.close()` in `finally`, as today.
   - The retry **launches again** with key `${...}${ix}r-${sha8}`. That gives a fresh check tmp dir, a fresh test root
     and new service forwarders (the first run's are closed), and the supervisor's launch gives a new
     `AOM_TEST_RUN_ID`.
   - The retry writes its log to `<slug>-<sha8>-retry.log`.
   - Push the retry's `l.tmp` through the same `tmps` cleanup. That already happens because the supervisor's `launch`
     pushes it.
2. Use `job.timeoutMin * minuteMs` where the code has `job.timeoutMin * 60_000`: the limit and the `budgetCut` test.
3. After the first attempt, the run is **retryable** when all of these hold:
   - `i.timeoutRetry` is set;
   - `cap.timedOut && !cap.aborted && cap.spawnError === undefined`;
   - `!budgetCut` (it hit its own limit);
   - for `job.kind === 'unit'` (guards included): `!failureSeen(output).seen && failingTestFiles(output).length === 0`.
     A failure seen before the cut is a finding and stays `failed`, with no retry.

   Findings (`exitCode !== 0` without a timeout), missing tools, launch errors and environment problems are never
   retryable: they do not time out, or `environmentProblem` returns undefined on a timeout.
4. When it is retryable:
   - `retryMin = timeoutRetryMin(job.timeoutMin)`, `retryMs = retryMin * minuteMs`,
     `left = allowanceMs - extraMs` (where `extraMs` is the run-level sum of the extensions already granted).
   - If `Math.min(retryMs, left) < job.timeoutMin * minuteMs`, do not retry. Judge the first attempt as today and add
     `timeoutRetry: { firstLimitMin, firstDurationMs }` with no `retryLimitMin`. Append to the summary: `; not retried:
     the timeout retries of this handoff already added N min`.
   - Otherwise:
     - `const reaped = await reapGroup(first.cap.pid)`. If it returns false (processes still there after 5 s), do not
       retry. Note `; not retried: the first run's processes did not stop` and keep today's verdict.
     - If `i.signal?.aborted`, stop as today.
     - Grant the time: `retryMs = Math.min(retryMs, left)`, `group.budget += retryMs`, `extraMs += retryMs`. Make
       `Group.budget` mutable. Because the group deadline grows by the retry's whole limit, the retry is never cut by the
       budget and later jobs lose no time.
     - Call `i.timeoutRetry.onRetry?.(...)`, then `attempt(retryMs, 'r')`.
     - **Judge the retry's capture** with the existing code, unchanged, with `job.timeoutMin` replaced by `retryMin` for
       the texts. Set `durationMs` to the sum of both runs, and set
       `timeoutRetry: { firstLimitMin: job.timeoutMin, retryLimitMin: retryMin, firstDurationMs }`.
5. Summaries. Keep each summary's existing prefix, so the guard counts regex (`^passed: (\d+ tests ...)`, l.1097) and
   `countsText` parsing still work, and append:
   - retry passed: `...; the first run timed out after 5 minutes, passed on retry (limit 10 minutes)`;
   - retry timed out: `noVerdict` / `judgeUnit` get an optional `firstMin` and then write `timed out after 5 minutes,
     retried with 10 minutes, timed out again`. For a unit run (GWP-118): `not finished, no failures: timed out after 5
     minutes, retried with 10 minutes, timed out again`;
   - retry failed with findings or an error: today's summary plus `(after the first run timed out after 5 minutes)`.
   - Truncate to 500 characters as today.
6. One retry at most. The retry's result is final and there is no loop: it is a single `if`, not a `while`. Each
   `runHandoffChecks` call (each `aom handoff` attempt) starts with `extraMs = 0`.
7. The unit group's budget follows the extension. Change
   `unitsLeft = total - (now() - t0)` to `total + extraMs - (now() - t0)`, and when `hasTotal && !i.unitBudgetMs` use
   `unitsOwn = total + extraMs`. Retries in the unit group extend that group's own `budget` the same way.
8. `refusalText`: for `ev.status === 'timeout' && ev.timeoutRetry && !ev.unfinished && ev.environment === undefined`, add
   after the "did not produce a verdict" line:
   `It ran past its own time limit, so this is not a finding in your code. If the workstation was busy, the project
   owner can raise the limit: ${checkTimeLimitHint(ev.kind)}. Ask with \`aom question --topic environment\`, quoting
   this.`
9. Accepted-handoff `summary` (l.1140-1154):
   - a passed row with `timeoutRetry.retryLimitMin` → `typecheck passed on retry (the first run timed out at its 5-min
     limit; retry limit 10 min)`;
   - when `extraMs > 0`, append `Timeout retries added up to N min to the M-min handoff budget.` (M = `handoffMin`).
     This is the worst-case wait the card asks to see in the handoff record.
10. Caching: unchanged. A row that passed on the retry has status `passed` and is cached. A timeout is never cached.

### 3. `apps/runner/src/shifts/supervisor.ts` (`handoffChecks`, l.6208)

Pass the new options to `runHandoffChecks` (only here; the conflict pre-move call at l.6790 stays as it is):

```ts
timeoutRetry: {
  allowanceMs: totalMs,
  onRetry: (r) => {
    const line = `${r.kind === 'unit' ? 'unit tests ' : ''}"${r.name}" timed out at its own ${r.firstLimitMin}-min limit; running it once more with ${r.retryLimitMin} min`;
    this.log.info(`${msg.brief.card.ref}: handoff checks: ${line}`);
    this.addProgress(s, 'status', line);
    if (s.checksInFlight) s.checksInFlight.totalMs += r.retryMs; // keeps "at most N more minutes" true
  },
},
```

Nothing else in the supervisor changes. The handoff record already carries `r.summary` (accepted) or `r.refusal` and
`r.evidence` (refused; `postRefusal`), and both now include the retry. `HandoffRefused` is not involved: it is only
thrown for the pack regeneration.

### 4. `apps/server/src/commands/handoff-checks.ts` (`handoffRefusalEvents`, l.50-67)

Keep the title (`Handoff check "<name>" cannot run`): the open-alert de-duplication matches on it. Choose the body by
status:

- `error`: today's text, unchanged.
- `timeout`, with `unfinished` always absent at this point:

  ```text
  "<name>" timed out on <ws>: <summary>. It refused handoffs twice in a row (last on <ref>): every card that hands off
  stays put until it finishes in time. A run that times out is already retried once with twice its limit (at most
  <CHECK_TIMEOUT_MAX_MIN> min). If the workstation is busy, raise the check's time limit (<checkTimeLimitHint(kind)>) or the
  Handoff budget cap in the same dialog; or unconfirm the check.
  ```

  `<summary>` carries the limits ("timed out after 5 minutes, retried with 10 minutes, timed out again", or "timed out:
  the 20-minute handoff budget ran out").

Put the body in a small exported pure function (for example `brokenCheckAlertBody(c, wsName, cardRef)`), so it can be
tested without a database.

### 5. Docs

- `docs/RUNNER.md` "Handoff checks", "Time bound" bullet. Add a "Timeout retry (GWP-454)" bullet covering:
  - who retries (handoff only, every check and unit or guard run);
  - what triggers it (its own limit; not a budget cut, not findings, not a failure seen before the cut, not cannot-start);
  - the limit (`timeoutRetryMin`);
  - the process-group reap;
  - the allowance (the retries add at most the handoff budget again, so the worst case is twice the budget);
  - the progress line, the summary and the `timeoutRetry` evidence field;
  - the paths that do not retry (conflict pre-move, post-merge, regression units, CI jobs, pack regeneration).
- `docs/USER-GUIDE.md` 4.22a "Handoff budget" paragraph. Add, in the owner's words: a run that times out at its own
  limit is run once more with twice its limit (at most 10 minutes) before it refuses the handoff; this can add up to
  the budget again to that handoff; if it times out again, the refusal and the Desk alert say so and point to
  **Longest run (minutes)** / **Longest handoff run (minutes)**.

## How each acceptance criterion maps

| Criterion | Where |
| --- | --- |
| Retried once with `min(2 x limit, 10)`; a 10-min check retries at 10 | `timeoutRetryMin` (shared), the `runJob` retry branch |
| Retry passes: passed, no refusal, no alert, record shows it | the retry's verdict replaces the first; `timeoutRetry` field; the summary bit and the progress line; status `passed` → not blocking → no `postRefusal` → no server alert |
| Retry times out: today's classification | the same `judge` / `judgeUnit` on the retry's capture (GWP-118 `unfinished` kept for units) |
| Alert and refusal say timed out, the limits and the setting | the summary text with both limits; `refusalText` line 8; server alert body (4); `checkTimeLimitHint` |
| Findings or cannot-start are not retried | the retryable predicate (step 3) |
| At most one retry per check per attempt | a single `if`; `extraMs` resets per `runHandoffChecks` call |
| Tests | below |
| Post-merge, regression, CI and conflict runs unchanged | opt-in `timeoutRetry` passed only by `handoffChecks`; `capture` only gains `pid` |
| Kill the group before the retry | `reapGroup` |
| No new config field; owner limits unchanged | only constants and an evidence field |
| Worst case reported | the summary sentence "Timeout retries added up to N min ..."; the progress line; `checksInFlight.totalMs` grows |

## Tests (builder)

New `apps/runner/test/check-timeout-retry.test.ts`, with real `sh` processes in the style of
`check-could-not-run.test.ts`, `minuteMs: 200` (so 5 min = 1 s and the 10-min cap = 2 s), `timeoutRetry: { allowanceMs:
60_000, onRetry: spy }` and a large `totalBudgetMs`:

1. **Timeout then pass.** A check `timeoutMin: 5` running `sh -c 'if [ -f m ]; then exit 0; fi; touch m; sleep 30'`
   (marker in a tmp dir).
   - Expect `onRetry` called once with `retryLimitMin: 10`, status `passed`, and `timeoutRetry = {5, 10, ...}`.
   - Expect `blocking` empty, `refusal` empty, and the summary containing "passed on retry" and "added up to".
2. **Timeout twice (check).** `sleep 30`.
   - Expect one `onRetry`, status `timeout`, and a summary containing "timed out after 5 minutes, retried with 10
     minutes, timed out again".
   - Expect the refusal to contain "Longest run (minutes)" and "Tests and settings > Checks".
   - The same for a unit suite (`kind: 'unit'`, a `handoffCmd` that sleeps): `unfinished: 'timed_out'` with the
     "not finished, no failures" prefix and both limits.
3. **At the cap.** `timeoutMin: 10`: `retryLimitMin: 10`. Also a unit test of `timeoutRetryMin(5|10|3)` in
   `packages/shared/test`.
4. **Findings.** A check exiting 1 with a `src/a.ts:1:1 error` line: no `onRetry`, today's `failed` refusal. Also a unit
   run printing a failing file and then sleeping past its limit: `failed`, no retry.
5. **Cannot start.** A missing binary (ENOENT) and a `launch` that throws: no `onRetry`, today's `error`.
6. **Group reaped.** The first run starts `sh -c '(trap "" TERM; exec sleep 30) >/dev/null 2>&1 & echo $! > pidfile;
   sleep 30'`. The retry command asserts the old pid is gone (`! kill -0 "$(cat pidfile)"`) and exits 0, so the row
   passes only if the reap worked. Also unit-test `reapGroup` directly.
7. **No retry without the option.** The same timing-out check without `timeoutRetry` gives today's `timeout` and no second
   run (a marker counts the runs). This covers the conflict pre-move path. Optionally assert that
   `regression-units` / `post-merge` still call `capture` once (they are untouched).
8. **Budget cut is not retried.** `budgetMs: 1500` with `timeoutMin: 5` → today's "budget ran out" text, no retry.
9. **Allowance used up.** `allowanceMs` smaller than the first limit → no retry, "not retried" in the summary.

Server: one test for `brokenCheckAlertBody` (a timeout: contains "timed out", both limits from the summary, "Longest
run (minutes)"; an error: today's body). If `apps/server/test/handoff-checks.test.ts` needs a database, keep the pure
function's test in a file that does not.

The existing suites must stay green: `check-run`, `check-could-not-run`, `check-abort`, `unit-unfinished`,
`check-parallel`, `handoff-checks*`.

## Risks

- **A longer handoff after a timeout.** Up to twice the budget in the worst case, bounded and reported. On a loaded
  machine the retry adds load, but at most one run per check, after the first run's group was reaped.
- **The group reap.** A process that left the group with `setsid` inside the sandbox is not reached by the group kill.
  bwrap's `--unshare-pid` still ends it when the namespace's init exits. When the sandbox is off it can survive, so the
  retry is skipped only when the group itself is still alive.
- **Summary parsing.** The guard counts regex and the server's `unfinishedList` read names and statuses, not the
  summary tail. Keep the existing prefixes.
- **Concurrent unit retries.** Each extends the group deadline by its own limit; the allowance bounds their sum.
- **GWP-447** (queued, about server test failures including `handoff-checks-units`) may touch
  `apps/server/test/handoff-checks*.test.ts`. No code dependency; whichever merges second resolves a test-file conflict.
- **Size.** About 150 lines in run.ts, 20 in the supervisor, 40 in shared, 15 in the server, 250 of tests and the docs.
  Already recorded as large.
