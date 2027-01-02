# GWP-695 Server reaper: a stalled server loop must not close a live runner; a pong counts as a sign of life

## Question

`Reaper.markStalePresence` (`apps/server/src/dispatcher/reaper.ts`) closes a runner with 4408 when
`workstations.last_seen_at` is older than 45 s. Only `hello` and `heartbeat` write that column. Two things go wrong:

1. When the server's own event loop stalls, the reaper's timer can fire before the heartbeat frames that already wait
   in the runner sockets are read and handled, so a live runner is closed for silence that was the server's.
2. The server pings every 15 s (`PING_MS` in `gateway.ts`), but a WebSocket pong is never looked at.

How do we fix both, reusing the GWP-681 pattern, without raising the 45 s limit, changing 4408, adding unthrottled DB
writes or changing the other sweeps?

## Findings

### Where the liveness time comes from today

- `RunnerHandlers.hello()` (`handlers.ts` ~1461) and `RunnerHandlers.heartbeat()` (`handlers.ts` ~1827) run
  `UPDATE workstations SET last_seen_at=$now`. Nothing else refreshes it.
- Frames are handled strictly in order on a per-connection promise chain (`gateway.ts` `onConnection`, `chain =
  chain.then(...)`). A heartbeat frame is *received* (the socket `'message'` event, synchronous, no permessage-deflate
  on the server) long before its `UPDATE` completes: it waits behind earlier frames on the chain and then on a pool
  connection.
- `socket.ping()` runs every 15 s; there is no `'pong'` listener.
- `RunnerConn` (`registry.ts`) already keeps in-memory-only state (`reportedAt`, `busyUntil`, `disk`, ...).
- `last_seen_at > now - 45 s` is also the "online" rule for the dispatcher and every view (`ONLINE_WINDOW_MS` in
  `dispatcher/candidates.ts`, and 45 s copies in `questions.ts`, `devops.ts`, `bottleneck.ts`, `consultations.ts`,
  `queries/interests.ts`). A runner kept open only by an in-memory pong time while its column goes stale would be
  "connected but offline" everywhere else.

### Why the reaper is fooled after a stall

The reaper's `setInterval` callback runs in the *timers* phase. Data that arrived in the kernel while the loop was
blocked is read in the *poll* phase of the same loop iteration, which comes after. The reaper then issues its `SELECT`
right away; the heartbeat's `UPDATE` is issued later (after the chain and the pool), so the `SELECT` can see the old
`last_seen_at` and close a runner whose heartbeat is already in memory. A `setImmediate` scheduled from the timers phase
runs in the *check* phase, after poll: one turn is enough for the queued frames to be read. But reading them only
helps if the reaper looks at something that is set the moment a frame is read, not at the DB column written later.

### The GWP-681 pattern (runner side, not merged yet)

GWP-681 (`apps/runner/src/connection/client.ts`, branch `guildwise/gwp-681-runner-the-liveness-check-must-not-drop`)
adds, inline in `RunnerClient`:

- `livenessTickAt`: each check measures `lateMs = now - (livenessTickAt + checkMs)`; `lateMs >= checkMs` (at least one
  whole period late) means "my own loop was blocked".
- `confirmSilence(...)`: the drop is decided inside `setImmediate`, so frames already in the socket are read first; it
  drops only if nothing arrived after the cut-off.
- "Any frame, ack or pong counts as proof of life" (`lastRx`).

It introduces **no shared helper** (private methods of `RunnerClient`, and the server cannot import runner code), so
this card reuses the pattern, with the same lateness rule and the same one-turn deferral, not a function.

## Options

| | Liveness source for the reaper | Pong handling | Verdict |
|---|---|---|---|
| A | DB column only; after a late tick wait for the chain to drain | throttled DB write per pong | Rejected: waiting for the chain is unbounded (a slow handler holds it), breaking "at most one check later". |
| B | In-memory `aliveAt` on `RunnerConn`, set synchronously on every received frame and on pong; reaper keeps its SQL as the candidate list and skips a candidate whose `aliveAt` is fresh | in memory only | Meets the reaper ACs, but a pong-only runner stays open while its column goes stale: "connected but offline" for the dispatcher and all views. |
| **C** | As B | As B, **plus** a throttled `last_seen_at` refresh (at most once per 20 s per connection, and only when no `hello`/`heartbeat` wrote it within 20 s) | **Recommended.** Same reaper behaviour as B, and presence stays consistent. Under normal traffic (heartbeat every 15 s) it adds zero writes. |

Why "any frame" and not "heartbeat only": a frame that arrived proves the socket and the runner's loop are alive
(this is what GWP-681 does on the runner and what WebSocket keep-alive conventions assume). Detecting the heartbeat
type before parsing would need a substring sniff of the raw text. The heartbeat still owns the lease refresh and the
lost-shift checks; only the presence time is shared.

## Design (option C)

### 1. `apps/server/src/runner-gateway/registry.ts`: two in-memory fields on `RunnerConn`

```ts
/**
 * Last sign of life from this socket (epoch ms of `ctx.clock`; in memory only): any frame received or a WebSocket pong.
 * Set when the frame is read, before its handler runs, so the reaper sees frames that wait on the chain.
 */
aliveAt?: number;
/** When this connection last wrote `workstations.last_seen_at` (hello, heartbeat or a sign of life; epoch ms). */
seenWrittenAt?: number;
```

Initialise `aliveAt: ctx.clock.now().getTime()` where the conn is built in `RunnerGateway.authenticate`
(`gateway.ts` ~405; the socket just opened). Leave `seenWrittenAt` unset there.

### 2. `apps/server/src/runner-gateway/gateway.ts`: record signs of life

```ts
/** A sign of life refreshes `last_seen_at` at most this often (heartbeats every 15 s normally do it themselves). */
const ALIVE_WRITE_MS = 20_000;
```

In `onConnection`:

- First line of the `'message'` listener, **before** the `relayAnswer`/`probeAnswer`/... fast paths (they return
  early): `if (live) this.noteAlive(live);`
- New listener next to `'close'`/`'error'`:
  `socket.on('pong', () => { const c = conn as RunnerConn | null; if (c) this.noteAlive(c); });`

New private method:

```ts
/**
 * A frame or a pong from the runner: it is alive now (the reaper reads `aliveAt`). Also keeps `last_seen_at` fresh for
 * the "online" views when no heartbeat wrote it lately, at most once per ALIVE_WRITE_MS, and only after `hello` (an
 * unproven socket never refreshes presence).
 */
private noteAlive(conn: RunnerConn): void {
  const now = this.ctx.clock.now().getTime();
  conn.aliveAt = now;
  if (!conn.helloAt || now - (conn.seenWrittenAt ?? 0) < ALIVE_WRITE_MS) return;
  conn.seenWrittenAt = now;
  void exec(
    this.ctx.pool,
    'UPDATE workstations SET last_seen_at=GREATEST(last_seen_at, $2) WHERE id=$1',
    [conn.workstationId, new Date(now)],
  ).catch((err) => this.ctx.log.debug({ err }, 'could not refresh last_seen_at'));
}
```

Notes: `GREATEST` ignores NULL in Postgres and never moves the column backwards if it races the heartbeat's own
`UPDATE`. `helloAt` is set only in `hello()`, which runs only after the signed-release check passed, so a refused or
unproven socket never refreshes presence. `exec` comes from `../db/sql.ts` (already used by `handlers.ts`).

### 3. `apps/server/src/runner-gateway/handlers.ts`: note the writes that already happen

- `hello()`: after its `UPDATE workstations ... last_seen_at=$6 ...`, set `conn.seenWrittenAt = now.getTime()`.
- `heartbeat()`: after `UPDATE workstations SET last_seen_at=$2`, set `conn.seenWrittenAt = now.getTime()`.

This is what keeps `noteAlive` from writing while heartbeats flow (heartbeat every 15 s < 20 s).

### 4. `apps/server/src/dispatcher/reaper.ts`: measure lateness, defer one turn, read memory

```ts
private intervalMs = 10_000;
/** When the timer last fired (ctx.clock ms): the next run measures how late it is (a blocked event loop). */
private tickAt = 0;

start(intervalMs = 10_000): void {
  this.intervalMs = intervalMs;
  this.tickAt = this.ctx.clock.now().getTime();
  this.timer = setInterval(() => {
    this.tick().catch((err) => this.ctx.log.error({ err }, 'reaper failed'));
  }, intervalMs);
  this.timer.unref();
}

/** One timer run: measures how late it fired and passes that to the stale-presence check. */
tick(): Promise<void> {
  const now = this.ctx.clock.now().getTime();
  const lateMs = this.tickAt ? now - (this.tickAt + this.intervalMs) : 0;
  this.tickAt = now;
  return this.run({ lateMs });
}

run(opts: { lateMs?: number } = {}): Promise<void> {
  const next = this.running.then(async () => {
    await this.markStalePresence(opts.lateMs ?? 0);
    // ... every other sweep exactly as today, same order
```

`markStalePresence(lateMs)`:

```ts
const { ctx } = this;
if (lateMs >= this.intervalMs) {
  // Same rule as the runner (GWP-681): at least one whole period late means our own loop was blocked. Decide after one
  // turn, so frames that already wait in the runner sockets are read (and set aliveAt) first.
  ctx.log.warn({ lateMs }, 'the reaper ran late (server event loop blocked); reading runner frames before the stale check');
  await new Promise<void>((resolve) => setImmediate(resolve));
}
const cutoff = ctx.clock.now().getTime() - STALE_HEARTBEAT_MS;
const stale = await rows(ctx.pool, /* same SQL as today */, [new Date(cutoff)]);
for (const w of stale) {
  const conn = ctx.services.runners.get(w.id);
  // Heard from in memory (a frame whose handler has not written yet, or a pong): alive, not stale.
  if (conn && conn.socket.readyState === 1 && (conn.aliveAt ?? 0) >= cutoff) continue;
  ctx.services.runners.close(w.id, 4408, 'heartbeat timeout');
  await ctx.store.append([/* WorkstationDisconnected, unchanged */]);
}
```

- `cutoff` is computed **after** the deferral, from the same clock, so the in-memory comparison and the SQL use one
  cut-off. The in-memory check runs after the `SELECT` returns, i.e. even later than the deferral: anything read in
  between counts.
- A workstation with no conn in this process (server restart, connection already gone) is closed/marked exactly as
  today.
- `run()` without options (the test-clock endpoint in `app.ts` ~889, every existing test) behaves as today, except that
  a fresh in-memory sign of life now also spares a runner.

### 5. Docs: `docs/ARCHITECTURE.md`

- Section 8.3 heading says "every 60 s"; the code is 10 s. Fix it and add a "Stale presence" paragraph: 45 s with no
  frame and no pong (in memory) and a stale `last_seen_at` -> 4408 + `WorkstationDisconnected`; a reaper run at least
  one interval late (server loop blocked) decides after one turn of the loop; a sign of life refreshes `last_seen_at`
  at most every 20 s when no heartbeat did.
- The Presence line (~1790) is also edited by GWP-681. Add the server sentence as a separate sentence/paragraph after
  that line's final GWP-681 text rather than rewriting the line.

## Behaviour against the constraints

- **45 s and 4408**: unchanged constants and close call.
- **A dead runner closes at most one check later**: no extra check is ever waited for. A silent runner is closed on the
  same check as today; the only added delay is one `setImmediate` turn on a late tick. The deferral is once per check,
  never repeated.
- **No unthrottled DB write per pong**: at most one `UPDATE` per 20 s per connection, and none while heartbeats arrive.
  An unsolicited pong flood cannot raise it.
- **Other sweeps**: same order, same code. On a late tick they start one loop turn (well under 1 ms) later; on an
  on-time tick nothing changes.
- **apps/runner**: untouched.

## Risks

- **Any frame counts**: a runner that sends other frames but no heartbeats is no longer reaped (its column is still
  refreshed via the throttled write). That's intended: the socket is alive. Leases still expire on the heartbeat-only
  `lease_expires_at`, so lost-shift handling is unchanged.
- **Tests that advance the clock and then send a frame, expecting a 4408 close**: none found (the only 4408 assertion
  is `lease-reaper.test.ts` "marks a workstation disconnected after 45 s", which sends nothing after the advance). The
  lease-expiry test in `runner-gateway.test.ts` sends no frame between its advances either. The tester should still
  run the full server suite.
- **Multi-instance servers**: the in-memory check only spares a conn held by the reaper's own process; other
  workstations behave as today.
- Ordering: GWP-681 is not merged yet. There is no code dependency (no shared helper), but the card asks for it to go
  first and both edit the ARCHITECTURE Presence line, so the card is blocked on GWP-681.

## Tests (new `apps/server/test/runner-liveness-reaper.test.ts`, same harness as `lease-reaper.test.ts`)

Harness: `createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_TEST_CLOCK: 'true' } })`, `w.connectRunner()`,
`w.t.clock.advance/setOffset`, `q(...)`, `reaper = w.t.app.ctx.services.reaper`,
`conn = w.t.app.ctx.services.runners.all()[0]`. `FakeRunner.ws` is public, so a pong is `r.ws.pong()`: no helper change
is needed. Reset the clock offset and close the runner at the end of each test. To fire a tick the way the timer does
(timers phase, so that the following poll phase reads the socket), call it from a timer:
`await new Promise<void>((res, rej) => setTimeout(() => reaper.tick().then(res, rej), 0))`.

1. **Blocked server loop, heartbeat waiting -> stays open** (AC1). Connect; `await reaper.tick()` (primes `tickAt`);
   `clock.advance(46_000)` (the 46 s the loop was blocked); `r.heartbeat([])` (waits in the server socket); fire the
   tick from a timer (it is 36 s late, so it defers). Assert: `r.closed === null`, `connected` is still true, no
   `WorkstationDisconnected` event appended after the connect, `runners.get(id)` is still the conn.
2. **Pong only -> stays open** (AC2), on the in-memory path: connect at T0; `advance(19_000)`; `r.ws.pong()`;
   `await until(() => conn.aliveAt >= clock.now() - 1000)`; assert `last_seen_at` is unchanged (19 s < 20 s: throttled,
   no write); `advance(27_000)` (T0+46: the column is stale, the pong is 27 s old); `await reaper.run()`; assert not
   closed and `connected` true. Do **not** call `r.barrier()` in this test: it sends a frame, which also counts.
3. **Pong refreshes presence, throttled** (constraint): connect; `advance(30_000)`; `r.ws.pong()`; `until`
   `last_seen_at` >= T0+30 s; `advance(5_000)`; `r.ws.pong()`; `until` `aliveAt` moved; assert `last_seen_at` is still
   T0+30 s (one write, not two).
4. **Really silent -> 4408 on that check** (AC3). Connect; `await reaper.tick()`; `advance(46_000)`; fire the late tick
   from a timer; assert `(await r.waitClosed()).code === 4408` and `connected` false. Pair it with an on-time variant:
   `advance(46_000)`; `await reaper.run()` -> 4408 (the existing `lease-reaper.test.ts` test already covers this; keep
   it unchanged).
5. **Regression** (AC4, AC5): full `apps/server` suite (`lease-reaper.test.ts`, `runner-gateway.test.ts`,
   `devops-queue.test.ts`, `ceo-start-failures.test.ts`, `release-prep-shift.test.ts` all drive `reaper.run()`), plus
   `pnpm --filter` typecheck and Biome for the server. These suites need Postgres: they are integration tests for the
   tester, not for the build sandbox.

## Acceptance criteria -> design

| AC | Covered by |
|---|---|
| Blocked loop + queued heartbeat: not closed, not stale | §2 `noteAlive` on `'message'`, §4 late tick -> `setImmediate` -> in-memory check; test 1 |
| Pong-only runner within the limit: not closed | §2 `'pong'` listener, §4 in-memory check (and §2 throttled column refresh); tests 2, 3 |
| Really silent: 4408, no later than one check after today | §4: same check, at most one loop turn later; test 4 |
| Other sweeps unchanged | §4 `run()` keeps order and code; test 5 |
| 4408 and 45 s unchanged | §4 constants untouched; tests 4, 5 |
