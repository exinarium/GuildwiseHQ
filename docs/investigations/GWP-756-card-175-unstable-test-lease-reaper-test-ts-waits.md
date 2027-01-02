# Unstable test: lease-reaper.test.ts runs the reaper before the heartbeat renewed the lease

## Question

`apps/server/test/lease-reaper.test.ts`, test "sends shift.stop(timeout) once a shift overruns maxShiftMinutes + 10 min",
failed once in CI on `development` (commit eb44bb498) at line 46: a `shift.stop` arrived when none was expected. Why,
and how do we make the test stable without touching the server, the reaper rules or any time limit?

## Findings

### What the test does

1. A shift starts; the card is claimed with a 60-minute lease (`cards.lease_expires_at`).
2. The test clock moves 66 minutes on (`60 + 11 - 5`). The lease has ended.
3. `r.heartbeat([shiftId])` is sent. It is meant to renew the lease to now + 60 min.
4. The test waits until `workstations.last_seen_at > clock - 5 s`, then runs `reaper().run()`.
5. It asserts that no `shift.stop` was sent (line 46).
6. The clock moves another 6 minutes (72 minutes, past 60 + 10). The steps repeat and a `shift.stop` with the reason
   `timeout` is expected (line 56).

### Why waiting for `last_seen_at` is not enough

`last_seen_at` becomes fresh before the lease is renewed, and in two places:

- `RunnerGateway.noteAlive` (`apps/server/src/runner-gateway/gateway.ts:209`) runs as soon as a frame is read, before
  the frame enters the per-connection handler chain. With the clock 66 minutes on, the "once per 20 s" guard passes, so
  it fires a `UPDATE workstations SET last_seen_at=GREATEST(...)` with no await.
- `RunnerHandlers.heartbeat` (`apps/server/src/runner-gateway/handlers.ts:1837`) writes `last_seen_at` first, and only
  then runs `UPDATE cards SET lease_expires_at = now + 3600 s`.

`until()` polls every 25 ms. When a poll sees the fresh `last_seen_at` before the heartbeat's lease update has
committed, the test runs the reaper in that gap. `Reaper.releaseExpiredLeases` (`apps/server/src/dispatcher/reaper.ts:214`)
finds `lease_expires_at < now` (the old lease ended 6 minutes earlier) and correctly releases the claim as
`lease_expired`. The heartbeat then goes on: its lease update matches no row (the claim is gone), and
`stopIfClaimLost` (`handlers.ts:1803`) sends `shift.stop { reason: 'claim_lost' }`. `reaper().run()` does a lot more
work after the lease step (overrun check, repo moves, chat retries, pack requests), so by the time it returns the
`claim_lost` frame has usually arrived at the fake runner, and line 46 fails. That matches the CI failure: one
`shift.stop` at line 46.

The server is right: a lease that has not been renewed for over an hour may be released. The fault is the test's wait.

### Things ruled out

- **A background reaper.** Test apps are built with `background: false` (`apps/server/test/helpers/app.ts:88`), so
  `reaper.start()` never runs. Only the test's own `reaper().run()` can land in the gap.
- **Stale presence.** `markStalePresence` keeps a runner whose in-memory `aliveAt` is recent. `noteAlive` sets `aliveAt`
  as soon as the frame is read, before any database write, so the socket is not closed.
- **Overrun timing.** At 66 minutes `stopOverrunShifts` does not fire (the limit is 60 + 10 = 70 minutes), so a
  `timeout` stop cannot be the early frame.
- **A wrong workstation row.** `connectRunner` reuses the same runner token, so `SELECT last_seen_at FROM workstations`
  reads the one row of this workstation. The first test only marks it disconnected.
- **Second phase.** At 72 minutes the lease renewed at 66 minutes is still valid (until 126 minutes), so the second
  wait cannot let the reaper release the claim. It gets the same fix anyway (the card asks for a wait after every
  heartbeat, and it keeps the two halves alike).

### Other server tests checked

Each test under `apps/server/test/` that calls the reaper or moves the clock near a heartbeat:

| File | What it does | Same pattern? |
| --- | --- | --- |
| `lease-reaper.test.ts` | clock +66 min past the lease, heartbeat, wait on `last_seen_at`, reaper | **yes, fix** |
| `runner-gateway.test.ts` "heartbeats refresh the lease" (l. 498-519) | clock +30 min, heartbeat, already waits on `lease_expires_at > now + 55 min`, reaper | no, already correct (and the lease never ends: +30 min each step) |
| `runner-gateway.test.ts` "never accepted" (l. 417-446) | clock +31 s, heartbeat, wait on `last_seen_at`, reaper | no: the lease is not past (31 s); the wait is for presence, which is right there |
| `runner-gateway.test.ts` "expires the lease after 1 h offline" (l. 462-495) | no heartbeat on purpose; the lease must end | no |
| `runner-liveness-reaper.test.ts` | clock moved by seconds (presence only), no lease past | no |
| `devops-queue.test.ts` (l. 449-452) | clock +31 s, heartbeat, reaper; a DevOps shift has no card lease | no |
| `ceo-start-failures.test.ts` | clock +31 min steps; CEO shifts hold no card claim, so no lease | no |
| `release-prep-shift.test.ts` | heartbeats with `r.barrier()`; reaper only for the 30 s accept limit; no card lease | no |
| `workstation-holds.test.ts` | hold expiry (24 h), no heartbeat/lease | no |
| `dispatcher-isolated-passes.test.ts` | only mentions the reaper in a comment | no |

Only `lease-reaper.test.ts` has the pattern. `runner-gateway.test.ts` already does what this card asks (it is the model
for the fix).

## Options

1. **Wait for the renewed lease (the card's request).** After each heartbeat, wait until the claimed card's
   `lease_expires_at` is later than `clock + 59 min`, then run the reaper. The heartbeat writes the lease after
   `last_seen_at`, so a renewed lease also means the heartbeat's own `last_seen_at` write is done. The old lease is
   `start + 60` (first phase) and `66 + 60 = 126` (second phase); `clock + 59` is `125` and `131`, so the condition
   only holds once the new lease is written. It stays true for 60 s of real time, far more than the wait needs.
2. **`await r.barrier()` after the heartbeat.** The fake runner's barrier (`helpers/fake-runner.ts:250`) sends an
   `rpc.request` that the gateway handles in order after the heartbeat, so the heartbeat has fully run when it answers.
   This is also correct, but it does not check the state the card asks for. Used alone it would not meet the
   acceptance criteria.
3. **Change the server** (renew the lease before `last_seen_at`, or in one statement). Out of scope: the card forbids
   server changes, and the server's behaviour is right.

## Recommendation

Option 1, plus one `r.barrier()` before the "no stop" assertion. The barrier is not a retry and raises no time limit.
It only makes the negative check honest: any `shift.stop` already sent (by the heartbeat or by the reaper) has arrived
before the test says "none". The barrier's own doc comment recommends it for "something did NOT happen" checks, and
`release-prep-shift.test.ts` and `ceo-start-failures.test.ts` use it this way. It also makes the cause proof below
deterministic.

## Design

### Files

- `apps/server/test/lease-reaper.test.ts`: the only change. No shared helper in `helpers/world.ts`: only this file
  needs it, and `runner-gateway.test.ts` writes its lease wait inline too.
- No change under `apps/server/src/**`.

### Code

Add a small helper next to `const reaper = ...`:

```ts
/** The heartbeat renewed the claim's lease (now + 60 min): only then may the reaper run, or it rightly releases it. */
const leaseRenewed = (shiftId: string) =>
  until(
    async () => {
      const card = (
        await q('SELECT lease_expires_at FROM cards WHERE claim_shift_id=$1 AND claim_id IS NOT NULL', [shiftId])
      )[0];
      return !!card && new Date(card.lease_expires_at).getTime() > w.t.clock.now().getTime() + 59 * 60_000;
    },
    5000,
    'lease renewal',
  );
```

Then in the test (lines 38-56):

```ts
    w.t.clock.advance(60 * 60_000 + 11 * 60_000 - 5 * 60_000);
    r.heartbeat([s.shiftId]); // keeps the lease alive
    await leaseRenewed(s.shiftId);
    await reaper().run();
    await r.barrier(); // a stop sent meanwhile has arrived before we say there is none
    expect(r.of('shift.stop')).toHaveLength(0);
    w.t.clock.advance(6 * 60_000);
    r.heartbeat([s.shiftId]);
    await leaseRenewed(s.shiftId);
    await reaper().run();
    const stop = await r.waitFor('shift.stop');
    expect(stop).toMatchObject({ shiftId: s.shiftId, reason: 'timeout' });
```

Notes:

- `5000` is `until`'s default (and `until` waits at least `MIN_WAIT_MS` anyway); it is only there so the label can be
  passed. No time limit is raised.
- Query by `claim_shift_id` so the test does not depend on the shape `w.card()` returns. If the claim is gone, the wait
  fails with "timed out waiting for lease renewal", which names the problem.
- The `last_seen_at` waits are removed: the lease wait covers them (the heartbeat writes `last_seen_at` first) and
  presence is kept by `aliveAt` anyway. Keeping them as well is harmless but adds nothing.

### Proving the cause (not committed)

In `RunnerHandlers.heartbeat`, right after `conn.seenWrittenAt = now.getTime();` and before the
`UPDATE cards SET lease_expires_at`, add temporarily:

```ts
await new Promise((r) => setTimeout(r, 300));
```

- Old test with the delay: it fails with a `claim_lost` stop. Without the barrier the `claim_lost` frame may come
  after line 46 (the heartbeat is still sleeping when the reaper returns), and the failure then shows at line 56
  (`reason: 'claim_lost'` where `'timeout'` is expected). Either line counts as proof: the stop reason is
  `claim_lost` and the card's events hold `ClaimReleased { reason: 'lease_expired' }`. Record which line failed.
- New test with the delay: it passes (the wait holds the reaper back until the lease is renewed).
- Remove the delay and check that `git diff --stat` shows nothing under `apps/server/src`.

### Commands

From the repository root (the server tests need the test database the suite already uses):

```sh
pnpm --filter @aom/server exec vitest run test/lease-reaper.test.ts
for i in $(seq 1 30); do pnpm --filter @aom/server exec vitest run test/lease-reaper.test.ts || { echo "failed on run $i"; break; }; done
pnpm --filter @aom/server test
pnpm --filter @aom/server typecheck
pnpm lint
```

### Risks

- Low. A test-only change; it only waits for state the server already writes.
- If the lease wait times out, the server did not renew the lease after a heartbeat. That would be a real bug, and the
  test should then fail.

## Acceptance criteria mapping

| Criterion | How it is met |
| --- | --- |
| Cause proven with a temporary delay; delay not committed | "Proving the cause" above; the builder records the failing line and the `claim_lost` reason on the card |
| After every heartbeat, wait for `lease_expires_at > clock + 59 min` before the reaper | `leaseRenewed(s.shiftId)` after both heartbeats |
| Both sides of the limit still checked | `toHaveLength(0)` after the first reaper run (now after a barrier); `reason: 'timeout'` after the second |
| Other tests with the pattern corrected; files listed | Table above: none other has it; the builder copies the list to the card |
| 30 runs in a row | The loop command above; record the output on the card |
| No skip, no raised timeout, no retry | Only waits for state and a barrier; `until` keeps its default bound |
| No server change | Only `apps/server/test/lease-reaper.test.ts` changes |
| Full server suite, type check, lint | The commands above |
