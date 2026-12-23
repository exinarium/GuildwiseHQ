# GWP-504: server tests run in parallel and finish inside the 30-minute limit (design)

Scope: `apps/server` unit suite (vitest 4.1.12), target branch `development`. Test infrastructure only: no production
code, no limit, no test assertion changes.

## 1. The question

The full `apps/server` suite does not end inside the 30-minute check limit on devbox (post-merge run c501e42b: killed by
SIGTERM after 169 files, before the summary). Files run one at a time (`fileParallelism: false`) because all files
share one test database. How do we run files in parallel with one database per vitest worker, and which fixed per-file
costs do we remove, so the suite ends with its summary well inside 30 minutes, with the same files and tests?

## 2. Findings

### 2.1 What the suite looks like today

- 769 test files in `apps/server/test` (flat folder). 643 of them use the database helpers (`helpers/db.ts`,
  `helpers/app.ts`, `helpers/world.ts`).
- Collect-only count (`vitest list`, no database needed, measured here): **768 files, 7,748 tests**.
  `simulation-host.test.ts` is `describe.skipIf(!hasRunner)` (5 more tests where the runner build exists), so it was not
  listed. The baseline run (section 6, step 1) gives the authoritative numbers from the vitest summary.
- `vitest.config.ts`: `fileParallelism: false`, `testTimeout`/`hookTimeout` 30 s (120 s with `CI`), one database per
  run: `AOM_TEST_DB_URL`, else `aom_test_<AOM_TEST_RUN_ID>`, else `aom_test_core`.
- `test/global-setup.ts` (main process, once per run): creates the run database (marked with `RUN_MARK` when it is a
  per-run one), sweeps marked `aom_test_[a-z0-9]+` databases older than 12 h, runs all 400 migrations, sets a per-run
  temp root, and drops the run database at teardown.
- Almost every DB file creates **one** world per file in `beforeAll` (`createWorld` → `createTestApp` → `resetDb()` +
  `createApp` + `registerBuiltins` + project/repo/workstation through HTTP). Only 3 files build a world per test.
- CI (`.github/workflows/ci.yml`) already passes `--maxWorkers=3`, but `fileParallelism: false` forces 1 worker.

### 2.2 Where the time goes (measured on devbox, in this shift, without a database)

The test Postgres (127.0.0.1:5433) is not reachable from the design sandbox, so only the part before the first query
could be measured: module import. Files fail at `resetDb()` after import, so the vitest "import" figure is the real
per-file import cost.

| Run (same 6 DB files: cards, agents, backlog, desk-levels, hooks, forms) | Duration | import | transform |
|---|---|---|---|
| default (`isolate: true`, one fresh worker per file) | 107.9 s | 104.3 s | 39.4 s |
| `--no-isolate` (module graph kept in the worker) | 35.3 s | 34.5 s | 26.0 s |

Import breakdown (`--experimental.importDurations.print`), isolated run: first file 48.9 s (cold: Vite transforms the
graph), then **9 to 10 s per file** (forms 10.4 s, backlog 9.8 s, agents 9.0 s) with a warm transform cache. Nearly all
of it is `test/helpers/app.ts` → `src/app.ts` (about 1,500 modules evaluated through Vite's module runner). With
`--no-isolate` the graph is evaluated once per worker and later files import in milliseconds.

Earlier numbers (vault, ledger): GWP-365 measured about 13 s fixed cost per file (transform, import, `createWorld`);
`code-v6.test.ts` alone takes about 494 s; devbox ran 169 files in 30 min (about 10.6 s per file).

Rough model, to be replaced by the baseline:

- Sequential today: 769 × ~10.6 s ≈ **135 min**. Of that, ~643 × 9.5 s ≈ 100 min is module import; the remaining
  ~35 min is `resetDb` + app start + `createWorld` + the tests themselves.
- Parallel only (isolate kept), 4 workers: ≈ 135 / 4 ≈ 34 min, before CPU contention. **Does not fit.** It would need
  8+ workers on a box that already runs 16 shifts.
- Shared module graph (`isolate: false`) + 4 workers: one cold import per worker (~35-50 s) + ~35 min / 4 + the
  isolated files (~55 × 10 s / 4 ≈ 2.5 min) ≈ **12-15 min**. Fits with margin, also at niceness 10 under load.

So module import is the dominant fixed cost, and parallelism alone is not enough: the design does both.

### 2.3 Vitest 4.1 facts the design relies on (read in `node_modules/vitest/dist`)

- One global pool for all projects. `VITEST_POOL_ID` is set in the worker at start, value `1..maxWorkers`; an id is
  taken from a free list when a runner starts and freed when it ends (`Pool.getWorkerId`/`freeWorkerId`). **No two
  runners that run at the same time have the same id, across all projects.** A database named after the pool id is
  therefore never used by two workers at once.
- Projects run in groups by `sequence.groupOrder`, lowest first; a group starts after the previous one ended. All
  projects in one group must resolve the same `maxWorkers` (vitest throws otherwise).
- A non-isolated runner is kept for the next file **only if the next queued file is also non-isolated and of the same
  project** (`Pool.schedule`, `isEqualRunner`). Mixing isolated and shared files in one group throws the warm module
  graph away. So isolated files get their own group.
- `maxWorkers`: the project's own value, else the root value (the CLI `--maxWorkers` sets the root), else CPUs − 1.
- `globalSetup` runs for the root project and for **every project that has one**. A project with `extends: true`
  inherits the root `globalSetup` and would run it again. Projects must therefore not use `extends: true`; they spread a
  shared options object instead, and `globalSetup` stays on the root only.
- `setupFiles` run in the worker before **each** test file, also with `isolate: false`.
- `experimental.viteModuleRunner: false` (native Node import) is not usable: `src` has TypeScript parameter properties,
  which Node's type stripping refuses (measured).

### 2.4 Parallel hazards found in the test files

- **Database**: every isolation problem of today comes from the one shared database. With one database per worker,
  `resetDb` (TRUNCATE), projection rebuilds, `migrate()` into a test schema, `MIGRATION_LOCK_ID` advisory locks,
  LISTEN/NOTIFY and `pg_terminate_backend(<own pid>)` are all per database, so they stop colliding.
  `run-database.test.ts` creates `aom_e2e_t<random>` databases with unique names. No file needs the whole server alone.
- **Mailpit**: shared with other projects already; helpers always filter by a unique recipient. Parallel safe.
- **Ports**: no test listens on a fixed port (all `port: 0`).
- **Temp files**: every test uses `mkdtemp`; the run's temp root is shared by the workers, names stay unique.
  (`installer-simple-mode.test.ts` only passes the string `tmpdir()/aom-fixed-dir` to a stub.)
- **Shared module graph (`isolate: false`) only**: files that patch modules or process state leak into the next file of
  the same worker. Found by grep: `vi.mock` (20 files), `vi.spyOn`/`vi.stubGlobal`/`vi.stubEnv` and test-only setters
  (29 files), `process.env.X =` (3), `vi.useFakeTimers` (1); about 50 distinct files. `src` also holds module-level
  state that survives between files of one worker: throttles and caches such as
  `public-forms/cleanup.ts` (`running`, `lastStart`), `assistant/limits.ts` (`used`), `catalogue/loader.ts` (`byId`,
  immutable rows), `blog/releases.ts` (`override`, `cache`), `delivery/dns.ts` (`resolver`),
  `routes/public-api-write.ts` (`testOperations`), `release/docs-prep-auto.ts`, `commands/provider-keys.ts`. Most are
  keyed by random ids and harmless; the ones a test resets through a `…ForTests()` hook are exactly the files that must
  run isolated.
- No `process.on(...)` listener is registered by `createApp`, so shared workers do not pile up listeners.

### 2.5 Fixed costs per file

| Cost | Today | After |
|---|---|---|
| Vite transform of the module graph | once per run (main process) | unchanged |
| Module import (`src/app.ts` graph), ~9-10 s | every file | once per worker for the shared project; every file only for the ~50 isolated files |
| Migrations (400 files) | once per run (global setup) | once per run into the template database, then `CREATE DATABASE … TEMPLATE` per worker (a file copy, no migration) |
| `resetDb()` (TRUNCATE of ~350 tables + `RESTART IDENTITY`) | every `createTestApp` | measured in the baseline; made cheaper only if it is significant (section 4.5) |
| argon2 hash of the test password | once per file (module cache) | once per worker (shared project) |
| `createApp` + `registerBuiltins` + `createWorld` HTTP calls | every file | unchanged (they are what the tests exercise) |

## 3. Options compared

| Option | Gain | Risk | Verdict |
|---|---|---|---|
| A. File parallelism, one DB per worker, isolate kept | ≈ ×(workers), but each file still pays ~10 s import | low | not enough alone (≈34 min at 4 workers) |
| B. A + shared module graph (`isolate: false`) for files that do not patch modules | removes ~100 min of import | cross-file leaks of module state; contained by auto-isolation, a forced-isolation switch and the order checks | **chosen** |
| C. vitest `--shard` across several check jobs | linear | needs a change to the check runner and its limit handling (out of scope, "do not change the check") | later add-on only (CEO decision on GWP-365) |
| D. Native imports (`viteModuleRunner: false`) | large | `src` is not erasable-only TS | not possible |
| E. Migrate each worker DB | simple | 400 migrations × workers at start | replaced by template clone, migrate kept as fallback |
| F. Cache built-ins in the template DB, skip `registerBuiltins` | small | changes what `resetDb` leaves behind | no |

## 4. Design

### 4.1 Projects and worker count (`apps/server/vitest.config.ts`)

Three projects, defined inline (no `extends: true`), all spreading one shared options object (`env`, `testTimeout`,
`hookTimeout`, `setupFiles`); `globalSetup` and `maxWorkers` only at the root.

| Project | Files | `isolate` | `groupOrder` | Workers |
|---|---|---|---|---|
| `server` | all files not listed below | `false` | 2 (was 0) | root `maxWorkers` |
| `server-isolated` | files that patch modules or process state (auto-detected + a short hand list) | `true` | 3 (was 1) | root `maxWorkers` |
| `server-sequential` | files that must run alone (hand list with a reason each; **empty at the start**) | `true` | 1 (was 2, see 4.3) | `maxWorkers: 1` |

Leave a project out of `projects` when its list is empty (vitest must not report "no test files" for it).

Worker count:

```ts
import { availableParallelism } from 'node:os';

/** AOM_TEST_WORKERS: a whole number ≥ 1 (capped at the CPU count). Default: half of the CPUs, 1 to 8 (see 4.1.1). */
export function resolveWorkers(raw: string | undefined, cpus = availableParallelism()): number {
  if (raw === undefined || raw.trim() === '') return Math.max(1, Math.min(8, Math.floor(cpus / 2)));
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`AOM_TEST_WORKERS must be a whole number of at least 1, got "${raw}"`);
  return Math.min(n, cpus);
}
```

devbox (16 CPUs) → 4; an 8-CPU laptop → 2; a 4-CPU CI runner → 1 (CI passes `--maxWorkers=3`, which still wins because
it sets the root value). The bound keeps a loaded devbox from pushing tests into their 30 s timeout and keeps the
connection count sane (section 7). Put `resolveWorkers` and the file grouping in a small module
(`apps/server/test/file-groups.ts`) so the config stays short; the config imports it.

File grouping (`apps/server/test/file-groups.ts`), computed when the config loads (769 small reads, a few ms), so a new
file that mocks modules goes to the isolated project without anyone editing a list:

```ts
// A file that patches modules or process state must not share a worker's module graph with other files.
export const PATCHES_SHARED_STATE =
  /\bvi\.(mock|doMock|unmock|spyOn|stubGlobal|stubEnv|useFakeTimers)\b|\w+For(Tests?|Testing)\(|process\.env\.[A-Za-z0-9_]+\s*=(?!=)|\bdelete process\.env\b|globalThis\.\w+\s*=(?!=)|\bprocess\.(umask|chdir)\(/;

/** Files that need their own worker though the pattern does not see it: file → why (found by the order checks). */
export const ISOLATED: Record<string, string> = {};
/** Files that must run alone, after everything else: file → why. */
export const SEQUENTIAL: Record<string, string> = {};

export function groupTestFiles(dir: string, opts: { isolateAll: boolean }): { shared: string[]; isolated: string[]; sequential: string[] } { … }
```

`AOM_TEST_ISOLATE=1` puts every non-sequential file in `server-isolated` (a debugging switch: if a failure looks like a
leak between files, run with it; slower, same tests).

Keep the existing comments' intent: replace "All suites share the run's test database; run files one at a time" with
a comment that says each worker has its own database (section 4.2). `testTimeout` and `hookTimeout` stay exactly as
they are.

#### 4.1.1 Default worker count (decided in the build, from measurements)

The design first said a quarter of the CPUs, 1 to 4. The build measured the suite at about 98 minutes of test time (sum
of the per-file times, section 9): 4 workers on devbox (16 CPUs) would need about 25 of the 30 minutes, too little room
for a loaded workstation. 8 workers finished the full suite in 12.6 minutes with no `too many clients` and no deadlock.
Decision: **half of the CPUs, 1 to 8** (8 on devbox). `AOM_TEST_WORKERS` lowers it on a busy machine.

### 4.2 One database per worker

Naming: `<base>_w<VITEST_POOL_ID>`, where `<base>` is the run database (`aom_test_<run id>`, `aom_test_core`, or the
name in `AOM_TEST_DB_URL`). Examples: `aom_test_c1a2b3c4d5e6f7a8b9c0d1e2_w3` (33 characters, under Postgres' 63),
`aom_test_core_w1`, CI `aom_test_w2`. Derived from the base URL by replacing the path only, so host, port, user and
options stay the base test URL's.

**Changed in the build (section 9.3):** a pool id is private only to a long-lived shared worker. Isolated and sequential
files (a fresh process per file) get a database per process, `<base>_w<pool id>p<pid>` (for example
`aom_test_core_w3p4711`, at most 44 characters for a run id of 24), because the pool starts the next file's process on a
pool id while the previous one is still alive. The projects with `isolate: true` set `AOM_TEST_DB_PER_PROCESS=1`; an
existing `…p<pid>` database (an ended process whose id was given out again) is dropped and cloned again. The name
patterns of `db.ts`, `workerPattern` and the stale sweep accept the optional `p<pid>`. They are dropped at teardown with
the others; a killed run's go the same way as `_wN` ones.

The base database becomes the **template**: it is created and migrated once by the global setup as today, and no test
connects to it any more.

Lifecycle:

1. **Global setup, start** (`test/global-setup.ts`, main process, once):
   1. as today: ensure the base database, sweep stale marked run databases, `migrate(base)`;
   2. **drop this base's leftover worker databases**: every *marked* database matching `^<base>_w\d{1,3}$`, any age,
      `DROP DATABASE … WITH (FORCE)`. They can only come from an earlier run on the same base that was killed. An
      *unmarked* database with such a name (made by hand) stops the run with a clear error and is never dropped;
   3. **sweep stale worker databases of other bases**: marked, matching `^aom_test(_[a-z0-9]+)?_w\d{1,3}$`, not of this
      base, marker older than `WORKER_STALE_MS` = 2 h, **and** no session connected to it
      (`NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = d.datname)`). 2 h is four times the check limit; the
      connection test protects a run that is unusually long but alive;
   4. log one line: `test databases: template <base>, one per worker <base>_w1..w<N> (AOM_TEST_WORKERS=<N or default>)`.
2. **Worker setup file** (`test/worker-database.ts`, new, first entry of `setupFiles`, runs before each file):
   1. read the base from a dedicated env var (`AOM_TEST_BASE_DB_URL`, set in the config's `env` next to
      `DATABASE_URL`), never from `DATABASE_URL`, so a second file in the same worker does not add a second suffix;
   2. `process.env.DATABASE_URL = workerDatabaseUrl(base, process.env.VITEST_POOL_ID ?? '1')` before the test file (and
      so `helpers/db.ts`, `loadConfig`, spawned CLIs) reads it;
   3. once per worker process (memo on `globalThis`), ensure the database: on an admin connection to `postgres`, take
      `pg_advisory_lock(<fixed key>)` (serializes the clones of all workers of all runs; each takes well under a
      second), and if the database does not exist, `CREATE DATABASE <name> TEMPLATE <base>` and mark it
      (`COMMENT … RUN_MARK + ISO time`, the existing format, so every existing sweep can parse it). If the clone fails
      with `55006` (someone is connected to the template, for example a developer's psql on `aom_test_core`), retry 3
      times 250 ms apart, then fall back to `CREATE DATABASE` + `migrate(workerUrl)` and log that it did;
   4. log once per worker: `worker <id> uses database <name> (created from template|reused)`.
   An existing worker database during a run is always this run's own (step 1.2 removed older ones), so reuse is safe.
3. **Global setup, teardown**: drop every marked `^<base>_w\d{1,3}$` `WITH (FORCE)` and log
   `dropped worker databases: <names>`; then, as today, drop the base when this run created it. Errors are swallowed as
   in `dropRunDatabase` (the next run's step 1.2 or 1.3 removes them).
4. **Killed run** (SIGTERM skips the teardown, see the comment in `global-setup.ts`): its worker databases stay, marked.
   The next run on the same base drops them at start (1.2); runs on other bases drop them after 2 h once nothing is
   connected (1.3); the base database itself goes with the existing 12 h sweep, unchanged.

Helpers (`apps/server/test/helpers/run-database.ts`, shared with the E2E harness: keep it erasable-only TypeScript,
importing only `pg` and node built-ins; existing signatures stay compatible):

- `workerDatabaseName(base: string, poolId: string): string` and `workerDatabaseUrl(baseUrl, poolId)`: validate
  `poolId` is `^\d{1,3}$` and the result against `NAME_RE`;
- `createRunDatabase(c, name, { replaceMarked, template? })`: new optional `template` → `CREATE DATABASE x TEMPLATE y`
  (both quoted with `quoteIdent`);
- `dropMarkedDatabases(c, pattern): Promise<string[]>` and `sweepStaleWorkerDatabases(c, { pattern, keepPrefix,
  staleMs })` (marked + old + no connection); reuse `staleRunDatabases` for the marker/age filter;
- `WORKER_STALE_MS = 2 * 3600_000`.

`helpers/db.ts`: widen the guard to accept a worker suffix and nothing else:
`/\/aom_test(_[a-z0-9]+)?(_w\d{1,3})?$/`. Exports and behaviour stay the same for its importers.

### 4.3 Which files stay sequential, and why

None need to for database reasons (section 2.4): every reason the files ran one at a time was the shared database,
which is gone. `server-sequential` started **empty**; after the first full run it holds `run-database.test.ts` (it
creates and drops databases on the test server; next to 8 workers cloning theirs, its `CREATE DATABASE` waited past the
30 s hook and test timeouts; it passes alone and with 4 workers). In the third build shift it timed out once more while
running alone **after** the other files, so `server-sequential` now runs **first** (`groupOrder` 1, then `server` 2,
`server-isolated` 3; not 0, see 9.4), before this run's workers write to the database server: `DROP DATABASE` waits for a checkpoint,
measured 0.3 to 11.6 s on the shared test server. A file goes there only when the order checks (section 6, steps 4
and 5) show it fails in parallel and passes alone, and the cause is CPU timing rather than shared data (which can no
longer happen); each entry gets its reason in `SEQUENTIAL`. Moving a file never changes the file.

`server-isolated` (own fresh worker per file, still parallel): the files `PATCHES_SHARED_STATE` matches (about 50), plus
any file the order checks show leaking module state, each with its reason in `ISOLATED`.

Environment-only failures (`installer-legacy.test.ts`, the sandbox file-owner tests in the key-files tests) stay where
they are and are reported as they are.

### 4.4 Per-file timing report (`apps/server/test/reporters/file-timings.ts`, new)

A vitest reporter, used only when asked for (`--reporter=default --reporter=./test/reporters/file-timings.ts`), writing
to the path in `AOM_TEST_TIMINGS`:

- per file (`onTestModuleEnd`, `testModule.diagnostic()`): project, state, tests, `prepareDuration`,
  `environmentSetupDuration`, `collectDuration` (import), `setupDuration`, `duration` (tests), and the sum;
- per run (`onTestRunEnd`): wall time from `onTestRunStart`, files and tests by state, workers, the 40 slowest files.

It is the same tool for the baseline and the after-report, so the two are comparable. It changes nothing when not
passed.

### 4.5 `resetDb()` (only if the baseline shows it matters)

Add a timing around `resetDb` to the first parallel run (temporary log, not committed, or the reporter's setup time).
If its median is above 0.3 s, replace the body with an equivalent cheaper one, otherwise leave it and say so in the
handoff:

1. tables = `pg_tables` in `public` except `schema_migrations` (queried every time: some tests create or rebuild tables);
2. non-empty ones in one statement: `SELECT 't1' WHERE EXISTS (SELECT 1 FROM "t1") UNION ALL …`;
3. `TRUNCATE <non-empty> CASCADE` when there are any;
4. restart the identity sequences **owned by** public tables (`pg_depend`, as `TRUNCATE … RESTART IDENTITY` does) whose
   `pg_sequences.last_value IS NOT NULL`: `ALTER SEQUENCE … RESTART`.

The end state is the same as today's (every public table empty, every owned sequence at its start). Keep the `40P01`
retry in `q()`.

### 4.6 Documentation

`CONTRIBUTING.md` (server tests section, the apps/server test documentation) and `CLAUDE.md` ("Running the tests"):

- files run in parallel, one database per worker (`<base>_w<N>`, created from the migrated run database, dropped at the
  end; leftovers of a killed run are removed by the next run);
- `AOM_TEST_WORKERS` (default: half of the CPUs, 1 to 8, see 4.1.1), `--maxWorkers` still works; `AOM_TEST_ISOLATE=1`;
- the three projects and how a file gets into `server-isolated` / `server-sequential`;
- only one run per base database at a time (as before); use `AOM_TEST_RUN_ID` or `AOM_TEST_DB_URL` for a second run;
- how to make the timing report;
- replace "The full server run takes about 20 minutes" and the `--maxWorkers=3` hints with the measured after-report
  time.

## 5. Files to change

| File | Change |
|---|---|
| `apps/server/vitest.config.ts` | projects, root `maxWorkers`, `AOM_TEST_BASE_DB_URL` in `env`, `setupFiles`; timeouts unchanged |
| `apps/server/test/file-groups.ts` (new) | `resolveWorkers`, `PATCHES_SHARED_STATE`, `ISOLATED`, `SEQUENTIAL`, `groupTestFiles` |
| `apps/server/test/worker-database.ts` (new) | per-worker database, section 4.2 step 2 |
| `apps/server/test/global-setup.ts` | steps 1.2-1.4 and 3 |
| `apps/server/test/helpers/run-database.ts` | worker name/URL, template option, drop/sweep helpers |
| `apps/server/test/helpers/db.ts` | guard regex; `resetDb` only per section 4.5 |
| `apps/server/test/reporters/file-timings.ts` (new) | timing reporter |
| `CONTRIBUTING.md`, `CLAUDE.md` | section 4.6 |
| `docs/investigations/GWP-504-…` (this file) | baseline and after-report tables (section 6) |

`apps/server/src/db/migrate.ts`: no change (used as is by the fallback in 4.2). No `src` change at all.

Unit coverage of the new logic: `run-database.test.ts` already tests the helpers in this file, and the card requires
the test count to stay equal to the baseline, so **do not add test cases**. The new pure helpers (`resolveWorkers`,
`workerDatabaseName`, `PATCHES_SHARED_STATE`, `groupTestFiles`) are proven by the runs in section 6 (worker names in the
log, `AOM_TEST_WORKERS=1` vs default, the leftover check). Say so in the handoff.

## 6. Build order and measurements

1. **Commit the timing reporter alone** (no behaviour change). Then the **baseline**, on the unchanged config, on
   devbox, without the 30-minute kill (expect 2 to 2.5 h, files one at a time):

   ```sh
   cd apps/server
   AOM_TEST_RUN_ID=gwp504base AOM_TEST_TIMINGS=../../docs/investigations/GWP-504-baseline.json \
     timeout 4h pnpm exec vitest run --reporter=default --reporter=./test/reporters/file-timings.ts
   ```

   This is longer than a shift: ask DevOps (`aom devops`) to run exactly this in the card worktree. If that is not
   possible, run it as `--shard=1/4` … `--shard=4/4`, each with its own `AOM_TEST_RUN_ID`, report the sum of the
   per-file times and the method. Record in this report: total wall time, files, tests, failures, the 40 slowest
   files, and the median import / setup / test time per file. Attach it to the card (comment with the summary) **before**
   building the change (acceptance 1).
2. Build sections 4.1-4.4 (and 4.6).
3. First parallel run with the default workers and the timing reporter. Check the log for the worker lines (one
   database name per pool id), no `deadlock detected`, no `too many clients`. Decide 4.5 from the setup times.
4. **Order checks** (the leak net for `isolate: false`): run once with the default workers and once with
   `AOM_TEST_WORKERS=1` (all shared files then run in one worker, in one order). Compare the failing sets with the
   baseline. A file that fails only in one of them and passes alone goes to `ISOLATED` (module state) or `SEQUENTIAL`
   (CPU timing) with its reason. Re-run until both match the baseline. The single-worker run is a validation run, not
   the check: it may take 40-60 min; run it with `timeout 90m`.
5. Two full runs in a row with the default; after each: `SELECT datname FROM pg_database WHERE datname LIKE
   'aom_test%\_w%'` shows none of this run's databases.
6. Kill test: start a run, `kill -TERM` the vitest process after ~2 min, check its `<base>_wN` databases are still
   there, start a new run **on the same base** (`AOM_TEST_RUN_ID` reused, or `aom_test_core`), check the log line of
   step 1.2 drops them and the run passes; then show a different-base leftover older than 2 h with no connection is
   swept (age the marker by hand with `COMMENT ON DATABASE` in a scratch database, never a real one).
7. **After-report**: the normal command with the 30-minute limit (`timeout 30m pnpm --filter @aom/server test` with a
   run id and the timing reporter): total wall time, files, tests, failures, slowest files, next to the baseline in
   this report (acceptance 3, 4, 10). Then the post-merge run confirms on the real check.
8. Diff check: `git diff` of `vitest.config.ts` shows `testTimeout` and `hookTimeout` untouched; no `.skip`, `.only`,
   `.todo` or assertion change in any test file (`git diff --stat -- apps/server/test/*.test.ts` is empty).

## 7. Risks

| Risk | Mitigation |
|---|---|
| Module state leaks between files of a shared worker (flaky, order dependent) | auto-isolation pattern, `ISOLATED` list from the order checks, `AOM_TEST_ISOLATE=1` switch, both orders compared |
| Postgres connections: per worker up to the app pool (20) + admin pool (2) + file pools; the test server is shared with other runs | default 4 workers; check `SHOW max_connections` and the peak `count(*)` of `pg_stat_activity` during step 3; lower the default if it gets close (do not change the server's setting in this card) |
| `CREATE DATABASE … TEMPLATE` refused while someone is connected to the base | nobody connects to it any more; retry, then migrate fallback |
| Two runs on the same base at once (e.g. two developers on `aom_test_core`) | was already broken; now the second run drops the first one's worker databases at start and the first fails loudly instead of corrupting data silently; documented |
| Long poles (`code-v6.test.ts` ~8 min) start late | vitest sorts by cached duration, else by file size (biggest first); if the after-report shows a long pole starting late, add a small `sequence.sequencer` that puts the known slow files first |
| An isolated runner's exit is not awaited before its pool id is reused | same as today's sequential runs (the next file reuses the database while the old process finishes); `q()` keeps its `40P01` retry |
| CPU load on devbox (16 shifts, niceness 10) | bounded default, `AOM_TEST_WORKERS` to lower it; the model leaves about half of the 30 minutes spare |
| Memory: each shared worker holds the whole graph (~1 GB) | 4 workers on devbox (31 GB free at the time of measuring) |
| `run-database.ts` is also loaded by the E2E harness with Node type stripping | erasable-only syntax, optional new option, no new imports |

## 8. Acceptance criteria → design

| Criterion | Where |
|---|---|
| Baseline attached before the build | 4.4, 6.1 (measured with the reporter, before any behaviour change) |
| Design written and agreed: parallelism, DB lifecycle, fixed costs, sequential files | 4.1, 4.2, 2.5 + 4.5, 4.3 (this report) |
| Summary within 30 minutes on devbox | 2.2 model (≈12-15 min), 6.7 measured |
| Same file and test counts, nothing skipped or weakened | projects only regroup files; 6.4, 6.7, 6.8 |
| No time limit raised | 4.1 (timeouts unchanged), 6.8; the check limit is not touched |
| Each worker its own database | 2.3 (pool id uniqueness), 4.2, worker log lines (6.3) |
| Two runs in a row pass, no worker DB left | 4.2 step 3, 6.5 |
| Killed run does not break the next | 4.2 steps 1.2, 1.3, 4; 6.6 |
| Worker count by env var, documented | 4.1 `AOM_TEST_WORKERS`, 4.6 |
| After-report next to the baseline | 4.4, 6.7 |

## 9. Build measurements (devbox, 2026-12-23)

| Run | Config | Wall | Files | Tests | Sum of per-file time | Failed files |
|---|---|---|---|---|---|---|
| Sample (every 48th file, 17 files) | original (sequential) | 328 s | 17 | 159 passed | 316 s | 0 |
| Same sample | parallel, default workers (4) | 150 s | 17 | 159 passed | 343 s | 0 |
| Full suite, `AOM_TEST_WORKERS=8`, run id `gwp504full`, `timeout 27m` | parallel | **758 s** (vitest summary printed) | 774 (762 passed, 11 failed, 1 skipped) | 7,804 (7,759 passed, 21 failed, 24 skipped) | 5,869 s | see below |

- Module import with a warm transform cache is now 2-3 s per file on the original config (median collect 2.3 s), not 9-10 s; the shared
  project brings it to ~10-30 ms. Most time is in the tests themselves: sum of per-file times ≈ 98 min, so the default of 4 workers
  is expected near 25 min, 8 workers 12.6 min measured. Slowest: code-v6 484 s, recommendations 174 s, manual-qa 101 s.
- Each worker logged its own database (`aom_test_gwp504full_w1` … `_w8`, created from template); teardown logged all eight dropped.
  No `deadlock detected` or `too many clients` in the log.
- Failed files in that run (not yet compared with a baseline): installer-release, installer-legacy (environment, named on the card),
  installer-instances, empty-repo, org-mode, cli-password-stdin, admin-create, run-database (CREATE DATABASE hook/test timeouts at
  30 s under 8 workers), ceo-review-discussion, desk-snooze (401), public-api-replay-floor. org-provider-keys fails identically on
  the original config (pre-existing).

### 9.1 Triage of the failed files (devbox, 2026-12-23, second build shift)

The 11 files that failed in the 8-worker run, plus `costs.test.ts` and `ceo-authority.test.ts` from the earlier run,
ran as one 12-file selection on the new config (4 workers, run id `gwp504tri`) and on the original config (files one
at a time, `vitest.config.ts` of the base commit, run id `gwp504tro`):

| File | New config (4 workers) | Original config (sequential) | Verdict |
|---|---|---|---|
| admin-create | 1 failed (tsx `createIpcServer`) | 1 failed, same | environment (tsx cannot open its IPC socket in the sandbox) |
| cli-password-stdin | 2 failed (tsx `createIpcServer`) | 2 failed, same | environment, as above |
| installer-release | 1 failed (`detect_docker` rootful/shared) | 1 failed, same | environment (Docker socket of the host) |
| installer-instances | 1 failed (`creates guildwise-runner-uat ...`) | 2 failed (same one + `installs into /usr/local/lib/guildwise/<name>/ ...`) | environment (installer paths and users of the host) |
| empty-repo | 1 failed (`two projects on the same remote are each checked once`) | 1 failed, same | pre-existing |
| run-database | passed | passed | load: `CREATE DATABASE` timed out at 30 s next to 8 cloning workers → `SEQUENTIAL` |
| ceo-review-discussion, desk-snooze, org-mode, public-api-replay-floor, costs, ceo-authority | passed | passed | not reproduced alone or with 4 workers; checked again in the full runs below |
| org-provider-keys (earlier) | — | fails the same on the original config | pre-existing |

Totals of the selection: new config 5 failed / 7 passed files, 6 failed / 197 passed tests; original config 5 failed /
7 passed files, 7 failed / 196 passed tests (installer-instances has one environment failure more there). Same 203
tests in both.

### 9.2 Full runs at the new default (8 workers on devbox), `timeout 30m`

| Run | Commit | Wall | Files | Tests | Failed files |
|---|---|---|---|---|---|
| `gwp504d1` | 2a344a1c9 (default 8, run-database sequential) | **866 s** (summary printed) | 775: 764 passed, 10 failed, 1 skipped | 7,817: 7,784 passed, 13 failed, 20 skipped | 6 environment/pre-existing (admin-create, cli-password-stdin, installer-instances, installer-legacy, installer-release, empty-repo) + forms-offline-flow, public-forms-complete-race (`deadlock detected` in `resetDb`), remote-worker-heartbeat (all `server-isolated`), run-database (30 s timeout, alone at the end) |
| `gwp504d2` | 508f3a97c (tried: end other connections on a reused worker database) | 939 s | 775: 758 passed, 16 failed | 7,817: 7,731 passed, 38 failed, 48 skipped | worse: 7 unhandled `terminating connection` errors, ci-manual lost its data mid-test (`project not found`), another `resetDb` deadlock. Reverted (9738e71a6). |

Slowest files (d1): code-v6 560 s, recommendations 180 s, manual-qa 107 s, requirement-gate 105 s. Median per file 3.0 s
(collect 13 ms). Sum of per-file time 6,500 s.

**Open finding (not fixed):** in `server-isolated`, a fresh process for the next file found up to 5 live connections on
its `<base>_w<pool id>` database, and data vanished in the middle of a test. The likely cause: two isolated files with
the same `VITEST_POOL_ID` run at the same time in vitest 4.1, so a per-pool-id database is **not** private for isolated
files. Every failure only in the parallel runs is in `server-isolated` or comes from the load. All of them pass alone and
on the original config. Proposed fix for the next build: isolated and sequential files get a database per process
(`<base>_w<pool id>p<pid>`, cloned in the setup file and dropped by the global setup). That needs the name pattern in
db.ts, run-database.ts and the global setup widened.

Leftovers: after `gwp504d1` and `gwp504d2`, `pg_database` showed none of their `_wN` databases (teardown logged all
eight dropped). The `aom_test_gwp504after_w1..w4` left by the killed run of the first build shift were swept by the
2-hour rule.

Kill test (`gwp504k`): `timeout -s TERM 100s` on a full run → exit 124, `aom_test_gwp504k_w1..w8` left behind. The next
run on the same base logged `dropped worker databases left by an earlier run: …_w1 … _w8`, passed 33/33
(costs + run-database), and dropped its own `_w1`. The run database `aom_test_gwp504k` itself stayed (the next run on that
id replaces it).

resetDb (4.5): not measured on its own; per-file setup median is 2 ms, so it was not rewritten.

Not done: the sequential baseline (2.5-4 h, longer than a shift), the comparison of `AOM_TEST_WORKERS=1` with the
default, and a green full run.

### 9.3 Per-process databases for isolated files (third build shift, devbox, 2026-12-23)

Built the fix proposed in 9.2: the projects with `isolate: true` set `AOM_TEST_DB_PER_PROCESS=1`, and
`test/worker-database.ts` then clones `<base>_w<pool id>p<pid>` (section 4.2). The trial confirmed the cause: pool id 1
was handed to three isolated processes in one 11-file run (`…_w1p160`, `…_w1p206`, `…_w1p338`).

| Run | Config | Wall | Files | Tests | Notes |
|---|---|---|---|---|---|
| `gwp504p1`: the 9 files that failed only in parallel + costs, ci-manual(-binding), run-database | per-process DBs, sequential last | — | 11: 2 failed | 112: 3 failed | remote-worker-heartbeat 1 (fake-timer assertion, step `input` instead of `voice`), run-database 2 (30 s timeouts while running **alone at the end**) |
| `gwp504p3`: same 11 files | per-process DBs, **sequential first** | 134 s | **11 passed** | **112 passed** | teardown dropped 11 databases in 3.2 s; no deadlock |
| `gwp504e1`: full suite, default (8 workers), `timeout 30m` | same | killed by the 30 m limit (see below) | 310 done after 20 min | 3,724 done | devbox load average 47-50 on 16 CPUs during the run (the sequential baseline and other jobs); median per file 17.7 s, against 3.0 s in `gwp504d1` |

`DROP DATABASE` on the shared test server took 0.3 to 11.6 s (it waits for a checkpoint), `CREATE DATABASE` 40 ms
(`WAL_LOG`): the reason the sequential file now runs first, see 4.3.

`gwp504e1` failures by 20 min: the 6 environment/pre-existing files of 9.1, plus boardroom (1), recommendations (2) and
ba-tasks (4), all `Test timed out in 30000ms` in the shared `server` project, i.e. load, not isolation. None of the
9.2 isolated-only failures (forms-offline-flow, public-forms-complete-race, remote-worker-heartbeat) appeared.

Still open: a full green run at the default inside 30 min on a devbox that is not loaded by the 2-4 h sequential baseline;
the baseline itself (running on devbox since 07:52 SAST from a separate copy); `AOM_TEST_WORKERS=1` vs default; two runs
in a row. If devbox stays this loaded, 8 workers is too many: the load, not the suite, pushes tests past 30 s.

**Correction (found and fixed in 9.4):** in `gwp504p3` and `gwp504e1` `server-sequential` did **not** run first: vitest
4.1 (`groupSpecs`) moves a project with `isolate: true`, `maxWorkers: 1` and `groupOrder` 0 into a group of its own that
runs last. It now has `groupOrder` 1.

### 9.4 Fourth build shift (devbox, 2026-12-23): run order fixed, a database per worker process

- **Run order:** the cause of 9.3's correction is vitest 4.1 `groupSpecs`: a project with `isolate: true`,
  `maxWorkers: 1` and `groupOrder` 0 goes into a group of its own that runs last. `server-sequential` now has
  `groupOrder` 1 (`server` 2, `server-isolated` 3). Trial `gwp504q1`: the run-database process (`…_w1p114`) was the first
  database line of the run; 9 files / 131 tests passed, including boardroom, recommendations and ba-tasks (the 9.3
  timeouts, so load, not leaks: they pass with 4 workers at load 14).
- **Full run `gwp504e2` (run id `gwp504e1` reused, default 8 workers, `timeout 30m`, load 33-41):** summary printed after
  **1,660 s** (27.7 min): Test Files 78 failed | 707 passed | 1 skipped (786); Tests 367 failed | 7,292 passed | 289
  skipped (7,948). The file count is 786, not 775: the branch was rebased on a newer `development`, which added files.
  It also served as the kill test: it started on the 60 leftover databases of the killed `gwp504e1` run and logged
  `dropped worker databases left by an earlier run: …` before the workers started.
  **Cause of the failures:** the 8 shared workers logged only pool ids 1-7, and a second process logged
  `worker 1 uses database …_w1 (reused)`, so two **shared** workers ran on pool id 1 at the same time (166×
  `401 authentication required`, `workflow 'code' does not exist`: one file's `resetDb` emptied the other's data). A
  pool id is not private to one live process in vitest 4.1, shared or isolated.
- **Fix:** every worker process now clones `<base>_w<pool id>p<pid>` (the `AOM_TEST_DB_PER_PROCESS` switch is gone). A
  shared worker keeps its database for all of its files; an isolated file's process has one for that file. The global
  setup drops the databases of ended processes every 15 s (marked, matching this base, process gone: `kill(pid, 0)`), so
  a run holds about one per live worker; the teardown drops the rest. The in-setup drop tried first cost about 3,100 s of
  summed setup time in `gwp504e2` (DROP waits for a checkpoint under load), hence the main-process sweeper. Counts: 733
  shared, 52 isolated, 1 sequential file. Trial `gwp504q2` (10 files: sequential, isolated, and shared files that failed
  in `gwp504e2`): 10 passed, 134 tests passed, 10 process databases created, 8 dropped by the sweeper during the run, 2
  at teardown in 2.1 s.

Not done in this shift: a green full run with this fix, two runs in a row, `AOM_TEST_WORKERS=1` vs default, and the
baseline numbers (the baseline ran from a separate copy; its JSON is not reachable from this worktree).

### 9.5 Baseline and after-report (fifth build shift, devbox, 2026-12-23, quiet devbox)

The baseline is `docs/investigations/GWP-504-baseline.json` (original config, one worker, commit 4afa14ddd, run id
`gwp504base`, no time limit). The branch was then rebased on `development` 3240e9916, which has 16 more test files and
more tests in 17 existing files. The after-reports ran at 3240e9916 + this branch, through the normal command with the
30-minute limit: `AOM_TEST_RUN_ID=<id> AOM_TEST_TIMINGS=<file> timeout 30m pnpm exec vitest run --reporter=default
--reporter=./test/reporters/file-timings.ts` (default workers: 8 on the 16-CPU devbox).

| Run | Config | Wall | Files | Tests | Sum of per-file time | Median per file |
|---|---|---|---|---|---|---|
| Baseline `gwp504base` (4afa14ddd) | original, 1 worker | **6,260 s** (104 min) | 775: 771 passed, 3 failed, 1 skipped | 7,817: 7,797 passed, 5 failed, 15 skipped | 6,147 s | 6.5 s (collect 3.1 s) |
| After `gwp504f1` (3240e9916 + branch) | 8 workers, `timeout 30m` | **637 s** (10.6 min, summary printed) | 791: 781 passed, 9 failed, 1 skipped | 8,000: 7,970 passed, 15 failed, 15 skipped | 4,924 s | 3.0 s (collect 10 ms) |
| `gwp504f2` (the run right after) | same | killed from outside after 10 min (exit 144, not the 30 m limit) | — | — | — | — |
| `gwp504f2` again (kill test) | same | not finished in this shift: devbox load average rose to 60-69 on 16 CPUs (other jobs) | 1,103 result lines after 15 min | — | — | — |

Slowest files in `gwp504f1`: code-v6 362 s, runner-gateway 121 s, recommendations 100 s, stop-loss-rebuild 78 s,
r2-sessions 69 s (baseline: code-v6 203 s, recommendations 79 s, r2-sessions 58 s).

**Counts.** The 775 baseline files all ran in `gwp504f1` with no file missing; per file, the test count is equal or higher.
Every higher count is in a file that `development` changed between 4afa14ddd and 3240e9916 (the number of
`it(`/`test(` declarations grew in each: involvement-approvals, public-api-read/-webhooks/-ada/-cards/-never-list/-openapi,
maintenance-writes, ceo-operator-backlog, verdict-binding(-classic), suite-jobs, pr-review-card-prs, ceo-policy-reset,
pr-review-workflow-stage, involvement-go-with, outbox-work-ref): 7,817 → 7,881 tests in the 775 common files, plus 119
tests in the 16 new files. No skipped count went up (15 in both); this branch changes no test file.

**Failures in `gwp504f1`, each checked:**

| File | Failed | Baseline | Verdict |
|---|---|---|---|
| installer-release | 1 (`detect_docker`) | 3 failed | environment (Docker socket of the host; 9.1) |
| codespaces-bootstrap | 1 | 1 failed | same as baseline |
| empty-repo | 1 | 1 failed | same as baseline |
| admin-create, cli-password-stdin | 1, 2 | passed | sandbox environment: tsx cannot open its IPC socket here; fail the same on the original config in the sandbox (9.1) |
| installer-instances, installer-legacy | 1, 1 | passed | sandbox environment (host paths and users, file owner; installer-legacy named on the card) |
| member-removal | 4 (30 s timeout in the first test, the rest follow from it) | passed at 4afa14ddd | **fails the same on the original config at 3240e9916**, alone: `vitest run -c <vitest.config.ts of 3240e9916> test/member-removal.test.ts test/runner-gateway.test.ts` → 7 failed / 18 passed, the same 7 tests. A regression on `development` after the baseline, not from parallelism |
| runner-gateway | 3 (30 s timeouts) | passed at 4afa14ddd | as member-removal: same 3 tests fail on the original config at 3240e9916 |

No `deadlock detected` or `too many clients` line. The log has 62 `worker N uses database …` lines, all distinct names
(`aom_test_gwp504f1_w<pool id>p<pid>`, every one `created from template`); the first is the sequential file's. The
sweeper dropped 13 of them during the run, the teardown the other 49 in **6.8 s**.

**Leftovers and kill test.** After `gwp504f1` ended normally, `pg_database` held no `aom_test%_w<n>…` database of it
(listed before `gwp504f2`). The first `gwp504f2` was killed part way and left 8:
`aom_test_gwp504f2_w1p143 … _w7p179, _w1p194`. The next run on the same run id logged `dropped worker databases left by an
earlier run:` with exactly those 8 before its workers started, then created its own; it ran with no `deadlock detected`
and no failure in its first 15 minutes, but could not finish inside this shift at load 60-69 (see the table). Still open:
a second full run in a row on a quiet devbox, and the comparison of `AOM_TEST_WORKERS=1` with the default (a full run at
one worker is the baseline itself, about 104 min; the files and tests of `gwp504f1` at 8 workers match it as shown above).

**Isolated-file databases (review point 4):** 52 isolated files, so about 52 process databases per run plus one per
shared worker. Each `CREATE DATABASE … TEMPLATE` takes about 40 ms; ended processes' databases are dropped every 15 s by the
global setup, so at most a few dozen exist at a time (each a copy of the migrated, empty template). Measured teardown:
6.8 s for 49 drops (f1).

**Run order (review point 3):** fixed in 9.4 (`groupOrder` 1 for `server-sequential`); in `gwp504f1` the sequential
file's database (`…_w1p120`) is the first worker line of the run, so the comments in `vitest.config.ts` and
`file-groups.ts` now describe what happens.

### 9.6 Sixth build shift (devbox, 2026-12-23 12:37-13:20 SAST): second run, worker-count comparison, regression check

No code change in this shift; the branch now sits on `development` c0b14f44a (26 commits after 3240e9916; in
`apps/server` only `guided-state.test.ts` gained tests and `src/commands/agents.ts` changed).

**Devbox load.** Load average 28-45 at the start, then **81-88 on 16 CPUs** (other jobs) from about 12:55. Every number
below was measured under that load, and the second complete run in a row could not be done.

| Run | Command | Result |
|---|---|---|
| `gwp504g1` | full suite, default (8 workers), `timeout 30m`, started as a background shell | killed from outside after about 10 min (exit 144: the shell's background limit, not vitest and not the 30 m limit); no summary. The failures by then were only the environment files of 9.1 (installer-instances, installer-legacy, installer-release, admin-create, cli-password-stdin) |
| `gwp504g1` again | the same, in the foreground, under `aom-env --timeout 15` | stopped by `aom-env` after 15 min (exit 124) at load 81-88, no summary. Failed files by then: the 5 environment files above, empty-repo (baseline), member-removal 4 and runner-gateway 3 (as in `gwp504f1`, see below), recommendations 1, boardroom 2, subworkflows and design-gate-owner-approval (all tests skipped after a 30 s hook timeout), all 30 s timeouts as in `gwp504e1` at load 47-50 (9.3); and assistant 1 test, failed in 4.2 s, error not printed because the run was stopped before the summary (it passed in `gwp504f1`; not checked further in this shift) |
| `gwp504sd` | 26-file subset (below), default (8 workers) | 575 s (load ~88): Test Files 1 failed, 24 passed, 1 skipped (26); Tests 4 failed, 228 passed, 5 skipped (237). The failures: `ba-tasks` 4 × `Test timed out in 30000ms` |
| `gwp504mr` | member-removal + runner-gateway on the **original** `vitest.config.ts` of c0b14f44a | 7 failed / 18 passed, see below |

**Kill test, second time (same base).** The killed `gwp504g1` left 8 databases (`aom_test_gwp504g1_w1p143`, `_w1p183`,
`_w2p144`, `_w3p150`, `_w4p151`, `_w5p158`, `_w6p169`, `_w7p175`). The next run on the same run id logged, before its
workers started:

```
dropped worker databases left by an earlier run: aom_test_gwp504g1_w6p169, aom_test_gwp504g1_w2p144, aom_test_gwp504g1_w3p150, aom_test_gwp504g1_w5p158, aom_test_gwp504g1_w1p183, aom_test_gwp504g1_w1p143, aom_test_gwp504g1_w4p151, aom_test_gwp504g1_w7p175
```

The 8 databases of the killed `gwp504f2` (other base) stayed, as designed: their markers say `aom-test-run
2026-12-23T10:07:35Z`, 57 minutes old at the time (`WORKER_STALE_MS` is 2 h). Listing used:
`SELECT datname FROM pg_database WHERE datname LIKE 'aom\_test%\_w%'`. After the stopped `gwp504g1` rerun its own 8 are
left again (stopped by `aom-env`); the next run on `gwp504g1` drops them, or the 2 h sweep of any other run.
`gwp504sd` ended normally: 13 distinct `worker N uses database aom_test_gwp504sd_w<pool>p<pid> (created from template)`
lines (the sweeper drops ended processes' databases during the run without a log line), the teardown the last 4
(`dropped worker databases in 16.3 s`), no `deadlock detected` and no `too many clients`. The `gwp504g1` rerun log has
no `deadlock detected` or `too many clients` either.

**Worker count 1 vs default (review point 2): not finished.** The subset is every 32nd test file plus
`run-database.test.ts` (26 files: 21 `server`, 4 `server-isolated`, 1 `server-sequential`, so all three projects):
`agent-draft ba-tasks brief-playbooks ceo-decision-memory ceo-signals-sweep code-v6-deploy deploy-commit-gate
desk-recipients dispatcher-isolated-passes graph-dispatch-once installer-easy-setup involvement-routing login-lockout
org-agents p3-ceo-notices post-merge-deadline project-archive public-forms-cleanup ratings release-pointer-gate
restructure-migration security-migration simulation-host testing-rebuild webauthn-assertion run-database`. The default run
took 575 s at load ~88; the `AOM_TEST_WORKERS=1` run of the same list did not fit in the rest of the shift. `ba-tasks`
failed with 30 s timeouts in it; the same file failed the same way in `gwp504e1` at load 47-50 (9.3) and passed in
`gwp504q1` at load 14 (9.4) and in `gwp504f1`, so this is the load, not a leak. Command for the next shift (run both on
a quiet devbox, compare the pass/fail set per file):

```sh
cd apps/server
AOM_TEST_RUN_ID=gwp504s1 AOM_TEST_WORKERS=1 timeout 30m pnpm exec vitest run <the 26 files above>
AOM_TEST_RUN_ID=gwp504sd timeout 30m pnpm exec vitest run <the 26 files above>
```

What the baseline already shows for one worker: `gwp504base` is the whole suite in one worker (original config); its
failure set is installer-release, empty-repo, codespaces-bootstrap. `gwp504f1` (8 workers) failed in those 3 plus
admin-create, cli-password-stdin, installer-instances, installer-legacy (fail the same on the original config in this
sandbox, 9.1: tsx IPC socket, host paths and users, file owner) and member-removal, runner-gateway (below). No other
file differs.

**member-removal and runner-gateway on the original config (review point 3).** `vitest.config.ts` of c0b14f44a (the
original: `fileParallelism: false`, no worker databases) saved as `apps/server/vitest.orig-base.config.ts` (deleted
afterwards, not committed), then from the repository root:

```sh
aom-env --timeout 12 -- env AOM_TEST_RUN_ID=gwp504mr timeout 10m pnpm -C apps/server exec vitest run \
  -c vitest.orig-base.config.ts test/member-removal.test.ts test/runner-gateway.test.ts
```

Output (load ~85):

```
 ❯ test/runner-gateway.test.ts (20 tests | 3 failed) 124101ms
     × build -> review (changes) -> rework by the original builder -> review (approve) -> test 30068ms
     × rejects review data that does not match the outcome (score required) 30003ms
     × large-risk cards need two distinct senior reviewers before test 30004ms
 ❯ test/member-removal.test.ts (5 tests | 4 failed) 35928ms
     × setup: the leaver's agent builds, the owner's reviewer bounces it, and the agent holds the card again 30026ms
     × previews what the owner inherits 85ms
     × removal: agents need a new home, claims are released with the last handoff, cards move to the owner 319ms
     × re-homing: only onto the owner's own workstation; name, history and card go on 95ms
 Test Files  2 failed (2)
      Tests  7 failed | 18 passed (25)
```

The same 7 tests as in `gwp504f1` (and as the previous shift's check at 3240e9916), with the original config: they do not
come from this branch. The three member-removal tests after the first fail because the first one (the setup) timed out.

**Still open:** a second complete full run in a row with its summary, and the 1-worker subset run. Both need a devbox
that is not at load 80+; at that load even the 26-file subset took 575 s at 8 workers.

### 9.7 Seventh build shift (devbox, 2026-12-23 13:28-14:25 SAST): two full runs in a row

Code: `worker-database.ts` no longer has the unreachable `reused` case (an existing marked database is always dropped and
cloned again; only the migrate fallback migrates); the comments in `worker-database.ts`, `helpers/db.ts` and
`workerDatabaseName` say every worker process uses `<base>_w<pool id>p<pid>`. `remote-worker-heartbeat` and
`forms-offline-flow` moved to `SEQUENTIAL` (CPU timing, reasons in `file-groups.ts`): they failed in `gwp504d1` and
again in `gwp504h1` (below), only in parallel runs; with them, 3 sequential files run first.

Both runs: `AOM_TEST_RUN_ID=<id> AOM_TEST_TIMINGS=<file> timeout 30m pnpm -C apps/server exec vitest run
--reporter=default --reporter=./test/reporters/file-timings.ts` under `aom-env --timeout 15`, default 8 workers, started
at load 28 and 14.

| Run | Commit | Wall (vitest summary) | Files | Tests | Failed files |
|---|---|---|---|---|---|
| `gwp504h1` | 782f57641 | **671 s** | 792: 782 passed, 9 failed, 1 skipped | 8,019: 7,989 passed, 15 failed, 15 skipped | the 7 below + forms-offline-flow (desk notice not written yet), remote-worker-heartbeat (step `input` instead of `voice`) |
| `gwp504h2` | b5892cede (those two sequential) | **877 s** | 792: 781 passed, 10 failed, 1 skipped | 8,019: 7,988 passed, 16 failed, 15 skipped | the 7 below + empty-repo, codespaces-bootstrap (both fail in the baseline too) + signed-runner-sweep (1: `2fa login failed: 401 ... the sign-in expired` in `superAdminSession`) |

In both: installer-instances, installer-legacy, installer-release, admin-create, cli-password-stdin (sandbox environment,
9.1), member-removal 4 and runner-gateway 3 (fail the same on the original config, 9.6). Same file and test counts in both
(792 / 8,019; development added one file after 9.6). 63 distinct `worker N uses database` names in each, no
`deadlock detected`, no `too many clients`.

**Not equal:** empty-repo and codespaces-bootstrap failed in the baseline and in `gwp504f1`/`h2` but passed in `h1`
(flaky before this card); signed-runner-sweep failed once, in `h2` (a 2FA code that expired under load; not checked
alone in this shift). forms-offline-flow and remote-worker-heartbeat passed in `h2` as sequential files.

**Leftovers.** After `h1` ended normally its teardown dropped 50 databases in 9.4 s and `pg_database` held none of
`h1` (only the killed `f2`/`g1` ones). `h2` printed its summary at 877 s, then `aom-env` (15 min cap of the shell,
not the check) stopped it during teardown: 61 `aom_test_gwp504h2_w*` were left. A one-file run on the same id
(`login-lockout`, 16 passed) logged `dropped worker databases left by an earlier run:` with those 61, and
`dropped stale worker databases of other runs:` the 8 of `f2` (now over 2 h old): the kill path once more.

Not done: the `AOM_TEST_WORKERS=1` subset run (9.6).
