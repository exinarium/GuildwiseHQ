# GWP-215: keep the post-merge run deadline valid while the runner waits for an idle workstation between steps

## Question

After `postmerge.progress {phase:'started'}`, the server sets the run deadline once to `now + run_budget_ms`, where
`run_budget_ms` is the sum of the suite timeouts, the image budgets and `POST_MERGE_SLACK_MS` (15 min). The runner then
waits for an idle workstation (`PostMergeRuns.waitIdle`) before each image step and each suite. That wait time is not
part of the budget, so on a busy workstation `sweepStalePostMergeRuns` marks the run `timed_out`, and
`applyPostMergeRunResult` ignores the real result when it arrives later (`status !== 'running'`).

The card asks for one of two fixes: (a) per-step progress that moves the deadline, with a bound, or (b) no idle wait
after the first suite starts.

## Findings (code as of a905c7da)

Runner, `apps/runner/src/checks/post-merge.ts`:
- `execute` calls `waitIdle()` (line 174), writes `started.json` and sends `postmerge.progress {phase:'started'}`
  (line 179). Then it checks out, builds images (`runImageBuilds` gets `waitIdle: () => this.waitIdle()`, line 221,
  and calls it before each compose resolution and each build, `post-merge-images.ts:359` and `:397`), prepares
  dependencies, and calls `waitIdle()` again before **every** suite (line 246), including the first one.
- `waitIdle` polls `busy()` every `POST_MERGE_IDLE_POLL_MS` (15 s) with no upper limit.
- `busy()` (`runner.ts:4515`) is true while there are handoff checks, a CI run, or no free shift slot.
- `send` is best effort and not acked (`runner.ts:4517`).

Server, `apps/server/src/commands/post-merge-suites.ts`:
- `dispatchWaiting` (line 288) sets `runBudgetMs` and the dispatch deadline
  `now + POST_MERGE_DELIVERY_MS (1 h) + POST_MERGE_QUEUE_MS (6 h) + runBudgetMs`.
- `applyPostMergeRunProgress` (line 456) acts only for `phase==='started'` on a row with `status='running'`, the same
  workstation and `started_at IS NULL`. It appends `PostMergeRunStarted {deadlineAt: now + run_budget_ms}`, and the
  projection (`projections/runs.ts:138`) sets `started_at` and `deadline_at`.
- `sweepStalePostMergeRuns` (line 493, called from `delivery/triggers.ts:228`) finishes any running row with
  `deadline_at < now` as `not_run`/`timed_out`.

Protocol, `packages/shared/src/protocol/runner.ts:2490`: `PostMergeProgressSchema` has `phase: z.enum(['started'])`.
The gateway (`runner-gateway/gateway.ts:114`) drops a message that fails the schema and logs a warning
("invalid runner message"). So an old server would not break on a new phase value, but it would log a warning each time.
The server already tells the runner what it supports in `welcome.features` (`handlers.ts:1357`), and the runner keeps
that in `serverFeatures` (`runner.ts:1556`). That is the clean way to keep both directions compatible.

`post_merge_runs` (migration 3044) already has `run_budget_ms`, `started_at` and `deadline_at`. No migration is needed.

## Options

| | (a) progress around each wait moves the deadline | (b) no idle wait after the first suite starts |
|---|---|---|
| Workstation protection | Kept: the run still yields before every image and suite | Lost between suites: a long unit run competes with shifts and handoff checks for its whole length |
| Card preference | Preferred ("if it keeps the workstation-capacity protection") | Fallback |
| Bound | Needs an explicit cap (below) | The existing budget stays the bound |
| Image phase | Covered by the same helper | Still waits before each image build. Either those waits also stop (less protection), or the bug stays for images |
| Protocol | Two new optional phases behind a server feature | None |
| Size | About 60 lines of product code over shared, server and runner, plus tests | About 5 lines |

## Recommendation: option (a), with an absolute cap

### The rule (server)

`started_at` is fixed by the first `started` message. Let `B = run_budget_ms` and `Q = POST_MERGE_QUEUE_MS` (6 h, the
same allowance a picked-up run already has to wait for an idle workstation before it starts).

- **cap** = `started_at + B + Q`. No message can move the deadline past this point. A run is always swept by the cap
  at the latest.
- `started` (unchanged): `deadline = now + B`.
- `waiting` (the runner is about to wait for an idle workstation between steps): `deadline = cap`.
- `resumed` (the wait ended and the next step starts now): `deadline = min(now + B, cap)`.

Why this works: if the suites and images each stay within their own timeouts and the total wait after the start is at
most `Q`, the work left needs at most `B - workDone`. After `resumed`, `cap - now = B + Q - workDone - totalWait`, which
is at least `B - workDone`. So the run is never swept only because of the waits (AC1). This holds even if a
`resumed` is lost, because `waiting` already moved the deadline to the cap.

Bound, for the docs (AC2):
- A step that hangs, or a runner that stops reporting while it works, is swept at most `B` after the last `started`
  or `resumed`.
- A runner that goes silent during a wait is swept at the cap.
- Under all conditions the run is swept no later than `started_at + run_budget_ms + 6 h`.

Ignored (no event, no change; AC3): an unknown run id; a run that is not `running` (done, not_run, cancelled, timed
out); a run on another workstation; a run with `started_at IS NULL` (its first `started` was lost: the dispatch
deadline, which already includes `Q`, still applies). A `started` for a run that has already started is ignored, as
today.

### Wire (shared)

`packages/shared/src/protocol/runner.ts`:
```ts
/** Post-merge run progress. `started`: left the queue. `waiting`/`resumed` (feature post-merge-progress:2): an idle wait between steps begins / ends. */
export const PostMergeProgressSchema = msg('postmerge.progress', {
  runId: z.uuid(),
  phase: z.enum(['started', 'waiting', 'resumed']),
});
```
Add `export const POST_MERGE_PROGRESS_FEATURE = 'post-merge-progress:2';` (next to the other `*_FEATURE` constants or in
`packages/shared/src/runs/post-merge.ts`) and export it. Update the doc comment of `POST_MERGE_QUEUE_MS`: it is also the
total idle wait allowed after the start.

`packages/shared/src/events/run.ts`: a new event after `PostMergeRunStarted`:
```ts
/** The runner waits for an idle workstation between steps (waiting) or starts the next step (resumed): the deadline moves, never past started + budget + queue. */
defineEvent(
  'PostMergeRunDeadlineMoved',
  z.object({ runId: Id, projectId: Id, workstationId: Id, phase: z.enum(['waiting', 'resumed']), deadlineAt: z.string(), at: z.string() }),
),
```
Do not reuse `PostMergeRunStarted`: its projection overwrites `started_at`, and the cap depends on `started_at`.

### Server

- `projections/runs.ts`: add
  `PostMergeRunDeadlineMoved: UPDATE post_merge_runs SET deadline_at=$2, event_seq=$3 WHERE id=$1 AND status='running'`.
- `commands/post-merge-suites.ts`, `applyPostMergeRunProgress`: keep the `started` branch exactly as it is. Add:
  ```ts
  if (msg.phase !== 'waiting' && msg.phase !== 'resumed') return;
  const run = await one(ctx.pool,
    `SELECT id, org_id, project_id, run_budget_ms, started_at FROM post_merge_runs
      WHERE id=$1 AND status='running' AND workstation_id=$2 AND started_at IS NOT NULL`, [msg.runId, workstationId]);
  if (!run) return;
  const now = ctx.clock.now().getTime();
  const budget = Number(run.run_budget_ms ?? 0);
  const cap = new Date(run.started_at).getTime() + budget + POST_MERGE_QUEUE_MS;
  const deadline = msg.phase === 'waiting' ? cap : Math.min(now + budget, cap);
  // append PostMergeRunDeadlineMoved { runId, projectId, workstationId, phase, deadlineAt: iso(deadline), at: iso(now) }
  ```
  Put the cap in a small exported pure helper (for example `postMergeDeadline(phase, now, startedAt, budgetMs)`) so it
  can be unit tested without a database.
- `runner-gateway/handlers.ts`: add `POST_MERGE_PROGRESS_FEATURE` to `welcome.features` (line 1357). The `case
  'postmerge.progress'` is unchanged.
- Optional hardening: the sweep selects stale rows and then calls `finishAndNext`, which does not check the deadline
  again. A `resumed` that lands between the two can still be overridden. Low risk, because the window is tiny and the
  same race exists today. If the builder wants to close it, re-check `deadline_at < now` under the lock for the sweep
  path only (for example an optional `onlyIfPast?: Date` argument to `finishAndNext`).

### Runner

`apps/runner/src/checks/post-merge.ts`:
- `PostMergeRunsDeps.send` payload phase becomes `'started' | 'waiting' | 'resumed'`.
- New dependency `progressSteps?: () => boolean`: true when the server announced `POST_MERGE_PROGRESS_FEATURE`.
- A helper for every wait **after** `started` (the first `waitIdle()` before `started` stays as it is):
  ```ts
  /** An idle wait between steps; with a server that understands it, the deadline moves for the wait. */
  private async waitBetween(runId: string): Promise<void> {
    if (!this.deps.busy() || this.deps.signal?.aborted) return; // no wait, no message
    const tell = this.deps.progressSteps?.() === true;
    if (tell) this.deps.send?.('postmerge.progress', { runId, phase: 'waiting' });
    await this.waitIdle();
    if (tell) this.deps.send?.('postmerge.progress', { runId, phase: 'resumed' });
  }
  ```
  Use it in the suite loop (line 246) and as `waitIdle` for `runImageBuilds` (line 221). The idle protection before
  every step stays (the card's constraint). No message is sent when the workstation is idle, so a quiet workstation
  produces no extra events.
- `runner.ts` `createPostMergeRuns` (line 4494): `progressSteps: () => this.serverFeatures.has(POST_MERGE_PROGRESS_FEATURE)`.

### Compatibility

| Server | Runner | Behaviour |
|---|---|---|
| new | old | Only `started` arrives: today's behaviour, no new failure |
| old | new | The feature is not announced, so the runner sends only `started`: today's behaviour, no warning log |
| new | new | The fix |

### Docs

- `docs/RUNNER.md`, the "Post-merge unit run" bullet (about line 2594): between steps the runner reports `waiting` and
  `resumed` (with `post-merge-progress:2`), and the server deadline covers the wait.
- `docs/ARCHITECTURE.md` events table (line 686): add `PostMergeRunDeadlineMoved` and the bound
  (`started_at + run_budget_ms + POST_MERGE_QUEUE_MS`; at most `run_budget_ms` after the last step began).
- Update the header comment of `post-merge.ts`, which says it "yields between suites".

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Busy between suites past the old margin → real result applied | `waiting` moves the deadline to the cap, `resumed` sets `min(now+B, cap)`; the result arrives while `running` and `applyPostMergeRunResult` applies it |
| Stuck suite / silent runner → timed_out within a bounded, documented time | Deadline at most `B` after the last `started`/`resumed`, at the cap during a wait, never past `started_at + B + 6 h`; documented in RUNNER.md and ARCHITECTURE.md |
| Progress for finished, timed_out or unknown run changes nothing | `status='running' AND workstation_id AND started_at IS NOT NULL` filter; no event appended |
| Choice in the PR description | Option (a), per-step progress with a cap at `started_at + budget + POST_MERGE_QUEUE_MS`; idle protection kept before every step |
| Unit tests; existing tests pass | Below |

## Tests

Server (`apps/server/test/post-merge-queue.test.ts` or a new `post-merge-deadline.test.ts`; DB-backed like the existing
ones; the clock is moved with `ctx().clock.setOffset(ms)`, as in `costs.test.ts`):
1. Dispatch a run with two suites (timeouts small), `started`; advance past `started + B` while the runner has sent
   `waiting`; `sweepStalePostMergeRuns` → still `running`; `resumed`; send the result → `done` with the suites.
2. `resumed`, then advance past `now + B` with no result → sweep → `not_run`, `reason_kind='timed_out'`.
3. Only `waiting`, advance past the cap → swept (the bound).
4. `waiting` and `resumed` for: an unknown run id, a finished run, a swept (timed out) run, another workstation, and a run
   whose `started` never arrived → no `PostMergeRunDeadlineMoved` event and `deadline_at` unchanged
   (`eventsOfType` helper).
5. Old runner: only `started`, no other phases → deadline `started + B`, as today.
6. A pure test of the deadline helper: the cap holds for `waiting` and `resumed`; `resumed` early gives `now + B`.
7. `welcome.features` contains `post-merge-progress:2`.

Runner (`apps/runner/test/post-merge-runs.test.ts`; the harness needs a `send` recorder and a `progressSteps` option):
1. Two suites, `busy()` true for a few polls before the second suite, `progressSteps: () => true` → sends are
   `started, waiting, resumed`, in that order around the wait, and both suites run.
2. The same with `progressSteps` false or absent → only `started` (compatibility).
3. Never busy → only `started`.
4. The existing test "waits while the workstation is busy before it checks out" still passes. The first wait sends no
   `waiting`.
5. Image phase (`post-merge-images.test.ts` or the docker harness): a busy wait before a build sends `waiting`/`resumed`.

Regression: `apps/runner` post-merge-runs and post-merge-images; `apps/server` post-merge-queue, post-merge-bugs and
post-merge-images. The server tests need the test Postgres. If the sandbox cannot provide it, name them in the handoff
for the testers.

## Risks

- Protocol change across shared, server and runner: compatibility depends on the feature flag. Test both directions.
- Event volume: at most two events per step that actually waited (at most 10 suites plus 10 images), and none on an
  idle workstation.
- A lost `waiting` message (runner offline) gives today's behaviour for that wait. It is best effort, like `started`.
- Out of scope: cleanup of the checkout after a restart (GWP-216, same group; the same file but other functions:
  `run`/`dir`).
