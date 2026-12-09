# Server: error listeners and a bounded stop for standalone pg clients

Scope: `apps/server` only. Three parts:

- R1: `src/db/migrate.ts`, the migration-lock clients
- R2: `src/eventstore/notifier.ts`, `Notifier.stop()`
- R3: the 1000-event flake in `test/eventstore.test.ts`

pg is 8.23.1 (`apps/server/node_modules/pg`). Every pg behaviour below comes from reading that version's `lib/client.js` and `lib/connection.js`.

## Questions

1. Can a standalone `pg.Client` in `migrate.ts` crash the process? How should it log without hiding a failure?
2. Why can `Notifier.stop()` wait forever? What is the smallest safe way to put a bound on that wait?
3. What made the 1000-event test deliver 993 events once?

## Findings

### F1. The migration-lock clients have no 'error' listener

`migrate.ts` creates two standalone clients. The file has no other clients.

| Site | Lines | Lock |
|---|---|---|
| `migrate()` | `new pg.Client` at 61, `connect()` at 62 | `pg_advisory_lock(MIGRATION_LOCK_ID)`, session lock |
| `withPendingMigrations()` | `new pg.Client` at 123, `connect()` at 124 | `pg_advisory_xact_lock(MIGRATION_LOCK_ID)` |

pg 8.23 emits `'error'` on the client in two cases:

- **The backend is terminated while the client is idle** (`pg_terminate_backend`, server restart, network cut). The FATAL ErrorResponse reaches `_handleErrorMessage`. No query is active, so it calls `_handleErrorEvent`, which sets `_queryable = false` and emits `'error'`.
- **The backend dies during a query.** The query rejects. Then the socket closes and the `con.once('end')` handler calls `_handleErrorEvent(new Error('Connection terminated unexpectedly'))`, which emits `'error'` again.

With no listener, Node throws that `'error'` as an uncaught exception, so boot or the migration script crashes. With a listener, the process survives and the next query fails. `query()` checks `_queryable` and rejects with *"Client has encountered a connection error and is not queryable"*.

The existing error paths then turn that rejection into a failure:

- In `migrate()`, the per-file `ROLLBACK` or the `pg_advisory_unlock` in the `finally` rejects, so `migrate()` rejects. `client.end()` in the outer `finally` resolves at once (`_ended`), or destroys the dead socket (`!_queryable`).
- In `withPendingMigrations()`, the `ROLLBACK` in the `finally` rejects.

Callers already turn a rejection into a failure:

- `start.ts`: `startServer` rejects, so the server does not boot.
- The `migrate.ts` CLI: `.catch` → `exit(1)`.
- `orgs-migrate`, `ranking-migrate`, `restructure-migrate`: `catch` → `process.exitCode = 1`.
- `admin-create`, `superadmin-create`, `deploy-reset`, `blog-bundle-import`: a top-level `await` that rejects, so the exit code is 1.

So adding the listener is enough. Callers need no change.

`connectHeld` in `src/db/pool.ts` (from GWP-173) already does the same for pool checkouts: it logs the first error once, never rethrows, and the next query rejects. R1 copies that pattern for standalone clients and leaves `connectHeld` alone.

### F2. `stop()` can hang: pg 8.23 never settles `connect()` once `end()` was called during the handshake

`stop()` calls `this.pending.end()` and then waits, with no limit, for `this.attempt` (the `listen()` in flight).

In pg 8.23 (`client.js` lines 203–229), the client's `con.once('end')` handler does this:

```js
const error = this._ending ? new Error('Connection terminated') : new Error('Connection terminated unexpectedly')
...
if (!this._ending) {
  if (this._connecting && !this._connectionError) { this._connectionCallback(error) ... }
}
```

`client.end()` sets `_ending = true` first. Once that happens, a socket close during the handshake never calls `_connectionCallback`, so the `connect()` promise stays pending for good. `connectionTimeoutMillis` (10 s in the notifier) does not save it: the `'end'` handler clears that timer.

`connect()` only settles in two cases:

- the server finishes the handshake first (`readyForQuery`)
- an `'error'` reaches `_handleErrorEvent` while `_connecting` is set

The hang is easy to hit:

- **SCRAM authentication.** The server is waiting for the SASL response, reads the Terminate message instead and closes in silence.
- **An endpoint that accepts and never answers**, such as a proxy or load balancer during an outage. `end()` only half-closes; the socket stays open (and keeps the process alive) or closes with no error.

In both cases `listen()` never returns, `this.attempt` never settles and `stop()` (and so `app.close()`) waits forever.

There is a way to settle it. `connection.js` reports stream errors through `reportStreamError`, which drops only `ECONNRESET` and `EPIPE` while ending. So `client.connection.stream.destroy(new Error('...'))`, with an error that has no code:

1. emits `'error'` on the connection, then on the client
2. `_handleErrorEvent` sees `_connecting`, calls `_handleErrorWhileConnecting`, then `_connectionCallback(err)`
3. **`connect()` rejects**

That also closes the socket. `Client.connection` and `Connection.stream` are typed public members in `@types/pg`, so no cast is needed.

The other cases already settle:

- **No attempt in flight.** Nothing changes.
- **An attempt whose connect has finished and whose LISTEN or `SELECT pg_backend_pid()` is in flight.** `end()` with an active query calls `stream.destroy()`; on `'end'`, `_errorAllQueries` rejects that query.
- **The proxy-down case in the existing test.** The proxy destroys the socket at once, before `stop()`.

### F3. The 993/1000 result: the `flush()` cap is very unlikely to be the cause; a shared test database is the likely one

I could not rerun the test in this shift: the test Postgres on 127.0.0.1:5433 is not reachable from my sandbox (`ECONNREFUSED`). The numbers below must come from the builder (see "R3 procedure").

What I checked by reading the code:

- **`flush()` hitting its 100-iteration cap** (the planner's hypothesis). Each iteration awaits a full `drain()`. A drain reads in batches of 500 until a batch is short, so the first drain that starts after the 20 appenders finish delivers everything committed. `flush()` returns within 2–3 iterations. The cap is only reached if `drain()` fails on every iteration. `readAll` errors go to `onError`, which this test leaves as the no-op default, so such failures would be invisible. With a 30-connection pool, no `connectionTimeoutMillis`, and 20 appenders plus the notifier, pool waits queue and do not fail. **Unlikely.**
- **Commit order ≠ seq order, so a cursor skips a late commit.** `append()` takes `pg_advisory_xact_lock(APPEND_LOCK_ID)` before the INSERT that calls `nextval`. Postgres makes a commit visible (ProcArrayEndTransaction) before it releases the transaction's locks, so the next appender's seq is always committed after the previous one. The sequence has the default cache of 1. **No skip is possible in a single process.**
- **A cross-run TRUNCATE.** Unit runs without `AOM_TEST_RUN_ID` all share `aom_test`. `fileParallelism: false` only serialises files within one run. Any other run (another worktree's checks, a reviewer, a manual run) does `resetDb()` = `TRUNCATE … RESTART IDENTITY CASCADE` in its `beforeEach`. If that happens during this test, it deletes undelivered events and restarts `seq` at 1. Every later event then has `seq < lastSeq` and is never read, and `flush()` returns at once because `lastSeq >= maxSeq`. Result: fewer than 1000 delivered, and it passes on rerun. The ledger records exactly this kind of contention on `aom_test` ("failures come from other cloud cards testing at the same time"; random "deadlock detected" across files). **Most likely cause.** It belongs to the test environment, not to the notifier.

So R3 needs no product change. One small change to the test itself makes a future shortfall diagnosable (see the design below). Changing `flush()` to throw at the cap is **not** recommended in this card. `flush()` is called by about 15 test helpers and by `push/notifier.ts`, and some of those suites keep appending from reactors. Throwing there could turn today's silent stop into new failures far from this card.

## Options

### R1

| Option | Verdict |
|---|---|
| A. Inline `client.on('error', …)` at both sites | Works, but duplicates the code |
| **B. One local helper `lockClient(connectionString, opts)` that builds the client and attaches the listener before returning; both sites use it** | **Recommended**: one place, so a future third site cannot forget it |
| C. Reuse `connectHeld` | Not possible: it is for pool checkouts, and the card says not to touch it |

### R2

| Option | Verdict |
|---|---|
| **A. Keep `pending.end()`, race the attempt against a named timeout, and on timeout destroy the socket with an error and stop waiting** | **Recommended**: matches the card; graceful when the attempt settles in time; bounded otherwise |
| B. Destroy the pending socket at once in `stop()` instead of `end()` | Faster, but changes the current graceful path; the card asks for a bound, not a new stop strategy |
| C. Upgrade pg | Ruled out by the constraints |

## Design

### R1: `apps/server/src/db/migrate.ts`

Add an optional logger to `MigrateOptions` (for tests) and a helper. The default uses `console.error`, as `pool.ts` does. Boot runs migrations before `createApp`, so `app.log` does not exist yet, and `console` is what boot and the scripts already use.

```ts
export interface MigrateOptions {
  // ...existing fields
  /** Logs a failure of the migration-lock connection (default: console.error). The failing query still rejects. */
  onConnectionError?: (err: Error & { code?: string }) => void;
}

const defaultConnectionErrorLog = (err: Error & { code?: string }) =>
  console.error(
    `postgres: migration-lock connection failed: ${err.code ? `${err.code} ` : ''}${err.message}`,
  );

/**
 * A standalone client for the MIGRATION_LOCK_ID work. pg emits 'error' when the backend ends between or during
 * queries; without a listener that crashes the process. Log the first error once (the socket close emits a
 * second one) and never rethrow: the client is then not queryable, so the next query rejects and the caller fails
 * through its normal path.
 */
function lockClient(connectionString: string, opts: MigrateOptions): pg.Client {
  const client = new pg.Client({ connectionString });
  const log = opts.onConnectionError ?? defaultConnectionErrorLog;
  let logged = false;
  client.on('error', (err) => {
    if (logged) return;
    logged = true;
    try {
      log(err);
    } catch {
      // a failing logger must not become an unhandled error
    }
  });
  return client;
}
```

- Line 61: `const client = lockClient(connectionString, opts);`
- Line 123: `const client = lockClient(connectionString, opts);`

Leave the control flow alone:

- no retry and no reconnect
- no `.catch` on `ROLLBACK` or unlock
- lock calls and SQL unchanged

The original error may surface as "not queryable" rather than as the FATAL message. That is acceptable: the FATAL message is in the log, and the run still fails.

### R2: `apps/server/src/eventstore/notifier.ts`

```ts
/**
 * How long stop() waits for a reconnect attempt in flight. pg 8.23 never settles connect() once end() was called
 * during the handshake, so after this the attempt's socket is destroyed and stop() returns.
 */
export const STOP_ATTEMPT_TIMEOUT_MS = 2000;

async stop(): Promise<void> {
  this.stopped = true;
  if (this.timer) clearInterval(this.timer);
  if (this.retryTimer) clearTimeout(this.retryTimer);
  this.retryTimer = null;
  const pending = this.pending;
  if (pending) pending.end().catch(() => {});
  const attempt = this.attempt;
  if (attempt) {
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      attempt.then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), STOP_ATTEMPT_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    if (!settled) {
      // An error (not a bare close) makes the stuck connect() reject, and the socket closes now.
      const stuck = this.pending ?? pending;
      stuck?.connection.stream.destroy(new Error('notifier stopped'));
      if (this.pending === stuck) this.pending = null;
      this.attempt = null; // a second stop() must not wait again
    }
  }
  await this.idle.catch(() => {});
  // ...rest unchanged (end the current client)
}
```

In `listen()`, add one guard right after `await client.connect()`, so a connect that finishes after `stop()` never sends LISTEN:

```ts
await client.connect();
if (this.stopped) {
  client.end().catch(() => {});
  return;
}
await client.query('LISTEN aom_events');
```

(The `finally` already clears `this.pending`.)

What happens after the destroy:

- `connect()` rejects, so `listen()`'s `catch` calls `client.end()` (caught) and rethrows.
- `schedule()`'s `.catch` calls `this.schedule()`, which returns at once because `stopped` is set.
- The client's own `'error'` listener ignores the error (`this.client !== client`). It is registered before `connect()`, so nothing goes unhandled.

The rest of the stop path is already guarded:

- `kick()` returns when `stopped`, so no delivery.
- `schedule()` and the retry timer return when `stopped`, so no reconnect.
- The timer is unref'd and cleared on both branches, so it never keeps the process alive.

Do not touch `schedule()`, `lost()` or the back-off values.

2000 ms is the stated value: short enough not to be noticed at shutdown, and long enough for a healthy handshake (milliseconds) to finish.

### R3: `apps/server/test/eventstore.test.ts`, small diagnostics only

In the 1000-event test, pass an `onError` that collects errors into an array instead of the silent default (`new Notifier(TEST_DB_URL, store, (e) => errors.push(e))`). After `flush()`, before the length assertions, check two things:

- `errors` is empty
- `notifier.cursor === await store.maxSeq()`, and `SELECT count(*) FROM events` is 1000

With that, a future shortfall says whether events were deleted (a shared database), skipped (`cursor == max` but fewer seen) or not caught up (`flush` cap, with the error that caused it).

No change to `flush()`.

### R3 procedure (the builder records the result on the card)

Run with a database of its own, so the shared-DB cause is excluded. `global-setup.ts` creates and drops `aom_test_<id>`:

```
AOM_TEST_RUN_ID=gwp208flake npx vitest run test/eventstore.test.ts -t "1000 events"
```

Run it from `apps/server`, at least 20 times, one after another in the foreground, each with a `timeout`. Record the pass count, and the delivered count of any failure.

- **Every run passes:** record "N/N passed on an isolated DB; the 993 is attributed to a cross-run TRUNCATE on the shared aom_test (see report F3)". Optionally suggest on the backlog that local and manual unit runs always set `AOM_TEST_RUN_ID`. That is outside this card.
- **A shortfall reproduces:** use the new diagnostics to classify it. Fix it here only if it is small. Otherwise file a bug card with the diagnostics.

## Tests (unit/server suites against the test database)

### `test/migrate.test.ts`

1. **Every client has a listener before connect (AC1).** Use `vi.spyOn(pg.Client.prototype, 'connect')` with an implementation that records `this.listenerCount('error')` and then calls the original. Run `migrate(...)` and `withPendingMigrations(...)` on the test schema. Expect every recorded count to be ≥ 1. Exclude the suite's own module-level `client` (it connects in `beforeEach`), or install the spy after it has connected.
2. **Lock backend terminated between queries (AC2, AC3).**
   - Use a temporary dir with `0001_a.sql` and `0002_b.sql`, and pass `onConnectionError: (e) => logged.push(e)`.
   - Spy on `pg.Client.prototype.query`. On the first `'BEGIN'` sent by a client other than the suite's own `client` (by then the session advisory lock is held), first terminate that backend: `await client.query('SELECT pg_terminate_backend($1)', [(this as any).processID])`. Then wait for its `'end'` event, so the error has been delivered while no query is active. Then call the original `query`.
   - Expect: `migrate()` rejects, `logged.length === 1` with a terminate message, and nothing reaches vitest as an unhandled error.
   - Also expect that `schema_migrations` has no rows, and that `SELECT pg_try_advisory_lock(7300)` from the suite client returns true (then unlock it): the backend's death released the session lock.
   - Restore the spy in `finally`.
   - Without the fix, this test fails with an unhandled `'error'`.
3. **The happy path still applies and releases the lock (test plan 2).** The existing "applies every migration…" test covers applying. Add a `pg_try_advisory_lock(7300)` / unlock check after it.

### `test/notifier-reconnect.test.ts`

4. **Stuck handshake (AC4, AC5).**
   - Build a front with `net.createServer({ allowHalfOpen: true })` that pipes to the database while "open". In "silent" mode it accepts sockets and keeps them without ever writing.
     - `allowHalfOpen: true` matters: otherwise the client's `end()` FIN closes the socket by itself, and the "destroyed" check below proves nothing.
     - Count accepted connections and server-side `'close'` events.
   - Start a `Notifier(proxyUrl, …, { reconnectMinMs: 20, reconnectMaxMs: 40 })` while open. Switch to silent and destroy the live sockets, so the notifier loses its connection and retries into the silent endpoint. Wait until a new connection is accepted (the attempt is now stuck mid-handshake).
   - Then `const t0 = Date.now(); await notifier.stop();` and check:
     - elapsed < `STOP_ATTEMPT_TIMEOUT_MS + 1000`
     - the held socket sees `'close'` within 1 s (it was destroyed)
     - after 200 ms, `accepted` is unchanged and `listenPid === null`
     - an event appended to the store and a 200 ms wait reach no subscriber
   - Without the fix, `stop()` never resolves and the test times out.
5. **Second `stop()` (AC6).** In test 4, and in the existing "stop during a retry" test, call `await notifier.stop()` a second time and expect it to resolve quickly (< 100 ms).
6. **No attempt in flight, or one that settles in time (AC6).** The existing tests cover this: test 1 and test 2 stop with no attempt in flight, and "stop during a retry" stops while an attempt fails fast. Add an elapsed < `STOP_ATTEMPT_TIMEOUT_MS` check to "stop during a retry".

### Full suite

7. Run `migrate.test.ts`, `notifier-reconnect.test.ts` and `eventstore.test.ts`, then the server unit suite, following the sandbox rules.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Every standalone client in `migrate.ts` has an `'error'` listener before `connect()` | `lockClient()` at both sites (the only two); test 1 |
| Terminated lock backend: no crash, error logged, next query rejects | Listener logs once and does not rethrow; pg sets `_queryable = false`; test 2 |
| A lost lock connection still ends as a failure | No catch added; the existing rejection paths and caller exit codes (F1); test 2 |
| `stop()` resolves within the timeout when `connect()` never settles | Race with `STOP_ATTEMPT_TIMEOUT_MS`; test 4 |
| Stuck client destroyed; no reconnect, LISTEN or delivery afterwards | `connection.stream.destroy(err)`; `stopped` guards in `schedule()`, `kick()` and the new one in `listen()`; test 4 |
| Unchanged when there is no attempt or it settles in time; second `stop()` resolves | The race resolves on settle; `attempt` is cleared on timeout; tests 5–6 |
| Named constant | `export const STOP_ATTEMPT_TIMEOUT_MS = 2000` in `notifier.ts` |
| 1000-event test rerun ≥ 20 times and the result recorded | R3 procedure; diagnostics in the test |
| Existing suite passes | Step 7 |

## Risks

- **pg internals:** `client.connection.stream` is a typed public member, but the "error settles connect" behaviour is specific to pg 8.23. The timeout branch does not depend on it to resolve `stop()`: `stop()` returns either way, and the destroy only closes the socket and lets the stuck promise settle.
- **The spy-based migrate test depends on `processID`** (set from BackendKeyData). If it is missing, look the pid up with `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objid = 7300 AND granted`.
- **The shared `aom_test` can make any database test flaky.** Use `AOM_TEST_RUN_ID` for the 20-run loop.
- **Size:** about 60–90 changed lines of product code plus tests. Not large.
