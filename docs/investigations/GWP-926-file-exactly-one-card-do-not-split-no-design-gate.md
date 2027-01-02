# log-secrets.test.ts: the planted database error is taken by another query

## Question

`apps/server/test/log-secrets.test.ts`, test *"a 500 keeps err.code, never the request body or secret fields of the
error"*, sometimes answers 401 instead of 500 (2 failures in 3 runs on devbox on 1 January 2027). Why? How do we fix it
in the test only, so the planted error reaches the sign-in and nothing else? Which other tests in `apps/server/test`
stub `pool.query` the same way?

## Findings

### The stub (lines 66-80)

```ts
const real = pool.query.bind(pool);
(pool as { query: unknown }).query = async () => {
  (pool as { query: unknown }).query = real;   // restore on the first call, whoever makes it
  throw Object.assign(new Error('connection lost'), { code: 'E_BOOM_57P01', ... });
};
const r = await t.req('POST', '/api/auth/login', { body: { email, /* the planted body password */ } });
(pool as { query: unknown }).query = real;     // no finally
```

The first caller of `pool.query` on the app's pool after the stub is set gets the error, whether it is the sign-in or
not.

### What else uses the same pool while the test runs

`createTestApp` passes `background: false`, which turns off the dispatcher, reaper, scheduler, signals and the
pending-answer worker (`apps/server/src/app.ts:1018-1025`). It does **not** turn off the event notifier:

- `app.ts:1012` `await notifier.start()` runs always.
- `apps/server/src/eventstore/notifier.ts:62` `this.timer = setInterval(() => this.kick(), this.pollMs)` is a 5 s safety
  poll. Each kick calls `this.store.maxSeq()` (`SELECT max(seq) AS m FROM events`) and `this.store.readAll(...)`
  (`SELECT ... FROM events WHERE seq > $1 ORDER BY seq LIMIT $2`). Both go through `rows(this.pool, ...)`, and
  `PgEventStore` is built on the same `pool` as `ctx.pool` (`app.ts:511`).
- Events it reads are dispatched to the store hooks registered at `app.ts:998-1011` (board, HR, CEO wakes, decisions,
  ...), and those hooks query `ctx.pool` too.

So roughly every 5 s a notifier query (and maybe hook queries after it) goes through `pool.query`. If one starts between
setting the stub and the sign-in's first query (Fastify inject, body parsing, schema check and rate-limit hook all come
in between, and the gap grows under load), the notifier takes the error. It logs `notifier error` and then restores the
real `query`, so the sign-in runs normally and answers 401 (the user `boom-…` does not exist). The product is not at
fault.

A second fault: the restore after the request has no `finally`. If `t.req` throws, or the stub is never called, the
stub stays on the pool for the rest of the file.

### The sign-in path and which queries carry the email

`POST /api/auth/login` → `verifyLogin` (`apps/server/src/commands/auth.ts:25`):

1. `enforceLoginGuard` → `checkLoginGuard` (`apps/server/src/auth/login-guard.ts:218`). When `loginLockout` is on:
   - `ipLock(...)`: skipped, because the inject IP `127.0.0.1` is private and exempt (`ipLockExempt`).
   - `userIdOf(ctx, emailNorm)`: `SELECT id FROM users WHERE lower(email)=$1`, params `[emailNorm]`.
   - `accountLock(ctx, emailNorm, ...)`: also takes `emailNorm`.
2. `SELECT id, password_hash, status, kind, email_verified_at FROM users WHERE lower(email) = lower($1)`, params `[email]`.

None of these catches its error, so the first one that throws becomes the 500 (with `err.code` logged by the app's error
handler). `uniqueEmail('boom')` gives `boom-<8 hex>@example.test`, which is already lowercase, so `normalizeEmail(email) === email`.
Whatever the `loginLockout` setting, the first query of the sign-in that reaches the database has the test email as a
parameter. No notifier or hook query can carry that fresh, random email.

## Options

| Option | Strict (never a background query) | Stable against SQL edits | Notes |
|---|---|---|---|
| A. Match the test email in the params | Yes: the email is random per run and only this request carries it | Yes: no SQL text involved | Works whether the guard query or the users query comes first. **Recommended.** |
| B. Match SQL text (`FROM users WHERE lower(email)`) | Mostly: other requests could match, but no background job looks up users by email | No: whitespace or a new guard query first breaks it | If the guard query runs first, the text would have to match both forms. |
| C. Keep "fail once" and make the window smaller | No | n/a | Still racy. Ruled out by the card. |
| D. Stop the notifier in this test | n/a | n/a | Turns off background work, ruled out by the constraints. |

## Recommendation / design

**Only file to change:** `apps/server/test/log-secrets.test.ts`, the one test. No helper is needed: a shared helper
would have a single user, and `audit-export` and `relay-membership` already stub in place with their own matchers.
Keep the file's typing style (`(pool as { query: unknown }).query`), with no `any`.

```ts
it('a 500 keeps err.code, never the request body or secret fields of the error', async () => {
  const email = uniqueEmail('boom');
  const pool = t.app.ctx.pool;
  const real = pool.query.bind(pool);
  let planted = 0;
  // Only the sign-in's own queries fail (they carry this test's address); the notifier's poll and the hooks
  // share this pool and must keep working.
  const forSignIn = (args: unknown[]): boolean => {
    const [first, second] = args;
    const values = Array.isArray(second)
      ? second
      : (first as { values?: unknown } | null)?.values;
    return Array.isArray(values) && values.some((v) => typeof v === 'string' && v.toLowerCase() === email);
  };
  (pool as { query: unknown }).query = (...args: unknown[]) => {
    if (!forSignIn(args)) return (real as (...a: unknown[]) => unknown)(...args);
    planted++;
    // the same error object as today: code E_BOOM_57P01 plus the three secret fields the test plants
    return Promise.reject(plantedError());
  };
  let r: Awaited<ReturnType<TestApp['req']>>;
  try {
    r = await t.req('POST', '/api/auth/login', { body: { email, /* the same planted body password */ } });
  } finally {
    (pool as { query: unknown }).query = real;
  }
  expect(planted).toBeGreaterThan(0);   // the error came from the sign-in, not from elsewhere
  expect(r.status).toBe(500);
  // ... the remaining assertions stay exactly as they are
});
```

`plantedError()` is shorthand in this sketch for the exact error object the test builds today (same message, `code`,
`databaseUrl` and the two planted secret fields). The request body is also the same as today. Build them inline as now.

Design points:

- **Match on the params, not the SQL.** Check both `query(text, values)` (all product code goes through `rows/one/exec`
  in `db/sql.ts`, which use this form) and `query({ text, values })`. A call with a callback or no values is passed on.
- **Fail every matching call, with no "once" counter and no self-restore inside the stub.** The first matching call
  ends the request with a 500, so nothing later matches. Dropping the counter removes the last order-dependent part.
- **Return a rejected Promise, not `throw`, for matching calls.** The real `pool.query` returns a Promise, so callers
  see the same shape. Non-matching calls return the real result unchanged, including callback-style calls.
- **Restore in `finally`** around the request, so a failing request never leaves the stub on the pool. The assertions
  come after the `finally` and stay the same.
- **`expect(planted).toBeGreaterThan(0)`** is a new check that makes the test stricter. It proves the 500 came from the
  planted error on the sign-in path, not from some other failure.
- Leave the `E_BOOM_57P01` log check as it is. Before the fix, a notifier that took the error also logged the code,
  but then the status check failed. After the fix only the sign-in can log it.

### Other `pool.query` stubs in apps/server/test (requirement 4)

Search: `grep -rnE "\.query = |spyOn\(.*(pool|client)|mockRejectedValueOnce" apps/server/test`.

| Test | What it does | Verdict |
|---|---|---|
| `audit-export.test.ts:205` "ends a failed export with a marker…" | Replaces `ctx.pool.query`. It fails only calls whose text includes `FROM events e LEFT JOIN users u` (first match), passes every other call on, and restores in `finally`. | **Leave alone.** It already matches its target. That text appears only in `governance/audit-export.ts:101` and `commands/org-keys.ts:237` (`orgApiKeyAudit`, a request handler). The notifier's `FROM events WHERE seq > $1` does not contain it, and no hook calls either function. |
| `relay-membership.test.ts:245` "a burst on a cold cache makes one role lookup per user" | Wraps `pool.query` only to **count** role lookups. It fails nothing and restores in `finally`. | **Leave alone.** Not the same fault. |
| `db-held-client.test.ts:118` | `vi.spyOn(pool, 'connect')` on a private pool made by the test. It observes and fails nothing. | Leave alone. |
| `image-jobs.test.ts:227` and the many `{ query: ... }` fakes (`brief-check`, `ci-log`, `rebuild-*`, `endpoint-load-unit`, …) | Fake `Queryable` objects passed straight to the code under test. The app's pool is not touched. | Not the pattern, leave alone. |

Same "fail the first call" shape, but on `ctx.store.append` and not on a pool or client method, so outside this card's
scope. They are named for the card and filed as a backlog suggestion:

- `ceo-policy-reset.test.ts:124` *"is atomic: a failure while appending…"*: `vi.spyOn(store, 'append').mockRejectedValueOnce(...)`,
  `mockRestore()` without `finally`.
- `workstation-unpair-devops.test.ts:84` *"is atomic: a failure while retiring…"*: same shape.

A store hook run by the notifier poll could append first and take the rejection. The fix would match the request's own
event types.

### Guildwise-Cloud

`server/test/log-secrets-hosted.test.ts` has no `pool.query` stub (grep shows nothing), so no follow-up is needed there.

## Acceptance criteria → design

| Criterion | How it is met |
|---|---|
| The stub fails only the sign-in query; the rest go to the real `pool.query` | `forSignIn` matches the random test email among the params. Every other call goes to `real`. |
| Same assertions, none weakened | 500, `E_BOOM_57P01` in the log and the four secret checks stay unchanged. `planted > 0` is added. |
| The original is restored even on failure | `try { t.req } finally { restore }`. The stub no longer restores itself. |
| 20/20 runs, also under load | The builder runs e.g. `pnpm --filter @aom/server exec vitest run test/log-secrets.test.ts` 20 times in a row, with a parallel build or test run as load, and writes the count on the card. To force the race before the fix, set a very short notifier poll in a local copy. Only for confirming, never committed. |
| Other stubs named; same-fault ones fixed | See the table above. None of the `pool.query` stubs has the fault. The two `store.append` tests are named and left as a follow-up. |
| Diff only under apps/server/test | Only `apps/server/test/log-secrets.test.ts` changes. |

## Risks

- If a later change makes the sign-in catch the error from its first email query (for example a guard that fails
  open), the status would change. `planted > 0` together with the 500 check would show it clearly. That is a real
  behaviour change the test should catch.
- The `real` call must keep `pool` as `this`: `pool.query.bind(pool)` already does that.
