# GWP-166: E2E harness: each run gets its own database and port

Base read: `a9520e0b` (origin `development`). Repository: GuildwiseHQ only.

## 1. Question

Two E2E runs on one workstation share the database `aom_e2e` and the port 4601. The global setup runs
`DROP DATABASE aom_e2e WITH (FORCE)` on the shared Postgres (127.0.0.1:5433), so a second run kills the first run's server
in the middle of a run: `terminating connection due to administrator command`, then `database "aom_e2e" does not exist`,
then `ECONNREFUSED` on 4601. If the timing is different, `CREATE DATABASE` fails on a duplicate key. How can each run get
its own database and port, with leftovers cleaned up safely, and how can the server survive an idle connection being
terminated?

## 2. Findings

### 2.1 The harness today

- `e2e/support/env.ts:7-13`: `PORT = AOM_E2E_PORT ?? 4601`, `BASE_URL = http://localhost:${PORT}`,
  `DB_NAME = AOM_E2E_DB ?? 'aom_e2e'`. `DATABASE_URL` and `PG_ADMIN_URL` are built from `DB_NAME` and
  `AOM_E2E_PG_HOSTPORT`. Every value is computed when the module is first loaded, separately in each process that
  imports it: the Playwright main process (config and global setup), every worker, and `node support/*.ts` CLIs
  (preflight, seed, summary).
- `e2e/global-setup.ts:28-37` `recreateDb()`: `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)` then `CREATE DATABASE`,
  without quoting. There is no teardown drop. The teardown (`:202-206`) only stops the runners, the server and the fake
  servers.
- `e2e/guide-global-setup.ts:33-42` has a copy of the same `recreateDb()`. `AOM_GUIDE_KEEP=1` leaves the server running
  after the run, and `AOM_GUIDE_REUSE=1` reuses a healthy server on `BASE_URL`. Both depend on the port and database
  staying the same between invocations.
- `e2e/combined/global-setup.ts` exists (the planning note missed it). It calls `assertIsolation()` and then the normal
  `globalSetup()`. `combined/support/guards.ts` already requires `AOM_E2E_DB=aom_combined*` and an `AOM_E2E_PORT` other
  than 4601, and `scripts/combined.sh` exports both. So the combined run is always pinned and nothing changes for it.
- `e2e/video/defaults.ts` sets `AOM_E2E_PORT` (4671) and `AOM_E2E_DB` (`aom_onboard_video`) explicitly before the
  config loads. So the video run is always pinned and nothing changes for it.
- `e2e/hosted-global-setup.ts` has no database and uses `HOSTED_URL`/`TLS_PORT`. It is not affected.
- `E2E_DIR` defaults to `/tmp/aom-e2e` and the setup deletes it (`rmSync`). In a tester shift the runner sets
  `AOM_E2E_DIR` to the shift's own scratch (`apps/runner/src/sandbox/test-services.ts` `testerShiftEnv`), so tester runs
  do not share it. A developer starting two runs by hand would share it.
- No file under `e2e/` reads `process.env.BASE_URL` or `API_URL`. The only literal `4601` in a spec is
  `e2e/tests/phases.spec.ts:184,342`. That is a deploy target's `appUrl`, stored and compared as data and never fetched,
  so it does not need to change.

### 2.2 Where the run id and BASE_URL / API_URL come from

- `AOM_TEST_RUN_ID` is set only by `RunManager.checkLaunch` (`apps/runner/src/runs/manager.ts:1548`) for a builder's
  **handoff unit run** (`checks/units.ts` `checkRunId`: `c` + 8 + 8 + 4 hex, 21 characters `[a-z0-9]`). A tester
  shift's Bash does **not** get it. So in practice the tester path is the **worktree fallback**. Each card has its own
  worktree, so two tester shifts on different cards (GWP-116 and GWP-140) get different databases. That fallback is
  what fixes the reported fault.
- `BASE_URL` / `API_URL` in a tester shell are the URLs of the **card's own test environment**: the deployed app that
  the runner started (`supervisor.ts:2506`, GWP-124 `envUrls`). That app has its own database and Mailpit. It runs
  without `AOM_TEST_CLOCK`, `AOM_MOCK_UI` or the seeded E2E accounts, and its ports are bridged into the shell, so
  nothing else can bind them. The E2E suite cannot run against it: `pinTestClock()` posts to `/api/test/clock`, the
  seed writes to `DATABASE_URL`, and most specs need the mock runtime.

### 2.3 The pattern to follow (`apps/server/test/global-setup.ts`, GWP-161)

- Marker: `COMMENT ON DATABASE "<name>" IS 'aom-test-run <ISO time>'` (`RUN_MARK = 'aom-test-run '`).
- Sweep, only for a run with an id: it selects databases whose `pg_shdescription` comment starts with the marker,
  keeps only names matching `^aom_test_[a-z0-9]+$` that are not its own, and drops those whose marker time is older than
  `STALE_MS` (12 h) with `DROP DATABASE IF EXISTS … WITH (FORCE)`. Errors are ignored.
- Create: `CREATE DATABASE` (quoted). On `42P04` (it already exists) it reuses the database and does not mark it. It
  marks the database only when this run created it. At teardown it drops its own marked database.
- `quoteIdent()` and `adminUrl()` (the `/postgres` maintenance database) are local functions there.
- e2e already imports server and runner source by relative path (`e2e/support/provision-ceo.ts` →
  `../../apps/server/src/...`, `ci-script-host.ts` → `../../apps/runner/src/...`). So a helper in `apps/server` can be
  shared with the harness.

### 2.4 The server crash path

- `apps/server/src/db/pool.ts` `createPool()` returns `new pg.Pool(...)` with no `'error'` listener. pg emits `'error'`
  on the pool when an **idle** pooled client loses its connection. With no listener, Node throws it as an uncaught
  exception and the server exits. That is the `terminating connection due to administrator command` crash. Callers:
  `app.ts:425` (the server's main pool), `start.ts:42` (data migrations, short-lived) and the server CLIs under
  `apps/server/scripts`.
- `apps/server/src/dispatcher/dispatcher.ts:180` holds a long-lived `pg.Client` for the session advisory lock. It has no
  `'error'` listener, so it crashes the same way. It also keeps `hasLock = true` after its connection is gone (Postgres
  releases a session lock when the session ends), and it marks `_connected` through a private-field hack.
- `eventstore/notifier.ts:32` already has `client.on('error', …)`, which logs through `app.log`. After a loss, the
  5-second poll keeps delivering events. No change is needed.
- `db/migrate.ts:61,123`: short-lived clients used during boot or migrations. A lost connection there rejects the
  active query and fails the boot anyway. Out of scope.

### 2.5 Shared Mailpit (outside the card's stated scope, but it affects acceptance criterion 1)

Both runs use the same Mailpit and the same fixed addresses (`member@e2e.test`, …). `waitForMail(to)` takes the newest
message to that address, which can come from the other run (an invitation link pointing at the other run's server), and
the setup's `deleteMailFor()` deletes the other run's unread mail. The new port makes the links distinguishable: every
mail our server sends links to `AOM_PUBLIC_ORIGIN = BASE_URL`. See 4.6.

## 3. Options

### 3.1 Database name

| Option | For | Against |
|---|---|---|
| A. `aom_e2e_<AOM_TEST_RUN_ID>`, else `aom_e2e_w<12 hex of sha256(ROOT)>` | stable per worktree, valid identifier (at most 48 characters), matches the card | two runs in one worktree still share (rare: one shift per card) |
| B. random id per run | never shared | a killed run's database is never reused or replaced by the next run; it waits for the 12 h sweep |
| C. hash of `ROOT + E2E_DIR` | separates two runs in one worktree | a developer's default `E2E_DIR` is shared anyway; the name changes per tester shift, so leftovers pile up until the sweep |

**A**, as the card asks. With A, a killed run's leftover in the same worktree has the same name, so the next run from
that worktree replaces it straight away (it is marked and the name is our own).

### 3.2 Port

| Option | For | Against |
|---|---|---|
| A. free loopback port (`listen(0)`), picked once by the first process and handed to children through the environment | really free, no collisions | needs a synchronous pick (a tiny child `node -e`), because `env.ts` exports constants at load time |
| B. port derived from a hash of the run key | no child process, the same in every process | can collide (with another run or anything else); the card asks for a free port |
| C. use the test environment's `BASE_URL` / `API_URL` | literal reading of requirement 2 | the port is taken by the bridge to the card's deployed app, which is not an E2E stack (2.2) |

**A**. For C, see 3.3.

### 3.3 BASE_URL / API_URL (a deviation from the literal requirement)

Pointing the suite at the test environment would break the setup (test clock, seed, mock UI), and binding its port is
impossible. The design therefore keeps the harness's own server on a free port. A free port can never be one of the
environment's bridged ports, which are already bound in the shell, so the harness and the test environment never
collide. This meets the intent of requirement 2 (no collision, no fixed 4601). I asked the owner about it as a
non-blocking question. If the owner wants the literal behaviour, it is a separate opt-in (`AOM_E2E_EXTERNAL=1`: no
server, no database) and not part of this card.

### 3.4 Where the shared helper lives

`apps/server/test/helpers/run-database.ts`. Both `apps/server/test/global-setup.ts` and the e2e harness import it. It
must be **erasable-only TypeScript** (no enums, namespaces or parameter properties), because e2e runs it with Node's
type stripping. Its `pg` import resolves from `apps/server/node_modules`. This keeps a single marking scheme, as the
constraints ask. It also matters for who builds what: the post-shift guard refuses a builder's edit under `e2e/**`
(ledger `9b9d0ba6`, `builder_edited_e2e`). So the logic goes where the builder can write and unit-test it, and the e2e
side becomes thin wiring that the tester makes (section 6).

## 4. Design

### 4.1 Shared helper: `apps/server/test/helpers/run-database.ts` (new, builder)

```ts
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import pg from 'pg';

/** The comment that marks a database a test run created for itself: only these are ever swept. */
export const RUN_MARK = 'aom-test-run ';
/** A marked database this old belongs to a run that was killed before its teardown. */
export const STALE_MS = 12 * 3600_000;
export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;
export function adminUrl(url: string): string { /* as today: pathname = '/postgres' */ }
export async function withAdmin<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> { /* as today */ }

/** Valid run id (the runner's `checkRunId` and the server's vitest config use the same rule). */
export const RUN_ID_RE = /^[a-z0-9]{1,40}$/;

/** The E2E run's database: aom_e2e_<run id>, else aom_e2e_w<12 hex of the worktree path>. */
export function e2eDatabaseName(o: { runId?: string; root: string }): { name: string; source: 'run id' | 'worktree' } {
  if (o.runId && RUN_ID_RE.test(o.runId)) return { name: `aom_e2e_${o.runId}`, source: 'run id' };
  const h = createHash('sha256').update(o.root).digest('hex').slice(0, 12);
  return { name: `aom_e2e_w${h}`, source: 'worktree' };
}

/** Pure: which marked databases the sweep drops (name matches, not ours, marker time valid and older than staleMs). */
export function staleRunDatabases(
  rows: ReadonlyArray<{ datname: string; description: string }>,
  o: { pattern: RegExp; keep: string; now: number; staleMs?: number },
): string[]

/** Drops the stale marked databases selected by staleRunDatabases (DROP … IF EXISTS … WITH (FORCE), errors ignored). */
export async function sweepStaleRunDatabases(c: pg.Client, o: { pattern: RegExp; keep: string }): Promise<string[]>

/**
 * CREATE DATABASE + COMMENT (marker with the creation time). On 42P04 (exists):
 * - replaceMarked: true  -> if the existing one carries RUN_MARK (our own leftover: same derived name), DROP … WITH (FORCE)
 *   and create it again; if it carries no marker, throw ("… exists and was not created by the test harness: drop it by
 *   hand or pin another database with AOM_E2E_DB"). An unmarked database is never dropped.
 * - replaceMarked: false -> return false and leave it as it is (today's server behaviour: reuse, do not mark).
 * Refuses a name that is not /^[a-z][a-z0-9_]{0,62}$/. Returns true when this call created and marked it.
 */
export async function createRunDatabase(c: pg.Client, name: string, o: { replaceMarked: boolean }): Promise<boolean>

/** Teardown: DROP DATABASE IF EXISTS … WITH (FORCE); errors swallowed (a later sweep removes it). */
export async function dropRunDatabase(url: string, name: string): Promise<void>

/**
 * A free loopback port, picked synchronously (env.ts exports constants at load time): a child
 * `node -e` listens on 127.0.0.1:0, prints the port and closes. Run it with NODE_OPTIONS cleared, because Playwright's
 * process carries a loader in NODE_OPTIONS. Throws (with "pin one with AOM_E2E_PORT") after 3 failed tries.
 */
export function freeLoopbackPortSync(): number
```

To read the marker of one database (for `replaceMarked`), use
`SELECT shobj_description(oid, 'pg_database') AS d FROM pg_database WHERE datname = $1`.
`COMMENT ON DATABASE` takes no bind parameters. The ISO string is safe as a literal, as it is today.

**`apps/server/test/global-setup.ts`** keeps its behaviour and uses the helper: `ensureDatabase(url, name, perRun)`
becomes `withAdmin` + (perRun ? `sweepStaleRunDatabases(c, {pattern: /^aom_test_[a-z0-9]+$/, keep: name})`) +
`createRunDatabase(c, name, {replaceMarked: false})`, marking only when perRun. `dropRunDatabase` and `quoteIdent` move
out. `sweepStaleRoots` (temp folders) stays where it is.

### 4.2 Server: pool error handler (builder)

`apps/server/src/db/pool.ts`:

```ts
export type IdleErrorLog = (err: Error) => void;
const defaultIdleLog: IdleErrorLog = (err) => console.error(`postgres: an idle pooled connection failed: ${err.message}`);
export function createPool(connectionString: string, max = 20, onIdleError: IdleErrorLog = defaultIdleLog): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  // pg emits 'error' only for an idle client and removes that client itself; a query in progress still rejects to its caller
  pool.on('error', (err) => onIdleError(err));
  return pool;
}
```

`app.ts:425`: `createPool(config.databaseUrl, undefined, (err) => app.log.error({ err }, 'postgres idle connection error'))`.
`start.ts:42` and the scripts keep the default.

### 4.3 Server: dispatcher lock client (builder)

`dispatcher.ts` `ensureLock()`:

```ts
if (this.hasLock && this.lockClient) return true;
if (!this.lockClient) {
  const c = new pg.Client({ connectionString: this.ctx.config.databaseUrl });
  c.on('error', (err) => {
    this.ctx.log.warn({ err }, 'dispatcher lock connection lost: it reconnects on the next pass');
    if (this.lockClient === c) { this.lockClient = null; this.hasLock = false; }
    c.end().catch(() => {});
  });
  await c.connect();            // a failed connect leaves lockClient null; the pass fails and is logged as today
  this.lockClient = c;
}
const r = await this.lockClient.query(... pg_try_advisory_lock ...);
```

This removes the `_connected` cast. `stop()` is unchanged apart from the null check. The semantics are right: Postgres
releases a session advisory lock when its session dies, so the next pass has to try for the lock again.

### 4.4 E2E env: `e2e/support/env.ts` (tester, e2e-change)

```ts
import { e2eDatabaseName, freeLoopbackPortSync } from '../../apps/server/test/helpers/run-database.ts';
const RUN_ID = /^[a-z0-9]{1,40}$/.test(process.env.AOM_TEST_RUN_ID ?? '') ? process.env.AOM_TEST_RUN_ID : undefined;
export const E2E_DIR = process.env.AOM_E2E_DIR ?? (RUN_ID ? `/tmp/aom-e2e-${RUN_ID}` : '/tmp/aom-e2e');
// Port: AOM_E2E_PORT wins; else a free port picked once by the first process that loads this file (the Playwright main
// process). AOM_E2E_RUN_PORT hands it to the workers, the server and every child; it is internal, never set it by hand.
export const PORT_PINNED = !!process.env.AOM_E2E_PORT;
if (!PORT_PINNED && !process.env.AOM_E2E_RUN_PORT) process.env.AOM_E2E_RUN_PORT = String(freeLoopbackPortSync());
export const PORT = Number(process.env.AOM_E2E_PORT || process.env.AOM_E2E_RUN_PORT);
export const BASE_URL = `http://localhost:${PORT}`;
// Database: AOM_E2E_DB wins (dropped and created at setup, never dropped at teardown, as before); else the run's own.
export const DB_PINNED = !!process.env.AOM_E2E_DB;
const derived = e2eDatabaseName({ runId: RUN_ID, root: ROOT });
export const DB_NAME = process.env.AOM_E2E_DB || derived.name;
export const DB_SOURCE = DB_PINNED ? 'AOM_E2E_DB' : derived.source;
```

Notes: Playwright workers are forked after the global setup and inherit `process.env`, and so do the server, the seed
CLIs and the nested runners. The database name is deterministic, so it does not need to be handed on. A standalone
`node support/preflight.ts` picks its own free port, and its "app port can be bound" line still holds. `pnpm -C e2e seed`
by hand after a run would target a database that is already dropped: document that it needs `AOM_E2E_DB`.

### 4.5 Global setups (tester, e2e-change)

`e2e/global-setup.ts`:

- Replace `recreateDb()` with `prepareDb()`. **Pinned**: today's DROP IF EXISTS … WITH (FORCE) + CREATE, now with
  `quoteIdent`, and no drop at teardown. **Per run**: `withAdmin(PG_ADMIN_URL, c => sweepStaleRunDatabases(c, {pattern:
  /^aom_e2e_[a-z0-9]+$/, keep: DB_NAME}).then(() => createRunDatabase(c, DB_NAME, {replaceMarked: true})))`. Teardown:
  `dropRunDatabase(PG_ADMIN_URL, DB_NAME)`. The legacy `aom_e2e` and unmarked `aom_e2e_*` databases are never selected
  (the sweep selects marked databases only, and `aom_e2e` does not match the pattern).
- Log one line after the database is ready: `e2e stack: database <DB_NAME> (<DB_SOURCE>), server <BASE_URL>` (acceptance
  criterion 2).
- Everything after the database is created goes in `try { … } catch (e) { server?.kill(); await dropOwn(); throw e; }`,
  so a failing setup (server not healthy, seed error) does not leave the database behind.
- Teardown order: `killAllRunners`, `server.kill('SIGTERM')`, `killFakeServers`, then `dropRunDatabase` (FORCE
  terminates the server's last connections; with 4.2 the server logs that instead of crashing).

`e2e/guide-global-setup.ts`: the same `prepareDb()` and teardown drop. `AOM_GUIDE_KEEP=1` or `AOM_GUIDE_REUSE=1`
without **both** `AOM_E2E_DB` and `AOM_E2E_PORT` set throws `"AOM_GUIDE_KEEP/AOM_GUIDE_REUSE need a pinned stack: set
AOM_E2E_DB and AOM_E2E_PORT"`, because a free port and a dropped database cannot be found again (the comment in
`guide-screenshots.spec.ts:36` already pins both).

`e2e/combined/global-setup.ts`, `hosted-global-setup.ts`, `video/*`: no change (always pinned, or no database).

### 4.6 Smaller e2e items (tester, e2e-change)

- `e2e/playwright.config.ts`: update the comment at line 19 (no longer "4601 + aom_e2e"). Add
  `metadata.stack = { database: DB_NAME, baseUrl: BASE_URL }`. `e2e/support/summary.ts` prints
  `stack: <database> on <baseUrl>` when present.
- `e2e/support/mail.ts` (recommended for acceptance criterion 1): `waitForMail` and `waitForMailMatching` skip a
  message whose text links to `http://localhost:<p>` or `http://127.0.0.1:<p>` with `p !== PORT` **and** has no link to
  `BASE_URL` (that is, another run's mail). A single run never sees such a message, so it changes nothing there. The
  setup's `deleteMailFor()` can still delete another run's unread mail in a short window: that residual risk is noted
  below and goes on the backlog.

### 4.7 Data model / API

No schema change, no API change. The database comment `aom-test-run <ISO>` is the only "data", and it is the same as
for `aom_test_<id>`.

### 4.8 Docs

`e2e/README.md` (builder: a Markdown file, so docs, not E2E code). Add a section "Database and port of a run":

- Database: `AOM_E2E_DB` if set (dropped and created at setup, kept afterwards, as before). Otherwise
  `aom_e2e_<AOM_TEST_RUN_ID>`, or `aom_e2e_w<12 hex>` derived from the worktree path. It is created and marked with
  the comment `aom-test-run <time>`, and dropped at the end of the run (pass or fail).
- Leftovers: a killed run leaves its marked database. The next run from the same worktree replaces it. Any per-run
  setup drops marked `aom_e2e_*` databases older than 12 h. Unmarked databases (the legacy `aom_e2e`, anything made by
  hand) are never dropped. If a database with the run's name exists unmarked, the setup stops and says so.
- Port: `AOM_E2E_PORT` if set. Otherwise a free loopback port per run. The test environment's `BASE_URL` / `API_URL`
  are the card's deployed app, not the E2E stack. The suite starts its own server and never binds those ports.
- Pinning: `AOM_E2E_DB=… AOM_E2E_PORT=…` (needed for `AOM_GUIDE_KEEP` / `AOM_GUIDE_REUSE` and for `pnpm -C e2e seed`
  against a run's database).
- Step 4 table: "E2E server | a free port per run (or `AOM_E2E_PORT`) | **no**". Step 10 "app port" line unchanged.
- The log line `e2e stack: …` and the summary line `stack: …`.

`docs/ARCHITECTURE.md:2197` (builder, under `docs/**`): "starts server (a free port per run, its own `aom_e2e_<id>`
database)".

## 5. Acceptance criteria → design

| Acceptance criterion | Covered by |
|---|---|
| Two concurrent runs pass, no terminating / does-not-exist / ECONNREFUSED / duplicate-key errors | own database per run (4.4, 4.5), own port (4.4), no FORCE on another run's database (only own, or marked and over 12 h), pool and lock handlers (4.2, 4.3), mail filter (4.6) |
| Each run's database and port are visible | `e2e stack:` log line and summary `stack:` line (4.5, 4.6) |
| A run's database is gone afterwards, pass or fail | teardown `dropRunDatabase`, plus the drop on setup failure (4.5) |
| Marked and stale dropped, marked and fresh kept | `staleRunDatabases` / `sweepStaleRunDatabases` (4.1), unit-tested |
| Unmarked `aom_e2e_*` and `aom_e2e` never dropped | the sweep selects marked rows only; `createRunDatabase` throws on an unmarked existing database (4.1) |
| Runs by hand without a run id | worktree-derived name plus a free port (4.4) |
| Explicit `AOM_E2E_DB` / `AOM_E2E_PORT` used exactly | `*_PINNED` branches (4.4, 4.5) |
| Server logs an idle error and keeps serving; unit test emits `'error'` on the pool | 4.2, 4.3, tests in section 7 |
| README documents database, port, cleanup and pinning | 4.8 |

## 6. Who builds what

- **Builder** (outside the E2E code): `apps/server/test/helpers/run-database.ts` (new), the refactor of
  `apps/server/test/global-setup.ts`, `src/db/pool.ts`, `src/app.ts`, `src/dispatcher/dispatcher.ts`, the server unit
  tests (section 7), and the docs: `e2e/README.md` (Markdown files are docs, not E2E code) and the
  `docs/ARCHITECTURE.md` line.
- **Tester** (recorded with `aom e2e-change`, entries 1 and 2, because builders cannot edit E2E code under `e2e/**`):
  `e2e/support/env.ts`, `e2e/global-setup.ts`, `e2e/guide-global-setup.ts`, `e2e/playwright.config.ts`,
  `e2e/support/summary.ts`, `e2e/support/mail.ts`. Then the test plan runs: one run by hand, a pinned run, the leftover
  check and two concurrent runs.

## 7. Unit tests (builder, apps/server vitest)

- `test/run-database.test.ts`:
  - `e2eDatabaseName` (valid run id; invalid or missing id falls back to the worktree; the same root gives the same
    name; names are at most 63 characters and match `^aom_e2e_[a-z0-9]+$`);
  - `staleRunDatabases` (marked and stale → dropped; marked and fresh → kept; own name kept; a name outside the pattern
    (`aom_e2e`, `aom_test_x` for the e2e pattern) kept; a bad marker time kept);
  - `quoteIdent`;
  - against the test Postgres (the suite has one): `createRunDatabase` replaces a marked leftover, throws on an
    unmarked one and leaves it in place, and `sweepStaleRunDatabases` drops a marked one with an old time and keeps a
    fresh one and an unmarked one. Use unique names and drop them in `afterAll`;
  - `freeLoopbackPortSync` returns a port that can be bound.
- `test/db-pool-error.test.ts`: `createPool(url, 1, spy)`, then `pool.emit('error', new Error('terminating connection
  due to administrator command'))`: the spy is called and nothing throws. Default handler: spy on `console.error`. With
  the test database: an idle client terminated with `pg_terminate_backend` gets logged, and the next `pool.query('SELECT
  1')` succeeds; a `pg_sleep` query whose backend is terminated still rejects (57P01).
- Dispatcher (if cheap with the existing helpers): take the lock with `runPass()`, terminate the lock backend, and the
  next `runPass()` takes the lock again without the process crashing.
- The existing server global setup must still work: run a few server test files with and without `AOM_TEST_RUN_ID`.

## 8. Risks

- **NODE_OPTIONS in the port child**: Playwright's main process may carry an ESM loader in `NODE_OPTIONS`. Clear it for
  `node -e`, or the child loads Playwright hooks or fails.
- **A port picked and then lost**: between the pick and the server's bind, another process could take the port. The
  window is seconds wide in the ephemeral range, and `waitHealthy` fails clearly. Accepted.
- **Shared Mailpit**: see 2.5 and 4.6. The filter covers reading. Deletion at setup can still race. Proper isolation
  (a per-run address tag or Mailpit tagging) is a follow-up on the backlog.
- **Same worktree, two runs at once, no run id**: they share the name (and `E2E_DIR`). The second replaces the first's
  marked database. This is a developer mistake outside the tester flow (one shift per card). Documented: pin
  `AOM_E2E_DB` or set a run id.
- **Notifier after a lost connection**: it stays on polling (5 s) and does not LISTEN again. The server works, with
  events up to 5 s late. A follow-up if it matters.
- **Helper outside `e2e`**: the e2e typecheck now pulls in `apps/server/test/helpers/run-database.ts`. Keep it free of
  server-only imports (pg and node built-ins only).
