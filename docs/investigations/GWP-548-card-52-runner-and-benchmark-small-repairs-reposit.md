# GWP-548: runner and benchmark, four small repairs (design)

Repository GuildwiseHQ, target branch `development`. Four independent repairs, each its own commit with its own test.
Line numbers are from base `081e77a82`.

| # | Repair | Main files |
| --- | --- | --- |
| 1 | Restore points copy and hash without blocking the event loop | `apps/runner/src/box/restore-points.ts`, `maintenance/handler.ts`, `shifts/supervisor.ts`, `runner.ts` |
| 2 | Card-review benchmark: a killed sample's `agents/<uuid>` is removed | `review/benchmark/card-run.ts`, `review/benchmark-lease.ts`, `runner.ts` |
| 3 | Maintenance text update: "unchanged" means equal to the current version | `apps/server/src/commands/maintenance-documents.ts` |
| 4 | Playwright project names over 120 characters are refused visibly | `packages/shared/src/runs/regression-scope.ts`, `packages/shared/src/api/projects.ts`, `apps/server/src/commands/projects.ts`, `apps/web/src/components/RegressionScopePanel.tsx` |

GWP-532 overlap: `git log` shows no change to `restore-points.ts` since `4e1735f5c`, so GWP-532 delivered nothing here.
There is nothing to build on and nothing is duplicated.

---

## 1. Restore points: copy off the event loop

### Question

How can `RestorePoints.record` and `restore` stop blocking the runner's main thread on folders up to 2 GiB, while the
manifest, objects, seal, link refusal, index lock and pruning stay exactly as they are?

### Findings

The blocking work is in more places than the copy loop:

1. **The full hash.** `record()` (`restore-points.ts:137`) calls `this.hash()`, which calls `rootTreeHash` with
   `budgetBytes: Infinity`. `rootTreeHash` reads every file whole and synchronously (`tree-hash.ts:222 readDigest`
   reads the whole file into one Buffer). The runner builds `RestorePoints` without a cache (`runner.ts:3083`, an
   in-memory `DigestCache`), so the first record of a 1 GiB folder reads 1 GiB synchronously before any copy starts.
   `restore()` does the same for its `before` hash (line 253) and its `after` hash (line 321). `markEnd()` does it once
   per point at the end of an outside run (line 194).
2. **The copy.** `copyFileSync` followed by `sha(readFileSync(tmp))` (lines 172-173). This also loads each whole file
   into memory, which breaks the card's "no whole-file buffers" constraint.
3. **The restore checks.** `sha(readFileSync(objectFile))` for every object (line 268), then `copyFileSync` into
   staging (line 292).
4. **The lock around the restore.** `MaintenanceService.restore` runs the whole `points.restore()` inside
   `withNoWriter` → `withNoToolchainWriter` → `withFileLock` (`tool-box.ts:251`). This is a synchronous lock file. If
   another holder waits for it, `sleepSync`/`Atomics.wait` blocks the thread. A lock file older than **30 s** counts as
   stale and is taken over. An async restore therefore **cannot** simply hold this lock across `await`s: a 2 GiB
   restore takes longer than 30 s, and an in-process `addToolchainWriter` (`claude-code.ts:1876`) would block the event
   loop for up to 10 s and then throw.
5. **The callers are synchronous.** The supervisor calls `recordOutsideRun` without `await` (`supervisor.ts:3241-3253`)
   right before `adapter.start`, and calls `endOutsideRun` at the shift end (`supervisor.ts:1633`). The deps types are
   `=> void` (`supervisor.ts:653-654`).
6. **The temp file name.** It is `${obj}.${process.pid}.tmp`. Once `record` is async, two records in the same process
   (two outside runs starting together) could write the same temp file.
7. **An existing helper.** `warmTree()` (`tree-hash.ts:345`) is an async, streaming walk that fills a `DigestCache`
   with the same digest, stat key and exclude rule as `rootTreeHash`. With `racyMs: 0` it caches every file. A
   following synchronous `rootTreeHash` then only does a metadata walk (readdir + lstat + readlink per entry) and
   produces exactly the same hash and manifest.

Heartbeat: `HEARTBEAT_SEC = 15` (`packages/shared/src/protocol/runner.ts:247`). Liveness is lost after 3 missed beats.

### Options

| Option | Summary | Pros | Cons |
| --- | --- | --- | --- |
| A. Worker thread running today's sync code | Move `record`/`restore` into a `worker_threads` worker | Code stays sync | The `DigestCache`, policy key, lock and index live in the main process. The worker needs its own module graph (tsx/ts loading in a worker), structured-clone results, and error mapping. The `withFileLock` problem stays. Much more code. |
| B. Async rewrite of `rootTreeHash` | Second Merkle implementation with fs/promises | Fully non-blocking | Two hash implementations must stay bit-identical (the pins and restore points depend on it). High regression risk to the tool pin. |
| **C. Warm, then sync metadata hash; async streaming copy; lock only around the swap** (recommended) | Read content with `warmTree`/streams/`fs.promises.copyFile`. Keep `rootTreeHash` as the single hash definition. Keep the short rename swap sync under the existing lock. | One hash definition. The same manifest and seal. The lock holds for milliseconds. Small diff. | The metadata walk is still sync (proportional to the number of entries, not bytes: a 50k-entry folder is roughly 100-300 ms, far below 15 s). The restore's after-hash relies on digests seeded from the verified staging copy (see below). |

### Design (option C)

`RestorePoints.record`, `restore` and `markEnd` become `async` and return promises. Everything else (`all`, `update`,
`pruned`, `list`, `find`, the index format, `manifestFile`, `objectFile`) is unchanged.

**New small helpers in `restore-points.ts`** (or `tree-hash.ts` if the builder prefers):

```ts
import { chmod, copyFile, lstat, open, rename, rm } from 'node:fs/promises';

/** sha256 of a file, streamed (never the whole file in memory). */
async function shaFile(path: string): Promise<string> {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const h = createHash('sha256');
    for await (const chunk of fh.createReadStream({ autoClose: false })) h.update(chunk as Buffer);
    return h.digest('hex');
  } finally {
    await fh.close();
  }
}
```

Export `statKey` from `tree-hash.ts` (today it is module-private), or add
`seedDigest(cache, path, st: BigIntStats, digest)` there, so `restore` can seed the cache. A wrapper that keeps the
stat-key format private is preferred.

**Serialize record and restore in this process.** Today both are implicitly mutually exclusive because they are
synchronous. Keep that with a promise chain in `RestorePoints`:

```ts
private chain: Promise<unknown> = Promise.resolve();
private serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = this.chain.then(fn, fn);
  this.chain = run.catch(() => undefined);
  return run;
}
```

`record`, `restore` and `markEnd` run through `serial`.

**`record(folder, who, exclude)`:**

1. `realpathSync` as today.
2. `await warmTree(real, this.cache, { racyMs: 0, exclude })`. This reads the content asynchronously and fills the
   cache.
3. `const h = this.hash(real, exclude, true)` is unchanged. It is now a metadata walk with cache hits. A file changed
   between steps 2 and 3 gets a new stat key, so it is read synchronously as today: correct, only that one file.
4. The bytes sum, the over-cap branch and the `mkdirSync` calls are unchanged (cheap).
5. For each new object: `tmp = \`${obj}.${process.pid}.${randomUUID().slice(0, 8)}.tmp\``, then
   `await copyFile(src, tmp, constants.COPYFILE_FICLONE)`. If `await shaFile(tmp) !== digest`, run
   `await rm(tmp, { force: true })` and return the same `'the folder changed while it was copied'`. Otherwise
   `await chmod(tmp, 0o400)` and `await rename(tmp, obj)`. Wrap each step in `try`: on any error, remove `tmp` and
   return `not_recorded` with the error text, the same text style as the handler's catch.
6. The manifest write and `this.update(... pruned ...)` stay **after** all copies (unchanged order). An interrupted
   or failed copy therefore never reaches the index. A runner killed mid-copy leaves only a `*.tmp` file and verified
   objects, and is never listed. Optional, not required: remove `objects/*.tmp` older than one hour at the start of
   `record`.

**`restore(point, keep, swap)`:** the signature gains the lock wrapper so that only the swap holds it:

```ts
async restore(
  point: RestorePoint,
  keep: readonly string[] = [],
  swap: <T>(fn: () => T) => T | null = (fn) => fn(),
): Promise<RestoreResult | null>   // null: the lock refused (a writer is live)
```

1. `before`: run `await warmTree(folder, cache, { racyMs: 0, exclude })`, then the sync `this.hash(...)` as today.
2. Read and check the manifest: unchanged (small, sync is fine).
3. Verify the objects: `await shaFile(this.objectFile(digest))` per object, with the same reasons
   (`'a stored copy does not match its recorded content'`, `'a stored copy is missing'`).
4. Build the staging tree: the same order and rules. `mkdirSync`/`symlinkSync` may stay sync (metadata). Use
   `await copyFile(obj, p, COPYFILE_FICLONE)` for files. The link check pass and the modes pass are unchanged.
5. **New: verify staging and seed the cache.** For each `f` entry (not under `keepNames`): take
   `a = await lstat(staging/rel, { bigint: true })`, then `d = await shaFile(staging/rel)`, then
   `b = await lstat(..., { bigint: true })`. Require `d === digest` and `statKey(a) === statKey(b)`, otherwise throw.
   The existing catch removes staging and returns `'the recorded tree could not be built: …'`. Then seed
   `cache.set(join(folder, rel), statKey(b), d)`. This runs after the modes pass, because `chmod` changes ctime. A
   rename of the staging directory does not change the children's dev, ino, size, mtime, ctime or mode, so after the
   swap the after-hash hits these entries.
6. **Swap under the lock, synchronously, as today:**
   `const done = swap(() => { renameSync(folder, aside); renameSync(staging, folder); keep moves; chmodSync(root); after = this.hash(folder, exclude, false); rollback on mismatch; return result })`.
   The after-hash is a metadata walk with seeded digests. Every file whose stat key differs is read for real, so the
   check is as strong as today: structure, modes, links, root path and content bound to the inode. The block holds the
   lock for milliseconds.
7. If `swap` returns `null` (a writer is live), run `rm(staging, { recursive: true, force: true })` and return `null`.
8. Moving the replaced content to `<base>/replaced/<id>` stays as today (after the lock).

**`markEnd(shiftId, excludeOf)`:** before each `this.hash(p.folder, …)`, run
`await warmTree(p.folder, this.cache, { racyMs: 0, exclude: excludeOf(p.folder) })`. Everything else is unchanged.

**`MaintenanceService` (`maintenance/handler.ts`):**

- `restore()` becomes `async`; `handle()` already returns a Promise.
- Before the long work: `find`, then `busy()` as today. Then
  `const done = await this.d.points.restore(point, this.d.excludeOf(point.folder), (fn) => { const b = this.d.busy(); if (b) { busyAtSwap = b; return null; } return this.d.withNoWriter(fn); })`.
  This re-checks `busy()` at swap time, because an outside run may have started during the async staging build. It
  then refuses with the `busy` text, or with the existing `'a tool install is writing the tool folders now; …'` text
  when `withNoWriter` returns null.
- `recordOutsideRun()` becomes `async` and awaits each `record`, with the same logs.
- `endOutsideRun()` becomes `async` and awaits `markEnd`. It keeps the same swallow-on-error.

**The callers:**

- `supervisor.ts:653-654`: deps types `recordOutsideRun?: (run) => Promise<void> | void`,
  `endOutsideRun?: (shiftId) => Promise<void> | void`.
- `supervisor.ts:3241-3253`: `await this.deps.maintenance.recordOutsideRun(...)`. The surrounding function is already
  async. It **must** be awaited before `adapter.start`: the outside run must not start writing while the copy runs.
  Keep the try/catch and the warn text.
- `supervisor.ts:1631-1637`: `await this.deps.maintenance?.endOutsideRun?.(msg.shiftId)` inside the try, or
  `void …catch(warn)`. Awaiting is preferred: the next outside run then records after the previous markEnd, as today.
- `runner.ts:3112 recordMaintenancePoints` returns the promise of `recordOutsideRun`. `runner.ts:1598-1599` pass it
  through.
- `aom/aom-cli.ts` and `maintenance/words.ts` only name the feature; no change. The builder greps for any other
  `.record(`/`.restore(`/`markEnd(` caller.

**Unchanged on purpose:** the manifest format, `manifestSha`, the object naming, the index seal, the `update()`
file lock (short and synchronous), `pruned`, `linkRefusal`, `KEEP_*`, `DEFAULT_RESTORE_MAX_BYTES`, the refusal texts,
and `RestoreResult`. Existing restore points on runners stay valid; no migration.

### Tests (repair 1)

- `apps/runner/test/maintenance-restore.test.ts`: the existing cases stay. They only change mechanically:
  `await t.svc.recordOutsideRun(...)`, `await t.svc.endOutsideRun(...)`, `await t.points.record(...)`,
  `await t.points.markEnd(...)`. The assertions do not change (AC "existing restore-point tests still pass").
- New `apps/runner/test/restore-points-async.test.ts`:
  1. *The event loop keeps running during record and restore.* Generate a folder of 128 MiB (for example eight files
     of 16 MiB, `crypto.randomBytes` written in chunks). Start `setInterval(tick, 10)` that records the largest gap
     between ticks. Run `await points.record(...)`, change the folder, `markEnd`, then `await points.restore(...)`.
     Assert at least 20 ticks fired during each call and `maxGap < 250` ms. Also assert the restored hash equals the
     recorded hash and the content is byte-equal. With today's sync code the interval cannot fire at all during the
     call.
  2. The same at **1 GiB**, behind `it.skipIf(!process.env.AOM_SLOW_TESTS)`, asserting `maxGap < 1000` ms (heartbeat
     15 s). This is the card's "1 GiB" acceptance; name it in the handoff.
  3. *An interrupted copy is not listed.* Make one object copy fail: a source file with mode `000` after the warm, or
     replace a file's content between warm and copy so the digest check fails. Assert `not_recorded`, an unchanged
     `points.all()`, and no `*.tmp` left in `objects/`.
  4. *The lock covers only the swap.* Pass a `swap` wrapper that records when it is called. Assert it runs once,
     after the staging tree exists. When it returns `null`, the staging dir is gone and the folder is unchanged.
  5. *Two records at once* (`Promise.all`) of two folders sharing a file: both are recorded and the object is stored
     once (the temp name is unique).
- `apps/runner/test/supervisor*.test.ts`: if any test stubs `recordOutsideRun`, check that the shift starts only after
  the promise resolves (a stub that resolves later, and an assertion on order).

---

## 2. Card-review benchmark: remove a killed sample's `agents/<uuid>`

### Question

In which ending paths does a card-review sample leave `agents/<uuid>` behind, and how is it removed in each path
without touching other samples or the results?

### Findings

- `runCardReviewSample` (`card-run.ts:93`) creates `agents/<agentId>` through `ensureSandbox` (line 128). It removes
  it in the `finally` at lines 267-271 (`rmSync(dirname(sb.home))` = `paths.agentDir(agentId)`, plus `sb.tmp`). That
  covers a normal end, a verdict, no verdict, a timeout, an abort, and the agent process killed with SIGKILL (the
  session's `events()` ends, so the finally runs).
- Paths that **leak** today:
  1. **The benchmark process exits at once on a second SIGINT/SIGTERM.** `cli.ts:85` `INTERRUPT_SIGNALS` calls
     `exit(130|143)`. The checkout root has a `process.once('exit')` hook (`run.ts:411-412`), but the sample's agent
     folder has none, so it stays.
  2. **The benchmark process is SIGKILLed (or the host reboots).** No in-process code runs. The lease file stays until
     the runner's next start; `sweepBenchmarkLeases` then drops it as dead. **No sweep owns random card agent ids**:
     `sweepPrReviewAgents` removes only `agents/pr-review-*`, and the temp and settings sweeps only empty sub-folders.
     GWP-531's report recorded exactly this as the follow-up (section "Out of scope / follow-up").
  3. `ensureSandbox` throws part-way, or `issueShiftCredential` throws (lines 128-180, before the `try`). The agent
     folder may already exist and no finally covers it.
  4. A removal error in the finally (`rmSync` throws, for example EACCES) propagates. `run.ts:447` then turns the
     sample into `errored`. That breaks "a removal failure does not change the classification".
- The lease already names each sample's `agentIds` before the folder exists (`card-run.ts:97`). For a dead lease,
  those ids are exactly the folders the benchmark created.

### Design

**a) In-process, every ending path (`card-run.ts`):**

```ts
const agentDir = i.paths.agentDir(agentId);
const dropAgent = () => {
  try {
    rmSync(agentDir, { recursive: true, force: true });   // rm does not follow symlinks inside
  } catch (err) {
    i.log(`could not remove the sample's agent folder ${agentDir}: ${String(err)}`);
  }
};
process.once('exit', dropAgent);   // a second signal exits at once: the folder still goes
try {
  // ... everything from ensureSandbox (line 128) to the end of the function, unchanged ...
} finally {
  process.removeListener('exit', dropAgent);
  dropAgent();
}
```

- Replace `rmSync(dirname(sb.home), …)` in the inner finally with nothing (the outer finally removes it), or keep the
  inner one and make it use `dropAgent()`. The `sb.tmp` removal stays in the inner finally, also wrapped in a
  try/log.
- Only `paths.agentDir(agentId)` is ever removed: never `dirname` of it, never a sibling. `agentId` is a fresh
  `randomUUID()` created in this function. `rmSync(recursive)` removes a symlink inside the folder as a link and does
  not follow it.
- The sample records (`report.json`, `run-result.json`, …) are written to `i.dir` (the output folder), not the agent
  folder, so they are kept.
- Update the existing exit-listener count in `review-benchmark-card-isolation.test.ts:274`
  (`exitListeners + 2` becomes `+ 3` during a sample). That test is a unit test in `apps/runner/test`, not an E2E
  spec, so the builder edits it.

**b) After a SIGKILL of the benchmark (`benchmark-lease.ts`, `runner.ts`).** A new runner-side sweep removes the agent
folders that a **dead** card-review lease names, before the dead lease file is dropped:

```ts
/** Runner start: agents/<id> folders a dead card-review lease names (its process was killed). Never throws. */
export async function sweepDeadLeaseAgents(
  paths: RunnerPaths,
  keepIds: () => ReadonlySet<string>,          // persisted shift agent ids ∪ live leases' agent ids
  deps: LeaseDeps = realDeps,
): Promise<number>
```

- It reads the leases (`readLeases`), skips live ones and keeps `rec.target === 'card-review'`. For each id in
  `rec.agentIds` that matches `ID` and is not in `keepIds()`, it runs `wipeAgent(paths, id)` (the existing
  `agent.wipe`, `sandbox.ts:410`). Use the same helper `sweepPrReviewAgents` uses, so the tmp dir handling stays
  consistent. It returns the count.
- Call it in `runner.ts` inside the review-sweep chain (`runner.ts:2569-2576`), **before**
  `sweepBenchmarkLeases(this.paths)`:
  `n += await sweepDeadLeaseAgents(this.paths, () => new Set(this.sweepSkipAgentIds()))`. The chain is awaited before
  `removeOrphanAgentTmps` (line 2585), so the removed agents' `/tmp/aom-*` dirs are then removed as "agents that no
  longer exist".
- Update the comment at the top of `benchmark-lease.ts`: "a lease never makes anything be deleted" now has one
  exception. A dead card-review lease's own random agent ids are removed by the runner, because their only creator is
  dead.

`classify.ts` is not touched. Classification never depends on the cleanup.

### Tests (repair 2)

In `apps/runner/test/review-benchmark-card-run.test.ts` (scripted adapter, as the existing cases):

1. *The agent is killed (SIGKILL-like end).* The scripted session ends with an error or exit while two samples run in
   sequence. Assert that sample 1's `agents/<id>` is gone after it ends, sample 2's folder exists **during** its run
   (checked inside the adapter script), and both samples' `run-result.json`/`report.json` exist.
2. *A timeout*: the existing "stops a shift at the time limit" case also asserts `agents/<id>` is gone.
3. *A removal failure is logged, the classification is unchanged*: inject `rmSync` failing via
   `vi.spyOn(fs, 'rmSync')` for the agent path only, or make the folder undeletable. Assert the outcome equals the run
   without the failure and the log line names the folder.
4. *Exit at once*: inside the adapter script, `process.emit('exit', 0)`, or call the registered listener. Assert the
   agent folder is removed and the listener is removed at the end (the listener count is back to the start value).
5. *Setup fails*: an adapter whose `writeInstructions` throws. The agent folder is gone.

In `apps/runner/test/benchmark-lease.test.ts` (or the isolation test):

6. `sweepDeadLeaseAgents`: a dead card-review lease naming ids A and B, a live lease naming C, and a persisted shift
   agent D that a dead lease also names. Folders A, B, C, D and an unrelated `agents/<uuid>` E exist. After the sweep,
   A and B are gone; C, D and E stay. A symlink inside A pointing outside does not remove the target. A dead
   pr-review lease's ids are not touched.

---

## 3. Maintenance text update: compare with the current version

### Question

Why is sending the original text back after an update ignored, and what is the smallest correct change?

### Findings

`completeMaintenanceFile` (`maintenance-documents.ts:263-270`):

```ts
if (onFilePath ? existing.file_sha256 === sha : existing.filed_sha256 === sha || existing.file_sha256 === sha) {
  await done();
  return answer('unchanged');
}
```

`filed_sha256` is the sha of the **first** bytes ever filed (projection `documents.ts:54`, set only at
`DocumentCreated`). Text A, then B, then A again: the third upload matches `filed_sha256`, so the answer is
`unchanged` and nothing is stored. `file_sha256` holds the **current** file bytes of a file document (projection line
168 updates it on a new version). For a text document it is null. The text path already compares with the current
version further down (lines 316-323, `cur?.content === content`), after the held check.

The existing tests in `apps/server/test/maintenance-writes.test.ts` (describe "the upload under the maintenance
permission") cover the same bytes (unchanged), different text (new version), the file path and its own "first bytes
again" case (line 246, file documents already work). The text revert case is missing.

### Design

- The shortcut becomes "equal to the current bytes": `if (existing.file_sha256 === sha)`. For the file path this is
  identical to today. For the text path it drops only `filed_sha256`. Comment: "file_sha256 holds a file document's
  current bytes; a text document is compared with its current version below".
- Keep today's no-op for a document that is held (waiting for approval, rejected, not approved), when the upload equals
  its current text. Today that case usually hit the `filed_sha256` shortcut before the held check. Add a current-text
  check before the held check that never throws, so every error path stays as today:

```ts
const cur = await one(tx, 'SELECT content FROM document_versions WHERE document_id=$1 AND version=$2', [
  existing.id,
  existing.current_version,
]);
const sameText = (): boolean => {
  if (isFile || !text) return false;
  try {
    return cur?.content === maintenanceText(up.name, bytes);
  } catch {
    return false;   // invalid text: the checks below give today's error
  }
};
if (existing.file_sha256 === sha || sameText()) {
  await done();
  return answer('unchanged');
}
```

  Then the text branch further down reuses `cur` instead of querying it again. Its own `cur?.content === content`
  check stays (harmless) or is dropped.
- Nothing else changes: the events (`replaceEvents`), the version numbering, the publish
  (`document-filing.ts:266`, skipped only for `unchanged`), or `maintenanceVaultFileBegin`. The runner CLI does not
  short-cut on the sha (it always uploads after begin).

### Tests (repair 3)

Add to `apps/server/test/maintenance-writes.test.ts` (a DB-backed server suite, as the existing cases). Use its own
target (for example `to: 'docs/revert.md'`, its own title) so it does not depend on the order of the other cases:

1. File A (created, v1). Update to B: `updated`, v2. Send A again: `updated`, `previousVersion: 2`, `version: 3`. The
   document's `current_version` is 3 and version 3's content equals A's text (AC "stores A as a new current version").
2. Send A again: `unchanged`, version 3, no version 4 row (AC "equal to current is unchanged").
3. Regression: the existing "the same bytes again change nothing" and file "first bytes again" cases still pass. Add
   one held case: set `approval='awaiting'` on a text document whose current text equals the upload. The answer is
   still `unchanged` (no 409).

---

## 4. Playwright project names over 120 characters

### Question

Why does a project with a name over 120 characters get no regression batch, and how is it refused visibly without
changing the limit or harming the other projects?

### Findings

- `catalogFromListing` (`regression-scope.ts:215`) cuts every name to `REGRESSION_CATALOG_LIMITS.name` (120).
  `planRegression` puts the **cut** name on the allow-list. `SuiteJobs.runPlaywrightSuite`
  (`apps/runner/src/checks/suite-jobs.ts:821-838`) passes that list to `planSuiteBatches(listing, { projects })`,
  which compares it with the **full** names of the listing. So the long project silently matches nothing and gets no
  batch, while the report still lists it under `ran`.
- `RegressionScopeSchema.e2eAreasOff` entries are `max(120)`. `SetRegressionScopeRequestSchema`
  (`packages/shared/src/api/projects.ts:580`) wraps that schema. A 121-character name in a PUT
  `/api/projects/:id/regression-scope` body therefore fails the Fastify body validation: a **400**
  `validation_error` (`app.ts:546-559`), not a clear 422.
- The web panel (`RegressionScopePanel.tsx`) lists `catalog.areas` and never shows `catalog.warnings`.
- **Version skew.** The runner sends the scope report inside `SuiteJobSummarySchema.scopeReport`
  (`packages/shared/src/testing/suite-job.ts:116`). A **new value in `EXCLUSION_REASONS`** sent by a new runner would
  fail the old server's parse of the whole job summary. A new **optional field** on `RegressionCatalogAreaSchema` is
  stripped by an old server (plain `z.object`), which is harmless.

### Design

**Shared (`regression-scope.ts`):**

- `RegressionCatalogAreaSchema` gains `nameTooLong: z.literal(true).optional()`: "the Playwright project's name is
  longer than `L.name`; it is never run".
- Export the words once:
  `export const NAME_TOO_LONG_TEXT = \`the Playwright project name is over ${L.name} characters: shorten it to run it\`;`
- `catalogFromListing`: when `p.name.length > L.name`, the area keeps `name: cut(p.name, L.name)` and gets
  `nameTooLong: true`. Push the warning
  ``cut(`project ${cut(p.name, 60)}…: ${NAME_TOO_LONG_TEXT}`, L.warning)``. The limit itself is unchanged.
- `planRegression`: in the loop over `areas`, an area with `nameTooLong` whose part is on is **not** added to
  `projects`/`ran`. Instead push
  `{ part: a.part, name: a.name, reason: 'not_available', selected: true, detail: NAME_TOO_LONG_TEXT }`. It uses the
  existing reason so an old server still parses the report. The report line reads `…: not run (not available on this
  computer: the Playwright project name is over 120 characters: shorten it to run it)`. If the owner wants a separate
  reason later, that needs the server deployed first (note for the backlog, not in this card).
- New validation, used by the server:

```ts
/** Off-areas the scope may not name: over the name limit, or a listed area whose project name is too long. */
export function longAreaNameProblems(
  next: RegressionScope,
  previous: RegressionScope,
  catalogs: ReadonlyArray<Pick<RegressionCatalog, 'areas'>>,
): string[]
```

  It checks only newly added names, like `validateRegressionScope`. A name longer than `L.name` gives
  ``"${n.slice(0, 60)}…" is over ${L.name} characters: a Playwright project with a name this long is never run; shorten the name in the Playwright config``.
  A name that equals (eqi) an area with `nameTooLong` gives
  ``"${n.slice(0, 60)}…": ${NAME_TOO_LONG_TEXT}; it cannot be chosen in the regression scope``.
- `packages/shared/src/api/projects.ts:580`: only the **request** schema accepts longer entries, so the server can
  answer them with a 422:

```ts
export const SetRegressionScopeRequestSchema = z.object({
  scope: RegressionScopeSchema.extend({
    e2eAreasOff: z.array(z.string().trim().min(1).max(1000)).max(200).default([]),
  }),
});
```

  The stored, job and event schemas keep `max(120)`. After the server check, nothing over 120 is ever stored.

**Server (`apps/server/src/commands/projects.ts` `setRegressionScope`):** before `validateRegressionScope`:

```ts
const catalogs = await regressionCatalogsOf(tx, projectId);
const tooLong = longAreaNameProblems(next, stored, catalogs);
if (tooLong.length) throw unprocessable('area_name_too_long', tooLong.join('; '));
const problems = validateRegressionScope(next, stored, catalogs);
```

`regressionCatalogsOf` parses with `RegressionCatalogSchema`, so `nameTooLong` reaches `toProjectDto` and the web
without further changes. The builder checks `queries/regression-catalogs.ts` keeps unknown fields: it uses the shared
schema, so the new field is declared.

**Web (`RegressionScopePanel.tsx`):** in the e2e area list, an area with `a.nameTooLong` renders its checkbox
`disabled`, and below it a warning line
`<span className="ml-6 text-xs text-warning" data-testid={`scope-too-long-${a.name}`}>Not run: {NAME_TOO_LONG_TEXT}</span>`.
Hosted, docker and desktop areas are listed as text in `part()`; append ` (name over 120 characters: not run)` for a
flagged one. Optional: render `lastCatalog.warnings` under "Listed from …". Do not change the existing `data-testid`s
(`e2e/tests/regression-scope.spec.ts` relies on them).

**The other projects keep their batches.** The allow-list still holds every other area's full name (which equals the
cut name when 120 characters or fewer), so `planSuiteBatches` plans them as today. A selected project that depends on
the long one still runs it as a Playwright dependency. Today's `ranAsSetup` logic already shows that with the cut name.
Leave it as it is.

### Tests (repair 4)

- `packages/shared/test/regression-scope.test.ts`:
  1. `catalogFromListing` with three projects: `'a'.repeat(121)`, `'b'.repeat(120)`, `'short'`. The 121-character
     area has `nameTooLong: true` and a warning containing "over 120 characters". The 120-character one has no flag
     and no warning.
  2. `planRegression` on that catalog: `projects` holds the 120-character name and `'short'`, not the long one. The
     report's `excluded` holds the long one with `selected: true` and `detail: NAME_TOO_LONG_TEXT`. The long name is
     not in `ran`.
  3. `planSuiteBatches(listing, { projects })` with the plan's projects: batches target exactly the 120-character
     project and `short` (AC "the other projects still get their batch").
  4. `longAreaNameProblems`: a 121-character name gives a problem, a 120-character listed name none, a cut name of a
     flagged area gives a problem, and an already-stored name gives none.
- `apps/server/test/regression-scope.test.ts`: PUT a scope naming a 121-character name: **422**,
  `code: 'area_name_too_long'`, and the message contains "over 120 characters". PUT one naming a 120-character listed
  area: 200, as today. A catalog with a flagged area appears in the project detail with `nameTooLong: true`.
- `apps/web/src/test/regression-scope-panel.test.tsx`: a catalog with a flagged area renders its checkbox disabled and
  the `scope-too-long-…` warning. A 120-character area renders as today.
- `apps/runner/test/regression-scope.test.ts`: if it drives `SuiteJobs` with a listing, add a 121-character project
  and assert the plan's batches leave it out while the rest run.

E2E: no existing spec needs a change (`e2e/tests/regression-scope.spec.ts` uses short names and the unchanged test
ids). A new E2E case is optional, tester's choice.

---

## Acceptance criteria → design

| Acceptance criterion | Covered by |
| --- | --- |
| Heartbeats answered during a 1 GiB record and restore; a test proves the loop is not blocked | §1: `warmTree` + streamed copy and hash + seeded after-hash + lock only around the swap. Test 1.1 (128 MiB, default suite) and 1.2 (1 GiB, `AOM_SLOW_TESTS`). |
| Content, manifest, hash/seal and pruning unchanged; an interrupted copy is not listed | §1: `rootTreeHash` remains the only hash; index/manifest writes unchanged and after all copies. Existing `maintenance-restore.test.ts` (await only) and test 1.3. |
| A killed or timed-out sample's `agents/<uuid>` is gone; other samples' folders and the record are kept | §2a (outer finally + exit hook) and §2b (dead-lease sweep). Tests 2.1-2.6. |
| A → B → A stores A as a new current version | §3: shortcut on `file_sha256` only. Test 3.1. |
| Equal to current is unchanged | §3: `sameText()` before the held check. Tests 3.2 and 3.3. |
| A name over 120 characters is refused with a warning in the list and a 422 on setting; 120 or fewer work as today | §4: `nameTooLong`, the panel warning, `longAreaNameProblems` + the wider request schema. Shared tests 4.1 and 4.4, the server test, the web test. |
| The other projects still get their batch | §4: `planRegression` leaves only the flagged area out. Shared test 4.3. |
| pnpm typecheck, lint and the affected packages' tests pass | The builder runs `apps/runner`, `apps/server` (DB suites), `packages/shared` and `apps/web`. |

## Risks

- **Repair 1 is the largest piece.** Its async signatures cross handler, supervisor and runner. The main trap is
  holding `withFileLock` across an `await`: never do that. A second trap is forgetting to await `recordOutsideRun`
  before `adapter.start`. The seeded after-hash relies on the stat key being stable across a rename of the parent
  folder. That is true on Linux and macOS filesystems; a failure there only makes the hash read the file for real.
- The metadata walk of `rootTreeHash` stays synchronous. Its cost grows with the number of entries, not bytes. This is
  accepted and documented in the code comment.
- Repair 2's dead-lease sweep is the first place where a lease causes a deletion. It is limited to `card-review`
  leases, validated UUID ids, not live, and not a persisted shift agent.
- Repair 4 keeps the wire compatible: an optional field, an existing exclusion reason, and only the request schema
  widened.

## Commits (one per repair)

1. `Restore points: copy and hash tool folders without blocking the runner`
2. `Card-review benchmark: remove a sample's agent folder however it ends`
3. `Maintenance text update: compare with the current version only`
4. `Regression scope: refuse Playwright project names over 120 characters visibly`
