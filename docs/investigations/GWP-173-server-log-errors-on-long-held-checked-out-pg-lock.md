# Server: log errors on long-held checked-out pg lock clients

Backlog item 341a466a-949f-4aca-8b56-9fd5d36f23c2.

## Question

pg-pool removes its idle `'error'` listener from a client while the client is checked out. Several places in
`apps/server` check a client out and hold it for an advisory lock or across several queries, with no `'error'` listener
of their own. If Postgres ends that backend (admin terminate, failover, idle/network timeout), the client emits an
unhandled `'error'` event and the server process crashes. How do we stop the crash, log the failure, and keep the
interrupted operation failing through its normal path?

## Findings

### What pg / pg-pool actually do (pg 8.23.1, pg-pool 3.14.0)

- `pg-pool` `_acquireClient` sets `client.release = this._releaseOnce(client, idleListener)` on **every** checkout and
  then `client.removeListener('error', idleListener)`. `_release` re-attaches the idle listener first thing
  (`client.on('error', idleListener)`), then discards the client when `err` is truthy or `!client._queryable`, otherwise
  puts it back in the idle list.
- `pg` `Client` on a backend termination while **no query is active**:
  1. the FATAL `ErrorResponse` (`57P01`, "terminating connection due to administrator command") goes to
     `_handleErrorMessage` → no active query → `_handleErrorEvent` → `_queryable = false`, `emit('error', msg)`;
  2. then the socket `'end'` fires → `_handleErrorEvent(new Error('Connection terminated unexpectedly'))` →
     a **second** `emit('error')`.
- With a query **active**, the query rejects with the `57P01` error, but the socket `'end'` still emits `'error'` on the
  client afterwards. If the caller has not released the client yet (it is awaiting a `ROLLBACK` in its `catch`, for
  example), nothing listens and the process crashes. So the transaction-style sites are exposed too, only with a
  narrower window.
- After the error, any further `client.query(...)` rejects at once ("Client has encountered a connection error and is
  not queryable"). That is the "normal error path" the card asks for.

Consequences for the design:

- The listener must stay attached **until release**, not be removed after the first event (there are two events).
- "Logged once" means the listener logs the first error only and ignores the rest.
- The session-lock sites (`pg_advisory_lock` + `fn()` on *other* connections) are the main risk: the lock client sits
  idle but checked out for the whole of `fn()`. That is exactly when pg-pool has no listener on it.

### Sites (grep of `pool.connect()` in `apps/server/src`)

Pool checkouts held across more than one query (all of them are in scope):

| File:line | Pattern | Site name to log |
| --- | --- | --- |
| `db/tx.ts:21` `withTx` (and `withAppendTx`) | BEGIN … fn(tx) … COMMIT/ROLLBACK | `withTx` |
| `commands/social-posts.ts:158` `submitSocialPost` | session advisory lock around `store.append` | `social-posts submit` |
| `commands/video-posts.ts:738` `withLock` | session advisory lock around `fn()` | `video-posts withLock` |
| `video/render-jobs.ts:64` claim | BEGIN, xact lock, UPDATE, COMMIT | `video render claim` |
| `video/image-jobs.ts:239` `claimImageJob` | BEGIN, xact lock, UPDATE, DELETE, COMMIT | `image job claim` |
| `data-migrations/index.ts:186` `runDataMigrations` | session lock for the whole run | `data-migrations` |
| `data-migrations/deploy-reset.ts:181` `planDeployResetReadOnly` | BEGIN READ ONLY … ROLLBACK | `deploy-reset plan` |
| `data-migrations/design-held-status.ts:28` | session lock | `data-migration design-held-status` |
| `data-migrations/no-personal.ts:428` | session lock | `data-migration no-personal` |
| `data-migrations/project-vaults.ts:26` | session lock | `data-migration project-vaults` |
| `data-migrations/deploy-removed-computers.ts:27` | session lock | `data-migration deploy-removed-computers` |
| `data-migrations/blog-launch.ts:62` | session lock | `data-migration blog-launch` |
| `data-migrations/blog-cite-cleanup.ts:35` | session lock | `data-migration blog-cite-cleanup` |
| `data-migrations/missing-devops.ts:69` | session lock | `data-migration missing-devops` |
| `data-migrations/card-completion-inherit.ts:29` | session lock | `data-migration card-completion-inherit` |
| `data-migrations/business-builtin.ts:63` | session lock | `data-migration business-builtin` |
| `data-migrations/orphaned-devops.ts:25` | session lock | `data-migration orphaned-devops` |
| `data-migrations/graph-backfill.ts:24` | session lock | `data-migration graph-backfill` |
| `data-migrations/org-inboxes.ts:23` | session lock | `data-migration org-inboxes` |
| `data-migrations/push-branch-retired.ts:32` | session lock | `data-migration push-branch-retired` |
| `data-migrations/restructure.ts:812` | session lock | `data-migration restructure` |
| `data-migrations/workstation-org-serving.ts:32` | session lock | `data-migration workstation-org-serving` |
| `data-migrations/desk-attention-release.ts:25` | session lock | `data-migration desk-attention-release` |

That is 23 call sites. Each one changes by one line.

`withTx` is not in the backlog item, but it matches the card's own definition ("held across more than one query"), it
has the same crash window (socket `'end'` after a failed query, before `finally` releases), and almost every write goes
through it. It is the same one-line change. Note: `tx.ts` is imported by about 230 server files, so a `vitest related`
check on this change runs most of the server suite (see the ledger: a 5-minute check timeout was fixed by a re-run).

Not pool checkouts (plain `new pg.Client`), so out of scope:

- `eventstore/notifier.ts:34` already has `client.on('error', …)`. **GWP-192 does not need this helper and does not
  depend on this card.** No dependency or group is recorded.
- `dispatcher/dispatcher.ts:191` already has `c.on('error', …)` and reconnects.
- `db/migrate.ts:62` and `:124` (`migrate`, `withMigrationLock`-style helper) have **no** `'error'` listener while they
  hold `MIGRATION_LOCK_ID`. They have the same hazard but run at boot or in scripts on a standalone client. This is
  filed as a backlog suggestion, not widened into this card.

Existing GWP-166 handling: `createPool` adds `pool.on('error', onIdleError)` for idle clients. That stays unchanged.

## Options

1. **Callback helper** `withHeldClient(pool, site, async (client) => …)`, which owns connect, listener and release.
   Clean, but every site has to be re-indented and its own try/finally (unlock, ROLLBACK) nested inside. That is a
   bigger diff at 23 sites, and the constraint says "no refactor beyond wiring in the helper".
2. **Drop-in connect** `connectHeld(pool, site)` returns the normal `pg.PoolClient`, with a listener attached and
   `client.release` wrapped. Each site changes only `pool.connect()` → `connectHeld(pool, '<site>')`. Their existing
   `finally { … lock.release(); }` keeps working, and the wrapper removes the listener and passes the captured error.
   Safe because pg-pool assigns a fresh `client.release` on every checkout, so the override never outlives the checkout.
3. Copy the listener by hand at each site: 23 copies, easy to get wrong (removing the listener too early, logging twice).
   Rejected by the card.
4. Process-level `uncaughtException` handler: forbidden by the constraints.

## Recommendation: option 2

### Helper (`apps/server/src/db/pool.ts`, next to `createPool`)

```ts
export type HeldErrorLog = (site: string, err: Error & { code?: string }) => void;

const defaultHeldLog: HeldErrorLog = (site, err) =>
  console.error(`postgres: held connection for ${site} failed: ${err.code ? `${err.code} ` : ''}${err.message}`);

/**
 * pool.connect() for a client held across several queries or for a lock. pg-pool takes its idle 'error' listener off a
 * checked-out client, so a backend that ends between two queries would emit an unhandled 'error' and crash the process.
 * This keeps a listener on the client until release: it logs the first error once (the socket end emits a second one),
 * never rethrows, and release() then hands the error to the pool so the broken client is discarded. The next query on
 * the client rejects, so the caller fails through its normal path.
 */
export async function connectHeld(
  pool: pg.Pool,
  site: string,
  log: HeldErrorLog = defaultHeldLog,
): Promise<pg.PoolClient> {
  const client = await pool.connect();
  let failure: Error | undefined;
  const onError = (err: Error) => {
    if (failure) return;
    failure = err;
    try {
      log(site, err);
    } catch {
      // a failing logger must not turn back into an unhandled error
    }
  };
  client.on('error', onError);
  const poolRelease = client.release;
  client.release = (err?: Error | boolean) => {
    client.removeListener('error', onError);
    poolRelease(err ?? failure);
  };
  return client;
}
```

Notes for the builder:

- `removeListener` and `poolRelease` run in the same tick, and pg-pool's `_release` re-attaches its idle listener
  synchronously, so there is no window without a listener.
- Double release still throws pg-pool's own "Release called on client which has already been released" (unchanged).
- `err ?? failure`: an explicit `release(true)` / `release(err)` from a caller wins. Otherwise a client that errored is
  released as broken. In practice pg-pool would discard it anyway (`_queryable` is false), but passing it is explicit
  and satisfies the acceptance criterion.
- `console.error` matches the GWP-166 default (`defaultIdleLog`). Do not thread `app.log` through the sites (that would
  be a refactor). The optional `log` parameter exists for tests.
- Keep the `createPool` signature and its idle handler unchanged.

### Site wiring (one line each, imports added)

```ts
// before
const lock = await ctx.pool.connect();
// after
const lock = await connectHeld(ctx.pool, 'video-posts withLock');
```

Same for every row in the table above (use `env.pool` / `pool` as the site already does). In `tx.ts`, import
`connectHeld` from `./pool.ts` (`pool.ts` does not import `tx.ts`, so there is no cycle). Do not touch lock keys, SQL,
the unlock/ROLLBACK code, or the existing `.catch(() => {})` on unlock in `project-vaults`, `graph-backfill` and
`org-inboxes`.

### Behaviour after the change (per site type)

- **Session-lock sites** (`withLock`, social-posts, `runDataMigrations`, migrations): the error is logged when the
  backend ends. `fn()` keeps running on other connections (the lock was in fact lost, which only the log can tell).
  When it returns, the `pg_advisory_unlock` query rejects with "not queryable". The `finally` still releases (inner
  `finally`) and the operation rejects. The three migrations that `.catch` the unlock error keep their current
  behaviour: the operation returns normally, with the error logged. This follows "no change to query behaviour". It is
  stated here so that nobody treats it as a bug in this card.
- **Transaction sites** (`withTx`, render/image claim, deploy-reset plan): the active query rejects (as today), the
  later socket `'end'` error goes to the listener instead of crashing, and `ROLLBACK` rejects and is swallowed as
  today. The client is released broken.
- Rare race: if the second `'error'` arrives after release, pg-pool's re-attached idle listener handles it, and
  GWP-166's idle log may print one extra "idle pooled connection failed" line. There is no crash. This is acceptable.

## Tests (`apps/server/test`, vitest against `DATABASE_URL`, as in `db-pool-error.test.ts`)

New file `apps/server/test/db-held-client.test.ts` (reuse the `killer(pid)` pattern from `db-pool-error.test.ts`, and
use `createPool(url, 1, () => {})` so reuse is observable):

1. **Termination, helper**: `c = await connectHeld(pool, 'test site', spy)`, read `c.processID` (or
   `SELECT pg_backend_pid()`), `killer(pid)`, `await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce())`. Assert that
   the spy got `'test site'` and an error whose `code` is `57P01` (or whose message matches). Then
   `await expect(c.query('SELECT 1')).rejects.toThrow()`, and `c.release()`. Next,
   `const d = await pool.connect(); expect(d).not.toBe(c)` (the broken client was discarded), plus `d.release()`. Also
   assert the spy is still called once after a short wait (the second `'end'` error is not logged again). Vitest fails
   the run on an unhandled error, so the test also shows that nothing crashed.
2. **Default log**: `vi.spyOn(console, 'error')` with no `log` argument. After termination, the line contains the site
   name and `57P01` or the message.
3. **Normal path, no leftover listener**: `c = await connectHeld(pool, 's')`,
   `expect(c.listenerCount('error')).toBe(1)`, `c.release()`, then `again = await pool.connect()`,
   `expect(again).toBe(c)` (reused), `expect(again.listenerCount('error')).toBe(0)` (the same count as a plain checkout),
   `again.release()`.
4. **Real lock site: `withLock` from `commands/video-posts.ts`**: build the ctx the way the existing video-post tests
   do. Use `vi.spyOn(ctx.pool, 'connect')` to capture the held client (`await spy.mock.results[0].value`, then
   `.processID`), or find it with
   `SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted AND objsubid=1 AND objid=(hashtext($1)::bigint & 4294967295)::oid`.
   `fn` awaits a deferred promise. Terminate the lock backend, wait until `console.error` (spied) has a line containing
   `video-posts withLock`, resolve the deferred, then `await expect(withLock(...)).rejects.toThrow()`. Afterwards
   `ctx.pool.query('SELECT 1')` still works (the server keeps serving).
5. Run the existing files: `db-pool-error`, `video-rerender`, `video-schedule-migration`, `render-jobs`,
   `render-fallback`, `image-jobs`, `blog-social`, `social-release`, the `*-migration` tests and `deploy-reset`. Run
   them per file; the shared `aom_test` DB can deadlock with other cards (2026-12-08 decision), so rerun unrelated
   deadlock failures.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| Listener on every long-held client for the whole checkout | `connectHeld` at all 23 sites in the table; the listener is removed only in the wrapped `release` |
| Backend terminated between queries → no crash, still serving | Listener absorbs both `'error'` events; tests 1 and 4 (vitest fails on unhandled errors; pool query after) |
| Logged once at error level with site and pg message/code | `failure` guard + `console.error` line with site, code and message; tests 1 and 2 |
| Operation fails through its normal path | Next query (unlock/COMMIT/ROLLBACK) rejects; test 4 (`withLock` rejects) |
| Broken client released as broken, not reused | `poolRelease(err ?? failure)`; test 1 (`not.toBe(c)`) |
| No leftover listener after normal release | Wrapper removes `onError` before the pool release; test 3 |
| Unit test for the helper and one real site | Tests 1–3 (helper), test 4 (`withLock`) |
| Existing server tests pass | Test step 5 |
| Backlog id kept | At the top of this report and on the card |

## Risks

- `withTx` sits on the hot path. The cost is one listener add/remove per transaction, which is negligible. Behaviour on
  the happy path is unchanged. The wide test fan-out is a check-runtime concern only.
- If a future site calls `pool.connect()` directly, it loses the protection. The JSDoc on `connectHeld` and the
  `createPool` comment point to it. An optional lint rule is not part of this card.
- `client.release` override typing: `pg.PoolClient['release']` is `(err?: Error | boolean) => void`. Assign a function
  with that exact signature.

## Out of scope / follow-ups

- `db/migrate.ts` standalone `pg.Client`s hold `MIGRATION_LOCK_ID` with no `'error'` listener (boot-time crash risk).
  Suggested on the backlog.
- Aborting `fn()` early when a session lock is lost: that changes semantics and is not part of this chore.
