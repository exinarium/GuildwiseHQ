# GWP-133: The server ends environments stuck in 'stopping'

Type: feature. Scope: the server (run environment lifecycle, scheduler, Desk) and the web display of run environments.
No runner change and no new runner protocol message.

## 1. The question

When the server asks a runner to stop an environment (`run.stop`), the row goes to `stopping` and stays there until the
runner reports `stopped` or `failed`. If that report never comes, nothing ends the environment. What must change so the
server re-sends the stop once after N minutes, gives up N minutes later (marks it failed with the reason
`no stop confirmation from the runner`, frees the test slot, raises one Desk alert), and the Environments page shows how
long an environment has been stopping?

## 2. Findings (code at `516be11b`)

### 2.1 Where the state lives

- `run_environments` is **operational, not projected** (`apps/server/src/projections/runs.ts:5`,
  `packages/shared/src/events/run.ts:8`: "Process state, ports and health are NOT events"). It is written directly by
  `requestStopIn`, `applyRunStatus` and the sweeps. Events go alongside it for the audit trail:
  `RunEnvironmentStopRequested` and `RunEnvironmentEnded`. Neither has a projector.
- A projection rebuild does not lose the table. `rebuildProjections` copies `run_environments` to a temp table and puts it
  back with `SELECT *` (`apps/server/src/projections/rebuild.ts:97-101`), so new columns survive a rebuild with no
  extra work. A server restart keeps the rows because they are in Postgres.
- Desk items **are** projected (from `DeskItemCreated`). If the alert is appended in the same transaction as the guarded
  row update, a rebuild replays exactly one item.

So "survives restarts and replays" means: the timestamps are columns on `run_environments` (not timers in memory), the
audit events are appended in the same transaction, and the Desk item is an event. Nothing has to be rebuilt from run
events, and nothing should try to.

### 2.2 How a stop works today

- `requestStopIn` (`apps/server/src/commands/runs.ts:787`) sets `state='stopping'` and `stop_requested_at=now`. The
  guard `stop_requested_at IS NULL` makes it run once. It also appends `RunEnvironmentStopRequested`, enqueues `run.stop`
  with `runEndReasonFor(cause)` and, if the env has a DevOps request that is still queued, closes it.
- `applyRunStatus` (`runs.ts:1146`):
  - If `state` is `stopped` or `failed`, the row is final and a later report is ignored (`return false`, line 1192). The
    one exception is `failed` with `stop_problem` ("could not free ports"), where a later `stopped` clears the problem.
  - While `stop_requested_at` is set, any non-terminal report keeps the row at `stopping` (line 1195).
  - When the change is terminal it calls `dispatcher.trigger()`.
- Every sweep skips rows that are `stopping` or have `stop_requested_at` set: `pastPurpose` (line 1571),
  `expireRuns` (1454, 1483), `sweepPastPurposeIn` (1628), `sweepTestEnvironments`
  (`test-environments.ts:654-655`), `endTestEnvironmentForShiftIn` (676). Nothing ever looks at a `stopping` row again.
- The runner (`apps/runner/src/runs/manager.ts:572`) handles a repeated `run.stop` safely:
  - a stop already running: it joins it;
  - an environment it does not know: it answers `stopped` at once;
  - an environment already final but not reported: it reports again.
  
  So one extra `run.stop` is safe, and often enough by itself. For example, if the runner restarted and lost the env,
  the re-send gets an immediate `stopped`.

### 2.3 What "the test slot" is in code

- The workstation cap ignores rows being stopped: `startTestRunIn` counts `LIVE AND stop_requested_at IS NULL`
  (`test-environments.ts:196`), and `startRun` does the same (`runs.ts:614,624`).
- The slot a stuck env holds is the **card's** slot:
  - `currentTestEnv` (`test-environments.ts:68`) returns the newest env of the card with `verdict_at IS NULL` and
    `state NOT IN ('stopped','failed')`. A `stopping` env counts as live.
  - `testDeployPass` (line 506) gets that env, sees `state !== 'healthy'` and returns, so it waits for ever. This is the
    common path: "healthy at another commit, stop it and start a new one next pass" (line 516) stops the env without a
    verdict.
  - `NEEDS_ENV_SQL` (line 404, used by `provisionPass`) excludes a card that has such a live env.
- Marking the row `failed` therefore frees the slot. The next `testEnvironmentPass` (`sweepTestEnvironments` ->
  `handleFailedEnvironments` -> `testDeployPass` -> `provisionPass`) starts the queued deploy through `startTestRunIn`,
  which is the normal path.
- **Trap:** `handleFailedEnvironments` (line 575) picks up every `purpose='test' AND state='failed' AND NOT
  failure_handled`. It parks the card on a DevOps request or raises a blocking "cannot be tested" Desk item. Either way
  the queued deploy would not start. A timeout failure is a failure to *stop*, not a failed start, so the give-up must
  set `failure_handled=true`.

### 2.4 Display

- The card's "environments page, EnvironmentCard.tsx, StatusStrip.tsx, statusFromRuns" leads point at **deploy**
  environments (`EnvStatusDto`, deploy runs). They do not show run environments and need no change.
- Run environments are shown by `RunPanel` / `RunList` (`apps/web/src/components/runs/RunPanel.tsx`). On the
  Environments page this is inside `TestCopiesCard` (`components/environments/TestCopiesCard.tsx`, "Show the N running").
  The same panel appears on the card page, the board and the Workstations page.
- The DTO is `RunEnvironmentDto` (`packages/shared/src/runs/types.ts`, around line 360-418), not `EnvironmentStatusDto`.
- `listRuns` with the default `live=true` (`runs.ts:193-194`) hides failed **test** envs and lists only failed manual
  ones. Without a change, an env ended by the timeout would not appear on the Environments page.
- `failureReasonOf` (`runs.ts:90`) prefers the DevOps request's `result_summary` over `last_error`. For an env that had
  a DevOps request, that would hide the timeout reason.
- The "Failed 3 min ago (...)" line uses `stopCauseText(stopCause, stopReason)`. That would show the *original* cause
  (for example "stopped at the verdict"), which is misleading.

### 2.5 Scheduling, clock, config

- `Scheduler.run` (`apps/server/src/scheduler/scheduler.ts:160`) runs every 15 s and calls `expireRuns`. The test clock
  endpoint `POST /api/test/clock` (`apps/server/src/app.ts:759`) moves `ctx.clock` and runs `scheduler.run()` and
  `dispatcher.trigger()`, so the E2E can use `advanceClock` instead of really waiting.
- Server tests use `createWorld({ env: {...} })` and `w.t.clock` (`apps/server/test/run-lifecycle.test.ts`). An env var
  in `apps/server/src/config.ts` is enough to give a test a different N.
- Latest migration: `3038_run_env_started_at.sql`.

## 3. Options

| | A. Columns on `run_environments` + audit events (recommended) | B. Make the stop lifecycle event-sourced | C. In-memory timer per stop |
|---|---|---|---|
| Survives restart | yes (rows) | yes | **no** (forbidden by constraints) |
| Survives rebuild | yes (the table is SAVED) | yes, but needs a projector for a table that is operational today | no |
| Fits existing pattern | yes: same as `stop_problem`, `stop_cause`, `started_at` (3037/3038) | no: it would split one table between direct writes and a projection | no |
| Idempotent across ticks | guarded `UPDATE ... WHERE ... RETURNING` per step | same | hard |
| Size | small | large, risky | small, wrong |

**A** is the only option that fits the code as it is. B would change an architectural decision for no gain.

Where the stopping time comes from:
- **A1:** reuse `stop_requested_at`. That misses environments the *runner* put into `stopping` itself (its TTL safety
  net reports `stopping` with no server request; then `stop_requested_at` is NULL and the row also hangs for ever).
- **A2 (recommended):** add a `stopping_since` column, set whenever the row first enters `stopping`, from either side.

## 4. Recommendation and design

### 4.1 Data model: migration `3039_run_env_stop_timeout.sql`

Use the next free number at build time.

```sql
-- A stop the runner never confirmed: when the environment entered 'stopping', when the server sent run.stop again, and
-- when it gave up. Operational data (not a projection): replay-safe.
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stopping_since timestamptz;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stop_resent_at timestamptz;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stop_timed_out_at timestamptz;
UPDATE run_environments SET stopping_since = COALESCE(stop_requested_at, updated_at)
 WHERE state = 'stopping' AND stopping_since IS NULL;
CREATE INDEX IF NOT EXISTS run_environments_stopping_idx ON run_environments (stopping_since) WHERE state = 'stopping';
```

The backfill means environments already stuck when this ships are cleaned up: re-sent on the first tick, ended N
minutes later. That is the intended effect.

### 4.2 Config

In `apps/server/src/config.ts`, next to the other timeouts:

```ts
/** A stop the runner has not confirmed after this many minutes is sent once more; after as long again the server ends the environment (GWP-133). */
AOM_RUN_STOP_TIMEOUT_MIN: z.coerce.number().int().min(1).max(1440).default(10),
// Config: runStopTimeoutMin: number;   mapping: runStopTimeoutMin: e.AOM_RUN_STOP_TIMEOUT_MIN
```

Document it in `docs/SELF-HOSTING.md` (optional settings) and in `docs/design/run-and-integration-tests.md`.

### 4.3 Shared (`packages/shared`)

- `src/runs/types.ts`: `export const RUN_STOP_TIMEOUT_REASON = 'no stop confirmation from the runner';`
- `RunEnvironmentDtoSchema`: new fields, all optional with defaults, so the change stays backward compatible:
  ```ts
  /** While stopping: since when (the server's request or the runner's own stop). */
  stoppingSince: z.iso.datetime().nullable().default(null),
  /** While stopping: when the server sent run.stop a second time (null: not yet). */
  stopResentAt: z.iso.datetime().nullable().default(null),
  /** Failed because the runner never confirmed the stop (failureReason is RUN_STOP_TIMEOUT_REASON). */
  stopTimedOut: z.boolean().default(false),
  ```
- `src/events/run.ts`: new event
  `defineEvent('RunEnvironmentStopResent', z.object({ envId: Id, cause: z.string().max(40).optional() }))`. It is audit
  only and needs no projector, like `RunEnvironmentStopRequested`. The give-up reuses `RunEnvironmentEnded`
  `{ envId, reason: 'failed', detail: RUN_STOP_TIMEOUT_REASON }`, so no new end reason goes on the wire.
- `src/testing/index.ts` `DESK_SUBKIND`: `runStopTimeout: 'run_stop_timeout'`.

### 4.4 Server: recording `stopping_since`

- `requestStopIn` (`runs.ts:797`): in the same UPDATE, add
  `stopping_since = CASE WHEN state IN ('stopped','failed') THEN stopping_since ELSE COALESCE(stopping_since, $2) END,
  stop_resent_at = CASE WHEN state IN ('stopped','failed') THEN stop_resent_at ELSE NULL END`.
  The "Stop again" re-stop of a `failed`+`stop_problem` row keeps `state='failed'`, so the timeout sweep never touches it.
- `applyRunStatus` (`runs.ts:1203`), in the UPDATE of the non-final path, add
  `stopping_since = CASE WHEN $2::text = 'stopping' AND stopping_since IS NULL THEN $6 ELSE stopping_since END`.
  This covers a runner-originated stop.
- `restartRun` (`runs.ts:957`), which already clears `stop_requested_at`: also clear `stopping_since`, `stop_resent_at`
  and `stop_timed_out_at`. A revived env must not carry a re-send from an earlier stop.
- The timer runs from `stopping_since`. Progress reports while stopping do **not** reset it: the requirement is N minutes
  without a *confirmation*.

### 4.5 Server: the sweep `sweepStuckStops(ctx)` in `apps/server/src/commands/runs.ts`

Export it. Call it from `Scheduler.run` right after `expireRuns`, with the same `.catch(log)` pattern.

```ts
export async function sweepStuckStops(ctx: Ctx): Promise<{ resent: string[]; ended: string[] }> {
  const now = ctx.clock.now();
  const cutoff = new Date(now.getTime() - ctx.config.runStopTimeoutMin * 60_000);
  const due = await rows<{ id: string }>(ctx.pool,
    `SELECT id FROM run_environments
      WHERE state='stopping' AND stopping_since IS NOT NULL
        AND ((stop_resent_at IS NULL AND stopping_since <= $1) OR stop_resent_at <= $1)
      ORDER BY stopping_since LIMIT 50`, [cutoff]);
  // per row, its own withAppendTx:
  //   r = ENV_SQL ... WHERE e.id=$1 FOR UPDATE OF e   (needs workstation_name, card_ref, project_name)
  //   if r.state !== 'stopping' -> skip (a report landed meanwhile)
  //   step 2 (give up) if r.stop_resent_at && r.stop_resent_at <= cutoff
  //   else step 1 (re-send) if !r.stop_resent_at && r.stopping_since <= cutoff
  // after the loop: deliver(ctx, wss) for re-sends; browser.runChanged(id) for each; dispatcher.trigger() if any ended
}
```

**Step 1, re-send (exactly once per stop):**
```sql
UPDATE run_environments SET stop_resent_at=$2, updated_at=$2
 WHERE id=$1 AND state='stopping' AND stop_resent_at IS NULL RETURNING id
```
Only when it returns a row:
- append `RunEnvironmentStopResent { envId, cause: r.stop_cause ?? undefined }` (SYSTEM_ACTOR, `projectScope`);
- `enqueueRunnerCommand(tx, r.workstation_id, 'run.stop', { envId, reason: runEndReasonFor(r.stop_cause ?? 'stopped') })`.
  If `stop_cause` is NULL or not a known cause (a runner-originated stop), send `reason: 'stopped'`;
- deliver after commit, as `expireRuns` does.

The `stop_resent_at IS NULL` guard together with the row lock means two ticks, or two server processes, can never send
a third `run.stop`. `requestStopIn` cannot send another one either, because `stop_requested_at` is already set.

**Step 2, give up (once per env):**
```sql
UPDATE run_environments SET state='failed', stop_timed_out_at=$2, stopped_at=$2, updated_at=$2, stop_reason='failed',
       last_error=$3, activity=NULL, failure_handled=true
 WHERE id=$1 AND state='stopping' AND stop_resent_at IS NOT NULL AND stop_resent_at <= $4 RETURNING id
```
`$3` is `RUN_STOP_TIMEOUT_REASON`. Only when it returns a row, in the same transaction:
- append `RunEnvironmentEnded { envId, reason: 'failed', detail: RUN_STOP_TIMEOUT_REASON }` (SYSTEM_ACTOR);
- raise the Desk alert with `raiseOrCoalesce(ctx, item, { tx })` (`commands/desk-coalesce.ts`):
  - `subjectKey: run_stop_timeout:<envId>`, `kind: 'alert'`, `subkind: DESK_SUBKIND.runStopTimeout`, `pinned: true`,
    `blocking: false`;
  - `projectId: r.project_id`, `cardId: r.card_id ?? undefined`, `data: { envId, workstationId, cardId }`,
    `actor: SYSTEM_ACTOR`, `scope: projectScope(...)`;
  - title: ``${what} on ${r.workstation_name} was ended: no stop confirmation from the runner``, where `what` is
    ``The test environment of ${r.card_ref}`` for a test env, or ``The run of ${branches} (${r.project_key})`` for a
    manual env;
  - body: ``The server asked ${ws} to stop it at ${hh:mm of stopping_since}, asked again ${N} min later and got no
    answer. It marked the environment failed (no stop confirmation from the runner) and freed its test slot, so the next
    test deploy of ${card} can start. The runner on ${ws} may still hold processes or ports of it: check that the runner
    is connected and restart it if it is stuck.`` Leave out the test-slot sentence for a manual env.
  
  The row guard gives one item per env. The per-env `subjectKey` is a second safeguard. Never use a per-workstation key,
  because the AC wants exactly one item per env, naming its card;
- if `card_id` is set: a `cardMessage(card, system)` saying the test environment on `<ws>` never confirmed its stop and
  the server ended it; a new one starts when needed. This is the board's explanation;
- if `devops_request_id` is set: `threadMessage(..., 'The environment was ended: no stop confirmation from the runner.')`.

After commit, call `ctx.services.dispatcher.trigger()`. `testEnvironmentPass` then starts the queued deploy
(`testDeployPass` / `provisionPass` -> `startTestRunIn`), which is the existing path, and the slot is freed once only
because the row update is guarded.

Ordering: one row is never re-sent and ended in the same tick, because ending needs `stop_resent_at <= cutoff`. After a
server outage longer than 2N, the first tick re-sends and the end follows N minutes later, which is "N after the
re-send" as the requirement states. While the server runs, the slot is free by 2N + one tick (15 s).

### 4.6 Late answers (`applyRunStatus`)

**No code change is needed**, but cover it with tests:
- A confirmation between N and 2N: the row is still `stopping` and goes through the normal terminal path (`stopped`,
  `RunEnvironmentEnded`, dispatcher trigger). The sweep's guarded UPDATE then matches nothing: no failure, no alert.
- A `stopped` (or `failed`) report after the give-up: the row is `failed` with `stop_problem` NULL, so line 1192 returns
  `false`. There is no update, no event, no dispatcher trigger and no alert. The slot is not freed twice because nothing
  runs.
- Edge case: the runner reports `failed` **with** `stopProblem` after the give-up. Today that is ignored too (the branch
  at 1157 needs `stop_problem` already set). Keep it that way.
- Cross-check with GWP-132 (the runner re-sends its final status). A re-sent final report lands on the same final-row
  guard, so it changes nothing.

### 4.7 DTO and list (`runs.ts`)

- `toDto`:
  - `stoppingSince: r.state === 'stopping' ? iso(r.stopping_since ?? r.stop_requested_at) : null`
  - `stopResentAt: r.state === 'stopping' ? iso(r.stop_resent_at) : null`
  - `stopTimedOut: r.stop_timed_out_at != null`
- `failureReasonOf`: `if (r.stop_timed_out_at) return RUN_STOP_TIMEOUT_REASON;` first, before the DevOps summary.
- `listRuns` live filter (line 193): also list
  `(e.state='failed' AND e.stop_timed_out_at IS NOT NULL AND e.dismissed_at IS NULL AND e.created_at > $7)`, so a
  timed-out test env stays visible (with Dismiss, since `canDismiss` already allows failed) for the same 14 days as a
  failed manual env.

### 4.8 Web

- `apps/web/src/components/runs/RunPanel.tsx`: add an exported helper (unit-testable):
  ```ts
  export function stoppingText(since: string, resentAt: string | null, now = Date.now()): string
  // "Stopping for 7 min." / "Stopping for less than a minute." ;
  // resent: "Stopping for 12 min. The stop was sent again 2 min ago."
  ```
  Render it as `<p className="text-xs text-muted" data-testid="run-stopping">` when `env.state === 'stopping' &&
  env.stoppingSince`. The resent sentence goes in its own `<span data-testid="run-stop-resent">`. The 10 s poll of
  `useRuns` keeps it current.
- The "Failed X ago (...)" line (`data-testid="run-stopped"`, line 401): when `env.stopTimedOut`, show
  `(no stop confirmation from the runner)` instead of `stopCauseText(...)`. The "Why it failed" box already shows
  `failureReason`.
- `apps/web/src/components/environments/TestCopiesCard.tsx`: the list can now hold a failed env. Count "N running" from
  `isLiveRunState` rows only. Keep the full list in the disclosure (a summary such as "Show the 2 environments"). The
  "Failed" chip then lights up, which is correct.
- Page help (`apps/web/src/help/page-help-content.ts`, Environments, test copies): one sentence saying that a stop the
  runner does not confirm is sent again after 10 min and ended after 20.

### 4.9 Files to change

| File | Change |
|---|---|
| `apps/server/migrations/3039_run_env_stop_timeout.sql` | new (4.1) |
| `apps/server/src/config.ts` | `AOM_RUN_STOP_TIMEOUT_MIN` / `runStopTimeoutMin` |
| `apps/server/src/commands/runs.ts` | `requestStopIn`, `applyRunStatus` (stopping_since), `restartRun` (resets), `sweepStuckStops` (new), `toDto`, `failureReasonOf`, `listRuns` |
| `apps/server/src/scheduler/scheduler.ts` | call `sweepStuckStops` after `expireRuns` |
| `packages/shared/src/runs/types.ts` | `RUN_STOP_TIMEOUT_REASON`, DTO fields |
| `packages/shared/src/events/run.ts` | `RunEnvironmentStopResent` |
| `packages/shared/src/testing/index.ts` | `DESK_SUBKIND.runStopTimeout` |
| `apps/web/src/components/runs/RunPanel.tsx` | stopping line, resent note, timed-out reason |
| `apps/web/src/components/environments/TestCopiesCard.tsx` | running count from live rows only |
| `apps/web/src/help/page-help-content.ts`, `docs/SELF-HOSTING.md`, `docs/design/run-and-integration-tests.md` | docs |
| Tests | `apps/server/test/run-stop-timeout.test.ts` (new), `packages/shared/test/runs.test.ts` (DTO defaults), `apps/web/src/test/runs-ui.test.tsx` |

`test-environments.ts`, `handlers.ts`, the projections, `desk-port.ts` and the runner need **no** change.

Estimated at about 300-400 changed lines including tests. Risk tier: large (already recorded).

## 5. Acceptance criteria -> design

| AC | Where it is met |
|---|---|
| Exactly one more `run.stop` after N, recorded | 4.5 step 1: guarded `stop_resent_at IS NULL` update + `RunEnvironmentStopResent` + `stop_resent_at` column |
| Still nothing N after the re-send -> failed with the reason, slot released | 4.5 step 2: `state='failed'`, `last_error`/`failureReason` = `RUN_STOP_TIMEOUT_REASON`, `RunEnvironmentEnded{failed}`. `currentTestEnv` no longer returns it |
| The queued test deploy starts without manual action | `failure_handled=true` (keeps `handleFailedEnvironments` out) + `dispatcher.trigger()` -> `testDeployPass`/`provisionPass` -> `startTestRunIn` |
| Exactly one Desk item naming the workstation and the card | 4.5 step 2: `raiseOrCoalesce` in the same transaction as the guarded update, `subjectKey run_stop_timeout:<envId>`, title and body name `workstation_name` and `card_ref` |
| Confirmation before 2N -> normal end | 4.6: the normal terminal path; the guarded update then matches nothing |
| Late `stopped` after the failure changes nothing | 4.6: the final-row guard at `runs.ts:1192`, no trigger, no alert |
| `run.stop` at most twice per stop request | `requestStopIn` guard (`stop_requested_at IS NULL`) + the `stop_resent_at IS NULL` guard; `requestStopIn` resets `stop_resent_at` only on a *new* stop |
| Page shows stopping duration, resent flag and failure reason | 4.7 DTO fields + 4.8 `RunPanel` + `listRuns` showing timed-out test envs |
| Survives restart and replay with the same result | columns on `run_environments` (saved and restored by `rebuildProjections`); the Desk item is one `DeskItemCreated`; no timers in memory |
| N configurable, default 10 | `AOM_RUN_STOP_TIMEOUT_MIN` default 10 |

## 6. Test plan for the builder (server unit/integration, fake clock, `FakeRunner` that never answers `run.stop`)

New file `apps/server/test/run-stop-timeout.test.ts`. Use the `run-lifecycle.test.ts` style: `createWorld`, `testEnvFor`,
`stopsOf`, `w.t.clock.advance`. Call `sweepStuckStops(w.t.app.ctx)` directly.

1. Request a stop (for example `expireRuns` with a `card_left_test` card, or `requestStopIn` through a stop). Advance
   N-1 min and sweep: still 1 `run.stop`. Advance to N and sweep: 2 `run.stop` commands, `stop_resent_at` set, one
   `RunEnvironmentStopResent` event. Run several more sweeps before 2N: still 2.
2. Advance to 2N and sweep:
   - the row is `failed`, `stop_timed_out_at` is set, `last_error` is the exact text, `failure_handled=true`, and
     `RunEnvironmentEnded{reason:'failed'}` was appended;
   - exactly one `desk_items` row with `subject_key='run_stop_timeout:<id>'` whose title contains the workstation name
     and the card ref; more sweeps add nothing (and no `DeskItemRepeated`);
   - `GET /api/runs?projectId=` lists it with `failureReason` = the text and `stopTimedOut: true`.
3. Queued deploy: a card in a `server`/`test_deploy` stage (fixtures as in `code-v6-deploy.test.ts`) whose env is
   stuck in `stopping`. Run `testEnvironmentPass`: no new env. After the give-up, run it again: a new env row and a
   `run.start` for the card, and the card is not parked (no `TestEnvironmentParked`, no "cannot be tested" item).
4. `stopped` between N and 2N: the row is `stopped` with no failure. A sweep after 2N does nothing, and there is no Desk
   item.
5. `stopped` (and `failed` with `stopProblem`) after the give-up: the row is unchanged, no new event, no second
   `run.start`, no Desk item.
6. Replay: after the give-up, `rebuildProjections(ctx.pool, ctx.store)` (as in `desk-rebuild.test.ts`). The row keeps
   `stopping_since`, `stop_resent_at`, `stop_timed_out_at` and its state, and there is still exactly one Desk item.
7. Restart: stop requested, then the clock advances 3N with no sweep (server down). The first sweep only re-sends and
   does not end the env; N later it ends it. `stopping_since` from the migration backfill is honoured.
8. Config: `createWorld({ env: { AOM_RUN_STOP_TIMEOUT_MIN: '3' } })` re-sends at 3 min. Without the variable,
   `config.runStopTimeoutMin === 10`.
9. A runner-originated `stopping` report (no server stop): `stopping_since` is set and the env is re-sent and ended the
   same way. `restartRun` clears the three columns.

Web (`apps/web/src/test/runs-ui.test.tsx`):
- `stoppingText` returns "Stopping for 7 min" and adds the resent sentence when `stopResentAt` is set;
- `RunPanel` renders `run-stopping` / `run-stop-resent`;
- a failed env with `stopTimedOut` shows "no stop confirmation from the runner" in `run-error` and `run-stopped`.

E2E (tester): a fake runner that never answers. Use `advanceClock(10 min)` and check that the Environments page (Test
copies) shows "Stopping for 10 min" and the resent note. Then `advanceClock(10 min)`: the Desk alert is there, the queued
test deploy env starts, and the old env shows the reason. Use the default N with the test clock, or set
`AOM_RUN_STOP_TIMEOUT_MIN=1`.

## 7. Risks and notes

- **The runner may still hold ports** after the server gives up. If its cap logic still counts the env, the new
  `run.start` can fail. It then goes through the normal failed-start route (DevOps request / Desk), which is visible.
  The alert body tells the owner to check or restart the runner. No runner change, per the constraints.
- **Repeated alerts from a broken runner**: every env on a silent runner gives its own alert (one per env, as the AC
  requires). If that proves noisy, coalescing per workstation is a possible follow-up.
- **Migration number**: other cards may also take 3039. Pick the next free number at build time.
- **Backfill** ends environments that are stuck today within 2N of the deploy. That is intended, but say so in the
  changelog.
- The give-up does not set `verdict_at`. The card's next env is created fresh, and `pastPurpose` and the sweeps ignore
  failed rows.
