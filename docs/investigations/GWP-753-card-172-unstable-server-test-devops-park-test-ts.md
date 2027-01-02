# GWP-753: unstable server test `devops-park.test.ts`, no probe offered after the backoff

## Question

In core CI on `development` (26 December 2026, run 51956384651, job Server tests, 1 of 9,187 tests), the test
"parks on the text of an older runner, resumes when a probe is accepted, and leaves other internal errors alone"
failed at `apps/server/test/devops-park.test.ts:251`. After `w.t.clock.advance(31 * 60_000)`, `const [probe] = await pass()`
gave `undefined`. Is this a race in the test or a fault in the park and dispatcher code, and how do we remove it?

## Answer in short

**It is a race in the test helper `pass()`. The product code is not at fault.**

`pass()` (line 147) sends a heartbeat and then waits a fixed **30 ms of real time** before it runs the dispatcher. It
assumes the server has handled the heartbeat by then. The DevOps pass only offers work to a workstation whose
`last_seen_at` is less than 45 s old on the server clock. At line 251 the clock has just moved forward by 31 minutes, so
the only thing that makes the workstation "online" is that heartbeat. When the server has not yet written the
heartbeat's `last_seen_at` before the dispatcher reads the queue, the workstation does not appear in the queue, and nothing
is offered.

There is a second race of the same kind: after `dispatcher().run()` the helper waits a fixed **60 ms** for the
`shift.start` frame to reach the fake runner. If the frame arrives later, the helper also returns `[]`, with the same
symptom.

The fix: replace both sleeps in `pass()` with `r.barrier()`, an existing helper that waits for an answer on the same socket.
No product change, no longer waits, no retries.

## Findings

### 1. The dispatcher only offers to a workstation seen in the last 45 s, on the server clock

`apps/server/src/dispatcher/devops.ts:153-171`:

```ts
const onlineSince = new Date(ctx.clock.now().getTime() - ONLINE_WINDOW_MS); // 45 s
... JOIN workstations w ON ... AND w.connected AND w.last_seen_at > $1
```

If `last_seen_at` is old, the queue query returns no rows for this workstation. No park logic runs and no shift is
offered.

### 2. `last_seen_at` is written asynchronously from the heartbeat frame, on the server clock

- `handlers.ts:1837-1844` (`heartbeat`): `UPDATE workstations SET last_seen_at=$2` with `now = ctx.clock.now()`. It runs
  on the connection's in-order frame chain (`gateway.ts:89-148`), after every frame received before it on that connection.
- `gateway.ts:209-220` (`noteAlive`): also a fire-and-forget `UPDATE ... GREATEST(last_seen_at, now)` when the frame arrives,
  at most once every 20 s. It is not awaited either.

The test clock (`src/clock.ts`) is real time plus an offset, shared by the server and the test. There is one clock
source, so no boundary is computed from a different "now". What competes here is the heartbeat UPDATE and the
dispatcher's SELECT, not two clocks.

### 3. The helper synchronises on time, not on state

```ts
async function pass() {
  r.heartbeat();
  await sleep(30);                 // hopes the heartbeat is handled by now
  const from = r.received.length;
  await dispatcher().run();
  await sleep(60);                 // hopes shift.start has arrived by now
  return r.received.slice(from).filter(...shift.start, kind devops...);
}
```

The order that fails:

1. Line 248: `pass()` returns nothing. The heartbeat sets `last_seen_at = T`.
2. Line 249: the clock moves to `T + 31 min`.
3. Line 250: `pass()` sends a heartbeat. The frame waits in the WebSocket and the gateway's chain. On a busy CI machine
   (many vitest workers sharing the CPU and one Postgres), handling it and committing the UPDATE takes more than 30 ms.
4. After 30 ms, `dispatcher().run()` starts. `devopsPass` reads the queue with `last_seen_at = T < T + 31 min - 45 s`.
   The workstation is "offline", so no request is offered and no probe is recorded.
5. The heartbeat UPDATE commits, too late. `pass()` returns `[]`, `probe` is `undefined`, and line 251 fails.

Second path: step 4 offers the probe, but the `shift.start` frame takes more than 60 ms to reach the fake runner. The
helper slices `r.received` before the frame is there and returns `[]`.

### 4. Why it shows up only sometimes, and only at line 251

- Without load, the heartbeat is handled within a few milliseconds, well inside the 30 ms.
- Only this `pass()` call needs the heartbeat it sends itself. Every other call that must offer something follows a clock
  move of 31 s (lines 224, 275, 344), which is inside the 45 s window, so the heartbeat of the previous `pass()` still makes
  the workstation online. The loop in the first test moves 60 s per step, which also needs the new heartbeat. There a
  missed pass only moves the probe to the next minute, and the assertions (`offers` between 2 and 6) tolerate that.
- Line 251 asserts an offer straight after a 31-minute jump. It is the only assertion that loses when the heartbeat is
  late.

### 5. Hypotheses ruled out

| Hypothesis | Verdict | Evidence |
|---|---|---|
| A background dispatcher pass offers the probe first, and `devopsLane` then blocks the test's pass | Ruled out | The test app is built with `background: false` (`test/helpers/app.ts:88`), so `dispatcher.start()` and `reaper.start()` (`app.ts:993-998`) never run. `Dispatcher.auto` stays false and `trigger()` does nothing. Passes run only when the test calls `run()`, one at a time (`chain`). Even a background offer would reach the runner and be counted by `pass()`. |
| The park row is not committed when the clock moves | Ruled out | `parkOnRejection` runs in the same transaction as `endDevopsShift` (`commands/shifts.ts:1918-1944`). `refuse()` waits for `status='ended'`, so the park is visible by then. Line 241 passed in the failing run. |
| `nextProbeAt` comes from a different "now" than the pass | Ruled out | Both use `ctx.clock.now()` of the same clock. The backoff is 4 min (the runner announced `devops-state:1`) against a 31-minute jump, far from any boundary. |
| The agent cooldown (30 s, `cooling`) blocks the probe | Ruled out | The cooldown is in clock milliseconds, so 31 minutes clears it. |
| Product fault: the park is not probed on the first pass after its backoff | Ruled out | `devopsPass:196-197` skips a park only while `probed` or `nextProbeAt > now`. With an online workstation the first pass after the backoff offers it (the first test shows this six times). The failure happens before the park check, in the online filter, and that filter is correct product behaviour: real runners send a heartbeat every 15 s. |

### 6. Reproduction

The sandbox for this design has no Postgres (`ECONNREFUSED 127.0.0.1:5433`), so I could not run the loops here. The builder
can reproduce the failure every time with local, uncommitted changes:

- **Race 1:** in `pass()`, remove `await sleep(30)`, or add a temporary `await new Promise((r) => setTimeout(r, 200))` at
  the top of `RunnerHandlers.heartbeat` in `handlers.ts`. Line 251 then fails on every run with `probe` undefined. With the
  fixed helper and the same server-side delay still in place, the test passes. That shows the fix synchronises on the
  state, not on timing. Remove the delay afterwards.
- **Race 2:** set `sleep(60)` to `sleep(0)`. Line 251 fails often. With the barrier it passes.
- Optionally, run the unfixed file in the 8-busy-process loop to see the natural failure rate, and record it on the card.

## Options

| Option | Verdict |
|---|---|
| A. Replace both sleeps in `pass()` with `await r.barrier()` | **Recommended.** It waits for the exact state the test needs: the server handled the heartbeat (frames on one connection are handled in order, `gateway.ts:89`), and every `shift.start` sent during the pass has reached the runner (server frames on one socket arrive in order, and `runners.send` runs synchronously inside `run()`, `shift-start.ts:18`). There is precedent: `runner-gateway.test.ts:636` "the heartbeat is handled". |
| B. Poll `last_seen_at` with `until()` before `run()`, and wait for `shift.start` frames by shift id | It works, but it is more code, and the "nothing offered" case (line 248) has no id to wait for. |
| C. Mark the workstation online in the DB (`world.ts:53` helper) instead of sending a heartbeat | It hides the real heartbeat path the test exercises. Rejected. |
| D. Make the sleeps longer or retry | Not allowed by the card, and still timing-based. |
| E. Change `devopsPass` (for example, treat a live socket as online) | It changes product behaviour for a test-only problem, and it affects `devops-queue` and `shift-limit` behaviour. Rejected. |

## Design (recommendation A)

The only file that changes is `apps/server/test/devops-park.test.ts`. It is a server unit/integration test under
`apps/server/test`, not an E2E path, so the builder edits it.

```ts
/** One dispatcher pass; returns the DevOps shifts the runner was offered. */
async function pass() {
  r.heartbeat();
  // The heartbeat is handled (last_seen_at is at the moved clock) before the pass reads the queue.
  await r.barrier();
  const from = r.received.length;
  await dispatcher().run();
  // Every shift.start the pass sent has arrived: frames on one socket keep their order.
  await r.barrier();
  return r.received
    .slice(from)
    .filter((f: any) => f.type === 'shift.start' && f.kind === 'devops') as any[];
}
```

Notes for the builder:
- Keep the `sleep` helper. Line 307 still uses `sleep(100)` for a "nothing happened" check after `devops.state`. Because
  you are in this file, also replace that with `await r.barrier()`: it removes the same kind of timing assumption, and
  `resumeFromState` runs in the frame handler, so the barrier covers it. This is optional but recommended. Do not weaken
  the assertion.
- Do not change the assertions, the clock moves (31 min, 31 s, 60 s), the backoff lengths, or any product file.
- All three behaviours in the title stay asserted unchanged: the park on old-runner text (lines 240-245), the resume on an
  accepted probe (lines 248-260, including "nothing before the backoff" at 248 and "probe after it" at 251), and other
  internal errors left alone (lines 262-270).
- `barrier()` sends an `rpc.request` `ledger.search` with a random shift id. The server always answers it, and it changes
  no state this test reads (it is used across the suite the same way).

## Risks

- `barrier()` has a 30 s failure guard (`waitFor`). This is not a wait for speed: it returns as soon as the answer arrives.
- No product change, so no risk to `devops-queue`, `dispatch-rejections`, `shift-limit-*`, `test-env-reject-delivery`,
  `regression-loop` or `verdict-binding`. Running them is not required by the card when only the test changes. Running
  `devops-queue.test.ts` and `devops-park-compat.test.ts` once is a cheap sanity check.
- Other test files use a similar heartbeat-then-sleep pattern (for example `devops-cancel.test.ts:57`). They are out of
  scope. A follow-up suggestion goes on the backlog, not on this card.

## Acceptance criteria mapping

| Criterion | How it is met |
|---|---|
| The card states the cause, with evidence | Findings 1-5 above. The builder also posts a short version on the card thread, plus the deterministic reproduction result from section 6. |
| Product fix if the cause is a product fault | Not applicable: test race (section 5). The test still asserts the probe on the first pass after the backoff (line 251 unchanged). |
| No retries, longer waits, loosened or skipped checks | Sleeps are replaced by state barriers. Assertions are unchanged. |
| 30 idle runs in a row | `for i in $(seq 30); do pnpm --dir apps/server exec vitest run test/devops-park.test.ts \|\| break; done`, one loop. Record the count. |
| 5 runs under 8 busy processes, then stop them | Start 8 `sh -c 'while :; do :; done' &`, record their PIDs, run the loop 5 times, `kill` the PIDs, and check with `pgrep -f 'while :; do'` that none is left. Say so on the card. |
| Dependent tests if product code changes | No product change. Optionally run `devops-queue` once. |
| Type check and lint | Repository `pnpm typecheck` and `pnpm lint` (biome). |
| Full server suite in core CI after merge | The builder or tester links the Server tests run on `development` after the merge. |
