# GWP-542: Finished DevOps jobs leave package caches behind (design)

Repository: GuildwiseHQ, `apps/runner` only. Target branch: development.

## Question

Each DevOps job (a DevOps request worked in the runner's safety box) gets a private home. Package installs there leave
the package-manager caches behind (above all the pnpm store) after the job ends; nothing removes them. How should the
runner remove them at the end of a job and, as a fallback, in its existing sweeps, without ever touching a home in use,
anything outside the home, or anything a resumed job needs, and without following links?

## Findings

### Where the job home is and what writes into it

- `box/config-dir.ts` `boxConfigDir(agentDir, level, requestId)` = `<data>/agents/<agentId>/config/<inner|outer>/<requestId>`
  (the "job dir"). `requestId` is checked against `SAFE_ID = /^[A-Za-z0-9-]{1,64}$/` (no dots, no slashes).
  Siblings `<requestId>.guard` and `<requestId>.launch` sit beside it (they contain a dot, so they never match `SAFE_ID`).
- **Claude Code** (`adapters/claude-code.ts` `startBoxedSession` ~1767 and `startMacBoxedSession` ~2190): `HOME` in the box
  is `<job dir>/home`; no `XDG_*` variables are set, and the shared cache variables (`cacheEnv`) are not bound in the box.
  So pnpm writes `home/.local/share/pnpm/store` (macOS: `home/Library/pnpm/store`), `home/.cache/pnpm`; npm writes
  `home/.npm/_cacache`; yarn writes `home/.cache/yarn` (classic) or `home/.yarn/berry/cache`.
  **Important:** `resetBoxConfigDir` deletes everything in the job dir except `projects/<key>/<resumed session>.jsonl` at
  *every* start, `home/` included. A resumed or restarted Claude Code job therefore never relies on its old home: only the
  transcript under `projects/` matters, and the cleanup never goes near it.
- **opencode** (`adapters/opencode.ts` `startBoxed` ~813): `HOME=<job dir>/home`, but also
  `XDG_DATA_HOME=<job dir>/opencode/data`, `XDG_CACHE_HOME=<job dir>/opencode/cache` (and config, state). pnpm honours
  XDG, so in an opencode job the store is `opencode/data/pnpm/store` and the cache `opencode/cache/pnpm` (yarn classic:
  `opencode/cache/yarn`); npm still uses `home/.npm`. opencode does **not** reset the job dir: `opencode/data` holds
  opencode's own session database that `--session` resume needs, so `opencode/data` and `opencode/cache` must never be
  removed as a whole, only the named pnpm/yarn subfolders. opencode chat turns use the request id `chat-<chatId>`.
  The card's constraint "the same for every runtime adapter that launches DevOps jobs" means the list must cover these
  opencode paths too; they are inside the job dir, so the boundary becomes the job dir, not only `home/`.
- Both levels exist per request (`inner` first, `outer` after a local yes). The card names `inner`; `outer` has the same
  problem and the same layout, so both levels are covered.

### "Running" state the runner already has

- `ShiftSupervisor.active` (in-memory map). `inUseRequestIds()`, `activeRequestIds()` (adds held requests via
  `deps.heldRequestIds`), `devopsRequestActive(requestId, exceptShiftId)`, `activeAgentIds()`.
- Persisted shifts to be resumed: `<data>/active-shifts/*.json`, read by `persistedAgentIds()` (unreadable files are
  silently skipped there; `resumePersisted` deletes them).
- `Runner.devopsAgentInUse(agentId, persisted)` (runner.ts ~3811): active shift, persisted shift, agent TMPDIR held (a chat
  or delegate runs: `agentTmpHeld`), or a `devops.task` approval held for that agent. This is the GWP-158 rule the existing
  DevOps sweep uses.

### Existing machinery to reuse

- `devops/request-folders.ts` (GWP-158) is the exact model: `sweepDevopsFolders` (lstat-only walk, `isPlainDir`,
  `contained()` by realpath of the parent, re-check `inUse` before every removal, warnings collected, never throws),
  `detachScratchClone` (sync rename aside, so a new shift cannot interleave), `removeEntry` (lstat + `measure` + `rm`, which
  unlinks links and never follows them, also inside the tree), `describeRemovals`, `formatBytes`.
- Supervisor shift end (`handleStart` `finally`, supervisor.ts ~1525-1592): runs for every outcome (done, failure, crash,
  stop, timeout, idle stop, handover outside, pause). The clone is detached synchronously right after
  `this.active.delete(msg.shiftId)` and removed later in the same block.
- `Runner.sweepDevops()` (runner.ts ~3705) runs at start (`startScratchSweeps`, called from `start()` ~2514) and every hour
  (`DEVOPS_SWEEP_INTERVAL_MS`, `opts.devopsSweepMs` in tests). One sweep at a time; never throws.
- `dependency-install.ts` `sweepInstallCaches` works on `<data>/install-cache` and the shared store
  (`sandbox.ts` `cacheEnv`/`ensureSharedCaches`) is `<data>/cache`: neither is under `agents/*/config`, so nothing here can
  touch them (GWP-228). No change to either.

## Options

1. **Remove the whole job dir after the job.** Rejected: loses the Claude transcript (`--resume`) and opencode's session
   DB; the card forbids removing the home.
2. **Point the box's package managers at a per-job cache outside the home** (env vars) and remove that. Rejected for this
   card: changes box env/mounts in two adapters and the macOS profile (security review surface), does not clean the homes
   already on disk, and the opencode XDG layout still needs handling.
3. **Named cache list, removed at job end and by the existing DevOps sweep (chosen).** One new module modelled on
   `request-folders.ts`, two small hooks. Cleans existing installations too.

## Design

### New module `apps/runner/src/devops/job-home-caches.ts`

```ts
/** Package-manager caches inside a DevOps job dir (`agents/<id>/config/<level>/<requestId>`), relative to it.
 *  The only paths ever removed; extend here. Never `home`, `opencode/data` or `opencode/cache` themselves. */
export const JOB_CACHE_DIRS: readonly string[] = [
  // Claude Code box: HOME = <job dir>/home, no XDG
  'home/.local/share/pnpm/store',
  'home/.pnpm-store',
  'home/.cache/pnpm',
  'home/Library/pnpm/store',       // pnpm on macOS
  'home/Library/Caches/pnpm',
  'home/.npm/_cacache',
  'home/.cache/yarn',
  'home/Library/Caches/Yarn',      // yarn classic on macOS
  'home/.yarn/berry/cache',
  // opencode box: XDG_DATA_HOME / XDG_CACHE_HOME under <job dir>/opencode
  'opencode/data/pnpm/store',
  'opencode/cache/pnpm',
  'opencode/cache/yarn',
];
export const JOB_LEVELS = ['inner', 'outer'] as const;
export const CACHE_REMOVING_PREFIX = '.cache-removing-';

export interface CacheRemoval { agentId: string; requestId: string; level: 'inner'|'outer'; rel: string; bytes: number }
export interface JobCacheResult { removed: CacheRemoval[]; bytes: number; skipped: string[]; warnings: string[] }
```

Functions (all never throw; every problem becomes a `skipped` or `warnings` entry):

- `detachJobCaches(jobDir: string, tag: string): { detached: Array<{ rel; path }>, skipped, warnings }` (sync).
  For each `rel` in `JOB_CACHE_DIRS`:
  1. Walk the components from `jobDir` with `lstatSync`: `jobDir` itself and every intermediate (`home`, `.local`, `share`,
     `pnpm`, `opencode`, ...) must be a plain directory (`isDirectory() && !isSymbolicLink()`). A missing component: nothing
     to do. A link or non-directory: `skipped` (`<path>: a link, not followed` / `not a folder`), stop for this `rel`.
  2. The target itself must be a plain directory; a link there is skipped and left as it is (never unlinked, never
     followed: the AC says the link's target is untouched; leaving the link costs no space).
  3. Containment: `realpathSync(dirname(target))` must equal `realpathSync(jobDir) + sep + dirname(rel)` (same idea as
     `contained()` in `request-folders.ts`); otherwise `skipped` (`outside the job dir`).
  4. `renameSync(target, join(jobDir, `${CACHE_REMOVING_PREFIX}${tag}-${i}`))`. A failed rename (EACCES, EBUSY) is a
     `warnings` entry naming the path; the cache stays for the next sweep.
  The rename is the step that must happen while the "not in use" check still holds; it is synchronous, so no shift of the
  same request can start in between (JS single thread), exactly like `detachScratchClone`.
- `removeDetached(list): Promise<{ removed, bytes, warnings }>`: `removeEntry` (reuse from `request-folders.ts`) on each
  detached path; a failure is a warning (the leftover `.cache-removing-*` is retried by the sweep).
- `cleanJobCaches(paths, agentId, requestId, opts: { inUse: () => boolean; log }): Promise<JobCacheResult>`: for both
  levels, `jobDir = boxConfigDir(paths.agentDir(agentId), level, requestId)` (a bad id: return empty, no throw); if
  `inUse()` (exceptions count as true) return; detach, then remove; log (see Logging).
- `sweepJobCaches(paths, opts: { inUse: (agentId: string, requestId: string) => boolean; tag?: string })`: lstat-only walk
  `agents/*` → `config` → `inner|outer` → entries matching `SAFE_ID` that are plain dirs (anything else, including `.guard`
  and `.launch` siblings, is ignored; a link at any of these levels is skipped, never followed). Per job dir: if `inUse`
  (or it throws) skip; otherwise (a) remove leftover `CACHE_REMOVING_PREFIX*` entries directly in the job dir (`removeEntry`,
  which unlinks a link without following it), (b) `detachJobCaches` + `removeDetached`. Check `inUse` again right before
  each detach (like `sweepDevopsFolders`). Idempotent: a second run finds nothing and logs nothing.
- `describeCacheRemovals(prefix, result): string` for the log line.

Use the async `lstat`/`readdir` for the sweep walk (as `sweepDevopsFolders`), and the sync variants only inside the
detach step that must be atomic with respect to the in-use check.

### Hook 1: end of job (supervisor.ts, `handleStart` `finally`)

Right after `await shift.releaseWriter?.()` (the process is dead and the shift has left `active`), when `msg.devops` is set:

```ts
const cacheDetach = msg.devops ? this.detachJobCaches(msg) : null;   // sync, never throws
...
// after removeDetachedClone / settle(): not awaited, off the critical path
if (cacheDetach) this.trackCacheCleanup(removeDetached(cacheDetach.detached).then((r) => log...));
```

- In use = `this.devopsRequestActive(requestId, msg.shiftId)` or another persisted shift of the same request (read
  `active-shifts/*.json` excluding `msg.shiftId`; an unreadable file counts as in use for this cleanup). For a
  `chat-*` home there is no shift end; the sweep handles it.
- The removal is not awaited before `settle()` and never changes the shift's report (the report was already sent in
  `run()`); keep the promises in a set and expose `cacheCleanupsIdle(): Promise<void>` for tests and for `stopAll`
  if it wants to wait (optional). Errors are caught and logged.
- Cleans both levels of that request for that agent (a missing dir is a no-op).
- Why it is safe for a resume: Claude Code resets the job dir at every start anyway (only `projects/` survives);
  opencode keeps its session DB under `opencode/data`, which is not in the list. At worst the resumed job downloads its
  packages again.

### Hook 2: the existing DevOps sweep (runner.ts `sweepDevops`)

Inside the same `run` after `sweepDevopsFolders`:

```ts
const persisted = this.supervisor.persistedState(); // { agentIds, requestIds, complete }
if (!persisted.complete) this.log.warn('job-home caches: a persisted shift could not be read; the sweep keeps every job home this time');
else {
  const busyReq = this.supervisor.activeRequestIds(); // active + held
  const c = await sweepJobCaches(this.paths, {
    inUse: (agentId, requestId) =>
      busyReq.has(requestId) || persisted.requestIds.has(requestId) ||
      this.devopsAgentInUse(agentId, persisted.agentIds),
  });
  ...log
}
```

- New supervisor method `persistedState()` reads `active-shifts/*.json` once: agent ids, `msg.devops.requestId`s and
  `complete = false` if any file could not be read or parsed ("cannot tell" → keep everything this round; the next hourly
  sweep retries after `resumePersisted` removed the bad file). `persistedAgentIds()` can be reimplemented on top of it.
- The agent-level rule (`devopsAgentInUse`) is deliberately coarse: a home is swept only when its agent has no shift,
  chat, delegate or held approval at all. That covers chat homes (`chat-*`, only known through the agent TMPDIR hold)
  and anything the request-level sets miss. A busy agent's leftovers wait for an idle hour; end-of-job cleanup handles
  the normal case.
- This gives the start-up sweep (`startScratchSweeps` calls `sweepDevops()` at start) and the hourly one; no new timer.
  `sweepDevops` keeps returning `DevopsSweepResult`; add the cache result as an optional field (`caches?`) so tests can
  await `h.runner.sweepDevops()` and inspect it, or return it beside. Existing callers only read `removed`/`warnings`.

### Logging (requirement 8)

- Removal: `job-home caches: agent <id> request <req> (<level>): removed home/.local/share/pnpm/store 1.2 GB, home/.npm/_cacache 310 MB; freed 1.5 GB`
  (prefix `job-home caches (sweep)` for the sweep). Nothing is logged when nothing was found.
- Failure: `WARN job-home caches: agent <id> request <req>: could not remove <full path>: <error>; the next sweep tries again`.
- Skip: `WARN job-home caches: agent <id> request <req>: skipped <full path>: a link, not followed` (or `outside the job dir`).
  Remember logged skips in a module-level `Set` (like `pnpmLockWarned` in `sandbox.ts`) so the hourly sweep does not
  repeat the same line.

### Docs

`docs/RUNNER.md`, under "### DevOps request folders and scratch clones" (line ~2310, where GWP-158's sweep is described;
the planner's lead "Stale-worktree sweep" is about card worktrees) add a bullet or sub-section "Package caches in a DevOps
job dir": what is removed (the list, relative to `agents/<id>/config/<inner|outer>/<requestId>`), when (end of every DevOps
shift; the start-up and hourly DevOps sweep for leftovers), what is kept (everything else: transcript, opencode session
data, config, work files), the in-use rules, links never followed, the log lines. Also fix the "DevOps boxes" bullet that
says the config dir is "reset ... at every start": true for Claude Code only (opencode keeps it); mention it in one clause.

## Risks

- **Race with a new shift of the same request**: avoided by the synchronous detach (rename) under the in-use check; the
  slow `rm` only ever works on a `.cache-removing-*` path no session uses.
- **Link escape**: every component lstat-checked, the parent realpath compared to the job dir, the target renamed (rename
  never follows the last component), then `rm` (unlinks links inside the tree, never follows). A session is dead when its
  home is touched, so no in-box process can swap a component in between.
- **Wrong path list** (a package manager writing elsewhere): the cost is only space not reclaimed; the list is one constant.
  The builder can verify the opencode XDG paths by reading `buildOpencodeCommand`; nothing outside the list is touched.
- **Shared caches (GWP-228)**: `<data>/cache` and `<data>/install-cache` are not under `agents/*/config`; the walk cannot
  reach them. A test asserts a sentinel in `<data>/cache/pnpm` survives.
- **Overlaps**: GWP-543 (disk health) may also edit `runner.ts` sweeps; GWP-541 (resume after restart) shares the restart
  path. Expect small merge conflicts in `sweepDevops`, no behavioural overlap.

## Acceptance criteria → design → tests

New test file `apps/runner/test/devops-job-home-caches.test.ts` (module tests with `tmp()` data dirs, modelled on
`devops-request-folders.test.ts`), plus shift-end cases modelled on `devops-clone-cleanup.test.ts` (Harness, fake adapter;
pre-create the job dir before the shift ends, then `await supervisor.cacheCleanupsIdle()`).

| AC | Design | Test |
|---|---|---|
| 1. After a job ends its caches are gone, everything else stays | Hook 1, `JOB_CACHE_DIRS` | Shift end (done, failure, cancel, timeout): every listed dir gone; `projects/k/<sid>.jsonl`, `settings.json`, `home/.gitconfig`, `home/work.txt`, `home/.local/share/pnpm/bin-x`, `opencode/data/opencode.db` still there and unchanged. Unit: `cleanJobCaches` same. |
| 2. Leftover home cleaned by the next sweep | Hook 2 in `sweepDevops` (start-up + hourly) | Runner harness start with a pre-made job dir (no shift): caches gone after the start-up sweep and the log line names bytes; second `sweepDevops()` no error, no change, no log. Leftover `.cache-removing-*` removed. |
| 3. Running job kept; unknown state keeps | `inUse` request + agent rules; `persistedState().complete` | Sweep with the request in `activeRequestIds`, in a persisted shift file, with the agent TMPDIR held, and with an unreadable `active-shifts/x.json`: caches intact. Shift end of request A leaves request B's (running) caches intact. `inUse` that throws keeps. |
| 4. Links never followed | lstat walk, parent realpath, rename, `rm` | (a) `home/.local/share/pnpm/store` → outside dir with sentinel; (b) `home/.cache` → outside dir with `pnpm/` and sentinel; (c) a link inside the store → outside sentinel; (d) `home` itself a link; (e) `config/inner` a link. After cleanup and sweep every outside sentinel exists; (c)'s store is gone but the target is intact. Shared `<data>/cache/pnpm` sentinel survives. |
| 5. Resumed job starts and works | Only cache dirs removed; Claude resets the dir anyway, opencode's `opencode/data` kept | Shift end, then a resumed shift of the same request (`resumeSessionId`) through the harness starts and completes; the transcript and `opencode/data/<db>` present before the restart. |
| 6. Failure logged, outcome unchanged, retried | warnings, not awaited, sweep retries | `chmod 0o500` on `home/.cache` (rename of `home/.cache/pnpm` fails) → shift report unchanged, a WARN naming agent, request and path; restore permissions, `sweepDevops()` removes it. Skip under root (`process.getuid?.() === 0`), as other permission tests do. |
| 7. Tests in apps/runner pass | — | The file above plus no regressions in `devops-request-folders`, `devops-clone-cleanup`, `hygiene`, `sweep`, `home-temp-sweep`; runner typecheck. |
