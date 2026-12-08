# GWP-132: the runner re-sends a run's final status until the server has it

## Question

After a restart while offline, the runner marks a run whose services died as `stopped` and "reports" it. The
frame is dropped because there is no connection, but `reportedFinal` is set to `true` anyway. Because of that,
`reportAll()` on the next welcome skips the run, and a later `run.stop` sends nothing. The server keeps the
environment in `stopping` forever, and it keeps its test slot. How should a final status be delivered reliably,
in a way that stays backward compatible between runner and server versions?

## Findings (code as of 516be11b)

### Runner

- `RunManager.report(env, now)` (`apps/runner/src/runs/manager.ts:1079`). For a non-live env it calls
  `deps.send('run.status', …)` and then **always** sets `env.reportedFinal = true` and saves.
- `deps.send` is wired in `apps/runner/src/runner.ts:1178` to `client.send(type, payload)`.
  `RunnerClient.send` (`apps/runner/src/connection/client.ts:221`) persists only types in `RUNNER_ACKED_TYPES` to the
  outbox. Any other type is written only `if (this.ready)`, and otherwise silently dropped. `run.status` is
  not acked (`packages/shared/src/protocol/runner.ts:2297`, `RUNNER_ACKED_TYPES` at `:3105`).
- `reportAll()` (`manager.ts:316`) runs from the welcome handler (`runner.ts:1513`, after `serverFeatures` is set at
  `:1499`). It skips envs with `reportedFinal === true`.
- `stop()` (`manager.ts:572`): for a non-live env without `stopProblem` it does `if (!env.reportedFinal) report(...)`,
  so a run whose final status was lost but marked as reported gets nothing. `runner.ts:5206` still answers the
  command with `done(true, { stopped: true })`, so the command itself is answered. Only the status is missing.
- `adopt()` (`manager.ts:247`): a live env with services and none alive goes to `finish(env, 'stopped',
  'runner_restarted', …)` (`:700`). That resets `reportedFinal = false`, saves, then calls `report(env, true)`. So it is the
  same bug through the same `report()`. `adopt()` itself needs no special path. A non-live env is loaded and
  skipped (`continue`), so a persisted `reportedFinal: false` survives a second restart and is picked up by `reportAll()`.
- `reportedFinal` is persisted in the env record by `RunStore.save` (`apps/runner/src/runs/state.ts:94`). That is the
  right place for "pending". No new field is needed: `false` already means "not yet delivered".
- `cleanOld()` (`manager.ts:334`) removes only `!isLiveEnv && reportedFinal && endedAt < 3 days`. A pending final is
  never cleaned.
- The TTL safety net in `tick()` (`:2460`) can stop an env while offline (`doStop → finish → report`). This is the same path, so
  the same fix covers it.
- Live statuses: `report(env)` without `now` → `dirty` + 200 ms `flush()`. These are untouched by this design.

### Outbox and ack

- `Outbox` (`apps/runner/src/connection/outbox.ts`) is a durable file per frame. The client resends all entries in creation order on
  welcome (`client.ts:333`), **before** it emits `welcome`, and deletes an entry on `{type:'ack', ackOf}` (`client.ts:316`).
  An ack for an id that is not in the outbox is a no-op (`Outbox.ack` returns false).
- Server acks are explicit per message type in `RunnerHandlers.handle` (`apps/server/src/runner-gateway/handlers.ts:294`,
  `this.ack(conn, msg)`). `case 'run.status'` (`:339`) calls `applyRunStatus` and does not ack.
- The welcome carries `features: string[]` (`handlers.ts:1338`). The runner keeps them in `serverFeatures`. This is the
  established way to gate new protocol behaviour (`RUN_USAGE_FEATURE`, `CHAT_ACTIVITY_FEATURE`, …).

### Server

- `applyRunStatus` (`apps/server/src/commands/runs.ts:1146`) is already idempotent for repeated finals:
  - The env is final without `stop_problem`: `return false` (`:1192`). No update, no event, no `runChanged`, no dispatcher trigger.
  - The env is `failed` with `stop_problem`: a repeated `failed`+`stopProblem` only rewrites `stop_problem`/`last_error` (no
    event). A `stopped` is the legitimate "ports freed" transition, and later repeats hit the final early return.
  - The env is `stopping` (stop requested): a final status writes `state`, `stopped_at`, `stop_reason`, appends one
    `RunEnvironmentEnded` and triggers the dispatcher. The test-slot queries treat `stopped`/`failed` as free
    (e.g. `runs.ts:1454`, `:1571`), so the slot is freed.
  - The env is not found: `return false`.
- Regression hazard: `restartRun` (revive) sets a stopped env back to `state='starting'` (`runs.ts:957`). A **stale**
  final status that arrives after that would be applied (the env is no longer final) and would stop the revived env on the server.
  The design must not leave an old final frame queued behind a revive.
- `stopRun` (`runs.ts:847`) refuses an env in `stopping` (`:855`), and `requestStopIn` sends `run.stop` only once
  (`stop_requested_at IS NULL`). So for an env that is already stuck, the server never sends `run.stop` again. That is outside this card;
  see "Follow-up".

## Options

| | A. Confirm-on-live-send | B. All `run.status` acked | C. Final statuses acked through the Outbox, gated by a welcome feature (recommended) |
|---|---|---|---|
| What | `reportedFinal = true` only when the client was ready when sending | Add `run.status` to `RUNNER_ACKED_TYPES` | Final `run.status` frames are put into the existing outbox when the server announces `run-status-ack:1`. The server acks final `run.status`. If the runner is offline, nothing is sent and the status stays pending until `reportAll()` |
| Fixes the incident | yes | yes | yes |
| Half-open socket / frame lost after write | lost (until a `run.stop`) | covered | covered |
| Survives a second restart | yes (`reportedFinal:false`) | yes | yes (pending flag or outbox file) |
| Old server (no ack) | fine | **outbox grows forever and resends every connect** (violates the constraint) | the feature is absent → behaves like A, bounded |
| Old runner + new server | n/a | n/a | the server acks ids the old runner never queued → `Outbox.ack` is a no-op |
| Live status timing | unchanged | **changed** (every live status goes to disk and is acked) | unchanged |
| Reuses Outbox/ack | no | yes | yes |

B is ruled out by two constraints: the "older server never acks" constraint and the "do not change live status timing" constraint. A alone does not meet "better: once the server
confirms it". C is A plus the acked outbox on servers that support it. It reuses the Outbox and `RunnerHandlers.ack` and
adds no second queue.

## Recommendation and design (option C)

### Delivery rule

A final status (env not live: `stopped`/`failed`) is **handed over** when one of these happens:

1. The server announced `run-status-ack:1` and the frame was put into the outbox (and sent if connected). From then on the
   outbox owns delivery: it persists the frame, resends it on every welcome until it is acked, and keeps it across restarts.
2. The server did not announce the feature (an older server) and the frame was written on a ready connection (best effort, as today, but
   never while offline).

`reportedFinal = true` means "handed over" and is set only then. If the runner is offline, nothing is sent and `reportedFinal` stays
`false` (persisted). `reportAll()` on the next welcome sends it, after `serverFeatures` is known, so the right path
is chosen. This also handles the start-up case, where features are unknown: the runner is offline then, so the status is
always deferred to the welcome.

Bounded resends happen only on (re)connect (the outbox replay plus `reportAll` for pending ones) and on `run.stop`. There is no timer or loop.
With an old server, nothing goes into the outbox, so nothing accumulates.

### Shared protocol (`packages/shared/src/protocol/runner.ts`)

- New constant next to the other features (~`:2384`):
  ```ts
  /** Announced in `welcome.features` by servers that ack a final `run.status` (state stopped/failed); the runner then sends final statuses through its outbox. */
  export const RUN_STATUS_ACK_FEATURE = 'run-status-ack:1';
  ```
  Export it from the package index like the others.
- Update the `RunStatusMsgSchema` doc comment (`:2297`): "Not acked, except a final state (stopped/failed) on a server that
  announces `run-status-ack:1`."
- Do **not** add `run.status` to `RUNNER_ACKED_TYPES`. Do not change the schema: no new field is needed.

### Runner client (`apps/runner/src/connection/client.ts`)

- `send(type, payload, opts?: { acked?: boolean })`: `const acked = opts?.acked ?? isAckedFromRunner(type)`. If acked, take the
  existing outbox branch. Nothing else changes, and existing callers are unaffected.

### Runner wiring (`apps/runner/src/runner.ts`, RunManager deps ~`:1173`)

```ts
sendFinal: (payload) => {
  if (!this.client.isReady) return false;                 // stays pending; reportAll on the next welcome
  if (this.serverFeatures.has(RUN_STATUS_ACK_FEATURE)) {
    this.dropRunStatus(String(payload.envId));            // at most one queued final per environment
    this.client.send('run.status', payload as never, { acked: true });
  } else {
    this.client.send('run.status', payload as never);     // older server: best effort on the live socket
  }
  return true;
},
dropFinal: (envId) => this.dropRunStatus(envId),
```
with `private dropRunStatus(envId: string) { this.outbox.discard((e) => e.type === 'run.status' && e.frame.envId === envId); }`.

### RunManager (`apps/runner/src/runs/manager.ts`)

- `RunManagerDeps` (~`:123`): add these optional deps (existing tests construct RunManager without them):
  ```ts
  /** Hands a final run.status (stopped/failed) to the connection. False: not sent (offline); it stays pending and goes out with reportAll after the next welcome. */
  sendFinal?: (payload: Record<string, unknown>) => boolean;
  /** Drops a queued, unacknowledged final status of this environment (it is being revived). */
  dropFinal?: (envId: string) => void;
  ```
  Fallback when `sendFinal` is absent: `deps.send('run.status', p); return true;`. This is today's behaviour, kept only for test
  harnesses. Production always wires `sendFinal`.
- `report()`:
  ```ts
  private report(env: EnvState, now = false): void {
    if (now || !isLiveEnv(env)) {
      this.dirty.delete(env.envId);
      const status = this.statusOf(env) as unknown as Record<string, unknown>;
      if (isLiveEnv(env)) { this.deps.send('run.status', status); return; }
      if (this.sendFinal(status)) {
        if (!env.reportedFinal) { env.reportedFinal = true; this.save(env); }
      }
      // not handed over: reportedFinal stays false (the caller saved it), reportAll sends it after the next welcome
      return;
    }
    // … unchanged debounce
  }
  ```
  Keep the `save` behaviour as it is now: the save happens when the flag flips, and the caller has already saved the state.
- `stop()` (~`:581`), for a non-live env that is not `stopping` and has no `stopProblem`: **always** re-send. Replace
  `if (!env.reportedFinal) this.report(env, true);` with `this.resendFinal(env)`:
  ```ts
  /** run.stop on an environment that has already ended: the server gets its final status again, whatever was sent before. */
  private resendFinal(env: EnvState): void { env.reportedFinal = false; this.save(env); this.report(env, true); }
  ```
  `runner.ts` already answers the command (`done(true, { stopped: true })`). Keep that.
- `stop()` for an unknown env (`:576`): send the synthetic `stopped` through `this.sendFinal(...)` instead of `deps.send`,
  so it is acked on a new server. There is no record to keep pending. That is acceptable because `run.stop` only arrives while connected.
- `restart()` revive branch (~`:1000`, where it sets `reportedFinal = false`): call `this.deps.dropFinal?.(env.envId)`. A queued
  stale `stopped`/`failed` must not be replayed after the server has set the env back to `starting`.
- `reportAll()`, `adopt()`, `finish()`, `finishHeld()`, `portsFreed()`, `stopAgain()`, `cleanOld()`: **no change**. They
  already reset `reportedFinal = false` before `report(env, true)`, and the new `report()` keeps it false while offline.
  Add a short comment to `EnvState.reportedFinal` (`state.ts:93`): "handed to the connection: sent on a live socket, or
  queued in the acked outbox. False while offline: resent after the next welcome."

### Server

- `handlers.ts` `case 'run.status'`:
  ```ts
  case 'run.status':
    await applyRunStatus(this.ctx, conn.workstationId, msg);
    // A final state is acked (the runner keeps it in its outbox until then); a repeat is harmless (applyRunStatus is idempotent).
    if (msg.state === 'stopped' || msg.state === 'failed') this.ack(conn, msg);
    return;
  ```
  Ack it even when `applyRunStatus` changed nothing (unknown env, already final). Otherwise the runner would resend it on every
  connect. Do not ack if it throws: the runner then retries on the next connect.
- Add `RUN_STATUS_ACK_FEATURE` to the welcome `features` (`handlers.ts:1338`).
- `applyRunStatus`: no logic change is needed (see Findings). Cover it with tests. If the builder finds a gap during testing
  (for example a repeated `failed`+`stopProblem` that triggers `runChanged`/dispatcher every time), it may short-circuit when
  `stop_problem` and `last_error` are unchanged. This is optional and must not change the event output.

### Docs

`docs/ARCHITECTURE.md` §11.2: add one line that final `run.status` frames are acked when the server announces
`run-status-ack:1`, that the runner then keeps them in the outbox (at most one per environment), and that the runner otherwise sends
them only on a live connection and re-sends them after welcome.

## Backward compatibility

| Runner | Server | Behaviour |
|---|---|---|
| new | new | finals acked through the outbox; resent on every connect until acked; survive restarts |
| new | old | no feature → best effort on a ready socket only; while offline they stay pending and go out with `reportAll`; nothing in the outbox, so there is no endless resend |
| old | new | the server acks final `run.status` ids; the old runner's `Outbox.ack` finds no file → no-op; the welcome feature is ignored |

## Risks

- **Stale final after a revive.** This is handled by `dropFinal` on revive. Residual risk: a final that has already been replayed in the same welcome
  burst races the `run.restart` command. That is the same exposure as today's `reportAll`, and it is low (a restart needs the owner to press
  Restart on an env the server already shows as stopped).
- **Outbox file I/O**: one small file per final per env, discarded on supersede and on ack. This is negligible.
- **Overlap with GWP-124** (same group): it touches `stop`/`teardown`/`finishHeld` in `manager.ts`. This card changes only
  `report()`, one line in `stop()`, one line in `restart()` and the deps. Conflicts should be small. Merge whichever lands
  first.
- **Already-stuck environments from older runners** (`reportedFinal: true` but the status was lost): the runner fix only re-sends them
  on a `run.stop`, and the server does not send `run.stop` again for an env in `stopping`. That needs a server
  reconcile and is out of scope (see Follow-up). The 12-07 incident was fixed by hand.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| Offline restart with dead services → stopped reaches the server on reconnect, the env leaves `stopping`, the slot is freed | `adopt → finish → report`: offline → `sendFinal` false → `reportedFinal` stays false (saved) → welcome → `reportAll` → `sendFinal` (acked) → `applyRunStatus` moves `stopping` to `stopped` and triggers the dispatcher |
| An unsent final is not recorded as reported; `reportAll` sends it on the next connect | the new `report()` sets `reportedFinal` only when `sendFinal` returns true |
| Sent but unacked → resent on reconnect; acked → not resent | the outbox replay on welcome; `Outbox.ack` on the server ack; `reportedFinal` true prevents a `reportAll` duplicate |
| Pending survives a second restart | `reportedFinal:false` persisted by `RunStore`; `adopt` skips non-live envs and `reportAll` sends them; queued outbox files persist too |
| `run.stop` on a stopped/failed env answers and re-sends, even with `reportedFinal` true | `stop()` → `resendFinal()`; `runner.ts` `done(true, …)` unchanged |
| Duplicate final on the server is harmless | existing early returns in `applyRunStatus`; tests prove no extra `RunEnvironmentEnded` and no state change |
| Normal paths unchanged | live `report(env)`/`flush()` untouched; a connected stop reports once (`finish → report` → one `sendFinal`) |

## Test plan for the builder (unit only)

Runner. Add a new file `apps/runner/test/runs-final-status.test.ts` and reuse the harness shape from `run-teardown.test.ts`
(fake `send`, `checkPorts: async () => []`, temp `paths`). Add a fake `sendFinal` with a mutable `online` flag that records
payloads and returns `online`.
1. Offline: put a persisted live env (`RunStore.save`) with one service whose `pid` does not exist and `state:'healthy'` in the store, then
   `new RunManager(...)` with `online=false` and run `adopt()`. Assert the env is `stopped`, `reportedFinal === false` on disk, and that `sendFinal` was called once and
   returned false. Construct a **second** RunManager on the same paths (a second restart) and run `adopt()`. Still pending. Set
   `online=true` and run `reportAll()`. Exactly one `stopped` payload is sent and `reportedFinal === true` on disk. A second `reportAll()`
   sends nothing.
2. `run.stop` on a stopped env and on a failed env with `reportedFinal: true`: the status is sent again (state stopped/failed) and
   `stop()` resolves.
3. Regression: a connected run started and stopped normally gives exactly one final `sendFinal` call. Live statuses still go
   through `send` (debounced).
4. Revive: `restart()` on a stopped env calls `dropFinal(envId)`.
5. `cleanOld()` keeps a 4-day-old final env with `reportedFinal:false`.

Runner client (`apps/runner/test/reconnect.test.ts`, which has a fake server): `send('run.status', p, { acked: true })` while
connected persists to the outbox; after a reconnect it is resent with the same id; after `{type:'ack', ackOf}` it is gone and not resent.
Without `acked` it is not persisted (unchanged).

Runner wiring (where `runner.ts` behaviour is unit-tested, e.g. `runner-v3-units.test.ts`, if practical): with the feature it uses
the outbox and supersedes the older entry for the same env. Without the feature there is no outbox entry. When not ready it returns false.

Server (`apps/server/test/run-lifecycle.test.ts` or `runs.test.ts`):
1. Env in `stopping` (stop requested, test purpose), apply `stopped` → state `stopped`, `stopped_at` set, one
   `RunEnvironmentEnded`, and the env no longer counts toward the test slot. Apply the same `stopped` again → no row change
   (`updated_at` unchanged) and still exactly one `RunEnvironmentEnded`.
2. The same for `failed`.
3. Gateway: a final `run.status` gets `ack {ackOf: id}`, also for an unknown env. A live `run.status` gets no ack. The welcome
   lists `run-status-ack:1`.

Shared: if there is a protocol test that lists the features or exports, update it.

Not for the builder (manual / integration): stop the runner, kill the env's services, start the runner with the server
unreachable, restore the connection, and check that the env leaves `stopping`, the slot is free and a later `run.stop` gets an answer.

## Follow-up (outside this card)

The server never re-sends `run.stop` for an environment stuck in `stopping`, and `stopRun` refuses a `stopping` env. An
env stuck because of an older runner (or a lost `command.result`) can only be fixed by hand. A small server reconcile on
`outbox.flushed` (re-enqueue `run.stop` for this workstation's envs in `stopping` for more than a few minutes) would close that.
It is suggested on the backlog.
