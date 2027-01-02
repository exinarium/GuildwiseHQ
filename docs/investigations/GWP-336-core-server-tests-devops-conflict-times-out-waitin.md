# devops-conflict.test.ts times out waiting for a shift.start

## Question

In CI ("Server tests (Postgres 18)", development 26b946bfe), `apps/server/test/devops-conflict.test.ts` failed with a timeout
while waiting for a `shift.start`. Is the test flaky, or does the server no longer start the DevOps conflict shift? Fix
the cause, without raising the timeout, skipping, retrying or loosening the test.

## Limits of this investigation

The test database (Postgres on 127.0.0.1:5433) cannot be reached from the design sandbox, also under `aom-env`.
Asking DevOps is not possible from this team, and there is no GitHub access for the CI log of PR #36. **No test run
backs this report.** The findings below come from reading the code and the history. The build stage must collect the
run evidence (section "Build plan", step 1). Earlier build shifts ran the DB-backed server suites with a per-run
database: `AOM_TEST_RUN_ID=<id> aom-env -- pnpm -C apps/server exec vitest run <file>` (ledger, GWP-318).

## Findings

### F1. Two waits can produce this error, and the card wording points to the second one

| Where | Bound | Exact message |
|---|---|---|
| `finishDevopsRequest` in the test: `r.waitFor('shift.start', kind devops and unseen)` (`test/helpers/fake-runner.ts:227`) | 30 s | `timed out waiting for shift.start (from 0; received: 0:welcome 1:… )` |
| `pipeline.next(agent)`, called by `p.toTest` and `p.reject` (`test/helpers/pipeline.ts:49`) | 20 s | `timed out waiting for a shift.start for <agent name>` |

The parent card quotes "timed out waiting for **a** shift.start". That is word for word the `pipeline.next` message, not
the fake runner's. The planning note assumed `finishDevopsRequest`. The CI log decides which one it is, and which
agent (Bea, Rex or Tess) and which attempt (1, 2 or 3). The fake runner's message also lists every frame received, which
shows how many DevOps starts had already arrived.

### F2. The suspected commit 9231afae0 does not stop the start from going out

`sendShiftStartMessage` (`src/runner-gateway/shift-start.ts`) calls `runners.send(...)` **first**. Only after that does
it await `recordShiftEffort`. The frame is on the socket before the awaited append. The append runs under the event
store's global advisory lock (`pg-event-store.ts`, `pg_advisory_xact_lock(APPEND_LOCK_ID)`), so it cannot collide with
the test's `shift.accepted` on the same stream, and a failure is caught and logged. The only effect is a short delay
before `devopsPass` moves on to its next request and the later sub-passes. That cannot remove a `shift.start`. Unless the
run evidence says otherwise, this commit is not the cause.

### F3. `finishDevopsRequest` is the only dispatch in the file without the deterministic pattern

`pipeline.next` was hardened in 2801bea96 ("fix two flaky tests: dispatch keepalive in the pipeline helper"). Before
every pass it:

1. sets `workstations.last_seen_at` to the clock (the fake runner never sends a heartbeat, and every pass skips a
   workstation not heard from in 45 s, `ONLINE_WINDOW_MS`);
2. calls `r.barrier()` so that every frame the runner sent before (the previous `shift.ended`/`shift.rejected`) has
   been handled;
3. runs an idempotent dispatcher pass and checks for its start, and repeats until a deadline.

`finishDevopsRequest` (written 2026-10-10, never updated) does none of this. It runs `dispatcher().run()` **once**
and then only waits. Tests turn off the dispatcher's automatic passes (`Dispatcher.auto` is false; tests drive passes
by hand), so after that single pass nothing dispatches the request again. If any condition in `devopsPass`
(`src/dispatcher/devops.ts`) is false for that one pass, the wait can only end in the timeout:

- the workstation is outside the 45 s online window (`w.connected AND w.last_seen_at > now-45s`); no keepalive here;
- `conn.reconciled` is false for the runner connection;
- `devopsLane` still counts an open DevOps shift of the engineer (the previous attempt's shift, if its end is not yet
  projected);
- the request is not `queued` yet, or the card is not yet parked on it (`HELD_SQL`), when the pass reads the queue;
- `mainUsable`, the paused-project check, a `devops_parks` row, or `workstationFull`.

The predicate is also loose: "any DevOps start not yet seen", not "the start of *this* conflict request". A start for
another DevOps request would be taken for the conflict attempt and the failure would show up later, somewhere else.

The DevOps `shift.start` frame carries `kind: 'devops'` and `devops.requestId` (`brief.ts` around line 1494). The wait
can therefore name the request exactly.

### F4. Two silent server paths (secondary)

In `devopsPass`, after `DevOpsShiftDispatched` has committed (the request is now `running` with a shift):

- `buildDevopsShiftStart` returns `null` without a log when the request, agent, workstation or role row is missing;
- `sendShiftStartMessage` returns `false` without a log when the socket is not open.

In both cases the request stays `running` with a shift the runner never hears about, and no log says so. This is not
shown to be the CI cause. But if the evidence lands here, it is a real server defect: the request must not stay
`running` without a start.

### F5. Flaky or regression: what the code says

- The test file is unchanged since 2026-10-10. The DevOps dispatch path changed recently only in 9231afae0 (F2: not
  able to drop a start) and 581527b80/cc7efa855 (new sub-passes before `devopsPass`: `bootstrapPass`, document
  filing). Those make each pass longer on a slow CI runner but do not change the DevOps gating.
- The vitest config already notes that the shared CI runners are "several times slower". A single pass with no retry
  depends on timing, so it is the textbook flaky shape. It passes locally and fails under CI load.

Working conclusion, **to be confirmed by runs**: flakiness in the test's DevOps dispatch (F3), not a regression in
`buildDevopsShiftStart`. If the CI message is the `pipeline.next` one (F1), the failing wait is a card dispatch, and
the same evidence step finds which condition held the card back.

## Options

| Option | Verdict |
|---|---|
| Raise the 30 s floor or the vitest timeout | Refused by the card. It also would not help: with automatic passes off, nothing ever dispatches again. |
| `vitest --retry` or a retry loop around the whole test | Refused (retry = loosening). |
| **Make `finishDevopsRequest` dispatch like `pipeline.next`** (keepalive, barrier, idempotent pass repeated until the start of *this request* arrives, then a diagnostic failure) | **Recommended.** It waits on the state instead of on one pass, uses the pattern the suite already accepted, asserts no less, and a real server defect still fails (with a message that names the cause). |
| Turn on `dispatcher.enableAuto()` in this file | Not recommended. Debounced background passes add nondeterminism to the other assertions (the card's own claims). |
| Change the server to dispatch DevOps work outside the 45 s online window | No. The window is product behaviour. The fake runner is the one that skips heartbeats. |

## Build plan (design)

### Step 1: evidence before the fix (report it on the card)

1. Get the exact error text of the CI failure from PR #36's "Server tests (Postgres 18)" log (ask the owner with
   `aom question` if you cannot read it). Record which message (F1), the agent name or the frame list, and the line
   in the test.
2. Run the file alone 20 times on the base commit, each with its own database:
   `AOM_TEST_RUN_ID=gwp336b<i> aom-env -- pnpm -C apps/server exec vitest run test/devops-conflict.test.ts` (i = 1..20,
   one after the other, in the foreground; wrap with `timeout 300`). Record pass/fail and duration of each.
3. Run it with its neighbours in the full suite order at least 3 times (the whole server suite once, if time allows),
   to reproduce load.
4. If no run fails, make it fail on purpose to confirm F3 with a scratch, **uncommitted** change. For example, set
   `last_seen_at` 50 s into the past (or `w.t.clock.advance(46_000)`) just before `finishDevopsRequest`'s
   `run()`. It should then time out exactly like CI. Also log, scratch only, the `null` return of
   `buildDevopsShiftStart` and a `false` from `send` in `devopsPass` (F4) to rule them out.

### Step 2: the fix (one commit, test file only, unless step 1 shows a server cause)

`apps/server/test/devops-conflict.test.ts`, `finishDevopsRequest`:

```ts
/** The DevOps engineer takes this conflict request and finishes it. */
async function finishDevopsRequest(requestId: string, summary: string) {
  // As pipeline.next: the fake runner sends no heartbeat, and automatic passes are off in tests. A pass is
  // idempotent, so it is repeated until this request's own start arrives: the wait ends on the state.
  const deadline = Date.now() + 20_000;
  let start: any;
  for (;;) {
    await q('UPDATE workstations SET last_seen_at=$1 WHERE connected', [w.t.clock.now()]);
    await r.barrier();
    await dispatcher().run();
    const until1 = Math.min(deadline, Date.now() + 1500);
    while (!(start = r.of('shift.start').find((f: any) => f.kind === 'devops' && f.devops?.requestId === requestId))
           && Date.now() < until1) await new Promise((res) => setTimeout(res, 25));
    if (start) break;
    if (Date.now() >= deadline) throw new Error(`no shift.start for DevOps request ${requestId}: ${await devopsDiag(requestId)}`);
  }
  // … unchanged from here: seen, accepted, started, 'devops running', report, ended, 'devops ended'
}
```

- `devopsDiag(requestId)` gathers in one line: the request's `status`, `shift_id`, `devops_agent_id`; the
  workstation's `connected`, `last_seen_at` against `w.t.clock.now()`; the engineer's open DevOps shifts (`shifts`
  where `kind='devops' AND status<>'ended'`); and `w.t.app.ctx.services.runners.get(wsId)?.reconciled`. A real
  server defect then fails with its cause instead of a bare timeout.
- The callers pass the request: `const [req] = await conflictRequests(card.id)` (attempt 1) and the last row
  (attempt 2). They already query it for the assertions, so assert first, then hand the id over.
- Keep the `seen` set (an extra guard that no start is used twice). Do not change any `expect`, the 3000/5000 `until`
  bounds or the order of steps.
- Optional, if the evidence makes it useful: move the helper into `test/helpers/pipeline.ts` as `nextDevops(requestId)`
  next to `next()`, so other DevOps suites can use it. Only this file is in scope; do not rewrite other tests.

### Step 2b: only if step 1 shows a server cause

- `buildDevopsShiftStart` returns `null`, or `send` returns `false`, after the dispatch committed (F4): make
  `devopsPass` log a warning with the request and shift id. Also release the request back to `queued` (or fail it
  with a reason through the existing `failDevopsRequestEvents`) so it does not stay `running` without a start. Add a
  unit test for that path. This is a separate commit and is then the "regression" answer.
- The failing wait is `pipeline.next` (F1): use the same diagnostic (card `status`, `stage`, `claim_id`,
  `parked_request_id`, `next_attempt_at`/back-off, the agent's cooldown) to find what held the card. Fix that cause,
  not the 20 s bound.

### Step 3: evidence after the fix

20 of 20 runs of the file alone (same command as step 1), plus the step-1 forced-delay scratch run, which must now
**pass** because the keepalive covers it. Then revert the scratch change. Then the full server suite once, and the CI
job on PR #36. Report on the card: "flakiness" or "regression", with the before and after numbers and the CI message
from step 1.

## Acceptance criteria mapping

| Criterion | How the design meets it |
|---|---|
| Card says flakiness or regression, with evidence | Step 1 (CI message, 20 runs before, forced-delay reproduction) and step 3 (20 runs after). The working conclusion (F5) is flakiness, to be confirmed. |
| Passes reliably: 20 runs locally and in the server job on PR #36 | Step 3. The dispatch no longer depends on one pass or on the 45 s window. |
| Timeout not simply raised | No bound is raised. The 20 s deadline matches `pipeline.next`; the fake runner's 30 s floor is untouched. |
| No test removed, skipped or loosened; own commit | Every assertion stays. The wait is stricter: this request's own start, not any unseen DevOps start. One commit on the card branch. |

## Risks

- **No run backs this report.** If step 1 shows a different cause, follow 2b. Do not force the test fix.
- Re-running the pass could dispatch other queued work (the card itself) earlier than before. In this test the card
  is parked while DevOps works, so it cannot be claimed. `pipeline.next` already tolerates eager dispatch.
- A start the runner already got could be dispatched twice only if the pass were not idempotent. `devopsPass` re-checks
  `status='queued'` under `FOR UPDATE`, so a dispatched request is never dispatched again.
