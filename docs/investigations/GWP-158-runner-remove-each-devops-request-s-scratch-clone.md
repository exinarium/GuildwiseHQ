# GWP-158: remove each DevOps request's scratch clone at shift end, sweep old request folders

## The question

A DevOps conflict request makes a full copy of the repository (about 2 GB) in
`<runner home>/agents/<agentId>/devops/<requestId>/clone`. Nothing ever removes it. DevOps shifts also skip the
free-space check, so they keep making copies while every other shift is refused with `disk_full`. How do we remove
the clone safely at shift end, age out old request folders, refuse a clone when the disk is too full, and keep the
request folder for handover, resume and the "seen before" marker?

## Findings (base `af84027b`)

### Where the clone is made

`apps/runner/src/shifts/supervisor.ts` `run()`, lines 1789-1815:

```ts
if ((s.devopsMode === 'box' || s.devopsMode === 'outside') && msg.devops) {
  ...
  cwd = devopsRequestDir(sandbox.root, msg.devops.requestId);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  if (s.devopsMode === 'box' && s.conflictFf && !s.scratchClone) {
    rmSync(join(cwd, SCRATCH_CLONE_DIR), { recursive: true, force: true });   // sync, on the main loop
    try { s.scratchClone = await makeScratchClone({...}) }
    catch (err) { this.reject(..., 'internal', `the scratch clone ... could not be made: ...`); return; }
  }
}
```

- A clone is made only in **box** mode with a conflict target (`s.conflictFf`, from `conflictTargetOf`, line 1748).
  Outside mode (after a local yes) never makes or uses a clone. Held re-checks (GWP-34) never run for conflict
  requests (`recheckableRequest` in `runner.ts` ~4064 excludes `conflictCard`/`conflictRepo`).
- `makeScratchClone` (`git/scratch-clone.ts:62`) does `mkdirSync(clone)` first, then `git init`, a full `git fetch`
  of `refs/heads/*` and `refs/remotes/origin/*` from the main clone, and a checkout. A failure half way (ENOSPC)
  leaves a partial clone today.
- **Every new shift already deletes the old clone before making its own** (line 1798), and `s.scratchClone` is not
  persisted (`PersistedShift` has no such field). So a clone never carries over from one shift to the next: a resume
  after a runner restart, a re-dispatch after an approval, or a box run after an outside run all make a fresh one.
  Removing it at the end of the shift loses nothing a later shift would use.

### Where the clone is read

Only in `applyConflictFf` (supervisor.ts 5360-5404), called from `submit()` (line 5800) on a terminal `devops_done`
report whose summary starts with `Resolved:`:

1. `quarantineResolution(mainRepo, s.scratchClone, shiftId)`: `ls-remote` and `fetch` **from** the clone into the
   main clone's `refs/guildwise/quarantine/<id>/*`. This is the only read of the clone.
2. `conflictPreMoveChecks` runs the guards and checks on a runner-made worktree of the **main** clone at the
   quarantined sha (not the scratch clone).
3. `promoteHandover` and `applyConflictResolution` work in the main clone only.

So after step 1 returns, the clone is no longer needed. `applyConflictFf` runs inside the IPC handler while the
agent waits for its answer. A stop, timeout or idle kill can end the session while step 1 is still running: the
`pendingReports` wait at line 2677 does not cover it (the pending entry is created later, around line 6097). The
clean-up must therefore wait for an in-flight read.

### Where every shift ends

`handleStart`'s `finally` (supervisor.ts 1191-1232) runs for every ending: an accepted report, a failure report,
cancel and stop, timeout, idle stop, adapter crash (exception from `run`), a `reject` before or after the clone, the
outside handover (`outsideHandover`; `onDevopsOutside` is called at the very end) and a `devops_approval` report. Only
a killed runner process skips it. That `finally` is the single right place for the shift-end clean-up. It already does
the same kind of work there (`cleanAgentTmp`, `pruneScratch`).

The shift stays in `this.active` until line 1209. While it is there, `busyRequest` / `devopsRequestActive` refuse
a second shift of the same request (`runner.ts` 3957). After that a new shift of the same request may start at once and
`rmSync` and re-make `clone/` at the same path. An async removal that is still running after `active.delete` could
then delete the new shift's clone. This race decides the design below (rename first).

### The request folder as a marker

- `runner.ts` `crossRequestOk` (3904-3919): an exact job approved under another request may run outside under
  `requestId` only when `mkdir(devops/<requestId>)` (no `recursive`) succeeds, so an existing folder means "this
  request ran here before, so the box". Within one process the in-memory `seenDevopsRequests` (first sight) is checked
  first. The folder is the marker that survives a restart. Refusals (`refusedRequests`) are a separate 24 h map.
- Outside runs read files from the request folder (`test.services.up` recipe, supervisor.ts 3408). The guard uses the
  folder as the cwd (5473, 5556, 5681).
- Keeping `devops/<requestId>/` and removing only `clone/` leaves all of this unchanged. The 72 h sweep does remove
  the folder. That is consistent with the card's "seen in the last 24 hours" semantics, because approvals and held
  items live 24 h (`approved-requests.json`, `HELD_TTL_MS`), so no approval can still be waiting to match a request
  folder older than 72 h. See Risks.

### Disk check today

`health/disk.ts` has `freeBytes` (statfs) and `diskProblem` (temp folder ≥ 512 MB, data folder ≥ 1 GB). The supervisor
calls `diskProblem` only for `msg.kind !== 'devops'` (line 1678), with the test hooks `deps.diskFree`,
`deps.diskTmpDir` and `deps.diskLimits`. A refusal is `reject(shiftId, 'worktree_failed', 'disk_full: ...')`. For a
DevOps shift the server's `applyShiftRejected` ends the DevOps shift with `finalText = detail` (apps/server
`commands/shifts.ts` ~1618), so the text appears on the request. No server change is needed.

### Existing sweeps to copy

- `sandbox/scratch.ts`: `pruneScratch` / `sweepAgentScratch`. `lstat` only, `measure()` (bytes and newest mtime
  without following links), `inUse()` checked again before each removal, never throws, one log line per agent.
- `runner.ts` `startScratchSweeps` (2870-2897): start-up call (line 2008, **before** `resumePersisted()` at 2009,
  skipping `supervisor.persistedAgentIds()`), then a `setInterval` every `scratch.sweepIntervalHours` (default 4 h)
  with the test hook `opts.scratchSweepMs`. Timers go in `this.timers` and are `unref()`ed.
- Node's `fs.rm(p, { recursive: true, force: true })` unlinks a symlink and never follows it, also inside a tree
  (checked on Node 22: a `clone` symlink to an outside folder and a link at the top of `devops/` were removed, and the
  target and its files were untouched).

## Options compared

| Topic | Option A | Option B | Choice |
|---|---|---|---|
| Where the shift-end removal runs | In `applyConflictFf`, right after `quarantineResolution` | In `handleStart`'s `finally`, for every ending | **B**. A only covers `Resolved:`. Failure, cancel, crash and handover would still leak. B waits for an in-flight read. |
| How it removes | `await rm(clone)` before `active.delete` | `renameSync(clone → clone.removing-<shift8>)` before `active.delete`, then `await rm` of the renamed folder | **B**. Rename is instant and atomic, so the request is free at once. A later shift of the same request can never lose its new clone to the old removal. |
| Space estimate | Fixed 2 GB | `git count-objects -v` (packed and loose objects) plus the checkout size from `git ls-tree -r -l <branch>` | **Measured**, with only the margin when it cannot be measured (same rule as `diskProblem`: a folder that cannot be measured is not a problem). |
| Sweep granularity | Per request (skip only active or held requests) | Per agent, as the AC says | **Per agent** (AC). Per-request skipping is a possible later refinement if a busy DevOps agent never gets swept. |
| Sweep schedule | Reuse the 4 h scratch interval | Its own timer, default 1 h | **Own timer, 1 h** (requirement), with the same start-up placement. |

## Design

### 1. Disk check before the clone (`health/disk.ts`, `git/scratch-clone.ts`, `supervisor.ts`)

**`git/scratch-clone.ts`**: add

```ts
/** Bytes a scratch clone of `branch` will take: the main clone's objects plus the checkout. null: cannot tell. */
export async function estimateScratchCloneBytes(mainRepo: string, branch: string): Promise<number | null>
```

- `git count-objects -v` in `mainRepo`: `(size + size-pack) * 1024` (both are KiB). The clone fetches all heads
  and origin refs, so this is close to the packed size it gets.
- `git ls-tree -r -l -z refs/heads/<branch>`: sum the size field of `blob` entries (skip `-` for gitlinks). This
  is the checkout.
- Validate `branch` with the same regex as `makeScratchClone`. Any git failure: `null`. Never throws.

**`health/disk.ts`**: add

```ts
/** Why a scratch clone of about `repoBytes` cannot be made in `dir`, or null. A folder that cannot be measured passes. */
export function scratchCloneSpaceProblem(
  dir: string,
  repoBytes: number | null,
  opts: { free?: (p: string) => number; margin?: number } = {},
): string | null
```

- `need = (repoBytes ?? 0) + (opts.margin ?? MIN_DATA_FREE_BYTES)`. `have = free(dir)`. If statfs throws: `null`.
- Message (one line, the `disk_full:` prefix as today):
  `disk_full: a scratch clone for this conflict needs about <need> in <dir> (the repository, about <repo>, plus a
  <margin> margin), but only <have> is free. Free disk space on this workstation, then try the request again. DevOps
  requests that do not resolve a conflict still run.`
  Use the existing `mb()` helper. A GB form for values ≥ 1 GB is nicer but optional.

**`supervisor.ts` `run()`**, the clone block (1797-1814) becomes, in this order:

```ts
if (s.devopsMode === 'box' && s.conflictFf && !s.scratchClone) {
  const cloneDir = join(cwd, SCRATCH_CLONE_DIR);
  // an earlier clone goes first (async, off the main loop): its space counts as free
  await rm(cloneDir, { recursive: true, force: true }).catch(() => undefined);
  const repoBytes = await estimateScratchCloneBytes(s.conflictFf.target.repoPath, s.conflictFf.target.branch);
  const room = scratchCloneSpaceProblem(cwd, repoBytes, {
    ...(this.deps.diskFree ? { free: this.deps.diskFree } : {}),
    ...(this.deps.diskLimits?.minData !== undefined ? { margin: this.deps.diskLimits.minData } : {}),
  });
  if (room) {
    this.log.warn(`shift ${msg.shiftId} not started: ${room}`);
    this.reject(msg.shiftId, 'worktree_failed', room);
    return;                                   // nothing of clone/ was created
  }
  s.scratchCloneDir = cloneDir;               // from here on the shift end removes it, whatever happens
  try { s.scratchClone = await makeScratchClone({...}) }
  catch (err) { ...reject as today... }       // the partial clone is removed by the shift end (s.scratchCloneDir)
}
```

- The general check at line 1678 keeps `msg.kind !== 'devops'`. Every DevOps shift without a clone (outside mode,
  non-conflict box requests, hygiene, scans, re-checks) stays exempt.
- The request folder itself (`mkdirSync(cwd)`) may exist after a refusal. The AC only forbids a partial clone.
- `reject` with reason `worktree_failed` (the same reason as the existing `disk_full`). The server shows `detail` on the
  request. No protocol change.

### 2. Shift-end removal (`supervisor.ts`, new helper module)

**New `ActiveShift` fields:**

```ts
/** GWP-158: the clone/ folder this shift may have made (set just before makeScratchClone); removed at the shift end. */
scratchCloneDir?: string;
/** GWP-158: the read of the resolution from the scratch clone while it runs (the shift end waits for it). */
conflictRead?: Promise<unknown>;
```

**`applyConflictFf`**: wrap the `quarantineResolution` call so an in-flight read is visible:

```ts
const read = quarantineResolution(c.target.repoPath, s.scratchClone, s.msg.shiftId);
s.conflictRead = read.catch(() => undefined);
const q = await read;
```

(Wrapping the whole `if (s.scratchClone) {...}` block is also fine. Only the read needs the clone.)

**New module `apps/runner/src/devops/request-folders.ts`** (shared by the shift end and the sweep):

```ts
export const CLONE_REMOVING_PREFIX = 'clone.removing-';
export interface FolderRemoval { agentId: string; requestId: string; what: 'clone' | 'request' | 'link' | 'leftover'; path: string; bytes: number }

/** Renames <requestDir>/clone to clone.removing-<tag> (sync, atomic, never follows a link). Returns the new path or null. */
export function detachScratchClone(requestDir: string, tag: string): string | null

/** Measures (lstat only) and removes one entry inside devops/; never throws. */
export async function removeEntry(path: string): Promise<{ bytes: number; error?: string }>

export function describeRemovals(prefix: string, removed: FolderRemoval[], warnings: string[]): string
```

- `detachScratchClone`: `lstatSync(clone)`. Missing: `null`. Otherwise `renameSync(clone, join(requestDir,
  CLONE_REMOVING_PREFIX + tag))` (a symlink is renamed as a link). Any error: `null` plus the caller logs a warning.
- `removeEntry`: `measure` (move `measure` from `sandbox/scratch.ts` to an exported helper, or export it there) and
  then `rm(path, { recursive: true, force: true, maxRetries: 2 })`. For a non-directory or a link it unlinks (`rm`
  never follows). Errors come back as `error` and are never thrown.

**In `handleStart`'s `finally`**, two steps:

1. **Before `this.active.delete(msg.shiftId)`** (so no other shift of the request can start meanwhile):

   ```ts
   let detached: string | null = null;
   if (shift.scratchCloneDir) {
     await shift.conflictRead?.catch(() => undefined);     // the result was read first (AC2)
     detached = detachScratchClone(dirname(shift.scratchCloneDir), msg.shiftId.slice(0, 8));
   }
   ```

   The read finished long ago in the normal case. Only a stop during the read waits here, for seconds.
2. **After the TMPDIR/scratch prune and before `settle()`**: `if (detached) { const r = await removeEntry(detached);
   ...log... }`. It is async (`fs.promises.rm`), so the main loop is free, and `whenSettled(shiftId)` in tests resolves
   only after the removal. `shift.ended` was already sent in `run()`, so the report is never delayed. The outside
   handover (`onDevopsOutside`, after `settle()`) is delayed by the removal time only. That is acceptable: it waits for
   a local yes anyway. Wrap the whole thing in try/catch: never throw out of `finally`.

Log lines (`this.log.info` and `this.log.warn`):

- `devops clean-up: shift <id8> agent <agentId> request <requestId>: removed the scratch clone (<MB>)`
- warning: `devops clean-up: shift <id8> request <requestId>: could not remove <path>: <error>` (the sweep removes
  the leftover later).

The request folder `devops/<requestId>/` is never touched here.

### 3. The sweep (`devops/request-folders.ts`, `runner.ts`, `supervisor.ts`)

**In the new module:**

```ts
export const DEVOPS_CLONE_MAX_AGE_MS = 24 * 3_600_000;
export const DEVOPS_REQUEST_MAX_AGE_MS = 72 * 3_600_000;
export const DEVOPS_SWEEP_INTERVAL_MS = 3_600_000;

export async function sweepDevopsFolders(
  paths: RunnerPaths,
  opts: {
    inUse: (agentId: string) => boolean;   // checked per agent and again before every removal
    now?: number;
    cloneMaxAgeMs?: number;
    requestMaxAgeMs?: number;
  },
): Promise<{ removed: FolderRemoval[]; bytes: number; warnings: string[] }>
```

Algorithm (never throws; every `lstat`/`readdir` failure, ENOENT included, means skip that entry):

1. `readdir(paths.agents)`. For each `id`: skip if `inUse(id)`. `agentDir = paths.agentDir(id)`. `lstat(agentDir)`
   must be a real directory (not a link). `devops = join(agentDir, 'devops')`. `lstat(devops)` must be a real
   directory, else skip (a `devops` link is left alone: it is not inside `devops/`).
2. Containment: `const root = await realpath(devops)`. Before each removal, check `realpath(dirname(target)) ===
   root` (or `=== realpath(requestDir)` for a clone). This guards against a parent swapped for a link between the
   listing and the `rm`.
3. For each entry `e` of `readdir(devops)`, `st = lstat(e)`:
   - **Not a plain directory** (link, file, socket): judged by its own `st.mtimeMs`. If older than 72 h, remove it
     with `removeEntry` (it unlinks, never follows). Record `what: 'link'`.
   - **A directory (a request folder)**: `m = measure(e)` (lstat walk, newest mtime of the folder and its contents).
     - `m.newest < now - 72 h`: re-check `inUse(id)`, then `removeEntry(e)`. Record `what: 'request'`. Done with this
       entry.
     - else, inside it: every `clone.removing-*` entry is removed at any age (a leftover of an interrupted shift
       end, `what: 'leftover'`). For `clone`: if it is a link, unlink it (`what: 'link'`). If it is a directory whose
       newest mtime is older than 24 h, remove it (`what: 'clone'`). Younger ones are kept.
4. `removed[]`, total `bytes` (from `measure` before each `rm`) and `warnings` (`<path>: <error>` for each failed
   removal) are returned. A failure never stops the sweep.

**In-use (`inUse(agentId)`)**, built in `runner.ts`, true when any of these holds:

- `supervisor.activeAgentIds().has(id)`: **new** supervisor method listing the `agentId` of every entry of
  `this.active`, including shifts still being prepared (entries are added at the top of `handleStart`).
- `agentTmpHeld(agentTmpDir(paths, id))`: a shift or chat turn of the agent is running (same hold as the scratch
  sweep).
- `supervisor.persistedAgentIds()` contains it (about to resume after a restart).
- A held item (any state: held, approved, denied but not yet removed) of kind `devops.task` whose `replay.type ===
  'shift.start'` has `replay.body.agent.agentId === id` (`this.approvals.list()`). This covers "paused for approval"
  and "handed over to outside work".

"Queued" on the server is not visible to the runner. A queued request whose folder was swept simply gets a new one
(`mkdirSync(cwd, { recursive: true })` at its start). See Risks for the marker.

**In `runner.ts`**: add `private devopsSweeping: Promise<...> | null` (one sweep at a time, like `sweeping`), a
method `sweepDevops()` that runs `sweepDevopsFolders` with `inUse` and logs, and in `startScratchSweeps()`:

- the start-up call next to `sweepScratch(...)` (line 2881). It runs before `resumePersisted()`, and the persisted
  agents are skipped through `inUse`.
- its own `setInterval(() => void this.sweepDevops(), Math.max(1000, this.opts.devopsSweepMs ?? DEVOPS_SWEEP_INTERVAL_MS))`,
  `unref()`ed and pushed to `this.timers`. Add `devopsSweepMs?: number` to the runner options next to
  `scratchSweepMs` (test hook).

Log lines:

- when something was removed: `devops sweep: removed <n> (agent <a> request <r> clone 1.9 GB; agent <a> request <q>
  request folder 4 MB; ...), freed <MB> in total`
- each warning: `devops sweep: could not remove <path>: <error>` (`log.warn`)
- nothing removed: no line (like the scratch sweep), or a debug line.

Configurable ages are optional (card). Keep them as constants plus function parameters for tests. Do not add config
keys unless it is trivial.

### 4. Docs (`docs/RUNNER.md`)

- In the "Data directory structure" tree under `agents/<agentId>/`, add
  `devops/<requestId>/   a DevOps request's working folder; clone/ is the scratch clone of a conflict request`.
- A new subsection after "Scratch retention" (around line 1990), "DevOps request folders and scratch clones":
  location; the clone is made only for a conflict request in the inner box; it is removed at the end of every shift
  (after the runner has read the resolution), and the request folder stays (it marks the request as seen and is
  reused on handover and resume; a later shift makes a fresh clone); the sweep at start and every hour removes
  `clone/` older than 24 h, leftover `clone.removing-*` folders and request folders untouched for 72 h, and skips
  agents with a running, resuming or held shift; `lstat` only, links unlinked, never followed, nothing outside
  `devops/` removed; the log lines.
- In "Before a shift starts" (line 1587): "DevOps shifts are exempt, except a conflict request that needs a scratch
  clone: it is refused with `disk_full: ...` when free space is below the repository's size plus 1 GB."
- One line in the "Conflicts" bullet (line 3731): "removed at the end of the shift (see ...)".

## Files to change

| File | Change |
|---|---|
| `apps/runner/src/git/scratch-clone.ts` | `estimateScratchCloneBytes` |
| `apps/runner/src/health/disk.ts` | `scratchCloneSpaceProblem` |
| `apps/runner/src/devops/request-folders.ts` (new) | `detachScratchClone`, `removeEntry`, `sweepDevopsFolders`, `describeRemovals`, constants |
| `apps/runner/src/sandbox/scratch.ts` | export `measure` (or move it to a small shared helper) |
| `apps/runner/src/shifts/supervisor.ts` | clone block (async rm, disk check, `scratchCloneDir`), `conflictRead` in `applyConflictFf`, `finally` detach + remove + log, `activeAgentIds()` |
| `apps/runner/src/runner.ts` | `sweepDevops()`, start-up call and hourly timer, `inUse`, `devopsSweepMs` option |
| `docs/RUNNER.md` | as above |
| tests (new) `apps/runner/test/devops-request-folders.test.ts`, extend `runner-v3.test.ts` or a new supervisor test | see below |

No server, shared protocol, request-state or web change.

## Acceptance criteria → design

| AC | How |
|---|---|
| Clone gone, request folder kept after success, failure, cancel, kill/timeout, idle stop, adapter crash | `handleStart` `finally` (runs for every ending): detach and remove `scratchCloneDir` only. Tests: one per ending with a `ScriptedAdapter` (report done, report failure, `shift.stop`, timeout, idle limits, adapter throws). |
| Removed only after the resolution was read; the resolution is still applied | Removal is in `finally`, after `run()` and so after `submit`→`applyConflictFf`. `conflictRead` is awaited for a stop during the read. Test: `Resolved:` report, then the branch moved in the main clone and `clone/` gone. Order test: a slow `quarantineResolution` (deferred) plus `shift.stop` and the clone still present until the read resolves. |
| Handover and resume find `devops/<requestId>/` and re-clone when needed | The folder is never removed at shift end. A new box shift already re-makes `clone/` (`!s.scratchClone`). Test: box shift with `aom devops-outside` (handover), then the folder exists and has no `clone/`; a second box shift of the same request makes a fresh clone. |
| "Seen" behaviour unchanged | `crossRequestOk`'s `mkdir` without `recursive` still fails on the kept folder. Test: after a shift end, `crossRequestOk` (or `mkdirSync(dir)`) throws EEXIST, so the box. |
| Start-up: clone > 24 h removed, request folder untouched 72 h removed, younger kept | `sweepDevopsFolders` with `utimes`-back-dated trees and an injected `now`. Runner test: `startScratchSweeps` start-up call. |
| Periodic (default hourly) with the same rules | Own `setInterval`, `devopsSweepMs` hook (or fake timers) in the runner test. The constant is asserted as 1 h. |
| Skips agents with a running, queued (here: preparing), held or resuming shift | `inUse`: `activeAgentIds`, `agentTmpHeld`, `persistedAgentIds`, held `devops.task` items. Tests for each source with old folders that stay. |
| A symlink in `devops/` pointing outside is never followed | `lstat` everywhere, `rm` unlinks, a containment `realpath` check. Test: `devops/<r>/clone` → outside dir and `devops/link` → outside dir, both back-dated; after the sweep the outside files exist. Also a `clone` link at shift end. |
| Conflict shift refused before cloning when low on disk; message with free, needed, "free disk"; no partial clone | Check between the old-clone `rm` and `makeScratchClone`. Test: `supervisorOverrides.diskFree` low for the request dir, then `shift.rejected` `worktree_failed`, detail matches `/^disk_full: .*needs about .* only .* free.*Free disk space/`, and `devops/<r>/clone` does not exist. |
| A non-clone DevOps shift still starts when the disk is low | The general check keeps `kind !== 'devops'`. Test: same low `diskFree`, a box DevOps request without `conflictCard`, and it starts (`shift.accepted`). |
| Log lines with what was removed and the bytes; a removal error is a warning, the shift and sweep go on | `describeRemovals`, `warnings[]`. Test: a `chmod 0o500` request folder (so `rm` of its child fails with EACCES; skip when running as root), then a warning logged, the other old folder still removed, the shift still `shift.ended`. |
| RUNNER.md note | Section 4. |

## Test plan for the builder

- `apps/runner/test/devops-request-folders.test.ts` (pure, fast): `sweepDevopsFolders` with a temp `runnerPaths`,
  `fs.utimes` back-dating (set the mtime of every file in the tree, because the newest mtime decides),
  `inUse` stubs, the symlink cases, the EACCES warning case (guard with `process.getuid?.() === 0`),
  `detachScratchClone` (missing, directory, link), `estimateScratchCloneBytes` on a small temp repo (> 0, null for a
  bad branch), `scratchCloneSpaceProblem` (low, enough, statfs throws).
- Supervisor-level tests with the existing harness (`test/harness.ts`, `ScriptedAdapter`, `makeShiftStart`,
  `supervisorOverrides`): a DevOps box shift with `devops.conflictCard` (see `quiet-approvals.test.ts:463` for the
  message shape and `devops-box-runner-built.test.ts:724` for real scratch clones). If driving a full box shift in the
  harness is impractical (the box needs bubblewrap), test the `finally` clean-up and the clone block through a
  narrow seam: for example inject `makeScratchClone` and the box check through deps, or call the helper functions
  directly and keep one harness test where the platform allows it (skip with a reason otherwise). Say which in the
  handoff.
- Runner-level: start-up sweep and the hourly timer with `devopsSweepMs: 50`.
- Run only the runner unit files touched (`devops-request-folders`, `runner-v3`, `quiet-approvals`,
  `devops-box-runner-built`, `scratch-prune`, `conflict-ff`), one at a time.

## Risks and traps

1. **The rename-then-remove order matters.** Removing asynchronously after `active.delete` without the rename can
   delete the clone of the next shift of the same request. Keep the rename before `active.delete`.
2. **Do not remove on the `return` paths inside `run()`.** Only the `finally` removes. A resumed shift (runner restart)
   gets a new `ActiveShift` and re-clones. Nothing persisted refers to `clone/`.
3. **A runner killed during a shift** leaves `clone/` behind. A resumed shift wipes and re-makes it. Otherwise the
   24 h rule of the sweep removes it. Deliberately not immediately at start-up: the AC keeps younger clones.
4. **The 72 h folder removal and the cross-request marker.** After a restart (empty `seenDevopsRequests`) a request
   whose folder was swept looks new to `crossRequestOk`. That needs an exact approved job of another request, and those
   live 24 h, so a request idle for 72 h is outside that window. This matches the card's stated "24 h marker" meaning.
   It is noted here and the semantics are not changed.
5. **A busy DevOps agent may rarely be swept** (per-agent skip, held items live up to 24 h). The shift-end removal
   covers the clones, which are the 2 GB problem. Old request folders are small. A per-request skip is a possible
   follow-up, not in scope.
6. **The cost of `measure` on a 2 GB tree** (many `lstat`s). It is async and runs once per removal and hourly on
   leftovers only. Acceptable. Do not measure clones that are kept.
7. **`estimateScratchCloneBytes` on a huge tree**: `ls-tree -r -l` output can be several MB. Use `-z` and stream or
   just split. A failure means `null` (margin only), never a refusal.
8. **The box can write the request folder**, so `clone` may be replaced by a link or a file. Every step uses `lstat`,
   `rename` or `rm`, never `realpath` into it or `readdir` through a link.
9. **The sync `rmSync` at line 1798** becomes `await rm(...)` (the card asks to keep removal off the main loop). The
   behaviour is otherwise unchanged.
10. The server re-offers a refused DevOps shift as it does for any other `worktree_failed` rejection. The refusal is
    cheap (no clone), and the message is on the request.
