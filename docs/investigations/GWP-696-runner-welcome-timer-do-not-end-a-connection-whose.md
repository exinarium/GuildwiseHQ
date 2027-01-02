# GWP-696 Runner welcome timer: do not end a connection whose welcome already arrived because the runner itself was blocked

Scope: `apps/runner` only (GuildwiseHQ, target branch `development`). The server reaper half of the parent card is GWP-695.

## Question

The `open` handler of `RunnerClient.connect` (`apps/runner/src/connection/client.ts:248-260`) arms a 30 s welcome timer.
When it fires it terminates the socket unless `this.ready` is true. If the runner's own event loop was blocked for 30 s
or more between `open` and the welcome (for example a long synchronous graph update, see GWP-681), the welcome frame is
already waiting in the socket, but the timer runs first and ends a good connection. How do we fix that without hiding a
server that really sends no welcome?

## Findings

1. **Why the timer wins today.** One turn of the Node.js event loop runs its phases in this order: timers, pending,
   poll (socket reads), check (`setImmediate`), close. After a blocking callback returns, the next turn starts in the
   timers phase: the overdue welcome timer fires and sees `this.ready === false`, because the welcome is read only
   later, in the poll phase of the same turn. Code today (`client.ts:253-257`):

   ```ts
   this.welcomeTimer = setTimeout(() => {
     if (ws !== this.ws || this.ready) return;
     this.log.warn('no welcome from the server in time; dropping the connection');
     ws.terminate();
   }, this.opts.welcomeTimeoutMs ?? WELCOME_TIMEOUT_MS);
   ```

2. **A `setImmediate` really runs after the welcome is handled.** A `setImmediate` scheduled from the timers phase runs
   in the check phase of the same turn, after poll. In poll, `ws` (8.23.1 in the lockfile) parses the frame and emits
   `message` synchronously (`allowSynchronousEvents` defaults to `true` since ws 8.17). `message` then calls `onFrame`,
   which calls `onWelcome`, which sets `ready = true`. This holds only because frames are not compressed: neither the
   server (`apps/server/src/app.ts:869-875`, `@fastify/websocket` options without `perMessageDeflate`, and ws servers
   default to off) nor `FakeServer` negotiates permessage-deflate. A compressed frame would be inflated on the zlib
   thread pool and would arrive after the check phase (see Risks).

3. **The guards that exist already.** `ws !== this.ws` stops an old socket's timer from acting after a reconnect.
   `clearWelcomeTimer()` runs in `open`, `onWelcome`, `onClose` and `stop`. Once the timer has fired, though, a
   deferred step would outlive `clearTimeout`. It needs its own identity check.

4. **The GWP-681 pattern** (branch `guildwise/gwp-681-runner-the-liveness-check-must-not-drop`, commits `963007541` and
   `422b3eac8`; read from the runner's clone, not yet on `development`):
   - `checkLiveness(ws, timer, livenessMs, checkMs)` measures `lateMs = now - (livenessTickAt + checkMs)`. When the tick
     is at least one period late it logs `the runner was busy for N ms (event loop blocked); ...`, pings and opens a
     probe. It never drops on a late tick.
   - `confirmSilence(ws, timer, since, line)` decides a drop inside `setImmediate`, re-checking
     `ws !== this.ws || timer !== this.livenessTimer || this.lastRx > since`.
   - It adds **no shared helper**: the pattern lives in two private methods that are specific to liveness. The timer
     handle captured in the closure acts as the attempt identity (`timer !== this.livenessTimer`).
   - Tests: a new `apps/runner/test/liveness.test.ts` (it mocks `ws` with `vi.mock` and a `FakeWs` emitter, fakes
     `setTimeout`, `setInterval` and `Date` but not `setImmediate`, and simulates a block with `vi.setSystemTime(now + ms)`
     followed by `vi.advanceTimersByTime`), plus a real-socket busy-wait test in `reconnect.test.ts`.

5. **What the welcome case does not need from GWP-681.** The welcome timer fires once and has no period, and the card
   says to defer at most one turn and to drop a server that never welcomes. So there is no ping and no second window.

## Options

| | Option | Keeps a good connection after a block | Silent server still dropped | Notes |
|---|---|---|---|---|
| A | On fire, defer the decision one turn (`setImmediate`). In it, terminate only if the same socket and the same timer are still current and not ready. Measure lateness and log a "busy" line. | Yes, when the welcome is already in the socket | Yes, at most one turn later | Same shape as GWP-681's `confirmSilence`. Smallest change. |
| B | Like A, but when the timer was late, re-arm a fresh welcome window (as GWP-681 does with its probe) | Yes, also when the hello had not reached the server yet | Yes, but up to one extra full window (30 s) late | Breaks the card constraint "defer at most one event-loop turn" and "at most one turn later". |
| C | Arm the timer only when the hello is actually sent | No change to the bug (the block can still come after the hello) | Yes | Changes when the 30 s window starts. Out of scope. |

## Recommendation: option A

Always defer the decision by one turn (not only when late). The deferral costs under 1 ms and also covers a welcome
that arrived just before an on-time deadline. Lateness is still measured: it decides whether the runner logs that it
was busy, so the log says what happened. This meets requirement 2 ("if late, defers"), because a late timer is always
deferred.

### Design

File: `apps/runner/src/connection/client.ts` only.

1. `open` handler: capture the deadline and the timer handle, and call a new private method.

   ```ts
   ws.on('open', () => {
     this.lastProgress = Date.now();
     this.connectedAt = Date.now();
     this.lastRx = Date.now();
     this.clearWelcomeTimer();
     const welcomeMs = this.opts.welcomeTimeoutMs ?? WELCOME_TIMEOUT_MS;
     const due = Date.now() + welcomeMs;
     const timer: NodeJS.Timeout = setTimeout(() => this.checkWelcome(ws, timer, due), welcomeMs);
     this.welcomeTimer = timer;
     this.welcomeTimer.unref?.();
     void this.sendHello(ws);
   });
   ```

2. New private method, placed next to `checkLiveness` and `confirmSilence` (or next to `clearWelcomeTimer` if GWP-681
   has not landed):

   ```ts
   /**
    * The welcome deadline passed. A timer that fires late means the runner's own event loop was blocked, and the welcome
    * may already wait in the socket: the drop is decided after one turn of the loop, so frames already received are read
    * (and the welcome handled) first. A server that sends no welcome is still dropped, one turn later than the deadline.
    */
   private checkWelcome(ws: WebSocket, timer: NodeJS.Timeout, due: number): void {
     if (ws !== this.ws || timer !== this.welcomeTimer || this.ready) return;
     const lateMs = Date.now() - due;
     if (lateMs >= WELCOME_BUSY_MS)
       this.log.warn(
         `the runner was busy for ${lateMs} ms (event loop blocked) while waiting for the welcome; reading what has arrived before deciding`,
       );
     setImmediate(() => {
       if (ws !== this.ws || timer !== this.welcomeTimer || this.ready) return;
       this.log.warn('no welcome from the server in time; dropping the connection');
       ws.terminate();
     });
   }
   ```

   - `WELCOME_BUSY_MS = 1_000` is a module-level constant, not exported. It only controls the log line: a timer that
     is a second late means the loop was blocked, while normal timer jitter is a few ms. The decision is the same either
     way.
   - The drop line `no welcome from the server in time; dropping the connection` stays word for word the same.
   - **Identity (requirement 3, AC3):** after the timer fires, `this.welcomeTimer` still points to it until
     `clearWelcomeTimer()` runs (in `onWelcome`, `onClose`, `stop`, or the next `open`). So the
     `timer !== this.welcomeTimer` check in the immediate means `clearWelcomeTimer()` also cancels a pending deferred
     decision, and the next attempt's `open` (which assigns a new timer) makes an older check a no-op. `ws !== this.ws`
     is kept as a second guard. No new field and no stored immediate handle are needed.

3. Nothing else changes. `WELCOME_TIMEOUT_MS = 30_000` and `welcomeTimeoutMs` stay as they are. `onClose` runs the
   same `backoffDelay` reconnect after `terminate()` (close code 1006, `failed++`, a `connection attempt N failed ...
   retrying in X ms` line, and `retry` emitted). There is no protocol change and no change in `apps/server` or in
   `runner.ts`.

4. Docs: `docs/ARCHITECTURE.md` section 11.2 ("Presence", the paragraph GWP-681 extends, about line 1790). Add one
   sentence: "The welcome timer (30 s after `open`) also decides after one turn of the event loop, so a welcome already
   waiting in the socket counts; when it fired late the runner logs `the runner was busy for N ms`."

### Data model / API

None. There are no new options and no changed events. One private method is added, plus one private module constant.

### Tests

Add a `describe('welcome timer when the runner itself was busy')` block to `apps/runner/test/liveness.test.ts` (created
by GWP-681). Reuse its `vi.mock('ws')` `FakeWs`, `setup()`, `frame()`, `flushImmediates` and fake-timer config. Do not
fake `setImmediate`. Add a small `open(ws)` step that does `ws.readyState = 1; ws.emit('open'); await
vi.advanceTimersByTimeAsync(0)` without sending the welcome, and a `welcome(ws)` helper that emits the welcome frame. If
GWP-681 has not landed when the build starts, create the same harness in a new `apps/runner/test/welcome-timer.test.ts`.

| # | Test | Covers |
|---|---|---|
| W1 | Open, then block: `vi.setSystemTime(Date.now() + 60_000)` followed by `vi.advanceTimersByTime(30_000)`, so the welcome timer fires late. **Then** emit the welcome frame (the poll phase reads it after the overdue timer ran), then `await flushImmediates()`. Expect `terminated === 0`, `client.isReady === true`, `connected` emitted, one `the runner was busy for 6\d{4} ms` line (60 s late) and no `no welcome from the server` line. | AC1 |
| W2 | Open, never welcome, free loop: `advanceTimersByTime(29_999)` gives no terminate; `advanceTimersByTime(1)` followed by `flushImmediates()` gives `terminated === 1`, the line `no welcome from the server in time; dropping the connection`, no busy line, and `connection attempt 1 failed (closed with code 1006); ... retrying in ${backoffDelay(0, BACKOFF, () => 0.5)} ms`. `advanceTimersByTime(delay)` creates a 2nd `FakeWs`. | AC2, AC4 (limit unchanged) |
| W3 | Open, never welcome, runner blocked 60 s: after `flushImmediates()` the socket is terminated (one turn later, no extra window) and the client reconnects with backoff. | Requirement 4: a server that is really silent is dropped at most one turn later, even after a block |
| W4 | Stale timer. Attempt A opens, then a block and `advanceTimersByTime(30_000)`: A's check is now deferred. In the same synchronous block, `A.emit('close', 1006)`, `advanceTimersByTime(delay)` (B is created), B opens. Then `flushImmediates()`. Expect B not terminated and `fake.instances` length 2. Then welcome B and expect it ready. Second case: A closes at 10 s, B opens and is welcomed, and advancing past A's original deadline (with a block) leaves B open. | AC3 |
| W5 | Pending deferred decision, then `client.stop()`: `flushImmediates()` causes no extra terminate and logs no "no welcome" line. | The trap in the brief (`clearWelcomeTimer` cancels the deferred check) |
| W6 | Welcome arrives in time (no block): ready, and the timer never logs. | Regression |

Real-socket regression (optional but recommended, mirrors GWP-681's `reconnect.test.ts` test). Add a test-only
`FakeServerOptions.afterWelcome?: () => void` hook in `apps/runner/test/fake-server.ts`, called right after the server
sends `welcome`. The test sets `afterWelcome: () => busyWait(800)` (first connection only) and `welcomeTimeoutMs: 300`.
The server and the client share one process, so the busy-wait blocks the runner while the welcome already sits in the
client's socket. Expect `client.isReady`, `server.connections === 1` and a busy line. On base code the timer terminates
first. Do **not** block from `buildHello`: then the same-process server has not read the hello yet, so no welcome is
queued, and the test would fail even with the fix (see Limitations).

Existing tests that must stay green: `reconnect.test.ts` 'terminates and retries when the server upgrades but never
sends welcome' (`welcomeTimeoutMs: 150`) and the rest of `reconnect.test.ts`, `liveness.test.ts`, `doctor-connection`
and `unpaired-state`. Also run the full runner unit suite with a hang limit, and typecheck the runner. No E2E specs are
affected.

### Acceptance criteria mapping

| AC | Where it is met |
|---|---|
| Blocked 30 s+ with the welcome queued: stays open, `onWelcome` runs, `isReady` | `checkWelcome` defers to `setImmediate`; tests W1 and the real-socket test |
| Server never welcomes: ended, reconnect with normal backoff | Same terminate line, `onClose` unchanged; tests W2 and W3, plus the existing 150 ms test |
| A late timer from a previous attempt does not close the current connection | `timer !== this.welcomeTimer` and `ws !== this.ws` in both steps; test W4 |
| 30 s limit unchanged, existing tests pass | `WELCOME_TIMEOUT_MS` untouched; W2 asserts 29 999 ms does nothing; full suite |

## Assumptions about unlanded dependencies (GWP-681)

1. GWP-681 lands as on its branch (`963007541`, `422b3eac8`): `checkLiveness` and `confirmSilence` in `client.ts`, and
   no shared deferral helper. If it does add a shared helper (for example `decideAfterOneTurn(check, act)`), use it for
   the deferred step in `checkWelcome`. Behaviour stays the same.
2. `apps/runner/test/liveness.test.ts` exists with the `vi.mock('ws')` harness. If it does not, the builder creates
   `welcome-timer.test.ts` with the same harness (about 60 lines copied from the design above).
3. GWP-681 does not change the `open` handler or `clearWelcomeTimer`. If it does, apply the change to its version: the
   rule stays "defer one turn, and act only if the same timer and socket are current and not ready".
4. The busy log wording follows GWP-681's (`the runner was busy for N ms (event loop blocked)`). If GWP-681 changes
   the wording before it merges, follow it, so log greps and doctor output stay consistent.

## Risks and limitations

- **Hello not yet answered.** The fix keeps a connection only when the welcome has *already arrived*. If the runner
  blocks before the server has read the hello (or before the hello was sent), no welcome is queued, and the connection
  is still dropped after one turn. That costs one reconnect with the normal backoff (about 0.5-1 s for the first
  failure), not an outage. A re-armed window (option B) would cover it but goes against the card's constraint. If the
  owner wants that later, it is a separate small card.
- **Compression.** If permessage-deflate is ever enabled on the runner gateway, frames are inflated asynchronously, and
  a one-turn deferral may run before the welcome is emitted. GWP-681 has the same dependency. Note it in the
  `checkWelcome` doc comment.
- **Watchdog.** The hard-stall watchdog (`STALL_MS`) is not touched. The welcome deferral only delays a terminate by
  one turn.
- **Regression surface.** Only `client.ts` changes. `RunnerClient` is constructed in `runner.ts`; that does not change.
  `welcomeTimeoutMs` callers are only the test at `reconnect.test.ts:176`.
- Size: small (about 30 changed lines in `client.ts`, about 150 lines of tests). No `large` risk flag.
