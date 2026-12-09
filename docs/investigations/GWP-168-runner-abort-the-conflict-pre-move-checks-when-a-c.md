# Runner: abort the conflict pre-move checks when a conflict shift is stopped

Backlog item 714f4721-535a-4a5b-a94d-d3aaafb9b695 (keep this id in the PR description).

## Question

When a DevOps conflict shift is stopped or cancelled while its first `devops_done` is still in
`ShiftSupervisor.conflictPreMoveChecks` (reached from `submitOnce` -> `applyConflictFfSafe` -> `applyConflictFf`), the
offline install and the checks keep running, and the runner may still move the branch and send the report after
`shift.ended`. How do we stop that work, skip the move and the report, and leave nothing running, using the shift-wide
stop signal added for the earlier "shift end waits for the conflict report" change?

## Findings

1. **The shift-wide signal exists.** `ActiveShift.stopAbort` (`apps/runner/src/shifts/supervisor.ts:787`) is created
   with every shift (line 1192) and aborted in `handleStop` (line 1452): every server stop (`timeout`, `claim_lost`,
   `agent_retired`, `manager`, `card_cancelled`) and `stopAll` (runner shutdown). It is not aborted by the runner's own
   maxShift timeout or the idle watchdog. Today it is only read by the shift end's bounded wait
   (`settleWithin(s.conflictSubmit, bound, s.stopAbort.signal)`, line 2771).
2. **Nothing in the pre-move path reads it.** `conflictPreMoveChecks` (line 5619) passes no signal to
   `fillSubmodules`, `prepareWorktree` or `runHandoffChecks`.
3. **The kill machinery is already there.** Both the install and the checks spawn through `capture()`
   (`apps/runner/src/checks/run.ts:161`): `detached: true` (own process group), and on `signal` abort it sends SIGTERM to
   the whole group (`process.kill(-pid)`), SIGKILL after `KILL_GRACE_MS` (2 s), and resolves at the latest 2.5 s later
   with `aborted: true`. `prepareWorktree` (`toolchain/prepare-worktree.ts:49`) already takes `signal`, passes it to
   `capture`, records an aborted step as `failed: stopped: the shift ended` and skips later steps when the signal is
   aborted. `RunChecksInput.signal` (`checks/run.ts:92`) already reaches `capture` for every job.
4. **`runs.checkLaunch` does not spawn.** `RunManager.checkLaunch` (`runs/manager.ts:1432`) only builds the command line
   (bwrap with `--unshare-pid`, no `--new-session`), so everything inside the sandbox stays in the process group
   `capture` kills, and the pid namespace dies with its init. No change to `manager.ts` is needed. (Planner's open point:
   answered.)
5. **The real bug behind "moves anyway".** If the signal were simply passed through, an aborted install becomes a
   `prepProblem` and an aborted check becomes `noRun` ("stopped: the shift ended while the check was running",
   `checks/run.ts:279`). `classifyPreMove` turns both into `notRun`, which **does not refuse the move**. So threading
   the signal alone would make a cancelled shift move the branch faster. The supervisor must test the signal after
   each step and return a distinct "aborted" outcome before `classifyPreMove`.
6. **Why the report goes out late.** On a stop, the shift end's `settleWithin` returns `aborted` at once, the shift end
   runs on and sends `shift.ended`. `submitOnce` is still awaiting `applyConflictFfSafe`; when it returns, it continues
   to `transport.send('shift.report', ...)` (and progress was added on the way). There is no "shift ended" check in
   `submitOnce`.
7. **Submodule fill** (`git/submodule-fill.ts`) is local git only (offline, registered clones), bounded by
   `CONFLICT_SUBMODULE_TIMEOUT_MS` (2 min) and has no signal. Not an install process; checking the signal before and
   after it is enough for this card (see Risks).
8. **Unit-test baseline.** `apps/runner/test/conflict-ff.test.ts` has the harness (`boxedConflict` with `plainLaunch`,
   `stacks`, `leaveAfter`, `stopAfter`, `conflictSubmitWaitMs`). Two tests document today's behaviour that this card
   changes: "a cancel while the devops-done is still in the checks ends the shift at once" (line 969, comment "the
   checks cannot be cancelled: they finish in the background") and "a conflict submit still in its checks past the
   bound" (line 1008). Their assertions stay valid; their comments and the new assertions below change.

## Options

| Option | How | Verdict |
| --- | --- | --- |
| A. Thread `s.stopAbort.signal` into the existing signal inputs, add an `aborted` pre-move outcome, guard move and report (recommended) | No new mechanism; uses `capture`'s group kill | Small, matches the constraints (reuse the GWP-165 signal, runner only, no protocol change). |
| B. A second per-submit `AbortController` | Separate controller owned by `applyConflictFf` | Rejected: the card forbids a second cancellation mechanism; it would still need wiring to `handleStop`. |
| C. Kill the processes by name/tmp dir at the shift end | Sweep after the fact | Rejected: racy, does not stop the move or the report. |

## Design (option A)

All product changes are in `apps/runner/src`. No server, web, shared-type or protocol change: the aborted case sends
nothing, so no payload changes.

### 1. `devops/conflict-premove.ts`: an aborted outcome

```ts
export type PreMoveResult =
  | { refused: string; by: 'guard' | 'check' | 'other' }
  | { refused: null; notRun: CheckNotRun[] }
  | { refused: null; aborted: true }; // the shift was stopped: nothing is moved or reported
```

(Or `{ aborted: true }` as a separate discriminant; the builder picks whichever keeps the existing narrowing
`pre.refused !== null` / `pre.notRun` readable. If it adds an `aborted` key, make the go-ahead variant
`{ refused: null; aborted?: undefined; notRun: ... }` so `'notRun' in pre` / `pre.aborted` narrow cleanly.)
`classifyPreMove` is unchanged and is never called for an aborted run.

### 2. `checks/run.ts`: aborted is visible on the result

- `RunChecksResult` gains `aborted?: true`, set when `i.signal?.aborted` is true when `runHandoffChecks` returns
  (`...(i.signal?.aborted ? { aborted: true as const } : {})`). Callers that ignore it behave as today.
- In `runJob` (line 627), before `i.launch(...)`: `if (i.signal?.aborted) return fail('error', 'stopped: the shift ended
  while the check was running');` (same text as `noVerdict`'s aborted verdict, so the normal handoff's evidence for an
  aborted shift reads the same). Today every remaining job is spawned and killed at once; this only skips that spawn.
  Without a signal nothing changes.

That is the "returns as aborted rather than a verdict" of AC 2: the conflict caller reads `r.aborted` (and the signal)
and never classifies.

### 3. `shifts/supervisor.ts`: `conflictPreMoveChecks`

Take the signal once at the top: `const signal = s.stopAbort.signal; const stopped = () => signal.aborted;`

- After `resolutionGuards` and before `git worktree add`: `if (stopped()) return { refused: null, aborted: true };`
  (the guards are seconds of local git; no need to interrupt them).
- Before the submodule fill and right after it: `if (stopped()) return ABORTED;` (inside the `try`, so the `finally`
  removes the worktree).
- Do **not** call `addProgress`/`flushProgress` once `stopped()`; wrap the two progress lines (`installing the
  dependencies ...` + flush, `dependencies for the checks ...`) in `if (!stopped())`.
- `prepareWorktree({ ..., signal })`: add `signal` to the input object.
- After `prepareWorktree` returns: `if (stopped()) { log; return ABORTED; }` — before `prepProblem` is computed, so an
  aborted install never becomes "could not run".
- `runHandoffChecks({ ..., signal })`.
- After it returns: `if (r.aborted || stopped()) { log; return ABORTED; }` — before `classifyPreMove`, so an aborted
  check never becomes `failed` or `notRun`, and before the `checks before the move` progress line.
- The `finally` block stays as it is (tmp dirs, `git worktree remove --force`, prune): it runs on every return,
  including the aborted ones. `capture` has already reaped the process group before `runHandoffChecks`/`prepareWorktree`
  return, so the remove does not race a running install.

Local log only, once: `this.log.info(\`shift ${shiftKey}: the shift was stopped during the checks before the move;
nothing was moved or reported\`)`.

### 4. `shifts/supervisor.ts`: `applyConflictFf`

- After `const pre = await this.conflictPreMoveChecks(...)`: if `pre` is the aborted variant, set a new shift flag
  `s.conflictAborted = true`, log locally, and `return` — no `setAside`, no `notMoved`, no `move(...)` (so
  `s.conflictMove` stays unset), no `addProgress`.
- Last guard before the move, right before `promoteHandover` and (for the non-scratch path) before
  `applyConflictResolution`: `if (s.stopAbort.signal.aborted) { s.conflictAborted = true; log; return; }`. After this
  point the move (`promoteHandover` + the compare-and-swap in `applyConflictResolution`, a few local git calls) runs to
  its end; see Risks.
- No `addProgress` after the move either when `s.stopAbort.signal.aborted` (the report will not go out, see §5).

`ActiveShift` gets `conflictAborted?: boolean` next to `conflictMove` with a one-line doc comment.

`applyConflictFfSafe` needs no change (an aborted run does not throw). If it catches an error while
`s.stopAbort.signal.aborted`, it should not build the `not_applied` move either: add `&& !s.stopAbort.signal.aborted`
to its `if`.

### 5. `shifts/supervisor.ts`: `submitOnce` sends nothing for a stopped conflict shift

Right after `if (terminal) await this.applyConflictFfSafe(s, report);` (line 6094):

```ts
// The shift was stopped while the runner checked or moved the resolution: its shift end does not wait, so nothing of
// this report may leave the runner (it would arrive after shift.ended).
if (terminal && s.conflictFf && s.stopAbort.signal.aborted)
  return rejected('the shift was stopped while the runner checked the resolution; nothing was moved or reported');
```

This returns before `pendingReports`, the outbox and `transport.send('shift.report')`. `reportState` stays `'none'`.
The answer goes only to the (dead or dying) agent over IPC. A chained second `devops_done` (`submit` chains on
`s.conflictSubmit`) hits `c.done === true` in `applyConflictFf` and the same guard, so it is not sent either.

### 6. `shifts/supervisor.ts`: the shift end reaps before `shift.ended`

In `run` (line 2769), the GWP-165 wait. After `settleWithin` returns `aborted` **or `timeout`**:

```ts
if (w.kind === 'timeout') s.stopAbort.abort(); // the shift end gives up: stop the checks too (no late move or report)
if (w.kind === 'aborted' || w.kind === 'timeout') {
  // the checks die within KILL_GRACE_MS; wait that long so no install or check process outlives shift.ended
  await settleWithin(s.conflictSubmit, this.deps.conflictAbortGraceMs ?? CONFLICT_ABORT_GRACE_MS);
}
```

- `CONFLICT_ABORT_GRACE_MS = 10_000` next to `CONFLICT_SUBMIT_WAIT_MS` (covers SIGTERM + 2 s SIGKILL grace + 0.5 s +
  the worktree removal). Add the `conflictAbortGraceMs?: number` test hook next to `conflictSubmitWaitMs` in the deps
  interface. No signal on this second wait: it is the bounded reap.
- Aborting on `timeout` covers the "any other path that ends the shift" requirement for the one path that did not
  abort before (the runner's own shift timeout or idle stop, after the 13-minute wait). The maxShift and idle handlers
  themselves still do not abort, so the GWP-165 behaviour "a timed-out session still waits for its report" holds.
  Update the doc comment on `stopAbort` accordingly ("... or the shift end giving up its wait for a conflict report").
- Belt and braces: in `startShift`'s outer `finally` (line ~1250, next to `shift.checkAbort?.abort()`), add
  `shift.stopAbort.abort();` so an unexpected error path also stops a pre-move run.

With the stop path fast (the install's `sleep` dies on SIGTERM), the existing assertion "ended within 4 s of the stop"
still holds.

### Data model / API

- `PreMoveResult` gains an aborted variant (runner-internal).
- `RunChecksResult.aborted?: true` (runner-internal, optional).
- `ActiveShift.conflictAborted?: boolean`; `SupervisorDeps.conflictAbortGraceMs?: number` (test hook).
- No server protocol, report payload, shared type or config change.

## Acceptance criteria mapping

| AC | Design | Test (vitest, `apps/runner/test/conflict-ff.test.ts` unless named) |
| --- | --- | --- |
| 1. Stop during the install kills it; nothing runs after `shift.ended` | §3 `signal` into `prepareWorktree` -> `capture` group kill; §6 bounded reap before `shift.ended` | Extend the line-969 test: install step `sh -c "touch <marker>; echo $$ > <pidfile>; exec sleep 30"` (or write the sleep's pid); after `shift.ended` assert `process.kill(pid, 0)` throws (ESRCH). Keep `endedAt - stoppedAt < 4000`. Plus a `prepare-worktree` unit test if none exists: abort mid-step -> step `failed: stopped: the shift ended`, later steps `skipped`, returns within ~3 s. |
| 2. Stop during `runHandoffChecks` kills the checks; result is aborted, no verdict | §2 `aborted` on the result, skip-before-launch; §3 guard before `classifyPreMove` | New `checks/run` unit test (alongside the existing `runHandoffChecks` tests): a check `sh -c "sleep 30"`, abort after ~200 ms -> resolves in < 4 s, `r.aborted === true`, the child pid is gone, a second suite was never spawned. Same input without a signal: unchanged result (existing tests). Harness test: fast install, check `sh -c "touch <marker>; sleep 30"`, `stopAfter` marker -> no report, branch head unchanged. |
| 3. Branch not moved, no branch-move record | §4 return before `promoteHandover` / `applyConflictResolution` | Both harness tests: `rev(r.repo.clone, refs/heads/<CARD>) === r.head`; no `refs/heads/conflict/*` handover ref was created in the main clone; `branch-moves.json` (the harness's ledger path) has no entry for the shift. |
| 4. Nothing sent after `shift.ended` | §5 `submitOnce` guard, §3/§4 no progress after abort, §6 reap before ended | Both harness tests: after `await r.inflight()` and `whenSettled`, `r.frames` holds no `shift.report`, and no `shift.progress` frame of the shift after the index of `shift.ended`; the outbox holds no `shift.report` for the shift. Assert the inflight answer is the rejection text. |
| 5. Never reported as failed or could-not-run | §3 guards precede `prepProblem` and `classifyPreMove`; no `conflictMove` is built | Covered by 4 (no report at all); add a direct assertion that `r.move` is undefined and progress has no "not fully installed" / "did not run" text. |
| 6. Not stopped: unchanged | Every new branch is behind `signal.aborted` | Existing suites green: `conflict-ff.test.ts` (passing check moves and reports, failing check sets aside, retries, bound test), the checks and prepare-worktree tests, supervisor tests. The bound test (line 1008) keeps `report === -1 || report > ended`; now expect `-1` and update its comment. |
| 7. Backlog id on card and PR | — | Builder puts 714f4721-535a-4a5b-a94d-d3aaafb9b695 in the PR description. |

E2E: `e2e/tests/devops-cancel.spec.ts` drives a mock workstation; a real pre-move run needs a conflict request whose
resolution passes through the runner's own checks. The tester judges whether the mock runner can reach that state; the
unit harness above is the primary evidence. Known sandbox limit: `devops.spec.ts` AC5a (nested runner port denied),
recorded for the earlier conflict-shift card.

Commands: `pnpm --filter @aom/runner test`, `pnpm --filter @aom/runner typecheck`, biome lint for `apps/runner`.

## Risks

- **Stop inside the move window.** The last guard is just before `promoteHandover`. A stop that lands during
  `promoteHandover` + `applyConflictResolution` (a few local git calls, well under a second) lets the move finish; §5
  then drops the report. The branch-move record is written locally (by `applyConflictResolution`), so the runner's own
  ledger stays truthful, and the next conflict shift sees the moved branch. Interrupting a compare-and-swap move
  half-way would be worse; accepted.
- **Submodule fill is not interrupted.** Local git, bounded at 2 min; the signal is checked before and after. In the
  worst case a stop during a large fill waits up to the reap grace (10 s) at the shift end and the fill finishes in the
  background, then the supervisor returns aborted (no install, no move, no report). The fill writes only into the
  pre-move worktree, which the `finally` removes. A follow-up could pass a signal into `git()`; not needed for the ACs.
- **Normal handoff checks.** They already pass a signal (`checkAbort`); the only change for them is that jobs after an
  abort are not spawned-then-killed. Same status and summary text.
- **Reap grace too short.** If the `finally` (worktree remove) is slow, `shift.ended` may go out before the pre-move
  worktree is gone; the processes are dead by then (killed within 2.5 s). Logged; acceptable.

## Out of scope

Server, web, shared types; the report payloads; a signal-aware `git()` helper; changing the maxShift or idle handlers.
