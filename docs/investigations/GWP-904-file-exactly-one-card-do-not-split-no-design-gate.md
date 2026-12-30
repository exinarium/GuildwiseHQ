# GWP-904: server tests count an env.ensure before it has arrived

## The question

Core CI run 52729423671 (development, d0e0c4297) failed in `apps/server/test/empty-repo.test.ts`,
"a member removed or only invited no longer resolves or re-checks the project", line 592:
`expected 17 to be 18`. The test passed in earlier runs. The GWP-504 sequential baseline also lists one failure in
`empty-repo.test.ts`, so this is a recurring flake. What makes the count racy, and how do we fix the tests without
weakening the negative checks or touching product code?

## Findings

### 1. How the command reaches the runner (the real cause)

For a `repo.sync_status` frame the gateway runs `applyRepoSyncStatus` (`apps/server/src/commands/repo-sync.ts:30`):

1. `withAppendTx` writes the sync status, resolves the "no commits yet" item and **queues** `env.ensure` in
   `runner_commands` (`firstBranchEvents` → `recheckEnvironmentEvents` → `enqueueRunnerCommand`). All of this commits
   before the handler returns.
2. `deliver(ctx, asked)` (`apps/server/src/commands/workstation-setup.ts:270`) then calls
   `gateway.deliverPending(id)` **without awaiting it** (`void Promise.resolve(...)`). `deliverPending`
   (`runner-gateway/handlers.ts:1871`) runs a DB `UPDATE ... RETURNING` (`claimPendingCommands`) and only then
   writes the `command` frame to the target runner's socket.
3. The handler goes on with `requestReleaseFacts` and returns.

So the `env.ensure` frame is sent by a fire-and-forget task, not by `notifier.flush()`. Neither the sender's barrier,
nor the notifier flush, nor the receiving runner's barrier is ordered against that task:

- the sender's barrier only proves the sender's frames were handled;
- `notifier.flush()` only proves event subscribers have run (projections are already applied inline in the append
  transaction, `pg-event-store.ts:119`);
- the receiving runner's barrier is an `rpc.request` answered on that runner's socket; its `ledger.search` query and
  the claim query of `deliverPending` race on the pool, so the `rpc.response` can overtake the `command` frame.

On an idle machine the delivery wins almost always (it starts first and the release-facts work gives it a head
start). On a loaded CI runner the claim query can wait for a pool connection, the barrier answer arrives first, and
`ensuresOn(r)` reads the old count: `expected 17 to be 18`.

The card's description ("the env.ensure that the flush sends to the other runner") is close but not exact: the flush
does not send it. That matters for the fix: **no ordering of barrier and flush makes a positive count deterministic**,
only a bounded wait for the frame does. Reordering only gives an unexpected command more time to arrive before a
negative check.

### 2. Every racy assertion in `empty-repo.test.ts`

The file has two describes that count `env.ensure` frames.

**GWP-458 describe** ("first branch", lines ~285-419), helpers `settle()` (line 61: barrier, then flush) and
`ensures()` (line 303, runner `r`):

| Line | Assertion | Kind | Racy today? |
|---|---|---|---|
| 334 | `ensures()).toBe(before + 1)` after `sendSync` | positive | **yes**, same race as 592 (sync from `r`, delivery to `r` is fire-and-forget) |
| 336 | `toBe(before + 1)` after a repeated `sendSync` | negative (no new one) | n/a, stays strict |
| 344 | `toBe(before)` | negative | stays strict |
| 354 | `toBe(before)` | negative | stays strict |
| 391 | `toBe(before + 2)` | positive | no: lines 381-382 already wait with `nextEnsureOf` |
| 393 | `toBe(before + 2)` after `sendSync(repo2)` | negative | stays strict |
| 414 | `toBe(before)` | negative | stays strict |

Line 334 is not on the card's list, but it is a `before + 1` in the same file with exactly the same race, so
it is in scope under requirement 1.

**GWP-476 describe** (lines ~421-601), helpers `settleOn(runner)` (line 433: barrier, then flush), `ensuresOn(runner)`
(line 441):

| Line | Assertion | Kind | Racy today? |
|---|---|---|---|
| 517 | `ensuresOn(rB)).toBe(bEnsures + 1)` | positive | no: `emptyCheckOn` already waits for the frame (line 447); convert anyway for uniformity (AC1) |
| 531 | `ensuresOn(r)).toBe(aEnsures + 1)` | positive | **yes** (sync from `r`, delivery to `r`) |
| 535 | `rB.of('command').length).toBe(framesB)` | negative | stays strict |
| 540 | `ensuresOn(rB)).toBe(bEnsures + 2)` | positive | **yes** (sync from `rB`, delivery to `rB`) |
| 559 | `rB.of('command').length).toBe(framesB)` | negative | stays strict |
| 580 | `ensuresOn(r)).toBe(before)` (removed / invited loop) | negative | stays strict |
| 592 | `ensuresOn(r)).toBe(before + 1)` | positive | **yes**, the CI failure |

### 3. Pattern search in the rest of `apps/server/test` (requirement 3)

I searched every `*.test.ts` under `apps/server/test` for count assertions of the form `toBe/toHaveLength(x + N)` and
for every file that both calls `notifier.flush` and reads `runner.of('command')` (ceo-operator-pin,
claude-account-provision, delivery-setup, delivery-submodule-pin, deploy-run, devops-environment, devops-setup,
direct-model, integrations, test-env-stop-reliability). Result:

- **No other file has the pattern barrier → `notifier.flush` → exact count of received commands that expects a new
  command.** Every positive command count in those files already waits first with `until(...)` or `waitFor(...)`
  (for example delivery-submodule-pin.test.ts:167, deploy-run.test.ts:103/314/837, ceo-operator-pin.test.ts:103/121,
  public-api-runs.test.ts:307, post-merge-queue.test.ts:129). Their negative counts do not use a barrier → flush
  settle helper, so the reordering in requirement 3 does not apply to them.
- Count checks on DB rows (release-publish `publishCmds`, release-reconcile `queued`, ci-manual `ciCommands`, …) are
  deterministic: the row is committed before the request returns.
- Seen but **out of the pattern, not to be changed on this card** (the builder should name them in the handoff as
  "looked at, not changed"):
  - `ceo-documents.test.ts:185` counts `vault.write` frames right after the CEO rpc response, with no barrier or
    flush; whether it is racy depends on whether that delivery is awaited before the answer.
  - `project-graph-projection.test.ts:231` is a negative check after a bare `r.barrier()` (no flush).
  - `shift.start` frame counts (code-v6-deploy, integration-tests, test-env-limit-wait, dispatch-rejections) are not
    commands.

  If wanted, these can go on the backlog as one "audit frame counts without a wait" suggestion; they are not part of
  this card.

So the change stays in **one file**: `apps/server/test/empty-repo.test.ts`. `test/helpers/fake-runner.ts` does not
need to change.

### 4. The wait bound

`FakeRunner.waitFor` and `until` (`test/helpers/world.ts`, `MIN_WAIT_MS`) floor every bound at 30 s on purpose
("the bound is a failure guard, not an expectation of speed"). The local `testTimeout` is also 30 s
(`vitest.config.ts:37`), so a 30 s wait never gets to fail with its own message locally: vitest's timeout fires
first, and the expected/actual message the card asks for (AC2) is lost. A new wait needs its own bound below the
test timeout. A delivery here is one `UPDATE` and one socket write, measured in milliseconds. **10 s** is about
1000 times that, leaves room under the local 30 s test timeout, and is still "short and bounded".

## Options compared

| Option | Positive checks | Negative checks | Verdict |
|---|---|---|---|
| A. Only reorder `settleOn` (flush, then barrier) | still racy: flush does not send the command and the barrier is not ordered with `deliverPending` | slightly more time for a stray command | rejected: does not fix the CI failure |
| B. Wait with `runner.waitFor('command', isEnsure, ms, fromIndex)` per site | fixes the race | n/a | workable, but `waitFor` floors the bound at 30 s (no message locally); for `+2` it needs two waits or index juggling |
| C. **Small local helper `expectEnsures(runner, expected)`: bounded wait (10 s) until the count is reached, then exact `toBe` with a message** | fixes the race, one line per site, clear expected/actual message | n/a | **chosen** |
| D. Additive `FakeRunner.waitForCount(...)` in fake-runner.ts | same as C, reusable | n/a | not needed: no second file needs it (finding 3); avoids touching a helper 60+ files import |
| E. Settle as barrier → flush → barrier (same runner) for negatives | n/a | keeps the old guarantee (sender's frame handled, subscribers run) **and** flushes before the final barrier | **chosen** |
| F. Settle as flush → barrier (the card's literal wording) | n/a | drops the guarantee that the frame's events are flushed: the flush can run before the server has handled the frame, so a subscriber reaction to it is not waited for | rejected as the only order; E contains it |
| G. Add a DB count of queued `env.ensure` rows to the negative checks | n/a | deterministic: the queue row commits before the sender's barrier resolves, independent of the fire-and-forget delivery | **recommended addition** |

## Recommendation and design

All changes are in `apps/server/test/empty-repo.test.ts`. No product code, no other test file, no helper.

### 1. One module-level counter and a bounded wait (near `settle`, after line 64)

```ts
/** env.ensure commands this runner has received so far. */
const ensuresOn = (runner: FakeRunner) =>
  runner.of('command').filter((c) => c.command === 'env.ensure').length;

/**
 * The server sends a queued command after it has answered the frame that queued it (the delivery is not awaited), so
 * a barrier is no sync point for it: wait until the expected count is there (bounded, below the test timeout), then
 * check it is exactly that.
 */
const ENSURE_WAIT_MS = 10_000;
async function expectEnsures(runner: FakeRunner, expected: number) {
  const deadline = Date.now() + ENSURE_WAIT_MS;
  while (ensuresOn(runner) < expected && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 10));
  }
  expect(
    ensuresOn(runner),
    `env.ensure commands on the runner (expected ${expected}, waited up to ${ENSURE_WAIT_MS} ms)`,
  ).toBe(expected);
}
```

- This is a bounded poll that stops as soon as the count is reached, not a fixed sleep. Vitest prints
  `expected 17 to be 18` plus the message, so a timeout shows expected and actual (AC2).
- The exact `toBe` at the end still catches a duplicate that has arrived by then.
- Remove the describe-local `ensuresOn` (line 441) and make the GWP-458 `ensures` use it (`const ensures = () =>
  ensuresOn(r)`, or replace its calls). Keep the names the file already uses; do not rename other helpers.
- Keep the comment style of the file (plain English, says why).

### 2. Positive sites → `await expectEnsures(...)`

| Line | Today | New |
|---|---|---|
| 334 | `expect(ensures()).toBe(before + 1)` | `await expectEnsures(r, before + 1)` |
| 391 | `expect(ensures()).toBe(before + 2)` | `await expectEnsures(r, before + 2)` (already waited above; kept for uniformity) |
| 517 | `expect(ensuresOn(rB)).toBe(bEnsures + 1)` | `await expectEnsures(rB, bEnsures + 1)` |
| 531 | `expect(ensuresOn(r)).toBe(aEnsures + 1)` | `await expectEnsures(r, aEnsures + 1)` |
| 540 | `expect(ensuresOn(rB)).toBe(bEnsures + 2)` | `await expectEnsures(rB, bEnsures + 2)` |
| 592 | `expect(ensuresOn(r)).toBe(before + 1)` | `await expectEnsures(r, before + 1)` |

Order within a test: put the wait **before** any negative check that follows on another runner in the same block
(line 531 before 532-535 is already the order), so the positive wait also gives the negatives more settle time.

### 3. Negative sites: stay strict, settle flushes before the final barrier

```ts
// module level, line 61
const settle = async () => {
  await r.barrier(); // the frames sent so far are handled and their events committed
  await w.t.app.ctx.notifier.flush(); // reactions to those events have run
  await r.barrier(); // what was sent meanwhile has had a turn to arrive before a count
};

// GWP-476 describe, line 433
const settleOn = async (runner: FakeRunner) => {
  await runner.barrier();
  await w.t.app.ctx.notifier.flush();
  await runner.barrier();
};
```

Why not drop the first barrier as the card's wording suggests: `settle`/`settleOn` are also called right after a
runner sends a frame (`sendSync`, `sendSyncFrom`, `emptyCheck`, `emptyCheckOn`). With flush first, the flush can run
before the server has handled that frame, so subscriber reactions to its events would not be waited for, which is a
new gap. Barrier → flush → barrier keeps the old guarantee and meets AC3 ("settleOn flushes the notifier before
waiting for the runner's barrier"). The extra barrier is one rpc round trip.

The negative `toBe` assertions (336, 344, 354, 393, 414, 535, 559, 580) are not loosened: no ranges, no
`toBeGreaterThanOrEqual`, no retries.

### 4. Recommended: a deterministic DB check next to the negative frame checks

Because the frame delivery is fire-and-forget, a frame-count negative can still miss a late stray command in
theory. The queue row is committed inside the handler's transaction, before the sender's barrier resolves, so a row
count is exact:

```ts
const queuedEnsures = async (workstationId: string) =>
  Number(
    (
      await q(`SELECT count(*)::int AS n FROM runner_commands WHERE workstation_id=$1 AND type='env.ensure'`, [
        workstationId,
      ])
    )[0]!.n,
  );
```

Take it before the action next to `before` and assert `toBe(sameValue)` next to the frame check at 336, 344, 354,
393, 414 (workstation `w.workstationId`) and 580 (`w.workstationId`); at 559 add `commandsOn(wsB.workstationId)`
the way line 534 already does. This keeps the frame check and adds an exact one. It is test-only and in the same file.

## Acceptance criteria mapping

| AC | How the design meets it |
|---|---|
| Positive checks wait with a short bounded limit | `expectEnsures` (10 s bound) at 334, 391, 517, 531, 540, 592 |
| Timeout fails with expected vs actual | the `expect(..., message).toBe(expected)` after the wait prints both counts and the bound; 10 s is below the local 30 s test timeout, so the message is what you see |
| Negatives stay strict; settleOn flushes before the barrier | exact `toBe` unchanged; `settle`/`settleOn` = barrier → flush → barrier |
| Injected extra env.ensure still fails a negative | local check, see the test plan below |
| Other files repaired or "none found" listed | finding 3: none found with the pattern; list the looked-at files in the handoff |
| Only apps/server/test changes | one file, `apps/server/test/empty-repo.test.ts` (plus this report under docs/) |
| 10 runs of empty-repo, 5 of other changed files | only one test file changes, so the 10 runs of empty-repo cover it |
| Full apps/server suite passes | run once before handoff |

## Test plan for the builder

Run from `apps/server` (unit tests only, foreground, with a limit), for example
`timeout 900 pnpm exec vitest run test/empty-repo.test.ts`:

1. `empty-repo.test.ts` 10 times in a row; all pass. Report the 10 results.
2. Fault injection (local, **do not commit**): in the "removed / invited" loop, after `await sendSyncFrom(rm,
   w.repoId);`, add

   ```ts
   await enqueueRunnerCommand(w.t.app.ctx.pool, w.workstationId, 'env.ensure', { projectId: w.projectId });
   void w.t.app.ctx.services.gateway.deliverPending(w.workstationId);
   ```

   (import `enqueueRunnerCommand` from `../src/runner-gateway/commands-queue.ts`). The negative check at 580 must fail
   (and the `queuedEnsures` check, if added, fails every time). Revert, confirm with `git diff` that it is gone.
   Optionally also make the wait time out: temporarily expect `before + 2` at 592 and check the message shows
   expected and actual after about 10 s; revert.
3. The full `apps/server` suite once (`pnpm --filter` / `vitest run` in apps/server); name any suite you could not run
   in this sandbox.
4. `git diff d0e0c4297...HEAD --stat` shows only `apps/server/test/empty-repo.test.ts` (and docs).
5. Handoff: the changed tests in empty-repo.test.ts, the pattern-search result (no other file; the looked-at files of
   finding 3), and the run results.

## Risks

- **The bound**: 10 s deliberately goes against the 30 s floor of `waitFor`/`until`. It applies only to this local
  helper; if CI turns out to need more, raise `ENSURE_WAIT_MS`, never loosen the exact count.
- **Extra barrier in `settle`**: one more rpc per call, a few ms per call; no behaviour change.
- **The `queuedEnsures` addition**: counts all statuses of env.ensure rows for one workstation within one test;
  `reset()` does not delete runner_commands, so take the "before" value inside the test (as the design does).
- No product file changes. `fake-runner.ts`, `notifier.ts` and `workstation-setup.ts` stay untouched.
