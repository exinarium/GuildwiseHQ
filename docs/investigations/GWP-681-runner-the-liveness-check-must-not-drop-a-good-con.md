# GWP-681: the runner's liveness check must not drop a good connection when the runner itself was busy

## Question

On devbox (25 December, 08:02 SAST) a 47,989 ms synchronous code graph update blocked the runner's event loop.
45 ms after it ended the runner logged `nothing received from the server for 45000 ms; dropping the connection`
and was offline for 13 s. The server had been sending all along. How do we change the liveness check in
`RunnerClient` so it no longer counts the runner's own blocked time against the server, and still finds a truly
silent server as quickly as it does today?

## Findings

### How the check works today

`apps/runner/src/connection/client.ts`, `RunnerClient.onWelcome` (lines 346-367):

- `hbTimer` (`setInterval`, `sec * 1000`, `sec = welcome.heartbeatSec`, 15 s by default) sends `heartbeat` and a WS ping.
- `livenessTimer` (`setInterval`, check period `P = max(10, min(sec * 1000, floor(livenessMs / 3)))`, so 15 s by
  default) drops the socket with `ws.terminate()` when `Date.now() - this.lastRx >= livenessMs`
  (`livenessMs = opts.livenessMs ?? LIVENESS_HEARTBEATS * sec * 1000`, so 45,000 ms).
- `lastRx` is set by the socket's `message`, `pong` and `ping` handlers (lines 261-270) and when the socket opens or
  the welcome arrives.
- `clearHeartbeat()` clears both intervals. It is called from `onWelcome`, `onClose` and `stop`.
- `onClose` sees a closed socket that was ready and reconnects after `backoffDelay(attempt, ...)`, logging
  `disconnected (code N); reconnecting in X ms`.

### Why a blocked loop drops a good connection

Node runs its event loop in phases: **timers**, pending callbacks, **poll** (socket reads), **check**
(`setImmediate`), close. When a synchronous task blocks the loop for 48 s:

1. The server keeps sending: it pings every 15 s (`apps/server/src/runner-gateway/gateway.ts`, `PING_MS = 15_000`) and
   pushes any frames it has. The bytes wait unread in the kernel socket buffer.
2. When the task returns, the loop gets to the **timers** phase first. `livenessTimer` is overdue and runs before any
   socket read, so `lastRx` is still from before the block: `Date.now() - lastRx` is about 48 s, which is at least
   45 s, so it calls `terminate()`.
3. In the next poll phase the queued frames are read, but the socket is already gone.

Two more facts shape the fix:

- **Frames are processed synchronously once read.** The server's WebSocket plugin (`apps/server/src/app.ts:869`) does
  not enable `perMessageDeflate`, and `ws` leaves it off on the server by default, so it is never negotiated. `ws`
  parses a frame and emits `message`, `ping` or `pong` inside the socket's `data` callback. If the decision waits for
  one `setImmediate`, the poll phase runs before it, so `lastRx` reflects every frame that was waiting.
- **Re-reading the socket is not enough by itself.** During the block the runner sent no pings, so the server sent no
  pongs. The only frames that reliably arrive are the server's own pings every 15 s (and any real messages). A block
  that happened to fall between two server pings could leave nothing in the buffer. The runner must therefore also
  see that *it* was late (the timer fired long after its schedule) and give the server a fresh, short chance to
  answer, instead of counting the blocked time.

`setInterval` in Node does not catch up after a block. It fires once, then schedules the next run from when the
callback ran. So the delay is easy to measure: `lateMs = now - (previousTickAt + P)`.

### The server's own liveness check (noted, no change in this card)

The server has a separate check: `Reaper` (`apps/server/src/dispatcher/reaper.ts`, runs every 10 s,
`STALE_HEARTBEAT_MS = 45_000`) closes a runner with code 4408 `heartbeat timeout` when `workstations.last_seen_at` is
older than 45 s. `last_seen_at` is updated only by the runner's `heartbeat` message
(`apps/server/src/runner-gateway/handlers.ts:1797`). WS pongs and other frames do not count.

- **From the server's side, a blocked runner really was silent.** The server reads its socket fine; the runner sent
  nothing. So a runner block longer than about 30 to 45 s (45 s minus the time since the last heartbeat, plus up to
  10 s of reaper delay) can still be ended by the server with 4408. The runner then reconnects through the normal
  backoff (4408 is not a fatal code in `onClose`). The client fix cannot prevent this, and should not. GWP-680, which
  moves the graph update off the main thread, removes that long block. After a block the runner's `hbTimer` is
  overdue too, so it sends a `heartbeat` in the same timers phase. No extra heartbeat is needed.
- **The server could make the same mistake if its own event loop stalls.** The reaper is a timer that reads
  `last_seen_at` from the DB. If the server's loop is blocked, the reaper can run before the queued `heartbeat` frames
  have been processed. It works on DB state written by an async handler, so the risk is smaller, but it has the same
  shape. I recommend a backlog follow-up rather than a change in this card (see "Follow-ups").

## Options

| | Option | Pros | Cons |
|---|---|---|---|
| A | Only defer the drop by one `setImmediate` and check `lastRx` again | Tiny change; covers frames already queued | Does not help when nothing was queued: a 48 s block between two server pings still drops. Fails requirement 2 |
| B | Shift `lastRx` forward by the blocked time (count only "free" time) | No new state | A server that died just before the block is found only after another full 45 s of free time, which breaks the constraint "no more than one extra short check window" |
| C | **Defer by `setImmediate`, and when the tick was late, log "busy", ping and open a probe window of one check period; drop at the next free tick only if nothing arrived since the probe** | Meets requirements 1 to 4. A dead server is hidden by at most one check period P (15 s) after the block. No protocol change | Two new fields and a small amount of state |
| D | Raise `livenessMs` | Trivial | Hides real dead connections longer, and any block longer than the new window still drops. Card says keep 45 s |

**Recommendation: C.** Keep `livenessMs = 45_000` and `P` as they are.

## Design

### Files

- `apps/runner/src/connection/client.ts`: the only product file.
- `apps/runner/test/liveness.test.ts` (new): fake-timer and fake-socket tests.
- `apps/runner/test/reconnect.test.ts`: one extra real-socket regression test. All existing tests stay unchanged.
- `docs/ARCHITECTURE.md` section 11.2 (presence and heartbeat area, around line 1790): add one sentence on the
  runner-side liveness check and the busy rule.
- No change in `apps/server`, `packages/shared` or the protocol.

### State (new private fields on `RunnerClient`)

```ts
/** When the liveness check last ran (to measure how late the next run is: a blocked event loop). */
private livenessTickAt = 0;
/** Set when the runner was busy: the time of the ping that the server must answer within one check period. */
private livenessProbeAt = 0;
```

Reset both in `clearHeartbeat()`. Set `livenessTickAt = Date.now()` when the interval is armed in `onWelcome`.

### Algorithm (replace the interval body, ideally as a private method `checkLiveness`)

```ts
const checkMs = Math.max(10, Math.min(sec * 1000, Math.floor(livenessMs / 3)));
this.livenessTickAt = Date.now();
const timer = setInterval(() => this.checkLiveness(ws, timer, livenessMs, checkMs), checkMs);
this.livenessTimer = timer;
this.livenessTimer.unref?.();
```

```ts
private checkLiveness(ws: WebSocket, timer: NodeJS.Timeout, livenessMs: number, checkMs: number): void {
  if (ws !== this.ws || timer !== this.livenessTimer) return;
  const now = Date.now();
  const lateMs = now - (this.livenessTickAt + checkMs);
  this.livenessTickAt = now;
  if (lateMs >= checkMs) {
    // The event loop was blocked (this tick came at least one whole period late): the silence is ours, not the
    // server's. Ask the server for a sign of life and give it one normal check period to answer.
    this.log.warn(`the runner was busy for ${lateMs} ms (event loop blocked); not counting it against the server, checking the connection again`);
    this.livenessProbeAt = now;
    try { if (ws.readyState === WebSocket.OPEN) ws.ping(); } catch { /* close handling retries */ }
    return;
  }
  if (this.livenessProbeAt) {
    if (this.lastRx >= this.livenessProbeAt) { this.livenessProbeAt = 0; return; }   // answered: back to normal
    // One free check period with no frame since the probe: confirm after reading what has arrived, then drop.
    this.confirmSilence(ws, timer, this.livenessProbeAt,
      `nothing received from the server for ${now - this.livenessProbeAt} ms after the runner was busy; dropping the connection`);
    return;
  }
  if (now - this.lastRx < livenessMs) return;
  this.confirmSilence(ws, timer, now - livenessMs,
    `nothing received from the server for ${livenessMs} ms; dropping the connection`);
}

/** Drops only if nothing arrived after `since`, checked after one turn of the loop so queued frames are read first. */
private confirmSilence(ws: WebSocket, timer: NodeJS.Timeout, since: number, line: string): void {
  setImmediate(() => {
    if (ws !== this.ws || timer !== this.livenessTimer || this.lastRx > since) return;
    this.log.warn(line);
    ws.terminate();
  });
}
```

Notes for the builder:

- **Keep the drop log line exactly** `nothing received from the server for ${livenessMs} ms; dropping the connection` in
  the normal path. Operators search for it.
- **The busy line must contain** `busy for N ms` and must not contain `dropping the connection` (AC3). It is logged
  once per late tick, so a single block gives one line.
- **`timer !== this.livenessTimer`** guards against a stale tick or a pending `setImmediate` after `clearHeartbeat`, a
  reconnect or `stop`. Do not keep a separate immediate handle. The guard is enough, and `terminate()` on an old
  socket is already a no-op path through `onClose` (`ws !== this.ws`).
- **Busy threshold `lateMs >= checkMs`** (the tick was at least one whole period late). At the defaults, a block of
  15 s or more is "busy". A shorter block cannot cause a false drop: the server pings every 15 s, so silence is at
  most about 15 s plus the block, which is under 45 s. The setImmediate confirmation covers the rest. Under CI load a
  late tick only causes one harmless probe ping.
- **Repeated blocks:** each late tick starts a new probe. A dead server is dropped at the first free tick that finds
  nothing since the latest probe, so blocked time is never counted. If the loop is blocked continuously, nothing can
  be checked anyway. Detection then resumes as soon as there is one free period.
- **Real silent server, free loop** (AC2): ticks are on time, `now - lastRx >= livenessMs`, the setImmediate confirms,
  then `terminate()`, then `onClose`, then `backoffDelay` and a reconnect, exactly as today. This adds one loop turn
  (microseconds).
- **Dead server across a block:** the drop comes at most one check period (15 s) after the block ends. This meets the
  constraint of no more than one extra short check window.
- Do not change `hbTimer`, the welcome timer, the stall watchdog, `onClose` or `backoffDelay`.
- Do not touch `apps/runner/src/graph/**` (GWP-680).

### Tests

**New file `apps/runner/test/liveness.test.ts`**, using a fake `ws` and fake timers. The repo already uses `vi.mock`
and `vi.useFakeTimers` in runner tests.

- Mock `ws` with `vi.mock('ws', ...)`, using `vi.hoisted` to keep a list of created instances. The `FakeWs` class
  extends `EventEmitter`. It needs the statics `CONNECTING = 0`, `OPEN = 1`, `CLOSING = 2` and `CLOSED = 3`, a
  `readyState` field, and the methods `send` (records frames), `ping` (counts calls), `terminate()` and
  `close(code)`. `terminate()` and `close(code)` set `readyState = CLOSED` and emit `close` with `(code, Buffer)`.
- Call `vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })` so
  `setImmediate` stays real. A test then advances the clock, emits frames, and flushes the real immediates with
  `await new Promise((r) => setImmediate(r))`.
- **Simulate a blocked event loop** with `vi.setSystemTime(Date.now() + blockMs)` followed by
  `vi.advanceTimersByTime(checkMs)`. Fake-timers' `setSystemTime` moves `Date.now()` but shifts every pending timer by
  the same amount. The next tick therefore runs on schedule in fake-timer terms while `Date.now()` has jumped. That is
  exactly what a blocked loop looks like to the client. I checked this in the bundled fake-timers source of vitest
  4.1.12.
- Helper `ready()`: `client.start()`, then take instance 0, set `readyState = OPEN`, `emit('open')`, flush microtasks
  (`await vi.advanceTimersByTimeAsync(0)`), then `emit('message', Buffer.from(JSON.stringify(makeEnvelope('welcome',
  {..., heartbeatSec: 15})))`. Use the default `livenessMs` (45 s) so the real values are tested. Use a `logged()`
  recorder like the one in `reconnect.test.ts`.

Cases:

1. **AC1, a block longer than the window while the server keeps sending:** after `ready()`, run
   `setSystemTime(+60_000)` and `advanceTimersByTime(15_000)`. Then emit two queued server frames (for example a
   `ping` and a valid server `message` frame), flush immediates, and advance another 15 s and 30 s. Expect
   `terminate` never called, `isReady === true`, the client's `message` event received the queued frame, and
   `ping` sent by the probe.
2. **Probe unanswered:** a block as in case 1, then no frames. Advance 15 s. Expect exactly one `terminate` and a log
   line `... after the runner was busy; dropping the connection`. Also check that the drop does not come more than one
   check period after the block.
3. **AC2, a silent server with a free loop:** after `ready()`, advance in 15 s steps with no frames. After 45 s, flush
   immediates. Expect `terminate`, then `disconnected`, a log line
   `nothing received from the server for 45000 ms; dropping the connection`,
   `disconnected (code ...); reconnecting in X ms` with `X` within `backoffDelay(0, backoff)` bounds (use a fixed
   `random`), and, after advancing by X, a second `FakeWs` instance (the reconnect).
4. **Requirement 1, frames queued at the deadline:** with a free loop, advance to the 45 s tick. Synchronously after
   the advance, emit a `pong` before flushing immediates. Expect no `terminate`. This shows the decision waits for
   frames that were already read.
5. **AC3, the busy log:** in case 1, exactly one line matches `/the runner was busy for 6\d{4} ms/`, and no line
   contains `dropping the connection`.

**Regression in `reconnect.test.ts` (real socket, real timers):** "a blocked event loop does not drop a healthy
connection". Use `FakeServer.start({ heartbeatSec: 1 })` and `livenessMs: 1500` (so `checkMs` is 500). Wait for
ready. Call `server.send(<a valid server frame>)`, then busy-wait synchronously for 2,500 ms (`while (Date.now() <
end) {}`). Then wait about 1.5 s. Expect `server.connections === 1`, `client.isReady`, the frame received through
`message`, and a busy log line. The current code drops in this test (the timers phase runs before the read), so it
reproduces the incident end to end.

**Existing tests (AC4):** the whole `reconnect.test.ts` must still pass: welcome, heartbeats, reconnect, outbox, the
silent-connection drop, the healthy-connection test, backoff and stall. Baseline on the base commit: 18/18 pass
(`pnpm --dir apps/runner exec vitest run test/reconnect.test.ts`, about 37 s).

### Acceptance criteria and where the design meets them

| AC | Design | Test |
|---|---|---|
| A block longer than the window while the server keeps sending: no drop, queued frames processed | Late-tick busy branch (no drop, probe), setImmediate confirmation | liveness case 1 and the real-socket regression |
| A silent server with a free loop still drops after the window and reconnects with backoff | Unchanged normal path plus one setImmediate; `onClose` and `backoffDelay` untouched | liveness case 3; existing "goes silent" test |
| The busy log says N ms and does not say "dropping the connection" | One `warn` line in the busy branch | liveness case 5 and the real-socket regression |
| Existing RunnerClient tests pass | No change to the welcome or backoff paths, intervals or constants | `reconnect.test.ts` unchanged |

### Risks

- **The fake `ws` must match the API the client uses.** That is `on`, `once`, `send`, `ping`, `terminate`, `close`,
  `readyState`, the statics, and the `unexpected-response` and `error` events. Keep the fake small, but emit `close`
  from `terminate()` or `onClose` will not run.
- **A tick that runs early by a millisecond under fake timers.** The design measures lateness, not earliness, and the
  threshold is a whole period, so this is safe.
- **The server's reaper can still close a runner blocked for more than about 30 to 45 s** (see Findings). This is
  expected and recovered by reconnect. GWP-680 removes the long block.
- **Log volume:** at most one busy line per late tick, which is rare.

## Follow-ups (not in this card)

- **The server reaper** (`apps/server/src/dispatcher/reaper.ts`) has the same shape if the server's own loop stalls. It
  also ignores WS pongs and other frames as proof of life: only `heartbeat` refreshes `last_seen_at`. A follow-up
  could measure the reaper's own lateness and skip one round when it was late.
- **The runner's welcome timer** (`client.ts`, the `open` handler) has the same pattern on a smaller scale. A block of
  30 s or more between `open` and `welcome` terminates a socket whose `welcome` is already queued. A setImmediate
  confirmation there would be a three-line change.
