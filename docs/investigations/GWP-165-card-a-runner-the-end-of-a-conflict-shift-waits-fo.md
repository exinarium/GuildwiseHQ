# Runner: the end of a conflict shift waits for a devops-done still in its pre-move checks

## Question

In `apps/runner/src/shifts/supervisor.ts` the end of a shift (`ShiftSupervisor.run`, after the session's event loop)
waits only for `s.pendingReports` before it cleans up and sends `shift.ended`. On a DevOps conflict shift the first
terminal `devops_done` runs through `submit` -> `submitOnce` -> `applyConflictFfSafe` -> `applyConflictFf` ->
`conflictPreMoveChecks` (guards, offline submodule fill, offline install, the project's checks) before it is sent.
How does the shift end wait for that report, bounded and still prompt on a stop or cancel?

## Findings

1. **Why `pendingReports` misses it.** `submitOnce` registers the report in `s.pendingReports` only right before
   `transport.send('shift.report', ...)` (about line 6372). The pre-move checks run earlier, at line 6063
   (`if (terminal) await this.applyConflictFfSafe(s, report)`). While they run, `pendingReports` is empty, so the loop
   at line 2769 (`while (s.pendingReports.size > 0) await sleep(50)`) does not wait and `shift.ended` can go out
   first. The report then reaches the server after the shift ended (or never counts).
2. **What is already chained.** `ShiftSupervisor.submit` (line 6002) chains every terminal report of a conflict shift
   on `s.conflictSubmit` (GWP-164). The fallback report (line 2759) goes through `submit`, so *when there is a
   fallback* it already waits for the prior submit, unbounded. Without a fallback (no `finalText` with an
   `aom-report` block, or `s.stopReason` set, e.g. the runner's own shift timeout) nothing waits.
3. **`s.conflictSubmit` settles after the verdict.** It resolves when `submitOnce` returns: after the server's verdict or
   after `reportWaitMs` (120 s, the report is then queued in the outbox). So awaiting it covers the send and the
   verdict; the existing `pendingReports` loop still covers anything sent later (the fallback).
4. **The "about 13 minutes" limit.** There is no single constant. The pre-move checks are bounded by three existing
   budgets that run one after the other:
   - `CONFLICT_SUBMODULE_TIMEOUT_MS` = 2 min (offline submodule fill, `apps/runner/src/devops/conflict-premove.ts`),
   - `CONFLICT_PREP_BUDGET_MS` = 5 min (offline install, same file),
   - `CHECKS_BUDGET_MS` = 6 min (`packages/shared/src/cards/lean-v6.ts`; `runHandoffChecks` in `conflictPreMoveChecks`
     passes no `budgetMs`/`totalBudgetMs`, so this default applies).

   2 + 5 + 6 = 13 minutes: this is the limit the card names. The bound is their sum, derived in code from the three
   existing constants, not a new setting. The remaining steps (quarantine fetch, guard diff, `git worktree add`, the
   move) are local git operations of seconds; the wait starts only when the session has ended, which is after the
   checks started, so the sum is a safe upper bound in practice.
5. **How a stop or cancel reaches the shift.** `handleStop(shiftId, reason)` (line 1410) is the one entry for every
   server stop (`timeout`, `claim_lost`, `agent_retired`, `manager`, `card_cancelled`) and for `stopAll` (runner
   shutdown). It sets `s.stopReason ??= reason`, aborts `s.prepAbort` (only alive while the worktree is prepared) and
   stops the session. There is no shift-wide abort signal that is alive at the shift end. `s.stopReason` cannot be used
   as the signal: the runner's own shift timeout (line 2717) and the idle watchdog also set it, and AC 1 says a session
   that *times out* must still wait.

## Options

| Option | How | Verdict |
| --- | --- | --- |
| A. Poll in the existing loop | `while ((pendingReports.size \|\| conflictSubmit pending) && !stopped && now < deadline) await sleep(50)` | Works, but needs a "settled" flag on the promise and still a stop flag; harder to test with fake timers. |
| B. Bounded, abortable await of the promise (recommended) | `Promise.race([conflictSubmit settled, timer(bound), abort(signal)])` in a small helper; a new per-shift `AbortController` aborted by `handleStop` | Event-driven, no polling delay, the helper is a pure function testable with fake timers. |
| C. Abort the pre-move checks themselves on stop | Pass a signal into `conflictPreMoveChecks` / `runHandoffChecks` | Out of scope: the card forbids changes to `conflictPreMoveChecks` / `applyConflictFf`. Suggested as a follow-up. |

## Recommendation and design (option B)

All changes are in `apps/runner/src/shifts/supervisor.ts` (plus tests). `conflictPreMoveChecks`, `applyConflictFf`,
`applyConflictFfSafe`, `submit`, `submitOnce`, report formats, protocol and server stay unchanged.

### 1. The bound (derived from existing limits)

```ts
// imports: CONFLICT_PREP_BUDGET_MS, CONFLICT_SUBMODULE_TIMEOUT_MS are already imported (line 163);
// add CHECKS_BUDGET_MS to the existing '@aom/shared' import (line 92).

/**
 * The longest the checks before a conflict move can take (offline submodule fill, offline install, the checks, one
 * after the other): the end of a conflict shift waits at most this long for the report that carries the move.
 */
const CONFLICT_SUBMIT_WAIT_MS = CONFLICT_SUBMODULE_TIMEOUT_MS + CONFLICT_PREP_BUDGET_MS + CHECKS_BUDGET_MS; // 13 min
```

Export it (or the helper's test can assert `13 * 60_000`) so a test pins the value. Add a test hook next to
`checksBudgetMs` in the deps interface (about line 632), not a config setting:

```ts
/** Test hook: how long the shift end waits for a conflict report still in its checks (default `CONFLICT_SUBMIT_WAIT_MS`). */
conflictSubmitWaitMs?: number;
```

### 2. A stop signal that lives for the whole shift

`ActiveShift` (near `conflictSubmit`, line 782):

```ts
/** GWP-165: aborted by `handleStop` (a server stop or cancel, or the runner's shutdown); never by the shift's own timeout. */
stopAbort: AbortController;
```

Initialise it in the one place an `ActiveShift` is built (the object with `pendingReports: new Map()`, line 1186):
`stopAbort: new AbortController(),`.

In `handleStop`, next to `s.prepAbort?.abort();` (line 1445): `s.stopAbort.abort();`. This line is reached by every
stop that is not the early return of a `claim_lost` after an accepted report whose stream already ended (that shift
is ending on its own and its conflict submit has already been accepted). Do **not** abort it in the maxShift timeout
handler (line 2716) or in `idleCheck`: those end the session and the shift must still wait (AC 1 "times out").

### 3. A small helper (bottom of supervisor.ts, next to `sleep`, exported for the unit test)

```ts
export type SettleOutcome = { kind: 'settled' } | { kind: 'rejected'; error: unknown } | { kind: 'timeout' } | { kind: 'aborted' };

/** Waits for `p` to settle, at most `ms`, and no longer than until `signal` aborts. Never throws. */
export async function settleWithin(p: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<SettleOutcome> {
  if (signal?.aborted) return { kind: 'aborted' };
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race<SettleOutcome>([
      p.then(() => ({ kind: 'settled' }), (error: unknown) => ({ kind: 'rejected', error })),
      new Promise((r) => {
        timer = setTimeout(() => r({ kind: 'timeout' }), ms);
      }),
      new Promise((r) => {
        onAbort = () => r({ kind: 'aborted' });
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
```

(Do not `unref` the timer: the runner process is kept alive by its socket anyway, and a referenced timer keeps the
semantics simple under fake timers. Either is acceptable.)

### 4. The shift-end path (`run`, between line 2756 and the fallback at line 2758)

```ts
    // GWP-165: a conflict shift's terminal report may still be in the runner's checks before the move (minutes), before
    // it is registered as pending: the report with the runner's conflictMove goes out before the shift ends. Bounded by
    // the checks' own limits; a stop or cancel ends the wait at once.
    if (s.conflictSubmit) {
      const bound = this.deps.conflictSubmitWaitMs ?? CONFLICT_SUBMIT_WAIT_MS;
      const w = await settleWithin(s.conflictSubmit, bound, s.stopAbort.signal);
      const tag = msg.shiftId.slice(0, 8);
      if (w.kind === 'rejected')
        this.log.warn(`shift ${tag}: the conflict report failed: ${String(w.error)}`);
      else if (w.kind === 'timeout')
        this.log.warn(`shift ${tag}: stopped waiting for the conflict report after ${Math.round(bound / 60_000)} min`);
      else if (w.kind === 'aborted')
        this.log.info(`shift ${tag}: the shift was stopped while the conflict report was still in its checks`);
    }
```

Then the fallback, the `pendingReports` loop and everything after it run exactly as today.

Notes for the builder:

- Placement *before* the fallback matters: an accepted conflict report sets `reportState = 'accepted'`, so the
  fallback is skipped instead of being chained and answered "already recorded".
- `s.conflictSubmit` is only ever set for a conflict shift's terminal report (`submit`, line 6006), so every other
  shift skips the block: no delay, same report sequence (requirement 6). An already-settled promise returns in a
  microtask.
- Do not `await s.conflictSubmit` anywhere without the helper (an unbounded await is the bug's opposite).
- After a timeout or a stop the in-flight submit keeps running in the background and may still send its report after
  `shift.ended`; that is today's behaviour and out of scope (the checks cannot be cancelled without touching
  `conflictPreMoveChecks`). A follow-up was suggested on the backlog.

## Risks

- **Too short a bound.** If the git steps around the checks ever took minutes, the wait could end just before the
  report; the shift then ends as it does today (logged). Accepted by the card.
- **A stop during the wait** while the checks run: the move may still be applied after `shift.ended` (pre-existing).
- **`stopAbort` must exist on every `ActiveShift`.** It is a required field; typecheck catches a missed construction
  site (there is only one, line 1186). Persisted/resumed shifts go through the same construction.
- **Test runtime.** The harness tests below use real processes; keep their sleeps short (a few seconds).

## Acceptance criteria mapping and tests

Supervisor-level tests go in `apps/runner/test/conflict-ff.test.ts`, describe
"quiet-approvals S7: conflict work in the box, in the runner-made scratch clone", reusing `boxedConflict` with
`plainLaunch: true` and a `stacks` install step `sh -c "touch '<marker>'; sleep N"` (as the existing GWP-164 retry
test at line 867 does). Add two small options to `boxedConflict`:

- `leaveEarly?: boolean`: the script fires the `devops_done` post without awaiting it and returns (the session ends
  while the checks run; this is "the DevOps session gives up").
- `stopAfter?: { marker: string; reason: 'card_cancelled' | 'manager' }`: the test polls for the marker and then sends
  `h.server.send('shift.stop', { shiftId, reason })`.
- Return the shift's frames in order from `h.server.received` (it records every runner frame in arrival order) so a
  test can compare the index of `shift.report` with that of `shift.ended`.

The bound tests use fake timers on the pure helper; the harness tests use the `conflictSubmitWaitMs` hook where a
short bound is needed (fake timers cannot drive the real-git harness).

| AC | Design element | Test |
| --- | --- | --- |
| 1. Session ends during the checks; conflict-move report before `shift.ended` | wait in §4 | conflict-ff.test.ts: `leaveEarly`, install step `touch marker; sleep 2`, a passing (or failing) check. Assert one `shift.report` for the shift, carrying `data.conflictMove`, and its index in `received` < the index of `shift.ended`. Fails on today's code (ended comes first). |
| 2. Cancel during the checks ends the shift promptly | `stopAbort` aborted in `handleStop`, helper returns `aborted` | conflict-ff.test.ts: `leaveEarly` + `stopAfter` with `card_cancelled`, install step `touch marker; sleep 8`. Assert `shift.ended` arrives within ~3 s of the stop (well before the 8 s step ends). Plus a helper unit test: abort while pending resolves `aborted` without advancing timers; a pre-aborted signal returns at once. |
| 3. Rejected `conflictSubmit`: error caught, fallback and `shift.ended` still sent | helper returns `rejected`, logged; fallback and end unchanged | Helper unit test (rejected promise -> `{ kind: 'rejected' }`, never throws). Supervisor level: spy the instance's private `submitOnce` with `mockImplementationOnce(() => Promise.reject(new Error('boom')))` (`vi.spyOn(h.runner.supervisor as any, 'submitOnce')`), script ends with a `finalText` holding a fenced `aom-report` block; assert the fallback's `shift.report` and `shift.ended` are both sent. |
| 4. Hang past the limit: the shift-end path stops waiting | helper `timeout`; bound `CONFLICT_SUBMIT_WAIT_MS` | New `apps/runner/test/settle-within.test.ts` with `vi.useFakeTimers()`: a never-settling promise with `CONFLICT_SUBMIT_WAIT_MS` stays pending at 13 min - 1 ms and resolves `timeout` at 13 min; assert `CONFLICT_SUBMIT_WAIT_MS === 13 * 60_000`. Optionally a harness test with `conflictSubmitWaitMs: 300` and a `sleep 5` step: `shift.ended` arrives before the report. |
| 5. Regression: no conflict submit, same sequence, no wait | `if (s.conflictSubmit)` guard | The existing supervisor and conflict-ff suites pass unchanged; add one assertion in a plain (non-conflict) shift test that `settleWithin` is not reached (e.g. spy on the exported helper via the module, or assert the report/ended order and that the end follows the report within the usual time). |
| 6. Suite, lint, typecheck | | `pnpm --filter @aom/runner test`, `pnpm --filter @aom/runner typecheck` and the repository lint (biome) for `apps/runner`. |

## Follow-up (not this card)

Abort the conflict pre-move checks (install and check processes) when the shift is stopped, so a cancelled conflict
shift neither moves the branch nor sends its report after `shift.ended`. Suggested on the backlog.
