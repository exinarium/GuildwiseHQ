# GWP-210: projection-rebuild tests fail on the shared test database

## Question

Two tests in `apps/server/test/video-destinations.test.ts` fail with
`projection rebuild would empty operational tables that are not saved`:

- "the caption chain: schedule edit over the drafter's submit caption over the default; unscheduling drops the edits"
- "unscheduling clears the schedule edits and the TikTok options; the drafter's captions stay"

They fail on the base commit too. The card asks for four things:

- the real cause;
- a fix at the right level, either by scoping the guard or by isolating the tests;
- a test that proves the guard still refuses;
- whether `rebuild-operational.test.ts` and `desk-rebuild.test.ts` have the same cause.

## Findings

### 1. What the guard does

`apps/server/src/projections/rebuild.ts`:

- `unsavedCascadeTargets(db, extra)` starts from the `PROJECTION_TABLES` in schema `public`. It then walks every
  foreign key that points into them, recursively and **in any table of the database**. It returns each table that is
  not a projection, not in `SAVED` and not in `extra`.
- `rebuildProjections` calls it with `store.extraSaved`. Extensions register this list through
  `ServerExtension.preservedTables`. `app.ts:467` sets it, and in the core test app it is `[]`. If the result is not
  empty, the function throws before it writes anything.
- After the guard, the function runs `TRUNCATE <projection tables> RESTART IDENTITY CASCADE`.

### 2. The foreign tables (cause confirmed from the code)

Guildwise-Cloud's server tests use **the same database**. Their `server/vitest.config.ts` defaults to
`postgres://aom:aom@127.0.0.1:5433/aom_test`, which is the default of `apps/server/vitest.config.ts` when no run id is
set. Cloud's run applies the core migrations and then its own `server/migrations/*.sql`. That leaves these tables in
`aom_test` for good:

| Cloud table | FK into a core projection table | Migration |
|---|---|---|
| `support_tickets` | `user_id → users` | 1320_support.sql |
| `support_messages` | `ticket_id → support_tickets` (indirect) | 1320_support.sql |
| `support_attachments` | `→ support_tickets`, `→ support_messages` (indirect) | 1320_support.sql |
| `billing_subscriptions` | `org_id → organizations` | 1440_billing.sql |
| `billing_invoices` | `org_id → organizations` | 1440_billing.sql |
| `email_verifications` | `user_id → users` | 1440_billing.sql |
| `billing_profiles` | `org_id → organizations` | 1490_billing_vat_profile.sql |

`users` and `organizations` are in `PROJECTION_TABLES` (`projections/index.ts:217-218`). Cloud protects these tables in
production by registering all of them as `preservedTables` (`guildwise-cloud/server/src/index.ts:176-188`). The core
test app loads no extensions, so `extraSaved` is empty and the guard lists exactly these seven tables. This is the
"billing_/support_" failure that the GWP-83 decision describes.

I could not read the live catalog. My design sandbox cannot reach `127.0.0.1:5433` (ECONNREFUSED). The builder confirms
the table list read-only; see "Verification".

### 3. The guard is right

On the shared database, `TRUNCATE users, organizations, … CASCADE` **really would empty** the seven Cloud tables. Postgres
requires CASCADE, or else the referencing tables in the truncate list, whenever a foreign key points at a truncated
table, so no rebuild can avoid touching them. When the guard refuses here, it is doing the job it exists for: it stops a
CASCADE from silently emptying tables that nobody saved.

So option A, scoping the guard to "this repository's tables", is wrong for three reasons:

- On the shared database the rebuild would then go ahead and CASCADE-truncate Cloud's tables. That breaks acceptance
  criterion 4 and the card's constraints directly.
- The core cannot tell which tables it owns without parsing SQL migration files. The catalog has no ownership marker.
- In a Cloud production database, a Cloud table the extension forgot to register would no longer be caught. That is a
  real loss of production safety. The guard is schema-wide on purpose.

The problem is **test isolation**: the core suite runs in a database whose schema is core + Cloud.

### 4. Every rebuild test has the same cause

119 server test files call `rebuildProjections`. Each one throws on a `aom_test` that holds the Cloud tables. The first
case in `rebuild-operational.test.ts` (`unsavedCascadeTargets(pool)` must be `[]`) fails for the same reason:
`desk-rebuild.test.ts:96` and `rebuild.test.ts:134/157` call the same guard. The fix below clears all of them, with no
change to those files.

### 5. Why only some runs fail

- **Handoff and post-merge checks** set `AOM_TEST_RUN_ID`, so `global-setup.ts` creates a fresh `aom_test_<id>` that
  holds only the core schema. These runs pass.
- **CI** (`.github/workflows/ci.yml`) points `AOM_TEST_DB_URL` at a fresh service container. It passes.
- **A developer run, a builder's manual run and the runner's regression run** (`startRegressionUnits`: "a suite card
  keeps the shared one", no run id) use the shared `aom_test`. These fail.

### 6. A related problem in the same place (not changed by this card)

`resetDb()` (`test/helpers/db.ts`) truncates **every** table in `public`, Cloud's tables included. So every core run on
the shared `aom_test` already wipes Cloud's test data. The ledger shows the cost of the two suites sharing one database:

- Cloud tests failed with deadlocks while core runs were going (3c85fa4c, c84458c5).
- The `blog_writer_runs_kind_check` constraint went stale after core re-ran its migrations (5e35b6ed, ddc55179,
  GWP-160).

The recommended fix removes this as well, because the core suite stops using `aom_test` by default.

## Options

| | A. Scope the guard to core tables | B1. Always a per-run database (generate a run id when none is set) | **B2. Default to a core-only database `aom_test_core`** | B3. Register the foreign tables as preserved in the test app |
|---|---|---|---|---|
| The two tests pass on this workstation | yes | yes | yes | yes |
| Cloud's tables untouched (AC4) | **no**: the CASCADE truncates them | yes | yes | **no**: truncated and restored |
| Guard safety in production | **weakened** | unchanged | unchanged | unchanged |
| Extra time per run | 0 | about 4 s (RUNNER.md: create + 309 migrations) | 0 (created and migrated once, then reused) | 0 |
| Runner policy "a suite card keeps the shared one" | n/a | overridden (every run gets a private database) | kept: still shared, but among core runs only | n/a |
| Size | rebuild.ts plus an ownership parser | vitest.config | one line in vitest.config, plus docs | a test helper that parses migration files |
| Also fixes the shared-DB contention and stale constraints with Cloud | no | yes | yes | no |

## Recommendation: B2, test isolation with a core-only default database

When neither `AOM_TEST_DB_URL` nor `AOM_TEST_RUN_ID` is set, the `apps/server` suite uses `aom_test_core` instead of
`aom_test`.

- `global-setup.ts` already creates a missing database (the non-per-run path, `CREATE DATABASE`, tolerating 42P04) and
  migrates it. It never marks it, so the stale sweep never drops it.
- Only core migrations ever reach `aom_test_core`, so the guard finds no foreign tables and every rebuild test passes.
- The core suite no longer touches `aom_test`, so it leaves Cloud's tables, data and constraints alone. This meets AC4
  even better than the current code does.
- The guard and `rebuild.ts` do not change. On any database, it still refuses to empty an unsaved table.

The rest stays as it is:

- An explicit `AOM_TEST_DB_URL` still wins. CI and anyone who wants the old shared database keep it.
- A run id still means `aom_test_<id>` (handoff and post-merge checks).
- Pointing the core suite at a database where Cloud has migrated (for example `AOM_TEST_DB_URL=…/aom_test`) makes the
  rebuild tests refuse, and that is correct: a rebuild there would empty Cloud's tables. The docs must say so.

On acceptance criterion 1: the two tests pass on the workstation while `aom_test` still holds Cloud's tables. They no
longer run *inside* `aom_test`, and that is the isolation option the card allows. I chose B2 over B1 because it costs no
time per run and keeps the runner's documented rule that a regression suite uses a shared, persistent database.

The name `aom_test_core` matches the existing name checks: `/aom_test(_[a-z0-9]+)?$/` in `db.ts` and `global-setup.ts`.
It cannot clash with a run id, because run ids are 21 characters (`c…`/`p…`, `checks/units.ts:155-170`), and because the
sweep only drops **marked** databases.

## Design (for the builder)

### 1. `apps/server/vitest.config.ts`: default database

```ts
// Without a run id the suite uses aom_test_core, a database only this repository's migrations touch. The shared aom_test
// also holds the hosting extension's tables (support_*, billing_*, email_verifications), which reference users and
// organizations: a projection rebuild there would have to empty them, so the rebuild guard refuses (GWP-210).
const TEST_DB =
  process.env.AOM_TEST_DB_URL ??
  `postgres://aom:aom@127.0.0.1:5433/${RUN_ID ? `aom_test_${RUN_ID}` : 'aom_test_core'}`;
```

Also update the comments that say "All suites share the aom_test database" and "tests must only ever touch aom_test".
Make them say the suite's own test database, one file at a time. `fileParallelism: false` stays.

### 2. `apps/server/test/global-setup.ts`: comments only

No change in behaviour. In the `ensureDatabase` doc comment, replace "the shared aom_test" with "the default
aom_test_core (or aom_test)". Neither is ever marked, so neither is ever dropped. Optionally add one case to
`test/run-database.test.ts`: `staleRunDatabases` never returns an unmarked `aom_test_core`, even an old one. The existing
logic already does this (it skips any row without `RUN_MARK`); the case would pin it.

### 3. New test: the guard still refuses (AC3)

There is no refusal test today. The only guard test is the canary in `rebuild-operational.test.ts`. Add one to
`apps/server/test/rebuild-operational.test.ts`. It commits nothing: the probe table lives in a rolled-back transaction,
and `rebuildProjections` gets a stand-in pool over that transaction's connection. `connectHeld` already accepts a
stand-in client that cannot emit (`db/pool.ts:47`).

```ts
import type { Pool } from '../src/db/pool.ts';
import { closeAdminPool, inRolledBackTransaction, q } from './helpers/db.ts';

it('refuses a rebuild that would empty an unsaved operational table, and empties nothing', async () => {
  await inRolledBackTransaction(async (db) => {
    await db.query('CREATE TABLE rebuild_guard_probe (user_id uuid NOT NULL REFERENCES users(id))');
    await db.query('INSERT INTO rebuild_guard_probe SELECT id FROM users LIMIT 1');
    expect(await unsavedCascadeTargets(db)).toEqual(['rebuild_guard_probe']);
    // saved by an extension: no longer a target
    expect(await unsavedCascadeTargets(db, [{ table: 'rebuild_guard_probe', restoreWhere: 'true' }])).toEqual([]);
    // withTx's BEGIN/COMMIT/ROLLBACK become no-ops: everything stays inside the rolled-back transaction
    const own = new Set(['BEGIN', 'COMMIT', 'ROLLBACK']);
    const client = {
      query: (sql: string, p?: unknown[]) => (own.has(sql) ? Promise.resolve({ rows: [], rowCount: 0 }) : db.query(sql, p)),
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    await expect(rebuildProjections(pool, w.t.app.ctx.store)).rejects.toThrow(
      /would empty operational tables that are not saved: rebuild_guard_probe/,
    );
    const n = await db.query<{ n: string }>('SELECT count(*) n FROM rebuild_guard_probe');
    expect(Number(n.rows[0]?.n)).toBe(1); // nothing was truncated
  });
});
```

Notes:

- The guard throws in JS, not in SQL, so the transaction is not aborted and the follow-up `SELECT` works.
- Inside the block, use only `db`, never `q()`. The `CREATE TABLE … REFERENCES users` holds a lock on `users` until the
  rollback (see the doc of `inRolledBackTransaction`). Keep the block short.
- `w` has an owner, so `users` is not empty. If `rows`/`exec` in `db/sql.ts` call more than `query`, extend the stand-in
  to match. Read `sql.ts` first.
- If the guard ever stops refusing, the rebuild runs inside the rolled-back transaction and the test fails on the
  `rejects` line. Nothing is committed either way.

### 4. Docs

- `CONTRIBUTING.md` ("The server needs Postgres"):
  - Without `AOM_TEST_DB_URL` and without a run id, the suite uses `aom_test_core` and creates it on first use.
  - Do not point the core suite at a database where the hosting extension has run its migrations, such as the shared
    `aom_test`. Its tables reference `users`/`organizations`, so the rebuild tests refuse there, by design.
- `docs/ARCHITECTURE.md`: lines 57, 199, 2172 and 2199 name `aom_test` as the server test database. Change them to
  `aom_test_core` (a run id gives `aom_test_<id>`).
- `docs/RUNNER.md`: lines ~2478 and ~2498 say "regression uses `aom_test`". Change them to `aom_test_core`. Regression
  runs still have no run id and still use a shared database.
- Optional: the comment at `apps/runner/src/shifts/supervisor.ts:5546` ("a suite card keeps the shared one"). Change
  the comment only, not the code.

### Not changed

- `rebuild.ts` and its guard.
- The two video tests, `rebuild-operational`'s canary and `desk-rebuild`.
- `resetDb`.
- `.github/workflows/ci.yml`: its explicit `AOM_TEST_DB_URL` wins.
- Guildwise-Cloud and anything inside `aom_test`.

## Acceptance criteria mapping

| AC | How it is met |
|---|---|
| 1. Both tests pass on the base branch on this workstation while billing_/support_ tables are in the shared DB | Default run → `aom_test_core` (core schema only) → the guard finds no foreign tables. `aom_test` and its Cloud tables stay as they are. |
| 2. Assertions unchanged | `video-destinations.test.ts` is not edited. |
| 3. Guard still refuses for this repository's unsaved tables | `rebuild.ts` unchanged. The new refusal test (section 3) and the existing canary prove it. |
| 4. No persistent change to the shared DB | The core suite no longer connects to `aom_test` by default (not even `resetDb`). The new test runs in a rolled-back transaction. |
| 5. The rest of the file and the other rebuild tests pass | Same root cause, so all 119 rebuild test files pass on `aom_test_core`. Run them in batches (see below). |
| 6. Root cause, option and related files recorded | This report, plus the handoff note. Root cause: Cloud tables in the shared `aom_test` that reference `users`/`organizations`. Option: test isolation (B2). `rebuild-operational` and `desk-rebuild`: same cause, fixed by the same change. |

## Verification (builder / tester)

1. **Confirm the cause read-only. Do not run the suite against `aom_test`**, because `resetDb` would truncate Cloud's
   data. With node and `pg` from `apps/server`, run against `aom_test`:
   `SELECT conrelid::regclass t, confrelid::regclass r FROM pg_constraint WHERE contype='f' AND confrelid IN ('users'::regclass,'organizations'::regclass) ORDER BY 1`.
   Compare the result with the table in Findings 2. Also record `count(*)` of the seven Cloud tables before and after
   the work, for step 7 of the card's test plan.
2. With no env set: `npx vitest run test/video-destinations.test.ts` three times in a row. Then run it together with
   `rebuild-operational`, `desk-rebuild`, `rebuild` and `run-database` in one run.
3. The rebuild files in batches (GWP-83: `vitest related` can time out). Then `pnpm -C apps/server typecheck` and lint.
4. The handoff check uses a run id, so it exercises `aom_test_<id>`, not the new default. The evidence for the default
   path is step 2.
5. Note: my design sandbox could not reach `127.0.0.1:5433`. If the builder's sandbox cannot reach it either, ask with
   `--topic environment`.
