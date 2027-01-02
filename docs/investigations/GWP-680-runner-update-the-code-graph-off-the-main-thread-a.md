# GWP-680: update the code graph off the main thread, and only for changed files

Status: design, ready to build. Base: `dc5cb5dc2` (development).
Scope: `apps/runner` only (graph module, its caller in `runner.ts`, the tsup build). The liveness check (GWP-681) and chat recovery (GWP-682) are separate cards and are not touched here.

## 1. The question

On devbox (25 Dec, 08:02 SAST) a `graph.update` of GuildwiseHQ took 47,989 ms (7,118 files, 4 shard files written). The runner's main thread was blocked for the whole update: no `aom` command got an answer and the server connection was dropped. What takes the time when only a few files changed? How do we make the update cheap and keep the main thread free?

## 2. Findings

### 2.1 Where the time goes (measured)

I measured on this worktree (GuildwiseHQ at `dc5cb5dc2`: 9,043 tree entries, 8,548 selected, 7,121 parsed files, 48,758 nodes, 132,146 edges, 21 shards, 27.6 MB of shards). The machine was quiet: 16 cores, one run at a time. The measurement used the existing functions of `apps/runner/src/graph/` from a throw-away script; no product code was changed.

| Phase (main thread today) | Cold cache (first index) | Warm cache (update, every file cached) |
|---|---:|---:|
| `resolveCommit` + `listTree` + `selectFiles` | 274 ms | 141 ms |
| `FactsCache` load (one 40.6 MB JSON file) | 1 ms (no file) | **589 ms** |
| Per-file loop (cache lookup, blob read, parse) | 35,840 ms (parse 31,066, blob read 4,484) | 55 ms |
| `FactsCache.save` (rewrites all 40.6 MB) | 348 ms | **469 ms** |
| `buildGraph` (resolver over all facts) | 2,288 ms | **3,251 ms** |
| `renderRepo` (shards, without Louvain) | 444 ms | 567 ms |
| `writeFiles` (reads every shard to compare) | 42 ms | 134 ms |
| **Whole `indexRepository`** (adds Louvain, content hash, manifest, combined summary) | – | **10,301 ms** (communities recomputed) / **8,050 ms** (update, communities reused, 1 file written) |
| Longest event-loop stall (`monitorEventLoopDelay`) | 346 ms | **9,135 ms** |
| `loadGraph` + `new GraphIndex` on the first `aom graph` query after an update | – | 628 + 479 ms |

What this shows:

1. **The parse is not the problem for a small merge.** The facts cache is keyed by blob id, so a merge that changes 4 files parses 4 files (the existing test `graph-update.test.ts` already asserts `cacheMisses`). Parsing costs about 4.4 ms per file. It only dominates on a cold cache: the first index, a new parser fingerprint, or a lost cache file.
2. **For an update, about 8 s of fixed O(repository) work runs as one synchronous block** on a quiet 16-core machine: facts cache load and save (1.06 s), `buildGraph` (3.25 s), rendering and hashing (about 1 s), and the rest of the write path. The `setImmediate` every 25 files only helps inside the per-file loop. Everything after the loop never yields, so the event loop stalled for 9.1 s in my run.
3. **Devbox runs about 2 to 3 times slower** because of load (load average 33 to 47 on 16 cores, ledger GWP-504). An 8 s block becomes 15 to 25 s, which matches "10 to 20 s after many merges". The 48 s run is that block plus parse misses, most likely a cold or partly cold cache after a burst of merges.
4. Even the cold per-file loop is not cooperative enough: one slice of 25 files took up to 626 ms between yields.
5. After every update, the first `aom graph` query reloads the graph on the main thread: 1.1 s quiet, 2 to 3 s on devbox. This is a query cost, not an update cost, so it is outside this card's acceptance criteria. I filed it as a backlog suggestion (section 9).

The PR still has to record its own before/after breakdown (acceptance criterion 7). The design adds per-phase timings to the runner log line so the builder can read them on devbox (section 4.6).

### 2.2 Why `buildGraph` stays a whole-repository step

`buildGraph` (build.ts) is a global resolver, for these reasons:
- Calls and inheritance resolve by name over `symsByName`, filtered by the importing file's visible set.
- `MAX_AMBIGUOUS` (more than 5 candidates gives no edge) depends on every file that declares the name.
- Barrel re-exports follow imports three levels deep.
- C# namespaces and Go packages span files.

So a one-file change can change edges in files that did not change: a new `helper` in one file turns another file's call from INFERRED into AMBIGUOUS. The existing test `graph-update.test.ts` (`use()` → `helper`) checks exactly this. A partial re-resolve that stays byte-identical would need a reverse index of every name, import and namespace, plus invalidation rules. That is a large and risky change, and acceptance criterion 3 asks for byte equality with a full rebuild. Once the resolver is off the main thread, it costs 3 s of background CPU at low priority and blocks nothing.

**Decision:** "only the work for changed files" means:
- Read and parse only the changed blobs. This already works through the blob-keyed cache. We make it visible with a `parsed` counter.
- Skip the facts cache rewrite when nothing new was parsed and nothing was pruned.
- Write only shards whose bytes changed. This also already works.

Resolution and rendering stay whole-repository and move off the main thread.

### 2.3 Main-thread constraints the design must respect

- **`git()` (src/git/git.ts) depends on state that lives only in the runner process.** This covers the DevOps grant folders (`devopsWrittenFolderOf`), the app-repo push tripwire, the ref journal (`getRefJournal`) and `afterHook`. A worker thread or child process would not have that state. Running `git()` there would silently drop guards. So every `git()` call stays on the main thread. These are async subprocesses, so they cost the event loop nothing. The child gets their raw output.
- **`BlobReader` never went through `git()`.** It spawns `git cat-file --batch` with `hardenedGitArgs` + `GIT_HARDEN_ENV`. It can run unchanged in the child. The main thread's `git()` preflight on the same clone runs `gitPointerProblem` and `devopsWrittenFolderOf` first, so a refused clone never gets a job.
- **`vaults.exclusive` is an async mutex** (`serialize`). Holding it while a child runs does not block the main thread. Vault syncs of that vault wait for the job, as they wait today.
- **The server awaits a `command.result` for every `graph.index`/`graph.update`** (`runner.ts:7047`, `handlers.ts:1049`). A replaced (coalesced) request must still be answered. The `ProjectGraphUpdated` projection is an idempotent upsert, so answering two requests with the same newest result is safe. `GraphFailReasonSchema` has no "superseded" reason, and `error` would mark the graph `failed` for an hour. So a replaced request is answered with the result of the job that replaced it. No shared schema change is needed.
- **Each merge brings its own card ref and title for the work layer** (`dispatchGraphCommand` deliberately never merges updates on the server). If we drop the middle request entirely, its `_work.jsonl` entry is lost. The coalesced job therefore carries every merge it absorbed (section 4.3).
- **Existing convention for starting the runner's own entries:** `selfCommand()` (src/shims.ts). In dist it returns `[node, dist/<name>.mjs]`. In source it returns `[node, --import <tsx hook>, src/...ts]`; the tsx hook avoids the tsx CLI's IPC socket, which the sandbox refuses. I hit exactly that refusal while measuring. The worker entry uses the same helper.

## 3. Options compared

| | A. Yield more on the main thread | B. `worker_threads` Worker | C. Child process (chosen) |
|---|---|---|---|
| Main thread free | No. `buildGraph` and the cache JSON are single synchronous calls of hundreds of ms to seconds; chunking them is a rewrite. | Yes | Yes |
| Lower OS priority | No | Not portable: Node exposes no thread id, so `os.setPriority` can only target the whole runner process | Yes: `os.setPriority(child.pid, PRIORITY_BELOW_NORMAL)` |
| Crash isolation | – | Partial: an exception or heap OOM ends only the worker; a WASM abort or native crash kills the runner | Full: the runner survives any exit or signal |
| Stuck-job kill | – | `worker.terminate()` (cooperative; a WASM loop can delay it) | `SIGKILL`, immediate |
| Memory after a job | Stays in the runner heap | Returned when the worker ends | Returned to the OS on exit (the cache JSON and graph peak at several hundred MB) |
| Start cost | 0 | About 100 ms | About 300 to 500 ms (node + bundle + WASM init), plus the cache load (0.6 s) per job, both off the main thread |
| Dev/test entry | – | `.ts` worker entries need loader flags; uncertain under vitest | `selfCommand` pattern already works in dev, tests and dist |
| New dependency | No | No | No |

**Recommendation: C.** One short-lived child process per job, at below-normal priority, with one job at a time per runner. Start cost is irrelevant next to an 8 s job. A long-lived child that keeps the facts cache in memory across a burst of merges is a possible later optimisation. It is not needed for the acceptance criteria and makes crash and memory handling harder.

## 4. Design

### 4.1 Overview

```
server ──graph.update──▶ runner.ts ─▶ GraphService.update(payload)
                                         │ (validate, findRepo, remember)
                                         ▼
                                   GraphJobQueue.submit(key, request)          main thread
                                         │ one job at a time, runner-wide
                                         ▼
                      vaults.exclusive(vaultId, dir =>
                         prepareJob()   ── git() preflight: cat-file -e, rev-parse, merge-base,
                         │                  diff --name-status, ls-tree (raw text); manifest + _work read
                         ▼
                         runGraphJob(spec)  ── fork selfCommand('graph-worker'), nice 10, IPC
                                              ┌──────────────── child process ────────────────┐
                                              │ parseTree(text) → indexRepository(spec)        │
                                              │ BlobReader, FactsCache, parse, buildGraph,     │
                                              │ renderRepo, writeFiles (manifest.json last)    │
                                              └──────────── posts IndexOutcome, exits ──────────┘
                      )
                                         ▼
                              syncNow, log line, GraphIndexResult (unchanged shape)
```

### 4.2 Files and modules

| File | Change |
|---|---|
| `src/graph/queue.ts` (new) | `GraphJobQueue`: per-key running/waiting slots, one global runner slot, coalescing (4.3). Pure logic, no I/O: easy to unit test. |
| `src/graph/job.ts` (new) | `GraphJobSpec` type (serialisable), `runGraphJob(spec, opts)`: fork, priority, IPC, timeout, crash handling (4.4). |
| `src/graph/worker.ts` (new) | Child entry: sets its own priority (as a fallback), receives one spec, runs `indexRepository`, posts the outcome or the error, exits. Imports nothing from `git/git.ts`. |
| `src/graph/update.ts` | Split `updateRepository` into `prepareUpdate(opts)` (main thread, git preflight, returns a spec or the already-there short-cut) and the existing in-process `updateRepository` (kept for tests and as the reference path: `prepare` + `indexRepository`). Add `prepareIndex` for `graph.index`. |
| `src/graph/gitio.ts` | Split `listTree` into `lsTree(repo, commit): Promise<string>` (git via `git()`, same arguments) and `parseTree(stdout): TreeEntry[]` (pure). `listTree` = `parseTree(await lsTree())`, unchanged for other callers. |
| `src/graph/indexer.ts` | Accept `tree?: TreeEntry[]` (skip `listTree` when given). Accept several work entries (4.3). Write `manifest.json` last (4.5). Add `parsed` and `phases` to `IndexOutcome`. `now` stays as is; the spec carries an ISO time. |
| `src/graph/cache.ts` | `save()` only when dirty: any `set`, or `used.size < entries.size` (pruning needed). The file format and name are unchanged. |
| `src/graph/service.ts` | `execute` goes through the queue; `load()` keeps serving the loaded index while a job for that graph dir runs; new deps `runJob?` (test seam), `jobTimeoutMs?`, `onJobStart?(pid)` (test seam for the crash test). The answer shape is unchanged. |
| `src/shims.ts` | `selfCommand` accepts `'graph-worker'` (dist: `graph-worker.mjs`; source: `src/graph/worker.ts`). |
| `tsup.config.ts` | Add `'graph-worker': 'src/graph/worker.ts'` to the first block's `entry` (same banner, `noExternal: ['@aom/shared']`, so `dist/grammars` is found from `dist/`). `scripts/package-runner.sh` already copies all of `dist/`. |
| `src/runner.ts` | No logic change: `graph.index`/`graph.update` still `await this.graph.update/index(p)`. Optional: `GraphService.stop()` on runner shutdown to kill a running child. |
| `docs/design/project-graphs.md` §6 | Short note: where updates run (a child process, one at a time, coalesced), and the timeout. |

### 4.3 Queue and coalescing (requirement 4)

The key is `${vault.vaultId}|${vault.folder}|${repoKey}`, the same key `remember()` uses.

```ts
type GraphRequest = { kind: 'index' | 'update'; payload: GraphIndexPayload };
interface Slot {            // one per key
  running?: Job;            // at most one
  waiting?: Job;            // at most one
}
interface Job {
  key: string;
  payload: GraphIndexPayload;               // the newest request's payload
  isUpdate: boolean;                        // newest request decides (see below)
  merges: Array<{ ref: string; title: string; at: string; commit: string }>; // every absorbed merge, in arrival order
  waiters: Array<(r: GraphIndexResult) => void>;
}
```

Rules:
1. `submit` with no job for the key: create a job and put it in the global FIFO.
2. A job for the key is running and none is waiting: the new request becomes `waiting`.
3. A job is waiting: the new request **replaces** its payload and kind. Its waiter and its `merge` (with its `toCommit`) are appended to the waiting job. The replaced request never runs ("dropped"). Its caller gets the result of the job that replaced it, so the server records the newest commit and never sees a failure. Its card ref and title are still recorded in the work layer, so no merge is lost from `_work.jsonl`.
4. Kind after coalescing: if the newest request is an update, the job is an update to the newest `toCommit`. An update falls back to a full index by itself when needed. It also re-renders and rewrites every differing file, so it covers a waiting `graph.index` (for example from `regenerate`). If the newest request is an index, it is an index; the absorbed merges are still passed as work entries.
5. Global executor: one job at a time for the whole runner, FIFO across keys. Different repositories queue behind each other and never run on the main thread. This also keeps two jobs from racing on the per-`repoKey` facts cache file, which is shared across vaults.
6. A crash, timeout or error of a job releases the key and the global slot; the waiting job (if any) then starts.

Work entries for absorbed merges: `prepareUpdate` runs `changedPaths(commit^, commit)` (through `git()`) for each merge whose commit the clone knows. Unknown commits get the job's own changed paths, as today. `indexRepository` applies `addWork` for each entry in order. `addWork` already dedupes on (ref, commit) and keeps 200 entries. The "already there" short-cut in `updateRepository` skips the job only when `entry.commit === toCommit` and every merge is already noted.

### 4.4 The child process (requirements 3 and 5)

```ts
// job.ts (sketch)
export interface GraphJobSpec {
  repoPath: string; repoKey: string; repoName: string;
  commit: string; graphDir: string; cacheDir: string; indexerVersion: string;
  update: boolean; communityEvery?: number; maxExportNodes?: number;
  works: Array<{ ref: string; title: string; at: string; paths: string[] }>;
  tree: string;           // raw `git ls-tree -r -z -l --full-tree <commit>` output from git()
  nowIso: string;         // deps.now() at dispatch, for indexedAt
}
export async function runGraphJob(spec, { timeoutMs, onStart, log }): Promise<IndexOutcome> {
  const [bin, ...pre] = selfCommand('graph-worker');
  const child = spawn(bin, pre, { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
  try { os.setPriority(child.pid!, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  onStart?.(child.pid!);
  // keep the last 4 KB of stderr for the runner log
  // resolve on {type:'done', outcome}; reject GraphIndexError on {type:'failed', code};
  // reject GraphJobError on 'exit' without an answer (code/signal) or on timeout (child.kill('SIGKILL'))
  child.send({ type: 'job', spec });
}
```

- **Priority:** `PRIORITY_BELOW_NORMAL` (nice 10), set by the parent right after spawn. The child also calls `os.setPriority(PRIORITY_BELOW_NORMAL)` on itself at start, in a try, in case the parent call failed. Do not use nice 19: on a devbox at load 40 it would starve the job into the timeout.
- **Timeout:** 15 minutes by default (a cold index of 7k files takes about 36 s quiet, about 2 min under load). Configurable through `GraphServiceDeps.jobTimeoutMs` for tests. When it expires: `SIGKILL`, a log line "graph job for <repo> timed out after N ms; the previous graph stays", answer `{ ok:false, reason:'error' }`.
- **Crash:** the child exits without an answer. Log `graph job for <repo> ended without an answer (code X, signal Y): <stderr tail>`, answer `{ ok:false, reason:'error' }`. The runner keeps running, the previous graph is still served (4.5), the server records `ProjectGraphFailed`, and the next merge's `graph.update` runs normally. The manifest still names the old commit, so the next update reruns from there and rewrites every differing file.
- **What runs in the child:** `parseTree`, `FactsCache`, `BlobReader` (the same spawn args as today), the parser WASM, `buildGraph`, `renderRepo`, Louvain, `writeFiles`, `writeCombinedSummary`. The child never imports `git/git.ts`. Add a unit test that fails if `worker.ts`'s import graph reaches `git/git.ts`, so a later change cannot quietly drop the guards.
- **What stays on the main thread:**
  - Validation, `findRepo`, `remember`.
  - The queue and `vaults.exclusive`.
  - The `git()` preflight (async), plus reading `manifest.json` and `_work.jsonl` (small, bounded files).
  - The answer and the log line, then `syncNow` as today.
  - No O(files) work. The `ls-tree` text is handed over as one string (about 1 MB for GuildwiseHQ) and parsed in the child.
- **Errors inside the child** (`GraphIndexError` codes, an exception) are posted as `{type:'failed', code?, message}`. The main thread maps them exactly as `execute` does today: a code becomes `reason: code`; anything else is logged and answered as `reason: 'error'`.

### 4.5 Consistency of what `aom graph` serves (requirement 6, AC 5)

- **The child writes `manifest.json` last.** Today `writeFiles` sorts paths, so `manifest.json` is written before `repos/...`. Change: write the vault shards, then `writeCombinedSummary`, then the local shards, then `manifest.json` in its own `writeFiles` call. Bytes and counts stay the same; only the order changes.
- **`GraphService.load()` keys its cache on the manifest's mtime and size.** With the manifest written last, a reader can only see the new key after every shard is in place. While a job for a graph dir is running, `load()` returns the already loaded index for that dir without a stat. If nothing is loaded yet, it loads from disk as today.
- **After a crash, the manifest is the old one.** The loaded index stays in use, so the runner "keeps serving the previous graph".
- **`rpc()` answer texts do not change:** the same `GraphIndex` code reads the same files. On-disk format, manifest, cache file and cache fingerprint are unchanged. A graph written by the old runner is updated by the new one and vice versa.

### 4.6 Measurement in the product (AC 7)

`indexRepository` records `phases` in ms: `tree`, `cacheLoad`, `files`, `parse`, `cacheSave`, `build`, `render`, `write`. The child returns them, and `GraphService` adds them to its existing info line, for example `graph updated GuildwiseHQ: … in 8050 ms (…; tree 140, cache 590/0, files 55, build 3250, render 1600, write 300; parsed 4)`. They are not sent to the server; `GraphIndexResult` is unchanged. The builder takes the before numbers from section 2.1, or reruns them on devbox, and the after numbers from this log line. The after numbers also include the main-thread figure: the longest event-loop stall during the update, which the test measures.

### 4.7 Optional, small, in scope if time allows

- `BlobReader` appends with `Buffer.concat([this.buf, d])` on every chunk, which is quadratic for large blobs. A chunk list with a running length fixes it. It is only relevant on cold runs and now runs in the child, so it is not required.

## 5. Risks

| Risk | Mitigation |
|---|---|
| The worker entry is missing from the installed runner, so every update fails. | tsup entry; a packaging test asserts that `tsup.config.ts` names `graph-worker` and that `selfCommand('graph-worker')` resolves `dist/graph-worker.mjs` when it exists. The manual devbox check after install covers the rest. |
| A guard is lost because the child runs `git()` without runner state. | The child never imports `git/git.ts` (import-graph test). Only `BlobReader` spawns git in the child, with the same arguments as today, after the main thread's `git()` preflight on that clone. |
| A coalesced request loses its merge's work entry. | `merges` list on the job (4.3); unit test. |
| A partial write after a crash is served as a mixed graph. | Manifest written last; the in-memory index is kept while the manifest key is unchanged. Without a loaded index, a load after a crash can read mixed shards until the next update. This is the same as a runner crash today and is accepted. |
| The vault lock is held for the whole job, so the vault sync waits. | Unchanged from today. The job is shorter for the main thread, not for the lock. |
| The child's memory peak (40 MB cache JSON plus graph) adds to the machine. | One job at a time runner-wide; memory returns on exit. |
| Tests that spawn a real child are slow or flaky under load. | Only the large-repo test, the crash test and one GraphService test use the real child. Queue tests use the `runJob` seam. Generated files are tiny, so the cold parse is about 1 ms per file. |
| Runner shutdown with a child running. | `GraphService.stop()` kills it. Without that, the child is orphaned but ends at the timeout or when its IPC channel closes. The child must exit on `disconnect`. |

## 6. Acceptance criteria mapped to the design and tests

| AC | Design | Test (in `apps/runner/test/`) |
|---|---|---|
| 1. 7,000+ file made-up repo; index, commit a change to a few files, update; main-thread stall never above 200 ms | 4.1/4.4: all O(files) work in the child; main thread only runs async git and the queue | `graph-offthread.test.ts` (new). Generate 7,000 tiny `.ts` files in a temp git repo (each imports one neighbour and declares one function; one `git add -A` + commit). Run `GraphService.index` with the real child, change 4 files, commit, run `GraphService.update`. `monitorEventLoopDelay({ resolution: 10 })` enabled across both; assert `h.max < 200e6`. Second signal: a 20 ms `setInterval` whose largest gap must stay below 200 ms. Generous test timeout (about 180 s). |
| 2. An aom-style RPC during the update is answered before it finishes | Main thread free; `load()` serves the loaded index during the job (4.5) | Same test: an `IpcServer` with a registered shift whose `rpc` calls `svc.rpc(...)`, as in `aom-cli-graph.test.ts`. While the update promise is pending, `runAom(['graph','query','fn1'])` resolves with an answer; assert that it resolved first (record both completion orders). |
| 3. A few-file update re-parses only those files; result equals a full rebuild at the same commit | 2.2: blob-keyed cache plus the new `parsed` counter; global resolve | Extend `graph-update.test.ts`. Assert `parsed === 4` (or the changed count) for the update. Full index of the same commit into a second dir with `communityEvery: 1` for both runs. Compare every file under `graph/` byte for byte, normalising only `indexedAt`/`indexedBy` in `manifest.json`. Also keep the existing shard-only equality test (communities reused by default). Add the fallbacks: `isAncestor` false (existing test), manifest missing or unreadable (corrupt `manifest.json` → `fullReindex: true`), and a different cache fingerprint (all misses). |
| 4. Three quick requests: one running and one waiting; the waiting one ends at the newest commit; the middle one is dropped | 4.3 | `graph-queue.test.ts` (new) with a fake `runJob` that blocks on a promise. Submit A, B, C for one key: `runJob` called for A, then exactly once more with C's `toCommit`; B never runs; B's and C's callers get the same result; the job's work entries contain B's and C's refs. Also: a different key queues FIFO behind the running job; an index followed by an update coalesces to the update. |
| 5. Child crash mid-update: the runner keeps running, logs, keeps serving the previous graph; a later update succeeds | 4.4/4.5 | `graph-offthread.test.ts` or a small fixture test. `onJobStart(pid)` → `process.kill(pid,'SIGKILL')` during the update. Answer `{ok:false, reason:'error'}`; log has "ended without an answer"; `svc.rpc('graph.explain', …)` still answers from the old graph (same text as before the crash); the next `update` to the same commit succeeds. Same for a timeout with `jobTimeoutMs: 1`. |
| 6. `aom graph query/impact/explain` give the same answers as before (snapshot) | 4.5: same code, same files | (a) Always on: on the `graph-fixtures` repo, answers of `query`, `impact`, `explain`, `path` from a graph built in-process by `indexRepository` (the old path) equal the answers from a graph built through `GraphService` and the child, at the same commit. (b) GuildwiseHQ at a fixed commit: a committed snapshot file of about 10 answers, recorded by the builder with the base-commit code before the change. The test runs only when `AOM_GRAPH_SNAPSHOT=1` and the commit exists in the clone (`git cat-file -e`), because a cold index of the whole repository takes 40 s or more and CI clones may be shallow. Run it before handoff and name the result in the handoff note. |
| 7. PR description gives the before/after breakdown | 4.6 | Not a test. Before: section 2.1 of this report or a devbox rerun. After: the new log line and the AC 1 stall figure. |

Existing tests that must still pass unchanged: `graph-update.test.ts`, `graph-determinism.test.ts`, `graph-query.test.ts`, `graph-brief.test.ts`, `graph-packaging.test.ts`, `vault-sync-graph-conflict.test.ts`, `org-graph.test.ts`. The `GraphService` tests there now go through the real child in source mode (`selfCommand` with the tsx hook); that is intended, as it tests the dev path.

## 7. Callers checked

- `runner.ts:7047`: `graph.index`/`graph.update` await `GraphService`; the answer shape is unchanged.
- `runner.ts:1469` `onGraphResolved` → `regenerate` → `index()`: goes through the queue; coalesces with a pending update.
- `chat.ts:115`, `supervisor.ts:812` → `graph()` → `rpc()` / `briefSection()` → `load()`: synchronous as before. During a job they return the loaded index.
- `buildOrg` → `load()`: unchanged. It runs on the main thread; the org graph is small.
- `indexRepository` / `updateRepository` direct callers (tests): kept, in-process.

## 8. Out of scope

- The liveness check that reads pending frames before dropping (GWP-681).
- Chat retry and the "not answered" notice (GWP-682).
- Server-side command handling and the shared schema: unchanged.

## 9. Follow-up (backlog suggestion)

On GuildwiseHQ, the first `aom graph` query after every update reloads the graph synchronously: 1.1 s quiet, 2 to 3 s on a loaded devbox. Shift briefs (`briefSection`) hit the same cost. Possible fixes: reload in the background, or keep a query index in a long-lived graph process. Filed as a backlog suggestion; it is not needed for this card's criteria.
