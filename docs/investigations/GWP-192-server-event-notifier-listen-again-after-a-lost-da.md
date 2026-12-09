# Server event notifier: LISTEN again after a lost database connection

## Question

`Notifier` (`apps/server/src/eventstore/notifier.ts`) holds one dedicated `pg.Client` with `LISTEN aom_events` plus a
5 s safety poll. When that connection is lost, nothing reconnects: events reach subscribers only through the poll, up
to 5 s late, for the rest of the process life. How should the notifier reconnect, without losing or duplicating
events, without log floods, and without leaving work running after shutdown?

## Findings

1. **Today's code** (`notifier.ts:29-39`): `start()` reads `maxSeq()`, creates the client, attaches
   `error -> onError` and `notification -> kick()`, connects, runs `LISTEN aom_events`, then starts
   `setInterval(kick, pollMs)` (unref'd). There is no `end` handler and no reconnect. `stop()` sets `stopped`, clears
   the interval, awaits the current drain and ends the client.
2. **Delivery does not use the LISTEN client.** `drain()` reads through `store.readAll()` / `store.dispatch()`,
   which use the pool. The LISTEN client is only a wake-up signal. So the cursor `lastSeq` and the serialized
   `kick()`/`drain()` (one drain at a time, `again` flag for a re-run) are already the single source of truth for
   what was delivered. A reconnect only needs to call `kick()` once afterwards; it must not touch `lastSeq`.
   Exactly-once and order across a reconnect then follow from the existing code.
3. **How pg 8.23.1 reports a lost connection** (`node_modules/pg/lib/client.js`):
   - `pg_terminate_backend` sends a FATAL `57P01` error to an idle client: the client emits `error`, then the socket
     closes and it emits `end` (on `process.nextTick`). **Both fire for one loss.**
   - A plain socket close emits `error` ("Connection terminated unexpectedly") and then `end`.
   - `client.end()` called by us also emits `end`. So an `end` handler fires on our own stop and when we discard a
     failed attempt: it must ignore clients that are not the current one.
   - A failed `connect()` rejects the promise (no `error` event while a connect callback is pending), but the
     client may still emit `end` afterwards.
   - `client.end()` on an already-ended or never-connected client resolves immediately; on a connecting client it
     destroys the socket, which makes the pending `connect()` reject. That is how `stop()` can abort an attempt in
     flight.
   - An unhandled `error` event on an `EventEmitter` crashes the process, so every client we create must have an
     `error` listener from the start.
   - `client.processID` exists at runtime but is not in `@types/pg`; use `SELECT pg_backend_pid()` instead.
4. **Silent network loss.** Without TCP keep-alive a half-open connection (network drop with no RST) never emits
   anything. `pg.ClientConfig` supports `keepAlive` and `keepAliveInitialDelayMillis` (typed). Turning it on makes such
   a loss eventually surface as an `error`/`end` (timing depends on the OS keep-alive probes). Polling covers the gap.
5. **Construction.** Only two places build a `Notifier`: `apps/server/src/app.ts:429` (with
   `onError = app.log.error(..., 'notifier error')`) and `apps/server/test/eventstore.test.ts:131`. Every other user
   (about 11 test files, e2e helpers, `context.ts`) only calls `start/stop/flush/kick/cursor`. Adding an optional
   fifth constructor argument keeps the API stable.
6. **Tests.** All `apps/server` vitest suites run against Postgres (`test/global-setup.ts` creates `aom_test[_<id>]`,
   files run one at a time). `pg_terminate_backend` is allowed on backends of the same role, so the test role can
   terminate the notifier's backend.

## Options

### A. Reconnect loop inside `Notifier` with a bounded exponential back-off (recommended)

On `error`/`end` of the current client: drop it, log the loss once, schedule one reconnect attempt after a delay
that doubles from 250 ms to a cap of 5 s. Each attempt creates a fresh client, connects, `LISTEN`s, and on success
becomes the current client, logs the recovery once and calls `kick()`. The 5 s poll keeps running throughout.

- Small (one file, about 80-100 changed lines plus tests), no dependency, no schema change.
- Exactly-once and ordering are untouched because only `kick()` is called.

### B. Use a `pg.Pool` with `max: 1` for the LISTEN connection

A pool replaces dead clients, but LISTEN is per session: after a replacement someone still has to notice the loss and
issue `LISTEN` again, and pool clients are released and recycled (idle timeout), which loses the subscription
silently. It adds complexity without removing the reconnect logic. Rejected.

### C. A third-party helper (`pg-listen`, `pg-pubsub`)

Does exactly this, but the card forbids a new runtime dependency. Rejected.

### D. Lower the poll interval instead

Hides the problem (higher DB load for every instance, still latency) and does not meet the "under 1 s after
reconnect" criterion. Rejected.

## Recommendation and design

Option A, in `apps/server/src/eventstore/notifier.ts`.

### API (backward compatible)

```ts
export type NotifierStatus =
  | { kind: 'lost'; err?: unknown }                         // once per loss
  | { kind: 'reconnected'; attempts: number; downMs: number }; // once per recovery

export interface NotifierOptions {
  /** First reconnect delay; doubles per failed attempt. Default 250 ms. */
  reconnectMinMs?: number;
  /** Cap of the reconnect delay. Default 5000 ms. */
  reconnectMaxMs?: number;
  /** Loss and recovery of the LISTEN connection (logging). Never called per failed retry. */
  onStatus?: (s: NotifierStatus) => void;
}

constructor(
  connectionString: string,
  store: PgEventStore,
  onError: (err: unknown) => void = () => {},
  pollMs = 5000,
  private readonly opts: NotifierOptions = {},
)

/** Backend pid of the current LISTEN connection, null while disconnected (tests, diagnostics). */
get listenPid(): number | null
```

Nothing else in the public API changes.

### State

```ts
private client: pg.Client | null = null;       // current, listening client
private pending: pg.Client | null = null;      // client of the attempt in flight (start or reconnect)
private pid: number | null = null;
private retryTimer: NodeJS.Timeout | null = null;
private reconnecting: Promise<void> | null = null; // the attempt in flight
private attempts = 0;                          // failed attempts since the loss
private downSince = 0;
```

### Sketch

```ts
async start(): Promise<void> {
  this.lastSeq = await this.store.maxSeq();
  await this.listen();            // first connect still throws: boot fails fast, as today
  this.timer = setInterval(() => this.kick(), this.pollMs);
  this.timer.unref();
}

/** Connects a fresh client and LISTENs. Becomes current only on success and only when not stopped. */
private async listen(): Promise<void> {
  const client = new pg.Client({
    connectionString: this.connectionString,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    connectionTimeoutMillis: 10_000,   // an unreachable host must not hang an attempt for minutes
  });
  client.on('error', (e) => this.lost(client, e));   // always attached: an unhandled 'error' crashes
  client.on('end', () => this.lost(client));
  client.on('notification', () => this.kick());
  this.pending = client;
  try {
    await client.connect();
    await client.query('LISTEN aom_events');
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    if (this.stopped) throw new Error('notifier stopped');
    this.client = client;
    this.pid = rows[0]?.pid ?? null;
  } catch (err) {
    client.end().catch(() => {});
    throw err;
  } finally {
    if (this.pending === client) this.pending = null;
  }
}

/** error and end both arrive for one loss; only the first for the current client counts. */
private lost(client: pg.Client, err?: unknown): void {
  if (client !== this.client) return;   // stale, discarded attempt, or our own end()
  this.client = null;
  this.pid = null;
  client.end().catch(() => {});
  if (this.stopped) return;
  this.downSince = Date.now();
  this.attempts = 0;
  this.opts.onStatus?.({ kind: 'lost', err });
  this.scheduleReconnect();
}

private scheduleReconnect(): void {
  if (this.stopped || this.retryTimer || this.reconnecting) return;   // one loop at a time
  const min = this.opts.reconnectMinMs ?? 250;
  const max = this.opts.reconnectMaxMs ?? 5000;
  const delay = Math.min(max, min * 2 ** Math.min(this.attempts, 16));  // bounded exponent, no overflow
  this.retryTimer = setTimeout(() => {
    this.retryTimer = null;
    this.reconnecting = this.listen().then(
      () => {
        this.reconnecting = null;
        // lost again between listen() resolving and this callback: lost() skipped scheduling because an
        // attempt was still marked in flight, so schedule here instead of reporting a recovery
        if (!this.client) return this.scheduleReconnect();
        this.opts.onStatus?.({ kind: 'reconnected', attempts: this.attempts + 1, downMs: Date.now() - this.downSince });
        this.attempts = 0;
        this.kick();               // catch up on everything written while down
      },
      () => {
        this.reconnecting = null;  // failed retry: no log, just back off
        this.attempts++;
        this.scheduleReconnect();
      },
    );
  }, delay);
  this.retryTimer.unref();
}

async stop(): Promise<void> {
  this.stopped = true;
  if (this.timer) clearInterval(this.timer);
  if (this.retryTimer) clearTimeout(this.retryTimer);
  this.retryTimer = null;
  this.pending?.end().catch(() => {});        // aborts a connect in flight
  await this.reconnecting?.catch(() => {});
  await this.idle.catch(() => {});
  const client = this.client;
  this.client = null;
  this.pid = null;
  if (client) await client.end().catch(() => {});
}
```

Notes for the builder:

- In the success branch of `scheduleReconnect`, `listen()` throws when `stopped` became true mid-attempt, so the
  failure branch runs; it calls `scheduleReconnect()`, which returns at once because `stopped` is set. No client is
  ever made current after `stop()`.
- The `lost()` identity check makes the second event of a pair (`error` then `end`), the `end` caused by our own
  `client.end()`, and events from a discarded failed attempt all no-ops. That is the "one reconnect loop" guard,
  together with the `retryTimer`/`reconnecting` check.
- Do not reset `lastSeq` and do not call `drain()` directly; call `kick()`. The existing `running`/`again` logic
  serializes the post-reconnect drain with the poll and with notifications.
- `kick()` after `stop()` already returns early. The poll interval keeps running during the outage unchanged.
- First connect: `start()` keeps throwing when the first connect or `LISTEN` fails. The server cannot work without
  the database at boot (migrations and the pool fail too), and a supervisor restart is the right answer there. Only
  a loss after a successful start triggers the reconnect loop. If `start()` fails, nothing is scheduled.
- Drain errors while the database is unreachable still go to `onError` once per poll (every 5 s), as today. That is
  not the reconnect loop and is left unchanged; failed reconnect attempts themselves never log.
- Delay sequence with defaults: 250, 500, 1000, 2000, 4000, 5000, 5000, ... ms. No jitter needed (one LISTEN
  connection per server instance).

### `apps/server/src/app.ts:429`

```ts
const notifier = new Notifier(config.databaseUrl, store, (err) => app.log.error({ err }, 'notifier error'), 5000, {
  onStatus: (s) =>
    s.kind === 'lost'
      ? app.log.warn({ err: s.err }, 'notifier: LISTEN connection lost, reconnecting (polling every 5 s meanwhile)')
      : app.log.info({ attempts: s.attempts, downMs: s.downMs }, 'notifier: LISTEN connection restored'),
});
```

`start()` at `app.ts:884` and `stop()` at `app.ts:920` stay as they are.

### `docs/ARCHITECTURE.md` section 3.4

Add one sentence: when the LISTEN connection is lost, the notifier reconnects with a back-off (250 ms doubling to
5 s), issues `LISTEN` again and drains once; the 5 s poll delivers in the meantime; `lastSeq` is never reset, so
nothing is lost or delivered twice.

### Tests (`apps/server/test/eventstore.test.ts`, new `describe('notifier reconnect')`)

Each case builds its own `PgEventStore` and `Notifier` after `resetDb` (the existing `subscribe` block shares one
store across cases; do not add subscribers to it), collects `onStatus` events in an array, and stops the notifier in
a `finally`/`afterEach`. Use small back-off values (`reconnectMinMs: 20, reconnectMaxMs: 200`) and a large
`pollMs` (for example 60 000) where the test must prove push delivery, not polling.

For the outage cases, put a small TCP proxy (`node:net`, test-only, in the test file or `test/helpers/`) between the
notifier and Postgres: the notifier gets the proxy URL (`TEST_DB_URL` with host/port swapped), the store's pool stays
on the real database. The proxy has `down()` (destroy every piped socket and destroy each new incoming socket at
once: connect attempts fail fast), `up()` and an `accepted` counter. This simulates an unreachable database without
touching the shared Postgres server or adding product test hooks.

1. **Terminate and push again (AC1).** `pollMs: 60_000`. Start, `SELECT pg_terminate_backend($1)` with
   `notifier.listenPid`, wait until `onStatus` has a `reconnected` entry (poll with a short timeout), append one
   event, assert the subscriber sees it in under 1000 ms. Assert exactly one `lost` and one `reconnected`.
2. **Exactly once across the outage (AC2).** Via the proxy, `pollMs: 60_000`: start, `down()`, append 10 events,
   wait for at least two failed attempts (`accepted` grows), `up()`, wait for `reconnected`, append 5 more, `flush()`.
   Assert the subscriber saw all 15 seqs, strictly increasing, no duplicates. Optional variant with `pollMs: 100`:
   events arrive during the outage through the poll and still exactly once after the reconnect drain.
3. **Back-off and recovery (AC3).** Via the proxy: `down()` for about 1 s with `reconnectMinMs: 20,
   reconnectMaxMs: 200`; assert several attempts (`accepted` > 2) but bounded (for example < 20 in 1 s, so no tight
   loop), exactly one `lost` and no further status entries while down; `up()`, assert `reconnected` and push
   delivery of a new event, without restarting anything.
4. **Stop during retry (AC4).** Via the proxy: `down()`, wait for one failed attempt, `await notifier.stop()`
   (assert it resolves within, say, 1 s), record `accepted`, wait longer than `reconnectMaxMs` x 3, assert
   `accepted` did not grow and `listenPid` is null. Also `up()` after stop and assert no connection arrives.
   Close the proxy server in `afterEach`.
5. **Existing cases (AC5).** The existing `subscribe` case and every other suite using `createTestApp` must still
   pass unchanged.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| Kill LISTEN backend, then a new event arrives under 1 s | `lost()` + `scheduleReconnect()` (first retry after 250 ms) + `listen()`; `listenPid` for the test; test 1 |
| Events appended while down delivered exactly once | `lastSeq` untouched, `kick()` after reconnect, serialized drain; test 2 |
| Unreachable DB: back-off, keep polling, recover without restart | bounded doubling 250 ms .. 5 s, poll interval untouched, `connectionTimeoutMillis`; test 3 |
| Stop cancels a pending reconnect, no open handles | `stop()` clears `retryTimer`, ends `pending`, awaits `reconnecting`; timers unref'd; test 4 |
| Existing tests pass | constructor and public API stay compatible (optional 5th argument, one new getter) |
| Each loss / reconnect logged once | `onStatus` called once in `lost()` and once on success; failed retries never log; `app.ts` wiring |

## Risks

- **Double handling of one loss**: covered by the identity check in `lost()` and the `retryTimer`/`reconnecting`
  guard.
- **Stop racing an attempt**: `listen()` re-checks `stopped` after connecting and discards the client; `stop()` ends
  the pending client so the attempt cannot hang the shutdown.
- **Hanging connect to an unreachable host**: `connectionTimeoutMillis: 10_000` bounds each attempt.
- **Test flakiness**: the timing assertion (under 1 s) is measured only after `reconnected` was observed, so the
  back-off delay does not count; use generous wait helpers for the status events.
- **Size**: one source file (about 100 lines), a few lines in `app.ts` and the architecture doc, plus about 150 lines
  of tests. Not large.
