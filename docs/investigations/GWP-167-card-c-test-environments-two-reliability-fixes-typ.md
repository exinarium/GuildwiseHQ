# Test environments: two reliability fixes (stop problems, stuck stops)

Server only (`apps/server`). No runner, web, shared-event or protocol change. No migration.

## The questions

1. **R1.** `handleFailedEnvironments` treats every `state='failed'` test environment as a failed start. An environment that the server asked to stop (shift ended, swept, TTL) and that could not free its ports is also `failed` with `stop_problem` set. It then gets `testEnvironmentHardStop` ("It failed before the DevOps engineer could look at it"), and the queued card is parked. How do we tell the two apart, and what happens to the stop-problem rows?
2. **R2.** An environment whose final status was lost stays in `stopping` and holds its card's test slot. When the runner reconnects, how do we send `run.stop` again without duplicates, and how does that fit with the timer sweep that already exists?

## Findings

### R1: where a stop problem comes from

The runner sets `stopProblem` in `finishHeld` (`apps/runner/src/runs/manager.ts:664`). It is reached in two ways:

| Path | Runner end reason (`stop_reason` on the row) | Server `stop_cause` | `stop_requested_at` | What it really is |
|---|---|---|---|---|
| `doStop` after `run.stop` (shift_ended, panel_closed, stopped_by_owner) | `stopped` | that cause | set | a stop failure |
| `doStop` after `run.stop` (verdict, card_left_test) | `verdict` | that cause | set | a stop failure |
| `doStop` after `run.stop` (swept, ttl, idle) | `ttl` | that cause | set | a stop failure |
| the runner's own TTL safety net (`tick`, line 2818) | `ttl` | NULL | NULL | a stop failure |
| `finish(..., 'runner_restarted', error)` with held ports | `runner_restarted` | NULL | NULL | a stop failure |
| **`finish(env, 'failed', 'failed', error)`: a failed start whose cleanup left ports held** (line 733-741) | `failed` | NULL | NULL | **a failed start** |
| `doStop` after `run.stop` with cause `not_ready` (the start did not finish in time) | `failed` | `not_ready` | set | a failed start (the timeout path relies on `handleFailedEnvironments` today) |
| `doStop` after `run.stop` with cause `failed` (test deploy healthy at the wrong commit) | `failed` | `failed` | set | ambiguous, see "Out of scope" |

`applyRunStatus` stores `stop_reason = msg.endReason ?? (state === 'failed' ? 'failed' : 'stopped')` (`runs.ts:1237,1255`), and the runner always sends `endReason` on a final report (`manager.ts:1101`).

So the filter `stop_problem IS NOT NULL` alone, as the card puts it, is too wide. A start that failed and then could not free its ports would leave the failed-start path. The card would not be parked, `provisionPass` would start a new environment on the next pass, and that one fails too. The loop never reaches the hard stop. **The correct rule is: a stop problem on a row the runner did not end as `failed`.**

```sql
-- "could not stop" (not a failed start)
e.stop_problem IS NOT NULL AND e.stop_reason IS DISTINCT FROM 'failed'
```

This covers every example in the card (shift_ended → `stopped`, swept/ttl → `ttl`) plus verdict, the runner's own TTL and runner_restarted. Real start failures keep today's behaviour, with or without held ports. An older runner that sends no `endReason` defaults to `failed`, which keeps today's behaviour (safe).

### R1: the stop-timeout end (planner question 2)

`sweepStuckStops` ends an unconfirmed stop as `failed` with `stop_problem` NULL and `last_error = RUN_STOP_TIMEOUT_REASON`. It already sets **`failure_handled=TRUE`** in the same update (`runs.ts:1590`), so `handleFailedEnvironments` never sees it. It has its own Desk alert and card note. **No change is needed.** The builder adds one regression assertion (see tests).

### R2: what exists already

- `requestStopIn` (`runs.ts:811`) sends `run.stop` once (guard `stop_requested_at IS NULL`). It sets `stopping_since` and clears `stop_resent_at`. This guard stays as it is.
- `sweepStuckStops` (`runs.ts:1563`, scheduler tick) sends `run.stop` once more after `runStopTimeoutMin` (default 10, `AOM_RUN_STOP_TIMEOUT_MIN`), with `stop_resent_at` as the guard. After another `runStopTimeoutMin` with no answer it ends the environment as failed and raises the Desk alert.
- On `hello`, `requeueSentCommands` (`commands-queue.ts:57`) already puts every `sent` but unanswered command back to `pending`. So a `run.stop` that was lost on the wire is delivered again anyway. The gap is the case where the runner acknowledged `run.stop` (command `done`) but its final `run.status` never landed. Nothing asks again until the 10-minute timer, and the timer re-sends only once.
- The runner answers a repeated `run.stop` well in every state (`manager.ts:594-619`). For an unknown environment it reports `stopped`. For an ended one it reports the final status again. For a live one it stops it. For one already stopping it joins the stop in progress. So re-sending is safe.
- `RunnerHandlers.reconcile` (`handlers.ts:1367`) runs once per connection (`conn.reconciled`), from `hello` (when `outboxPending === 0`) or from `outbox.flushed`. It ends with `deliverPending` and a dispatcher trigger.
- "Test slot": `currentTestEnv` and `NEEDS_ENV_SQL` treat any `state NOT IN ('stopped','failed')` row with `verdict_at IS NULL` as the card's environment. A stuck `stopping` row therefore keeps the card from getting a new one. The slot is freed by `applyRunStatus` moving the row to `stopped`/`failed`.

The existing columns (`state`, `stopping_since`, `stop_requested_at`, `stop_resent_at`, `stop_cause`) express the rule. **No migration.**

## Options

### R1

- **A. Exclude the rows in the SELECT.** This is the smallest change. But `failure_handled` stays false on those rows forever and nothing tells the card thread why the old environment failed.
- **B. Keep the SELECT and add a separate branch inside the loop (recommended).** Mark `failure_handled=true` as today. When the row is a stop failure, post one card note with its own text, and do not call `testEnvironmentHardStop` or park the card. The row is handled once, and the thread explains the red "failed" environment.

### R2

- **A. Rely on the timer only.** This does not meet the requirement, because there is no reconnect trigger.
- **B. A reconnect re-send that ignores the timer.** On a flapping connection it could add a third and fourth stop, and the timer would then send its own re-send as well.
- **C. A reconnect re-send that shares the timer's guard (recommended).** It sets `stop_resent_at = COALESCE(stop_resent_at, now)`. Then the timer sends no extra re-send, and its end-as-failed deadline counts from the first re-send (a flapping runner cannot postpone it). It skips any environment that already has an open (`pending` or `sent`) `run.stop` command, which gives no duplicate pending commands across reconnects and across the timer.

## Recommendation and design

### R1: `apps/server/src/commands/test-environments.ts`, `handleFailedEnvironments` (line 576)

1. Leave the SELECT as it is.
2. After `UPDATE ... failure_handled=true` and the existing "nothing waits for it" and `stageEnvironmentOf` checks, branch before the hard-stop/park code:

```ts
/** Failed only because it could not free its ports after a stop (not a failed start): `stop_reason` is the runner's end reason. */
function couldNotStop(env: Row): boolean {
  return env.stop_problem != null && env.stop_reason !== 'failed';
}
...
if (couldNotStop(env)) {
  const problem = RunStopProblemSchema.safeParse(env.stop_problem).data;
  await ctx.store.append([
    cardMessage(card, { kind: 'system' }, 'system',
      `The previous test environment of ${card.ref} could not stop cleanly${problem ? `: ${stopProblemText(problem)}` : ''}. ` +
      `This is not a failed start, so the card is not parked: a new environment is started for it and waits for those ports if it needs them.`,
      { envId: env.id }),
  ], { tx });
  return;
}
```

- `stopProblemText` and `RunStopProblemSchema` are already exported from `@aom/shared` (`packages/shared/src/runs/types.ts:135,150`). The text must not contain "failed before the DevOps engineer could look at it".
- Order matters. Keep the existing early returns first: the card is not queued, has a claim or moved on, or the stage has no project environment. Then no note is posted for a card nobody waits for, the same as today.
- Update the function's doc comment: stop failures are recorded and explained, not parked.
- Do not touch `testEnvironmentHardStop` (`testing.ts`) or the park branch.

### R2: `apps/server/src/commands/runs.ts` (next to `sweepStuckStops`) and `handlers.ts`

Add a named constant and an exported function in `runs.ts`:

```ts
/** Minutes an environment must have been `stopping` before a runner reconnect sends `run.stop` again (below runStopTimeoutMin's default of 10). */
export const STUCK_STOP_RECONNECT_MIN = 5;

/**
 * A runner (re)connected: its environments that have been `stopping` for more than STUCK_STOP_RECONNECT_MIN get
 * `run.stop` once more (their final status may have been lost). Shares the timer's guard: `stop_resent_at` is set if
 * not set yet, so sweepStuckStops sends no extra re-send and still ends the row runStopTimeoutMin after the first re-send.
 * An environment that already has an open run.stop gets none. Only this workstation's rows. Returns the env ids.
 */
export async function resendStuckStopsOnReconnect(ctx: Ctx, workstationId: string): Promise<string[]>
```

Body (one `withAppendTx` per row, the same shape as `sweepStuckStops`):

```sql
-- candidates
SELECT id FROM run_environments
 WHERE workstation_id=$1 AND state='stopping'
   AND COALESCE(stopping_since, stop_requested_at) <= $2   -- now - STUCK_STOP_RECONNECT_MIN
 ORDER BY stopping_since LIMIT 50
```

Per row, inside the transaction:

1. `SELECT ... FOR UPDATE` (use `ENV_SQL ... WHERE e.id=$1 AND e.workstation_id=$2 FOR UPDATE OF e`). Return if the row is gone, is no longer `stopping`, or is younger than the cutoff.
2. Return if an open stop exists:
   `SELECT 1 FROM runner_commands WHERE workstation_id=$1 AND type='run.stop' AND status IN ('pending','sent') AND payload->>'envId'=$2 LIMIT 1`.
3. `UPDATE run_environments SET stop_resent_at=COALESCE(stop_resent_at,$2), stopping_since=COALESCE(stopping_since,stop_requested_at,$2), updated_at=$2 WHERE id=$1 AND state='stopping'`.
4. Append `RunEnvironmentStopResent { envId, cause }`. This is the existing event with the existing payload, so no shared change.
5. `enqueueRunnerCommand(tx, workstationId, 'run.stop', { envId, reason: runEndReasonFor(cause ?? 'stopped_by_owner') })`, the same as the sweep.
6. After the loop, call `ctx.services.browser.runChanged(id)` for each env. No `deliver` is needed, because reconcile delivers next.

In `RunnerHandlers.reconcile` (`handlers.ts`), call it **before** `await this.deliverPending(conn.workstationId)` (about line 1423), wrapped so it can never break reconcile:

```ts
// Stops whose final status was lost: run.stop once more for this workstation's long-stopping environments.
await resendStuckStopsOnReconnect(ctx, conn.workstationId).catch((err) =>
  ctx.log.warn({ err }, 'stuck stops not re-sent on reconnect'));
```

How it meets the idempotency rules:

- **At most once per reconnect.** `reconcile` runs once per connection, and the function touches each row once.
- **No duplicate pending stops.** The open-command check covers a second reconnect while the first re-send is still `pending`/`sent` (`requeueSentCommands` turns `sent` back into `pending`, and the check still sees it). It also covers the timer's re-send and the original stop if it never reached the runner.
- **Only this workstation.** Both the candidate query and the locked re-read filter on `workstation_id`.
- **The release path is unchanged.** `applyRunStatus` with `stopped`/`failed` makes the row terminal. It sets `stopped_at` and keeps `stop_resent_at`, and `currentTestEnv` no longer returns it, so the card's slot is free and the dispatcher trigger at the end of `applyRunStatus` starts the next one.

**Threshold: `STUCK_STOP_RECONNECT_MIN = 5` minutes.** A normal teardown (graceful stop of each service, port check, worktree removal) finishes well inside that. It is half the timer's default of 10, so a reconnect gets the re-send in earlier than the timer would. Record the value on the card.

## Acceptance criteria → design → test

Put the tests in a new file, `apps/server/test/test-env-stop-reliability.test.ts`. Use the harness of `run-stop-timeout.test.ts`: `createWorld`, `connectRunner({ capabilities: ['runs:1'] })`, the `testEnvFor` insert, `status()` through `r.send('run.status')`, the test clock, and a `beforeEach` that clears `run_*` commands and live rows. Do not edit the existing spec files.

| AC | Design | Test |
|---|---|---|
| Stop-problem env: no hard stop, card not parked | `couldNotStop` branch | Queued card at a project-environment stage (the `code-v6-deploy` `cardInTestDeploy` flow, or a queued card at the tester stage with `integrationTests` local) with a test env; `requestStopIn(..., 'shift_ended')` (or a direct `endTestEnvironmentForShiftIn`). The runner reports `failed`, `endReason:'stopped'`, `stopProblem:{ports:[{port:4100,...}],checkedAt}`. Run `testEnvironmentPass`. Assert the card `status='queued'`, `park_problem` NULL, no `desk_items` row with subkind test-environment for the card, `failure_handled=true` on the env. Repeat for `endReason:'ttl'` (swept). |
| Own message posted, not the hard-stop text | card note | The same test: there is a `thread_messages` row on the card containing "could not stop cleanly", and no message or desk body contains "failed before the DevOps engineer could look at it". |
| Real start failure unchanged | branch not taken | Env reports `failed`, `endReason:'failed'`, no `stopProblem`, no `devops_request_id`. Run the pass and assert the hard-stop Desk escalation for the card (the body contains "It failed before the DevOps engineer could look at it"). Add a second case: `endReason:'failed'` **with** `stopProblem`, which gets the same hard stop (guards the narrower rule). |
| Stop-timeout end is not a failed start (regression) | existing `failure_handled=TRUE` | Optional. A `sweepStuckStops`-ended env followed by `testEnvironmentPass` raises no test-environment escalation. |
| Stuck > threshold → new run.stop on reconnect | `resendStuckStopsOnReconnect` from `reconcile` | Get an env to `stopping` (the cancelled-card `expireRuns` path as in `stuckTestEnv`). **Mark the original stop command `done`** (`UPDATE runner_commands SET status='done' ...`): it simulates a runner that acknowledged the stop and lost the final status, otherwise the open-command guard rightly skips. `advance(6*MIN)`, then `r.close()`, `r = await w.connectRunner(...)`, `r.barrier()`. Assert 2 `run.stop` rows for the env, the newest with the original reason, one `RunEnvironmentStopResent` event, and `stop_resent_at` set. |
| Final status releases the slot | unchanged `applyRunStatus` | The same test: `status(id,'stopped',{endReason:'verdict'})`. The row is `stopped`, and `currentTestEnv(card.id)` is undefined. With a queued card that needs an env, `testEnvironmentPass` starts a new one (optional). |
| Younger than threshold / other workstation → none | the age and workstation filters | (a) `stopping` for 2 min, original command done, reconnect: still 1 stop. (b) A second workstation row (insert pattern from `devops-park.test.ts:328`) with an env `stopping` for 30 min and its command done. Reconnect runner A: no new `run.stop` for that env. |
| Two reconnects → no duplicate pending | the open-command guard | Two reconnects in a row after the threshold: exactly one `run.stop` with `status IN ('pending','sent')` for the env (and 2 in total including the done original). Also call `sweepStuckStops` after `advance(5*MIN)`. It sends no extra stop, because `stop_resent_at` is set, and it ends the env only `runStopTimeoutMin` after the reconnect re-send. |
| Existing suite passes | — | Run `test-environment.test.ts`, `run-stop-timeout.test.ts`, `release-reconcile.test.ts`, `runs.test.ts`, `code-v6-deploy.test.ts` and `runner-gateway.test.ts`, then the server unit suite. |

Test note: `reconcile` runs only if `hello.outboxPending === 0`, which is the `FakeRunner.hello` default. After `connectRunner` the welcome is awaited. Call `r.barrier()` and `ctx().notifier.flush()` before asserting.

## Risks

- **Rule width (R1).** If a future runner ended a real start failure with an end reason other than `failed`, it would skip the park. Today only `finish(env,'failed','failed',...)` reports a failed start, and `couldNotStop` names the rule in one place.
- **Re-send to an old runner.** `run.stop` is an existing command, and every runner answers it idempotently. There is no protocol change.
- **Reconcile latency.** At most 50 small transactions per reconnect, only for rows already stuck. The call is wrapped in `catch`, so reconcile cannot fail because of it.
- **Timer interplay.** Setting `stop_resent_at` on reconnect means the env is ended as failed (Desk alert) `runStopTimeoutMin` after the reconnect re-send if the runner still does not answer. This is intended: the same "one re-send, then end" contract.

## Out of scope (backlog suggestion)

`testDeployPass` stops an environment that is healthy at the wrong commit with cause `failed` (`test-environments.ts:518`). The runner then ends it as `failed` (`doStop` maps reason `failed` to state `failed`). With `devops_request_id` NULL, `handleFailedEnvironments` would likely hard-stop the card with "It failed before the DevOps engineer could look at it", although the server restarted it on purpose. This is the same family as R1 but has no stop problem, and the card's constraints keep stop_problem-NULL rows unchanged. It is filed as a separate suggestion.
