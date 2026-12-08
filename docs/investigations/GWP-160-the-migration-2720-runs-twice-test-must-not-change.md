# The "migration 2720 runs twice" test must not change the shared test database

## Question

`apps/server/test/social-release.test.ts` (case "migration 2720 runs twice on a database that already has share rows",
line 490) runs `apps/server/migrations/2720_social_posts.sql` twice against the test database through `q()`. 2720 drops
`blog_writer_runs_kind_check` and re-creates it as `CHECK (kind IN ('scheduled','manual','release'))`. On the shared
`aom_test` database, which the cloud tests also use, this removes the `'video'` kind that the cloud migration
`2920_blog_writer_video_runs.sql` added, while `schema_migrations` still records 2920 as applied. The cloud test
`server/test/blog-writer-video.test.ts` then fails with "violates check constraint".

How do we make the test leave the schema as it found it without weakening it, and does any other core test do the same?

## Findings

### The offending test

```ts
const sql = readFileSync(new URL('../migrations/2720_social_posts.sql', import.meta.url), 'utf8');
await q(`INSERT INTO social_shares ... VALUES ($1,'facebook','sent',1,now(),now()) ON CONFLICT DO NOTHING`, [old]);
await q(sql);
await q(sql);
expect(... source).toBe('blog');
await expect(q(`UPDATE social_shares SET source='nope' ...`)).rejects.toThrow();
expect(await q(`SELECT 1 FROM pg_constraint WHERE conname='blog_writer_runs_kind_check'`)).toHaveLength(1);
await q('DELETE FROM social_shares WHERE post_id=$1', [old]);
```

- `q()` (`apps/server/test/helpers/db.ts`) runs each call on whichever pooled connection is free and commits it. Each
  `q(sql)` is one implicit transaction, so the DROP/ADD CONSTRAINT is committed.
- The 2720 SQL is fully transactional: `CREATE TABLE/INDEX IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`,
  `ALTER TABLE ... DROP CONSTRAINT IF EXISTS` and `DO $$ ... $$` blocks. There is no `CONCURRENTLY`, `VACUUM` or other
  statement Postgres refuses inside a transaction block. `src/db/migrate.ts` already runs every migration file inside
  `BEGIN ... COMMIT`, and `withPendingMigrations()` runs them inside a transaction that it rolls back. So the
  preferred approach, BEGIN ... ROLLBACK on one dedicated client, works. The save-and-restore fallback is not needed.
- The migrations bookkeeping table is `schema_migrations` (not `data_migrations`, which is for the TypeScript data
  migrations). The test never writes to it, so it stays the same today. It must stay that way.
- Test files run one at a time (`vitest.config.ts`: `fileParallelism: false`) and `createTestApp()` truncates every
  table except `schema_migrations` first. So `blog_writer_runs` is empty when the case runs, and re-adding the narrower
  constraint inside the transaction cannot fail on an existing `'video'` row.

### Audit of the other core tests that run migration SQL

I searched `apps/server/test` for `defaultMigrationsDir`, `migrate(`, `withPendingMigrations`, `../migrations/` and
`*.sql` reads. Results:

| File | What it runs | Where | Changes shared schema or `schema_migrations`? | Action |
|---|---|---|---|---|
| `social-release.test.ts` | 2720 twice | `public` via `q()` | **Yes**: re-creates `blog_writer_runs_kind_check` (drops cloud's `'video'`); also DDL on `social_shares` and `social_posts` (no-ops on a migrated DB) | **Fix** (this card) |
| `migrate.test.ts` | `migrate()` on all files and temp-dir copies; 1313, 1314 and 1315 SQL directly | own schema `mig_test` (`SET search_path`) | No: the schema is dropped in `beforeEach` and `afterAll` | None |
| `security-migration.test.ts` | `migrate()` and 3020 SQL directly | own schema `mig_security` | No: dropped in `beforeEach` and `afterAll`. The direct run resets `search_path` only on success, but the schema is dropped anyway and `public` is never touched | None |
| `remove-sudo-migration.test.ts` | `migrate()` and 3023 SQL directly | own schema `mig_remove_sudo` | No: dropped in `beforeEach` and `afterAll`; `search_path` is reset in `finally` | None |
| `no-personal-migration.test.ts` | `migrate()` on temp-dir copies, `withPendingMigrations()` | own schema `mig_nopers` | No: dropped before and in `afterAll`; `withPendingMigrations` rolls back | None |
| `session-audit.test.ts` | 3020 SQL | `public` via `q()` | DDL is all `IF NOT EXISTS` (no-op on a migrated DB). DML: `UPDATE organizations ... created_as_simulation`, `DELETE FROM auth_sessions` of super admins: test data only, truncated by the next `resetDb()` | None |
| `two-factor-reset-recheck.test.ts` | 3024 SQL | `public` via `q()` | `ADD COLUMN IF NOT EXISTS` (no-op); `UPDATE two_factor_recoveries`: data only | None |
| `desk-snooze.test.ts` | 3028 SQL | `public` via `q()` | `CREATE TABLE/INDEX IF NOT EXISTS` (no-op); INSERT/UPDATE: data only | None |
| `measurement.test.ts` | 2125 SQL | `public` via `q()` | `UPDATE shifts`: data only | None |
| `costs.test.ts` | DML tail of 1317 (from `INSERT INTO shift_costs`) and of 1318 (from `UPDATE shift_costs`) | `public` via `q()` | Data only (the DDL heads of both files are cut off); the test restores its row | None |
| `card-type-constraint-migration.test.ts` | Reads every migration file as text | no database | No | None |
| `business-builtin-migration.test.ts` | its own `migrate()` (a data migration, records in `data_migrations`) | `public` | Not a SQL migration file; data bookkeeping, truncated by `resetDb()` | None |

So social-release is the only core test that changes the shared schema. No other test drops or re-creates a
constraint, alters a column type or replaces a function in `public`, and none writes `schema_migrations` in `public`.
The other mentions of "migrations" in `apps/server/test` (`platform-team`, `code-v6`, `owner-approval-*`) are path
strings used for risk classification, not SQL.

Cloud (read-only check, out of scope): `guildwise-cloud/server/test` runs migrations only through `global-setup.ts`
(`migrate(url, { extraDirs: [CLOUD_MIGRATIONS_DIR] })`). `blog-writer-boundary.test.ts` mentions 2920 only in a static
check. No cloud test applies migration SQL directly, so no separate card is needed.

## Options

1. **Run both passes in one transaction on a dedicated client and always roll back (recommended).** This keeps
   everything the migration does (constraint, columns, the fixture share row) inside a transaction that never
   commits. Nothing persists, whatever the cloud put there before, without naming any cloud value. It works because
   2720 is transactional (see above).
2. **Save and restore with `pg_get_constraintdef`.** This covers only the constraints you remember to list. It needs
   DDL in `finally` that can itself fail, and the restore commits a re-created constraint, a new object with a new
   OID. Use it only if 1 were impossible, and it is not.
3. **Run the test in a throwaway schema** (like `migrate.test.ts`). This changes what the test proves: it should run
   on a database "that already has share rows" and the real `public` tables. It is also heavier. Rejected.

## Recommendation and design

Option 1, with a small opt-in helper so the pattern is reusable and the `finally` cannot be forgotten.

### `apps/server/test/helpers/db.ts`: new export (existing exports unchanged)

```ts
/**
 * Runs `fn` on one dedicated connection inside BEGIN ... ROLLBACK: nothing it does (DDL included) is ever committed,
 * also when `fn` throws. Run every statement of the case on `db`. A `q()` call on a table `db` has altered waits for
 * the lock until the rollback, so it would hang the test.
 */
export async function inRolledBackTransaction<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await adminPool().connect();
  let broken: Error | undefined;
  try {
    await db.query('BEGIN');
    return await fn(db);
  } finally {
    // a failed ROLLBACK means the connection is gone (and the server rolled back): drop it from the pool
    await db.query('ROLLBACK').catch((err: Error) => {
      broken = err;
    });
    db.release(broken);
  }
}
```

Notes:
- `adminPool()` is the module's private lazy pool (max 2). Using one of its clients meets the constraint of "one
  dedicated client from the pool". `q()` keeps the second connection. Nothing about `q`, `resetDb` or
  `closeAdminPool` changes. A plain `new pg.Client({ connectionString: TEST_DB_URL })` with `end()` in `finally` is
  also acceptable if the builder prefers it.
- `release(err)` with an error destroys the connection instead of returning a client in an unknown transaction state
  to the pool.

### `apps/server/test/social-release.test.ts`: the 2720 case

```ts
it('migration 2720 runs twice on a database that already has share rows', async () => {
  const sql = readFileSync(new URL('../migrations/2720_social_posts.sql', import.meta.url), 'utf8');
  const old = '99999999-9999-4999-8999-999999999999';
  // whatever the database holds before (another migration set may have widened a constraint) must be there after
  const schemaState = async () => ({
    constraints: await q(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('blog_writer_runs_kind_check','social_shares_source_check') ORDER BY conname`,
    ),
    migrations: await q('SELECT version, checksum FROM schema_migrations ORDER BY version'),
  });
  const before = await schemaState();
  await inRolledBackTransaction(async (db) => {
    await db.query(
      `INSERT INTO social_shares (post_id, network, status, attempts, created_at, updated_at)
       VALUES ($1,'facebook','sent',1,now(),now()) ON CONFLICT DO NOTHING`,
      [old],
    );
    await db.query(sql);
    await db.query(sql); // a second run must not fail
    expect((await db.query('SELECT source FROM social_shares WHERE post_id=$1', [old])).rows[0]?.source).toBe('blog');
    // a rejected statement aborts the transaction: isolate it in a savepoint so the checks after it can run
    await db.query('SAVEPOINT bad_source');
    await expect(db.query(`UPDATE social_shares SET source='nope' WHERE post_id=$1`, [old])).rejects.toThrow(
      /social_shares_source_check/,
    );
    await db.query('ROLLBACK TO SAVEPOINT bad_source');
    const kind = await db.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='blog_writer_runs_kind_check'`,
    );
    expect(kind.rows).toHaveLength(1);
    expect(kind.rows[0].def).toMatch(/'scheduled'.*'manual'.*'release'/); // the shape 2720 defines
  });
  expect(await schemaState()).toEqual(before);
});
```

Traps for the builder:
- **Every statement inside the callback must use `db`, not `q()`.** The ALTER TABLE in 2720 takes an ACCESS
  EXCLUSIVE lock on `social_shares` and `blog_writer_runs` until the rollback. A `q()` on those tables waits for the
  lock while the test waits for `q()`, so the test hangs until it times out.
- **The rejected UPDATE aborts the transaction.** Without the savepoint, every query after it fails with "current
  transaction is aborted". Keep the `SAVEPOINT` and `ROLLBACK TO SAVEPOINT`, or move that assertion to the end.
- The trailing `DELETE FROM social_shares` cleanup goes: the fixture row is rolled back with the rest.
- Do not compare against `'video'` or any cloud value. The before/after comparison and the 2720 shape check use only
  what the database held and what the core migration defines.
- Keep both `db.query(sql)` calls outside any `try/catch`. If the second pass throws, the test must fail.

### Data model, API, production code

None. Test code only: `apps/server/test/helpers/db.ts` (one added export) and `apps/server/test/social-release.test.ts`
(one case). No change under `apps/server/migrations/` or `apps/server/src/`.

## Risks

- **A hang from mixing `q()` and `db`** (see the traps). It would show up at once as a test timeout, not as a silent
  pass.
- **Rows in `blog_writer_runs` with a kind outside 2720's list** would make 2720's `ADD CONSTRAINT` fail. This cannot
  happen in a normal run (`createTestApp` truncates first and file runs are serial). If it ever happened, the failure
  would be a real "2720 cannot be applied" failure and the rollback would still leave the schema clean.
- **The `pg_get_constraintdef` text format** (`CHECK ((kind = ANY (ARRAY['scheduled'::text, ...])))`) is stable
  across supported Postgres versions. The regex only checks that the three values appear in order.
- **`aom_test` may already be dirty.** This card does not repair it. If the tester finds
  `blog_writer_runs_kind_check` without `'video'` while 2920 is recorded, they should report it, not fix it by hand.

## Acceptance criteria and how the design meets them

| Criterion | Design |
|---|---|
| No change under `apps/server/migrations/` | Only two test files change |
| Constraint def byte-for-byte the same after the run, `'video'` kept | Nothing is committed (ROLLBACK). The test itself asserts `pg_get_constraintdef` before = after for both constraints 2720 touches |
| `schema_migrations` rows the same | Never written. Asserted in the same before/after comparison |
| Restore also when an assertion fails | ROLLBACK is in the helper's `finally` (test plan step 3: force a failing `expect` inside the callback, then check the constraint) |
| Still fails if 2720 cannot run twice | Both passes run unguarded on `db`; any error rejects the callback and fails the test (step 4: a copy of the SQL without `IF EXISTS` on the DROP, or with a non-idempotent `ADD CONSTRAINT`, fails on the second pass) |
| Other tests audited | The table above: only social-release changes the shared schema; the rest use a private schema or change data only |
| Full core suite passes; then cloud blog-writer-video passes on the same DB | Tester: run the core `apps/server` suite on a DB where cloud migrations were applied (or `aom_test` after a cloud run), then `server/test/blog-writer-video.test.ts` in Guildwise-Cloud. Expect no "violates check constraint" |

Integration and end-to-end suites are not involved. The builder runs `apps/server/test/social-release.test.ts`, which
needs the test Postgres. The full core suite and the cloud run in the last row are for the tester.
