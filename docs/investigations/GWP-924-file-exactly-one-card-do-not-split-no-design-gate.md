# core-loop AC8 fires the first builder before the stand-in has counted its attempt

## Question

On a busy computer the last test of `e2e/tests/core-loop.spec.ts` (AC7b) times out with
`timed out waiting for second build shift running`. The report says the real fault is in AC8. Which change makes AC8
wait for the right thing, makes a fault show up in AC8 itself, and which other specs have the same race?

## Findings

### How the stand-in counts an attempt (`apps/runner/src/adapters/mock-agent.ts`, context only, not changed)

`main()` (around line 2363) does, in this order:

1. `aom card --json` (a child process that calls the runner),
2. `attemptIndex(brief)` reads and writes `$AOM_MOCK_STATE_DIR/<REF>.<stage>.count` (line 115). **This is the moment
   the attempt is counted.**
3. `pickAction(brief, index)` takes `mock.<stage>[index]` from the card's script (`'ok'` when the index is past the
   end of the list),
4. three progress steps of `AOM_MOCK_STEP_MS` (1000 ms for the E2E runners, `e2e/support/runner.ts` `runnerEnv`),
5. for `hang`: `emit({ kind: 'progress', text: 'mock hanging' })` every 100 ms, forever.

The shift row is `running` as soon as the runner has started the session, which is before steps 1 and 2. Under load,
starting Node and spawning `aom card` can take seconds. A stop that lands in that gap kills the stand-in **before it
counts**. The next shift of the same card and stage then reads index 0 again and plays the first action again.

`'mock hanging'` in the shift log (`<runner data>/logs/shifts/<shiftId>.jsonl`) only appears after step 2, so it is
a correct readiness signal: once it is in the log, the attempt has been counted. This is what the existing
`waitHanging(shiftId)` helper (core-loop.spec.ts line 58) waits for. AC7a (line 318) and AC7b (line 442) already
use it.

### What goes wrong in core-loop

AC8 (line 344) creates a card with `{ build: ['hang', 'ok'] }`, waits until the first builder's shift is `running`
(line 356) and fires that builder at once. When the stop lands before step 2:

- `mock-state/<REF>.build.count` stays 0 after the first shift (and 1 after the second; the run files in the report
  show this),
- the second builder reads index 0, plays `hang` instead of `ok` and never ends,
- AC8 still passes, because it only checks that a second claim exists (line 370-380),
- AC3 hired two builders (Alan, Grace). One is fired in AC8; the other is now stuck on AC8's card. AC7b's card is never
  claimed and AC7b times out 90 s later.

The product works correctly here. The test fires the builder before its own precondition (stated in the comment on
line 355: "really running, hanging") holds.

### The other specs that drive a hanging stand-in

`grep "'hang'"` over `e2e/tests/` finds 8 specs. For each one I checked whether a shift of the stand-in is stopped,
released, cancelled or killed shortly after `running`, **and** whether anything afterwards depends on the attempt count
(a later shift of the same card and stage that must not hang again).

| Spec (Playwright project) | Where | Stopped how and when | Depends on the count afterwards? | Change |
|---|---|---|---|---|
| `core-loop.spec.ts` (core-loop) AC7a | 306-342 | SIGKILL of the runner, after `waitHanging` | yes | none (already correct) |
| `core-loop.spec.ts` AC8 | 344-391 | fire, **directly after `running`** | **yes**: the 2nd builder must play `ok` | **fix** |
| `core-loop.spec.ts` AC7b | 426-471 | SIGKILL of the runner, after `waitHanging` | no | none (already correct) |
| `sharing.spec.ts` (sharing) AC6d→AC7a | 173-347 | member removed, three tests after `running` | no: the rerun is on the owner's runner, which has its own `mock-state` dir (index 0 = `ok`), and AC7b only checks the claim | **harden** (see below) |
| `test-loop.spec.ts` (test-loop) bottleneck | 194-241 | cancel of TST-1 (`['hang']`) after a 6-minute fixture | no: a cancelled card never runs again | none |
| `test-loop.spec.ts` rebase conflict | 476-539 | release of TST-7 (`['hang','ok']`) after another card was built and reviewed | no: the conflicted card queued first is the one the tester needs; TST-7 is cancelled at the end | none |
| `dependency-decision.spec.ts` (dependency-decision) | 147-169 | cancel of A (`test: ['hang','ok']`) after B shows its wait | no: A is cancelled and never runs again | none |
| `dependency-kind.spec.ts` (dependency-kind) | 151-278 | release of A, two whole tests (minutes, several builds) after the claim | yes (A must pass test next), but not right after `running` | none |
| `build-ahead-rebuild.spec.ts` (build-ahead-rebuild) | 155, 270, 334 | cancel of A (never runs again) | no | none |
| `build-ahead-rebuild.spec.ts` busy test | 404-440 | release of B's review after a rebuild round trip and an unrelated build | no: the test then waits only for B's build shifts | none |
| `guide-screenshots.spec.ts` (guide, screenshot config only) | 505, 1357-1507 | cancels of `['hang']` cards | no: cancelled cards never run again | none |

Only AC8 is both "stopped right after `running`" and "dependent on the count". That is the fault.

`sharing.spec.ts` stops its stand-in several tests after `running`, and nothing afterwards depends on the count, so it is
not exposed to this fault. But its own precondition ("Gia holds the card when the owner removes her manager", line 181,
and AC7a's "the shift that hangs on the member's workstation", line 274) is never checked. AC7a asserts that this shift
ends with outcome `stopped`. On a busy computer, a stop that arrives while the runner is still starting the session
depends on timing this test does not control. One wait makes the precondition observable and costs nothing. The card
asks for this spec to be checked, so I recommend adding the wait there too. It is the only other change.

## Options

1. **Wait for `'mock hanging'` before firing (`waitHanging`), then assert that the second builder finished.** This
   waits on an observable state, reuses the existing helper and matches AC7a/AC7b. **Chosen.**
2. Wait until `mock-state/<REF>.build.count` exists. This is also observable, but it adds a second readiness signal
   beside `waitHanging`, and the count is written before the action is chosen, not when the stand-in is idle in its
   hang. Used only as the diagnostic in the end assertion (below).
3. Change the script to `{ build: ['hang'] }` so that any later index is `ok`. This hides the race: the first attempt
   could still be lost and the test would pass without proving anything. Rejected.
4. A fixed sleep or a longer timeout. Forbidden by the card, and it does not remove the race. Rejected.

## Design

Only files under `e2e/tests/` change. No product code, no `mock-agent.ts`, no `e2e/support/` file.

### 1. `e2e/tests/core-loop.spec.ts`, AC8 (line 344-391)

a) Make the "running" wait return the shift id, and wait until that shift is hanging before the Fire click:

```ts
  // Wait for the observable precondition (the first shift is really running, hanging) instead of racing it.
  const running = await waitFor(
    'the first shift is running',
    () =>
      q<{ id: string; status: string }>(
        `SELECT s.id, s.status FROM shifts s JOIN cards c ON c.id=s.card_id WHERE c.ref=$1 AND s.agent_id=$2 AND s.ended_at IS NULL`,
        [ref, first[0]?.claimed_by_agent_id],
      ),
    (r) => r.some((x) => x.status === 'running'),
    60_000,
  );
  // The mock records its attempt number after the shift is running; fire only once it is demonstrably hanging, so
  // the next builder gets attempt 2 ('ok') and not the first attempt again.
  await waitHanging(running.find((x) => x.status === 'running')?.id ?? '');
  await page.goto('/agents');
  ...
```

(Taking `c.claim_shift_id` in the first `card claimed` query works too. The running row's `s.id` is the shift that is
known to be running, so it is the safer choice.)

b) At the end of AC8, after `assertExclusiveClaims([ref])`, add the assertion that the second builder finished the
build. The message has to say what it means:

```ts
  // The second builder must finish the build (its attempt is 'ok'). If it hangs, the first attempt was never counted
  // and the fleet has no free builder left for the next test: fail here, not in AC7b.
  await waitFor(
    `${ref}: the second builder finished the build (it would hang if the first attempt was not counted)`,
    () => q<{ stage: string }>('SELECT stage FROM cards WHERE ref=$1', [ref]),
    (r) => r[0]?.stage === 'review' || r[0]?.stage === 'test',
    60_000,
  );
  const count = readFileSync(`${paths.runnerData}/mock-state/${ref}.build.count`, 'utf8').trim();
  expect(count, 'both build attempts of the stand-in were counted').toBe('2');
```

- The stage wait is the same shape and the same 60 s as AC7a's end wait (line 321-326), so no timeout is raised.
- The count check gives the exact diagnosis from the report (`count` 1 means the first stand-in was stopped before
  it counted). `readFileSync` and `paths` are already imported in this file. If the builder prefers, the count line can
  be left out; the stage wait alone meets the criterion. I recommend keeping it.
- The card then goes to review (Linus, default `ok`) and waits in Test, because core-loop hires no tester. AC9 and AC7b
  do not look at it. The remaining builder is free again for AC7b, which is the point.

### 2. `e2e/tests/sharing.spec.ts`, end of AC6d (after the wait at line 190-200)

Add a local helper (the log of the guest's runner is under `GUEST_HOME`, which is `paths.runnerHome('guest')`, the
runner's data dir. The runner writes `logs/shifts/<id>.jsonl` under its data dir (`apps/runner/src/paths.ts`
`shiftLogs`)):

```ts
/** The mock agent of a shift on the guest's runner is demonstrably hanging (its attempt has been counted). */
async function waitGuestHanging(shiftId: string): Promise<void> {
  await waitFor(
    `mock shift ${shiftId} hanging on the guest workstation`,
    async () => {
      try {
        return readFileSync(join(GUEST_HOME, 'logs', 'shifts', `${shiftId}.jsonl`), 'utf8');
      } catch {
        return '';
      }
    },
    (log) => log.includes('mock hanging'),
    30_000,
  );
}
```

and in AC6d make the running wait also return `c.claim_shift_id` (or read it right after), then
`await waitGuestHanging(shiftId)` before the board check. Add `readFileSync` to the `node:fs` import.

Why a local helper and not a shared one: the card forbids touching `e2e/support/` unless it is needed, and
`waitHanging` in core-loop depends on `waitFor` from `support/db.ts`. Moving it into `support/runner.ts` would pull
the database module into a file that the support unit tests load. A 12-line copy that names its runner home is the
smaller change. (If a third spec ever needs it, move it into `support/` then, with a `home` parameter.)

### Files

| File | Change |
|---|---|
| `e2e/tests/core-loop.spec.ts` | AC8: `waitHanging` before Fire; end assertion (stage left build within 60 s, count = 2) |
| `e2e/tests/sharing.spec.ts` | AC6d: wait until the guest's rework shift is hanging (local helper) |

No other file changes. `e2e/support/*` is untouched, so `e2e/support/*.test.ts` does not need a rerun (run
`pnpm -C e2e typecheck` and lint anyway).

## Verification (for the tester)

Run it the way `e2e/README.md` step 7 says: `aom-env --timeout 20 -- pnpm -C e2e regression -- --project=core-loop`
(its dependencies run automatically).

1. **Load method.** Use busy loops on every core for the whole run, for example
   `for i in $(seq "$(nproc)"); do timeout 1200 sh -c 'while :; do :; done' & done` (or `stress-ng --cpu 0 --timeout 20m`
   if it is installed). Start them just before the Playwright command and record the load average (`uptime`) during the
   run.
2. **Optional reproduction on the base commit**, under load: AC7b times out and
   `$AOM_E2E_DIR/runner/mock-state/TOY-<n>.build.count` of AC8's card is `1`.
3. **After the fix:** core-loop 12/12, three runs in a row, at least one under load. Record command, load and result for
   each run.
4. **The AC8 end assertion means something.** This check is deterministic and the builder and tester do it locally,
   not committed: change AC8's script to `{ build: ['hang', 'hang'] }` and run core-loop once. AC8 must fail with
   `timed out waiting for TOY-<n>: the second builder finished the build ...`, not AC7b. Then revert it. (Removing the
   `waitHanging` call only fails under load, at random, so it is not a reliable check.)
5. **sharing:** `--project=sharing` twice, once under load. Its dependency chain (`devops`) is long. If a dependency
   fails in the agent sandbox, report it as environment-limited.
6. **Sandbox limit (GWP-884 ledger decision):** core-loop AC5 cannot start an agent session inside the agent sandbox.
   If that happens, do not report a pass. Ask for the runs on a host without that limit (DevOps / owner, as in GWP-884)
   and name those results as run outside the sandbox.

## Acceptance criteria → design

| Criterion | Met by |
|---|---|
| AC8 calls `waitHanging` for the first stand-in before firing | Design 1a |
| AC8 ends with a clear assertion that the second builder completed the build | Design 1b (stage wait with an explicit message, count = 2) and verification step 4 |
| Other specs checked, changed ones listed | Table in Findings. Changed: `sharing.spec.ts` (hardening). Checked, no change: `test-loop`, `dependency-decision`, `dependency-kind`, `build-ahead-rebuild`, `guide-screenshots` |
| core-loop 12/12 three times, one under load; commands, load and results reported | Verification 1 and 3 (tester) |
| No product code changed; only `e2e/` | Files table: two spec files |
| Branch from and merge into `release/guildwise2.0` | The runner handles this. The card branch is based on origin's `release/guildwise2.0` (4acd13de3) |

## Risks

- **The core-loop run time grows** by about 3-4 s: the three 1 s steps of the stand-in plus its start. That does not
  matter.
- **In a build stage, AC8's card can go past `review`**: the wait accepts `review` or `test`, so it cannot miss the
  state. It never reaches `finalize`, because core-loop hires no tester.
- **Under heavy load, the sharing wait adds one more 30 s budget.** That is the same budget as core-loop's
  `waitHanging`.
