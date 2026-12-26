# GWP-531: a runner restart cannot delete the checkout of a running benchmark

Part 4 of GWP-507. Repository GuildwiseHQ, target branch `development`, package `apps/runner`.

## The question

A review benchmark (`review-benchmark run`, both `--target pr-review` and `--target card-review`) runs as its own
process for hours against the runner's real data dir. When the runner starts during that time, its start-up sweeps
remove what they think an earlier runner left behind. How do we make the sweeps recognise a running benchmark, from disk
and not from runner memory, keep everything it uses, and still remove what a dead benchmark or review left?

## Findings (development at ca800b065)

### 1. The review-run sweep keeps only what the runner process remembers

`apps/runner/src/review/reviewer-sandbox.ts:120` `sweepReviewRuns(paths, liveRunIds)` keeps
`live` (a module-level `Set` of runs prepared in *this* process) plus `liveRunIds` (`PrReviewCommands.liveRunIds()`,
also in memory). After a restart both are empty, so it removes:

- every `reviews/<name>` folder (`removeRunDir`: the read-only checkout, the reviewer home and scratch);
- every `<agentTmpRoot>/aom-r-<10 hex>` dir (the reviewer's tmp; the name is a hash of the run id).

`apps/runner/src/review/pr-review-commands.ts:283` `sweepPrReviewAgents(paths, liveRunIds)` has the same shape and
wipes every `agents/pr-review-<runId>` folder (`wipeAgent`): that is the reviewer's `CLAUDE_CONFIG_DIR`
(`run.ts:292`). Deleting it under a running Claude Code session breaks the session.

The only caller of both is `Runner.start` (`runner.ts:2437-2442`). There is **no sweep at PR-review start** on
development (the card text mentions one; `prepareReviewerRun`/`PrReviewCommands.start` do not sweep). The design below
puts the protection inside the sweep functions, so any later caller gets it too.

The PR-review benchmark (`review/benchmark/run.ts:176-229`) goes through `PrReviewCommands.run` → `runPrReview` →
`prepareReviewerRun` → `createReviewCheckout`, with the runner's real `paths`. So its checkout is
`<root>/reviews/<runId>/checkout`, its tmp `aom-r-<hash(runId)>`, its config `agents/pr-review-<runId>`: all three are
removed by a restart today. Its reviewer session gets `sandboxEnv(run.sandbox)` only (no `AOM_SHIFT_ENV_FILE`), so the
orphan-session kill does not touch it.

### 2. The card-review checkout root is not swept at all

The card-review target (GWP-409/GWP-452, already on development) creates
`<root>/review-checkouts/<12 hex>` (`benchmark/card-stage.ts:41 createCheckoutRoot`) and removes it in a `finally` and a
`process.once('exit')` hook (`run.ts:387-389, 505`). No runner sweep scans `review-checkouts/`, so a restart does not
remove it. But a benchmark killed with SIGKILL (or a host reboot) leaves its root forever: nothing removes it.

### 3. A restart also breaks a running card-review shift in other ways (not checkouts)

The card-review sample (`benchmark/card-run.ts:91-216`) runs a real card Review shift with its own IPC server in the
benchmark process, a random `agentId` (`ensureSandbox` → `agents/<uuid>`), and a shift credential from
`issueShiftCredential({ runnerRoot: paths.root })`. Its session env therefore holds
`AOM_SHIFT_ENV_FILE=<root>/session-env/<runId>.<8 hex>/env.json`. On a runner restart:

| Runner step (runner.ts) | Effect on a running card-review sample |
| --- | --- |
| `killOrphanSessions(paths.root)` (twice: `sweepThenScan` and R3-B1, 2409-2428) | **SIGKILLs the reviewer session** (`shifts/orphans.ts`: any process whose `AOM_SHIFT_ENV_FILE` is under the data dir and is not the runner or its ancestors). The sample is recorded as errored. |
| `sweepSessionEnv('start')` and `('stop')` | removes its `session-env/<runId>.*` dir (`isLiveSessionEnv` is in memory) |
| `sweepSessionSettingsDirs('start'/'stop')` | removes its per-session settings dir under `agents/<uuid>/claude/session-settings/` |
| `sweepAgentTmps(paths, persisted)` | empties its agent TMPDIR (`agents/<uuid>` exists, the id is not a persisted shift) |

The same settings-dir and agent-tmp sweeps also hit `agents/pr-review-<runId>` of a PR-review benchmark.

So "a benchmark survives a runner restart" (GWP-507 acceptance) needs more than keeping the checkout folders. The card's
own criteria name only the checkouts; the design covers both, with the same on-disk record, because the extra cost is a
few lines per sweep and without it the card-review benchmark still "measures a broken run" (the card's problem
statement).

### 4. Existing building blocks

- `apps/runner/src/runs/proc.ts`: `pidAlive(pid)`, `procStartTime(pid)` (async; Linux `/proc/<pid>/stat` field 22,
  else `ps -o lstart=`), `sameProcess(pid, startTime)`. A pid alone is not an identity (reuse); the start time is.
- `apps/runner/src/toolchain/stage-lock.ts`: lock record `{pid, host, startedAt, startTime, token}`, written to a temp
  file and linked/renamed into place; stale = pid dead or start time differs.
- GWP-216 (`docs/investigations/GWP-216-...md`): the post-merge start-up sweep decides from a file on disk
  (`started.json`), not from memory. Same principle here.

## Options

| Option | How a running benchmark is recognised | Pros | Cons |
| --- | --- | --- | --- |
| A. Marker inside each protected folder (`reviews/<runId>/.owner`, ...) | pid file per folder | local to the folder | three folder kinds per run (run dir, tmp, agent dir) each need a marker; window between `mkdir` and marker; the run dir holds the reviewer's writable home/scratch, so a marker there sits next to agent-writable space; card session/env dirs cannot carry one |
| B. Separate folders the runner never sweeps (benchmark gets its own `reviews` root) | location | no liveness logic for the runner | `prepareReviewerRun` confines to `paths.reviews`, the reviewer policy and masking are derived from the real paths; `aom-r-*` tmp and `agents/pr-review-*` are still global; leftovers of a killed benchmark are then never removed (violates criterion 3) unless a liveness sweep is added anyway |
| **C. One lease file per benchmark process in a runner-owned folder** (recommended) | `<root>/review-leases/<pid>-<8 hex>.json` with the owner's pid + kernel start time and the ids/roots it holds | one record covers every sweep (run dirs, tmp, agent dirs, card roots, session env/settings, orphan kill); survives restarts; a lease can only **add keeps**, never cause a deletion; dead/reused pid detected by start time; the benchmark writes it before it creates anything | one new small module; every affected sweep gains a "kept by lease" input |

## Recommendation: option C, a benchmark lease

### Data model

New module `apps/runner/src/review/benchmark-lease.ts` (outside `benchmark/`, because `runner.ts` imports it).

```ts
/** <root>/review-leases: one file per running review benchmark process. Only the runner sweeps read it. */
export const LEASES_DIR = 'review-leases';
export const leasesDir = (paths: RunnerPaths) => join(paths.root, LEASES_DIR);

interface LeaseRecord {
  schema: 1;
  pid: number;               // the benchmark process
  startTime: string | null;  // procStartTimeSync(pid) at creation
  startedAt: string;         // ISO, for the log and the no-start-time fallback
  target: 'pr-review' | 'card-review';
  runIds: string[];          // PR runs: reviews/<id>, aom-r-<hash>, agents/pr-review-<id>; card runs: session-env/<id>.*
  agentIds: string[];        // card runs: agents/<uuid>
  checkoutRoots: string[];   // card runs: 12-hex names under review-checkouts/
}
```

Validation on read: `pid` integer > 1; ids match `^[0-9a-f-]{36}$` (run and agent ids are `randomUUID()`), roots match
`^[0-9a-f]{12}$`; anything else in the lists is ignored. Unknown extra fields are ignored (forward compatible).

### API

```ts
/** Benchmark side. Creates the lease (dir 0700, file 0600, temp file + rename), returns add/release. */
export function holdBenchmarkLease(paths: RunnerPaths, target: LeaseRecord['target']): BenchmarkLease;
interface BenchmarkLease {
  /** Adds ids/roots and rewrites the file atomically BEFORE the caller creates anything for them. */
  add(items: { runIds?: string[]; agentIds?: string[]; checkoutRoots?: string[] }): void;
  /** Removes the file (idempotent, never throws). Also registered on process 'exit'. */
  release(): void;
}

/** Runner side. Sync (used by sync sweeps and the orphan kill). Reads every lease, returns what live ones hold. */
export function liveBenchmarkLeases(paths: RunnerPaths, deps?: LeaseDeps): BenchmarkKeep;
interface BenchmarkKeep {
  pids: ReadonlySet<number>;
  runIds: ReadonlySet<string>;
  agentIds: ReadonlySet<string>;      // includes `pr-review-<runId>` for every leased run id
  checkoutRoots: ReadonlySet<string>;
}
/** Runner start, after the other sweeps: removes lease files whose owner is gone (and *.tmp older than 1 h). */
export function sweepBenchmarkLeases(paths: RunnerPaths, deps?: LeaseDeps): number;
interface LeaseDeps { isAlive(pid: number): boolean; startTime(pid: number): string | null; now(): number }
```

Liveness of a lease (one function, used by both): live when `isAlive(pid)` and
- `rec.startTime` set: `startTime(pid) === rec.startTime` (a reused pid has another start time → stale);
- `rec.startTime` null (platform could not read it): live only while `now - startedAt < LEASE_NO_IDENTITY_MAX_MS`
  (72 h), so an unverifiable marker cannot keep anything forever.
An unreadable or unparsable lease keeps nothing. A lease never makes anything be deleted: the sweeps keep their own
rules and only gain an extra "keep" set.

Add a sync start-time reader to `runs/proc.ts`: `procStartTimeSync(pid)` (Linux `/proc`, else
`execFileSync('ps', ['-o','lstart=','-p',pid], {timeout: 3000})`), and let `procStartTime` keep its behaviour (it may
call the sync one on Linux). Benchmark and runner must use the same reader so the strings compare equal.

### Ordering rules (the race-free part)

1. The benchmark adds an id/root to its lease **before** it creates the folder/session for it.
2. A sweep lists its folder **first** and reads the leases **after** the listing. Any folder the listing saw was
   created after its lease entry was written, so the later read sees the entry. Builder: keep this order in every sweep
   (comment it).

### Changes, file by file

**`review/benchmark-lease.ts` (new)**: as above. Writes like `writeSessionEnvFile`: temp file in the same dir
(`.<name>.<pid>.tmp`, flag `wx`, 0600), then `renameSync`.

**`review/reviewer-sandbox.ts` `sweepReviewRuns(paths, liveRunIds = [], leases = () => liveBenchmarkLeases(paths))`**:
after `readdir(paths.reviews)`, `const kept = leases()`, keep `live ∪ liveRunIds ∪ kept.runIds`; same for the
`aom-r-*` scan (`tmpName` of each kept run id), reading leases after that `readdir` too (or once after both listings).
`prepareReviewerRun`/`disposeReviewerRun`/`removeRunDir` unchanged. Unleased, non-live entries are removed exactly as
today.

**`review/pr-review-commands.ts` `sweepPrReviewAgents(paths, liveRunIds = [], leases = ...)`**: keep
`pr-review-<id>` for `liveRunIds ∪ kept.runIds`.

**`review/benchmark/card-stage.ts`**:
- split the name from the mkdir so the lease can be written first:
  `newCheckoutRootName(): string` (12 hex) and `createCheckoutRoot(dataRoot, name = newCheckoutRootName())`
  (non-recursive mkdir stays).
- new `sweepCheckoutRoots(dataRoot, keep: () => ReadonlySet<string>): number`: list
  `<dataRoot>/review-checkouts`; for each entry that matches `^[0-9a-f]{12}$`, is a real directory (`lstatSync`, no
  symlink) and is not kept, call `removeCheckoutRoot(dataRoot, join(base, name))` (its own guards stay). Anything else
  in the folder is left alone. Read `keep()` after the listing. Never throws.

**`review/benchmark/run.ts`**: in `runBenchmarkInner` (both targets) hold the lease for the whole run:
`const lease = holdBenchmarkLease(opts.paths, opts.target ?? 'pr-review')`, `try { ... } finally { lease.release() }`
(the lease registers its own `process.once('exit')`).
- PR target: `lease.add({ runIds: [runId] })` right after `const runId = randomUUID()` (line 203), before
  `commands.run(payload)`.
- Card target: `const name = newCheckoutRootName(); lease.add({ checkoutRoots: [name] }); const checkoutRoot =
  createCheckoutRoot(opts.paths.root, name);` and pass `lease` into `runCardReviewSample`.

**`review/benchmark/card-run.ts`**: new optional input `lease?: Pick<BenchmarkLease, 'add'>`; right after
`runId`/`agentId` are generated (lines 91-92) and before `ensureSandbox`/`issueShiftCredential`:
`i.lease?.add({ runIds: [runId], agentIds: [agentId] })`.

**`shifts/orphans.ts`**: `orphanSessionPids(root, procs, env, spare: ReadonlySet<number> = new Set())` and
`killOrphanSessions(root, spare?)`: a head is skipped when it, or any ancestor on its `ppid` chain, is in `spare`
(walk with a visited set, as for `self`). Descendants are only collected from kept heads, so the spared tree stays
whole. A session of the runner that crashed is reparented to init/a subreaper, never to a live benchmark, so real
orphans are still killed; a reused pid cannot spare anything because lease liveness checks the start time.
Sparing the card-review session does not weaken R3-B1: it works in its own clone under `review-checkouts/`, not in a
clone the push records track.

**`runner.ts`** (`start` and `stop`):
- both `killOrphanSessions(this.paths.root)` calls → `killOrphanSessions(this.paths.root,
  liveBenchmarkLeases(this.paths).pids)`;
- review sweep block (2437): unchanged call shape (the default lease reader applies), then add
  `n += sweepCheckoutRoots(this.paths.root, () => liveBenchmarkLeases(this.paths).checkoutRoots)` and, at the end of
  the block, `sweepBenchmarkLeases(this.paths)`; keep the one log line (it counts folders);
- `sweepAgentTmps` / `removeOrphanAgentTmps`: skip `persistedAgentIds() ∪ kept.agentIds`;
- `sweepSessionEnv(when)`: `sweepSessionEnvFiles(root, (name) => isLiveSessionEnv(name) ||
  kept.runIds.has(name.slice(0, name.lastIndexOf('.'))))` (the dir name is `<safeSegment(sessionId)>.<8 hex>`; a UUID
  passes `safeSegment` unchanged);
- `sweepSessionSettingsDirs(when)`: `sweepSessionSettings(this.paths.agents, (dir) => isLiveSessionDir(dir) ||
  [...kept.agentIds].some((id) => dir.startsWith(this.paths.agentDir(id) + sep)))`.
  Read `kept` inside each of these helpers (not once at the top of `start`), so the ordering rule holds.

Nothing else changes: the runner's own live PR reviews are still kept by `live`/`liveRunIds()`, and every folder no live
run and no live lease holds is removed as today.

### Safety (card constraints)

- Only folders the sweeps already own are deleted: `reviews/*`, `aom-r-<10 hex>`, `agents/pr-review-*`, and (new)
  12-hex children of `review-checkouts/` through `removeCheckoutRoot`'s guards. The lease folder sweep deletes only
  `*.json`/`*.tmp` files directly in `review-leases/`.
- No symlink is followed: `removeRunDir` uses `lstat` and `rm` (which removes a link, not its target);
  `sweepCheckoutRoots` skips anything that is not a real directory; lease files are read with `readFileSync` after an
  `lstat` check (skip symlinks).
- Live card worktrees (`worktrees/`) are not touched by anything here.
- A stale lease (pid gone, pid reused, or 72 h without a verifiable identity) keeps nothing and is removed.

## Risks

- **Version skew.** The owner often runs the benchmark from a separate clone/commit (ledger: GWP-319/393/409 runs). The
  protection needs both the benchmark and the runner at a version with this change; a benchmark from an older commit
  writes no lease and is swept as today. Say so in the handoff/README.
- **`killOrphanSessions` change** touches crash recovery (R3-B1). Covered by the ancestor rule and a unit test that an
  orphan whose parent is not spared is still killed.
- **Start-time format** must be produced by the same function on both sides (`procStartTimeSync`).
- A lease update per sample rewrites a small file (hundreds of ids at most); negligible.

## Assumptions about unlanded dependencies (GWP-529)

1. GWP-529 keeps the card-review checkout root as on development: `<paths.root>/review-checkouts/<12 hex>`, created by
   `createCheckoutRoot` and removed by `removeCheckoutRoot` in `review/benchmark/card-stage.ts`, used from
   `runCardBenchmark` in `review/benchmark/run.ts`. If the folder or names change, `sweepCheckoutRoots` and the lease
   `checkoutRoots` validation follow the new layout.
2. The card-review sample still runs in the benchmark process with `runId`/`agentId` from `randomUUID()` in
   `runCardReviewSample` (`card-run.ts`), a shift credential under `paths.root/session-env`, and its own IPC. If GWP-529
   moves the session env out of the data dir, the orphan-kill/session-env parts become unnecessary but harmless.
3. GWP-529 adds no new runner start-up sweep over `review-checkouts/`. If it does, merge it with `sweepCheckoutRoots`.

## Acceptance criteria → design → tests

| Criterion | Design | Unit test (apps/runner/test) |
| --- | --- | --- |
| PR-review benchmark survives a restart, finishes | lease `runIds`; `sweepReviewRuns`, `sweepPrReviewAgents`, settings/tmp sweeps keep them | `reviewer-sandbox.test.ts`: run dir + `aom-r-` tmp of a run in a live lease (owner = a spawned sleeping child, real `pidAlive`/start time) kept; `pr-review-*` agent dir kept; Runner.start test below |
| Card-review checkout root survives | lease `checkoutRoots`, `sweepCheckoutRoots`; orphan-kill spare, session env/settings keep | `review-benchmark-card-isolation.test.ts`: leased root kept, unleased root removed, non-12-hex entry and a symlink left alone; `orphans` test: a head under a spared pid is not listed, an orphan reparented elsewhere still is; session-env sweep keeps a leased `<runId>.<hex>` dir |
| Leftovers of an ended benchmark/review still removed | dead pid or start-time mismatch → lease keeps nothing; lease file removed | lease with an exited child's pid → run dir, tmp, agent dir, checkout root removed, lease file removed; lease with matching pid but different start time → removed; no-start-time lease older than 72 h → removed |
| Live review runs swept exactly as today | `live`/`liveRunIds` unchanged | existing test at `reviewer-sandbox.test.ts:257` passes unchanged; an unmarked leftover `reviews/<id>` with no lease is removed |
| Tests: running benchmark kept, dead removed, ordinary leftover removed | — | the three cases above for `sweepReviewRuns` with temp folders and injected `LeaseDeps`, plus one real-process case |
| Runner.start keeps a running benchmark's checkout | runner wiring | `startHarness({}, { dataDir })` with a pre-seeded data dir: live lease (sleeping child) holding `reviews/<A>`, `agents/pr-review-<A>`, `review-checkouts/<hex1>`; leftovers `reviews/<B>`, `review-checkouts/<hex2>`; a dead lease file. After start: A's folders and hex1 exist; B, hex2 and the dead lease are gone. Kill the child in `afterEach`. |
| Lease lifecycle | `holdBenchmarkLease` | `benchmark-lease.test.ts`: file written 0600 before `add` returns, ids validated, `release` removes it, a second `release` is a no-op, an `exit` hook is registered; `review-benchmark-run.test.ts`: a PR run adds each run id before `commands.run` is called and leaves no lease after the run (also after a throwing sample) |

Manual check (outside the sandbox, the tester/owner, not the builder): start a one-case PR-review benchmark and a
one-case card-review benchmark, restart the runner during the review, confirm each run completes and writes
`report.md`/`result.json`, and that `review-leases/` is empty afterwards.

## Out of scope / follow-up

`agents/<uuid>` of a card-review sample killed with SIGKILL is never removed today (no sweep owns random agent ids).
Not a checkout; suggested as a backlog item rather than widened here.
