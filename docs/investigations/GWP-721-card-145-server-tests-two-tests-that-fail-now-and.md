# Server tests: two tests that fail now and then

Repository GuildwiseHQ, `apps/server`. Tests only, no product change.

## Question

Two tests fail now and then although the product is right:

1. `test/remote-worker-heartbeat.test.ts`, "logs "heartbeat delayed <N>s" with the render and the step; an on-time beat
   logs nothing": expected `step voice`, received `step input`.
2. `test/public-api-webhooks.test.ts`, "sends a due pending delivery after a restart, also when an old lease has
   expired": the delivery was still `pending` with 0 attempts.

What causes each one, and how can the tests be made deterministic without changing product behaviour?

## Findings

### 1. Heartbeat test

`RemoteWorker.runJob` (`src/video/remote-worker.ts`, around lines 314-390) does this:

1. `setInterval(heartbeat, intervalMs)` (fake timer under the test)
2. `GET inputUrl` (fake fetch, microtasks only)
3. `await heartbeat()` (sets `lastBeat`)
4. `await rm(outDir, …)` and `await mkdir(outDir, …)`: **real file I/O on the libuv thread pool**
5. optional `fetchBackground` (not used by this test: no `thumbnailBackground`)
6. `deps.render(…)`: the test's render calls `onStep('voice')`, which sets `step = 'voice'`

The test calls `w.tick()` and then advances the fake clock straight away (`advanceTimersByTimeAsync(0)`, then twice
`60_000`). Fake timers only yield to the real event loop between fake timers. Nothing makes them wait for step 4. When
`rm`/`mkdir` have not finished by the time the second advance fires the interval, `heartbeat()` logs
`step input`. Whether they finish in time depends on how busy the machine is, so the result changes from run to run.

`test/file-groups.ts` already runs this file in the `server-sequential` project ("CPU timing … the real async work
before it was still running (step input)"). That makes the flake less likely but does not remove it. The card has seen
it in 2 of 5 runs on the devbox.

**Not a product fault.** In production the step really is `input` until the render starts. The log line is correct.

### 2. Webhooks test: cause confirmed from the code

`kickWebhookSender` (`src/public-api/events/webhook-delivery-jobs.ts:108`) keeps one pass per process in the
module-level `sending`. While that pass runs, every kick returns the same promise. The pass loops `claim → send` and
stops on the first empty claim. `sending` is cleared in `finally`.

Who is running a pass when the test starts? The test before it in the same `describe`, "gives one delivery to a
matching subscription …", calls `fanOutWebhooks` (lines 240-241). `fanOutWebhooks` creates the deliveries for the
`card.*` subscription and then calls `kickWebhookSender(ctx)` **without awaiting it** (line 84). The test does not wait
for that detached pass. The pass sends those deliveries one at a time, because the claim allows only one in flight per
subscription, so it can still be running when the next test starts.

The failing test then does three things:

1. `mk(…)`: a new subscription, over HTTP.
2. `pending(…)`: inserts delivery D on the admin pool and commits.
3. `await kickWebhookSender(ctx)`: returns the detached pass P if it still runs.

P sends D only if one of its claim statements takes its snapshot **after** D was committed. If P's last claim, the
empty one, took its snapshot before the insert committed, and P has not reached `finally` when the test kicks, then:

- the kick returns P;
- P ends without D;
- the test reads D: `status pending, attempts 0`.

That is exactly what was seen. The window is short: the claim statement has to be running in Postgres while the insert
commits. It gets wider under load, when the claim's CTE (common table expression) is slow, which matches "seen once in
a full run under load". The planner's suspected cause is confirmed. The pass that answers the kick is the detached one
from the previous test's fan-out. The scheduler does not run under tests (`background: false`).

Alternatives I checked and ruled out:

- **Clock skew.** `next_attempt_at` is the database's `now() - 1 minute` and the lease ended 5 minutes ago. The claim
  compares with `ctx.clock.now()`. This file never moves the test clock.
- **Claim filters.** The subscription is new and active, and it has no other leased delivery. The claim takes at most 8
  subscriptions per round, but the pass loops until a claim is empty, so D is reached in a later round.
- **A pass from another test file.** The `server` project runs with `isolate: false`, so `sending` is shared with
  earlier files in the same worker. Their passes end long before this file's 7th test. The fix below covers that case
  anyway.
- **A claim error inside P** (for example the pool under load). It would also leave D `pending, 0` and is logged
  silently (`LOG_LEVEL silent`). The fix below covers it too: the fresh pass runs after P has ended.

**Product behaviour (no fault, for the card).** In production a delivery written while a pass is finishing is not
lost. The next kick picks it up: the next scheduler tick (`TICK_MS` 15 s) or the next fan-out with new rows. The cost
is a delay of at most one scheduler tick, which fits the at-least-once design. I do not report it as a product fault.

## Options

### Heartbeat

| Option | Deterministic | Notes |
|---|---|---|
| A. The fake render sets a flag on `onStep('voice')`; the test waits for it with `vi.waitFor`, then advances | yes | `vi.waitFor` polls on real timers (`getSafeTimers`). Under fake timers it also moves the fake clock by `interval` on each check (vitest 4.1.12, `test.DNmyFkvJ.js` lines 3359-3380). With `interval: 10`, `timeout: 5_000` that is at most about 5 s of fake time, far below the 60 s beat. The failure message is clear. |
| B. A deferred promise resolved in `onStep('voice')`, plain `await` | yes | Bounded only by the 30 s test timeout, and the message is a generic timeout. |
| C. More `advanceTimersByTimeAsync(0)` calls or a longer real sleep | no | This is what the card forbids. |

**Choose A.**

### Webhooks

| Option | Deterministic | Notes |
|---|---|---|
| A. `await kickWebhookSender(ctx)` (lets any running pass finish), then `await kickWebhookSender(ctx)` again (a fresh pass that starts after the insert) | yes | `sending` is cleared in the `finally` of the very promise that is awaited. When the first `await` resumes, `sending` is `null`, and the second kick runs synchronously after it, so nothing can start a pass in between. The fresh pass's first claim is taken after the insert committed and loops until it is empty. D is claimed, sent and awaited. |
| B. Bounded poll: kick until D is delivered | yes | It also passes when one fresh pass misses a due delivery, which would be a real product fault. That would hide a bug. |
| C. A + B | yes | B adds nothing over A. |

**Choose A.** No polling is needed: once the first pass has finished, the second pass is guaranteed to start after the
insert.

## Design

Change only the two test files. There is no change to `src/` and no testability hook.

### `apps/server/test/remote-worker-heartbeat.test.ts`, second `describe`

```ts
let atVoice = false;
const render: RemoteRenderFn = async (_s, o) => {
  o.onStep?.('voice');
  atVoice = true; // from here on the worker's step is 'voice'
  await hold;
  return empty;
};
// … worker as before …
const done = w.tick();
// Before the render the worker does real file work (rm, mkdir) that no fake-timer advance waits for: wait until the
// render has reported its step. vi.waitFor checks on real timers and moves the fake clock by 10 ms per check, far
// below the 60 s beat.
await vi.waitFor(
  () => {
    if (!atVoice) throw new Error('the render did not report step voice within 5 s');
  },
  { timeout: 5_000, interval: 10 },
);
await vi.advanceTimersByTimeAsync(0);
clock += 60_000;
// … rest unchanged: both expects, release(), await done …
```

Keep every assertion. Do not change the first `describe`. Leave `test/file-groups.ts` as it is: its `SEQUENTIAL`
entry still does no harm. Taking it out is a separate follow-up (see the backlog suggestion below).

### `apps/server/test/public-api-webhooks.test.ts`, test "sends a due pending delivery after a restart …"

Replace the first `await kickWebhookSender(w.t.app.ctx);` (line 256) with:

```ts
// A pass started earlier (the previous test's fan-out sends on detached) may have made its last claim before this
// insert and still be finishing: a kick would return that pass. Let it end, then run a pass that starts after the insert.
await kickWebhookSender(w.t.app.ctx);
await kickWebhookSender(w.t.app.ctx);
```

You may move the two lines into a small local helper (for example `sendAfterRunningPass`) with that comment. Keep the
row assertion, both `hits` assertions and the final kick exactly as they are. Do not change the other tests in this
file (see the follow-up).

## How to confirm and verify (builder)

The tests need the test Postgres at `127.0.0.1:5433`. It was not reachable from the design sandbox (`ECONNREFUSED`).
If it is not reachable from yours either, ask DevOps (`aom devops`) to start it or to run the loops. Run each file
with, for example, `pnpm --dir apps/server exec vitest run test/remote-worker-heartbeat.test.ts`.

1. **Heartbeat, forced delay** (temporary, never committed). In `remote-worker.ts`, just before
   `const out = await (this.deps.render ?? defaultRender)(`, insert a **real** 200 ms delay that fake timers do not
   control, for example
   `await new Promise<void>((r) => execFile('sleep', ['0.2'], () => r()));` (`execFile` from `node:child_process`).
   - With the old test: it fails with `step input`. This is the deterministic reproduction.
   - With the new test: it passes.
   - Also try once with `await new Promise((r) => setTimeout(r, 200))`, a delay on the fake clock that `vi.waitFor`'s
     advance releases. It must pass too.
   - Revert, and check with `git diff -- apps/server/src` that nothing is left.
2. **Webhooks, confirming the cause** (temporary, never committed). In `kickWebhookSender`, make the pass hold
   `sending` after an empty claim: `if (ids.length === 0) { await new Promise((r) => setTimeout(r, 1_000)); break; }`.
   - Run the file with the old test: it should fail at line 258 (`pending`, 0 attempts).
   - Run the test alone (`-t 'sends a due pending delivery'`): it passes, because no earlier pass is running.
   - For a fully deterministic check, add temporarily to the test, before `pending(…)`:
     `void kickWebhookSender(w.t.app.ctx); await new Promise((r) => setTimeout(r, 200));`.
     It fails with the old kick and passes with the fix.
   - With the fix and the hold still in, the whole file passes (each kick is about 1 s slower).
   - Revert both changes.
3. Run each file 20 times in a row after the fix (a shell loop that stops on the first failure). Put the commands and
   the pass counts on the card.
4. Run `pnpm --dir apps/server typecheck` and `pnpm exec biome check apps/server/test` (the repository lint is
   `biome check .`). Run the full `apps/server` suite once.
5. Check the diff: only the two test files changed, and no `expect` was removed or weakened.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| The heartbeat test waits for step `voice` before it advances the clock | the `vi.waitFor` on `atVoice` before the first advance |
| A 200 ms forced delay before the render does not break it | verification step 1 (real and fake delay), reported on the card |
| The webhook cause is confirmed and written on the card | the findings above, plus verification step 2 |
| The webhook test cannot be answered by an older pass | the two kicks: the first waits for the running pass, the second starts after the insert |
| 20 runs in a row per file | verification step 3 |
| All assertions kept, no skip or retry | the design adds code and changes no `expect` |
| No product change | `src/` is not touched. The temporary delays are reverted. |
| Type check and lint | verification step 4 |
| Real product fault reported | none found. The delay of at most one scheduler tick is explained above, for the card. |

## Risks and follow-ups

- **Risk is low.** Both changes only add waiting. `vi.waitFor` moves the fake clock by at most about 5 s in the worst
  case, which is below the 60 s interval. The heartbeat gap is computed from the test's own `clock`, not from the fake
  time.
- **Follow-up (backlog, not this card).** The same race is possible wherever a test calls `fanOutWebhooks` and then
  `kickWebhookSender` while an earlier detached pass may still run: `public-api-webhooks.test.ts` lines 104-110 and
  613-614. It has not been seen so far, because no pass runs before those tests. Once the heartbeat fix has proven
  itself, the `SEQUENTIAL` entry for `remote-worker-heartbeat.test.ts` in `test/file-groups.ts` can go.
