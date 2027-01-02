# GWP-715: the stop command after a tester's rejection must go out at once

Repository GuildwiseHQ, target branch development, module apps/server only. Read at development `1b4f44b10`
(GWP-703 not landed yet; see "Assumptions about unlanded dependencies").

## Question

A tester rejects a card with `environment_not_ready` / `run_failed` (also `run_plan_missing`, `target_unreachable`).
`applyShiftRejected` calls `runProblemEvents`, which queues `run.stop` for the broken test environment
(`requestStopIn`). The `shift.rejected` handler only calls `deliverPending` for an empty repository, so the stop waits
for an unrelated trigger (the next `shift.report`, a reconnect). On a full workstation the card then waits for its own
environment that is still "stopping". How do we deliver at once, only after the commit, and which other callers of
`runProblemEvents` / `requestStopIn` have the same gap?

## Findings

### F1. The gap in the `shift.rejected` path (confirmed)

`apps/server/src/runner-gateway/handlers.ts:435-451`:

```ts
await this.withInbox(conn, msg.id, (tx) => applyShiftRejected(this.ctx, tx, ws, msg));
this.ack(conn, msg);
...
if (msg.branchProblem?.emptyRepository)
  void Promise.resolve(this.deliverPending(conn.workstationId)).catch(() => undefined);
```

`apps/server/src/commands/test-environments.ts:1024-1120` (`runProblemEvents`) has three outcomes after the stale loop
(`requestStopIn(..., 'not_ready')` at line 1051 queues `run.stop`):

| Branch | Commands queued in the tx | Delivery today |
|---|---|---|
| `target_unreachable` / remote mode (line 1036) | none (returns before the stale loop) | n/a |
| `env_parks >= MAX_ENV_ATTEMPTS` hard stop (1053) | `run.stop` of the stale env | **none** |
| `env_limit` (1083, GWP-673) | `run.stop` of the stale env (+ stops from `sweepPastPurposeIn`/`freeStaleSlotsIn`, which register their own `afterCommit` deliver) | **none for the stale stop** |
| other skip → hard stop (1092) | `run.stop` of the stale env | **none** |
| parked on a DevOps request (1101) | `run.stop` + `run.start` | `deliver(ctx, [started.wsId])` **inside the transaction** |

The last row is a second bug: `deliver()` fires `gateway.deliverPending` at once, while the rejection transaction is
still open. `claimPendingCommands` runs on the pool (another connection) and cannot see the uncommitted
`runner_commands` rows, so it normally claims nothing; whether the stop/start go out depends on a race with the
COMMIT. It also breaks the rule "never send runner commands from inside the transaction". The fix below removes it.

### F2. Useful existing pieces

- `afterCommit(tx, fn)` (`apps/server/src/db/tx.ts:15`): runs `fn` fire-and-forget after COMMIT, never on rollback.
- `deliver(ctx, ids)` (`apps/server/src/commands/workstation-setup.ts:270`): `gateway.deliverPending` per id, warns on error.
- `RunnerHandlers.deliverPending(id)` (`handlers.ts:1812`): no-op when the workstation is not connected; otherwise
  `claimPendingCommands` (`runner-gateway/commands-queue.ts:36`) atomically flips `pending → sent` with
  `FOR UPDATE SKIP LOCKED`. **Two calls never send the same command twice**, so "each command once" is guaranteed by
  the claim; de-duplicating calls is only about not making needless round trips.
- `withInbox` stores a non-undefined result in `runner_inbox.result` and returns it again for a duplicate message.

### F3. Audit of the other callers (requirement 5)

| # | Caller (file:line) | Reached from | Delivery | Verdict |
|---|---|---|---|---|
| 1 | `runProblemEvents` stale loop (test-environments.ts:1051) and park (1101) | `applyShiftRejected` ← `RunnerHandlers.handle` `shift.rejected` | none / in-tx `deliver` racing the commit | **gap — fixed in this card** |
| 2 | `branchProblemEvents` empty repository (env.ensure) | `applyShiftRejected` | handler `deliverPending(conn.workstationId)` after commit | delivers at once (kept, merged into the new set) |
| 3 | `environmentNotReadyEvents` (testing.ts:459) | `applyShiftRejected` | queues no runner command (DevOps request = shift) | n/a |
| 4 | `endTestEnvironmentIn` (test-environments.ts:1013) | `applyShiftReport` (shifts.ts:1158) ← handler `shift.report` | `deliver(ctx,[nudge])` **inside the tx** (shifts.ts:1159), then the handler's `await this.deliverPending(conn.workstationId)` after commit (handlers.ts:475) | delivers at once for the reporting workstation; the in-tx call races the commit when the env lives on another workstation → **small gap, fixed here** (same pattern) |
| 5 | `endTestEnvironmentForShiftIn` (test-environments.ts:983) | `applyShiftEnded` (shifts.ts:2387) ← handler `shift.ended` | `afterCommit(tx, () => deliver(...))` (shifts.ts:2389) | delivers at once |
| 6 | `freeStaleSlotsIn` (test-environments.ts:245) | `startTestRunInner` | `afterCommit` deliver (249) | delivers at once |
| 7 | `sweepPastPurposeIn` (runs.ts:1961) | `startTestRunInner` (test-environments.ts:449) | `afterCommit` deliver (451) | delivers at once |
| 8 | `sweepPastPurposeIn` | `startRunIn` (runs.ts:598) ← `startRun` ← `runRoutes` | `deliver` after the tx (runs.ts:816) | delivers at once |
| 9 | `sweepTestEnvironments` (test-environments.ts:964) | `testEnvironmentPass` ← `Dispatcher.run` | `deliver` after the loop of txs (970) | delivers at once |
| 10 | `testDeployPass` commit-moved stop (test-environments.ts:791) | `testEnvironmentPass` ← `Dispatcher.run` | returns the ws, `deliver` after the tx (844) | delivers at once |
| 11 | `provisionPass` / `testDeployPass` starts (`startTestRunIn`) | `testEnvironmentPass` | `deliver` after the tx (708, 844) | delivers at once |
| 12 | `applyRunStatus` try verdict (runs.ts:1311) | handler `run.status`; `applyRunStartResult` ← handler `command.result` | `afterCommit` deliver (1409) | delivers at once |
| 13 | `applyEnvLimitRefusal` leftover stops (test-environments.ts:391) | `applyRunStartResult` | `deliver` after the tx (396) | delivers at once |
| 14 | `applyRunReplayFailed` (runs.ts:1108) | handler `run.replay.failed` | `gateway.deliverPending` after `withInbox` (handlers.ts:407) | delivers at once |
| 15 | `stopRun` (runs.ts:902) | `runRoutes` | `deliver` after the tx (905) | delivers at once |
| 16 | `closeRunPanel` (runs.ts:2019) | `runRoutes` | `deliver` after the tx (2023) | delivers at once |
| 17 | `expireRuns` (runs.ts:1582) | `Scheduler.run` | `deliver` after the loop (1592) | delivers at once |
| 18 | `sweepStuckStops` re-send (runs.ts:1675) | `Scheduler.run` | `deliver` after the loop (1686) | delivers at once |
| 19 | `resendStuckStopsOnReconnect` (runs.ts:1752) | handler hello/reconnect | `this.deliverPending` (handlers.ts:1679) | delivers at once |
| 20 | `setWorkstationServing` (workstation-serving.ts:262) | `workstationServingRoutes` | `deliver` after the tx (363) | delivers at once |

Result: two gaps, both in the "queued inside a runner-message transaction" family: #1 (the card's bug) and #4 (small,
same pattern, fixed with one line). No follow-up card needed.

## Design

1. `runProblemEvents` returns `{ events, workstationIds }` (exported `RunProblemResult`); the ids are the workstations
   of the stale environments it queued a stop for and of the new start on the park path. The in-transaction
   `deliver(ctx, [started.wsId])` is deleted.
2. `applyShiftRejected` collects the ids and returns `{ deliverTo }` only when non-empty (otherwise `undefined`).
   `applyShiftReport` changes its in-transaction `deliver(ctx,[nudge])` to `afterCommit(tx, () => deliver(ctx,[nudge]))`.
3. The `shift.rejected` handler, after `withInbox` and the ack, merges `result?.deliverTo` with the empty-repository
   workstation and awaits `this.deliverPending(id)` once per id, catching errors per id.

No migration, no protocol change.
