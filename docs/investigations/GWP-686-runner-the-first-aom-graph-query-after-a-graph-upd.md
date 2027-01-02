# GWP-686: the first `aom graph` query after a graph update must not block the runner

Status: design, ready to build once GWP-680 has landed. Base read: `2bf3e0165` (development) and the GWP-680 branch
`gwp-680-runner-update-the-code-graph-off-the-mai` at `9531c00b7` (not merged yet).
Scope: `apps/runner` only. No shared schema, wire format, CLI or on-disk change.

## 1. The question

`GraphService.load()` reads a project's graph files and builds the `GraphIndex` synchronously on the runner's main thread.
This happens on the first `aom graph` verb or shift brief after every graph update. On GuildwiseHQ it takes 1.1 s on a
quiet machine and 2 to 3 s on a busy devbox (GWP-680 report, section 9). The runner answers nothing else in that time.
How do we move the load and the index off the main thread? Two more requirements: queries keep their answers from the
last good index while a reload runs, and memory grows by at most one extra index per repository.

## 2. Findings

### 2.1 Today's code (development `2bf3e0165`)

- `service.ts:260` `load(scope)`: `statSync(manifest)` gives the key `mtime:size`. Then `loadGraph(dir, cacheDir)`, then
  `new GraphIndex(g)`. The result is cached in `loaded: Map<graphDir, {key, index}>`. Everything is synchronous.
- Three callers, all synchronous today:
  - `rpc()` (`service.ts:280`): `aom graph query|path|explain|impact`. Reached from `supervisor.ts:4984` (the shift IPC
    handler, already `async`) and `chat.ts:712` (the chat IPC handler, already `async`).
  - `briefSection()` (`service.ts:322`): the "Graph context" section. Reached from `supervisor.ts:3198`, inside the
    async shift-start path that already `await`s other things.
  - `buildOrg()` (`service.ts:205`): it is `async` already. It needs the **raw `LoadedGraph`** (`.g`) of every project
    for `assembleOrgGraph`, not query answers. `org.ts` reads only `nodes` (module and package nodes), `edges` (kind
    `depends_on`, from module to package) and `communityOf` (module ids).
- `GraphIndex` (`query.ts:66`) is built once and then only read. Every verb is a pure function of the index and the
  parameters, and every answer is a string of at most a few KB.
- GWP-680 (branch) keeps `load()` synchronous. It adds a `writing` set: while an update job writes a graph dir, `load()`
  serves the loaded index without a `stat`. The update worker is a **short-lived child process per job**
  (`job.ts`/`worker.ts`, `selfCommand('graph-worker')`). It runs at below-normal priority and is SIGKILLed on its
  15-minute timeout. Its test seam is `GraphServiceDeps.runJob`.
- Ledger bc5a26fb: in a shift sandbox the GWP-680 child process never answers over its IPC channel. Tests of
  `GraphService` use the in-process seam. The real-worker tests run from dist, may skip inside a shift sandbox with a
  stated reason, and must run in CI.

### 2.2 Measured (this shift, real GuildwiseHQ graph from the project vault, devbox load average 22 to 37 on 16 cores)

The graph: 52,158 nodes, 87,146 edges, 28.9 MB of shards (`projects/gwp/graph`). I ran the measurement with copies of
`load.ts`/`query.ts` in my scratch directory, under Node 22.23 (the repo's `.nvmrc`). No product code was run or changed.

| What | Time |
|---|---:|
| `loadGraph` (cold process / warm) | 980 ms / 443 to 480 ms |
| `new GraphIndex(g)` | 271 to 305 ms |
| One verb on the loaded index (`query`, `impact`, `explain`) | 5 to 10 ms |
| **Option (b) copy-back**: `v8.serialize` / **`v8.deserialize`** of the `LoadedGraph` only (56.6 MB) | 110 ms / **242 ms** |
| **Option (b) copy-back**: the same for the whole `GraphIndex` with its graph (141.5 MB) | 200 ms / **547 ms** |
| Worker thread: spawn until `online` | 78 ms (off the main thread) |
| Worker thread: cold load and index of the graph inside the worker | 1.3 to 2.9 s |
| **Main thread, longest event-loop stall during worker spawn, load and queries** (`monitorEventLoopDelay`, 5 ms) | **13 to 22 ms** |
| Verb round trip main → worker → main (answer 4 to 6 KB) | 13 to 27 ms |
| Generation swap: queries to the old worker **while** a new worker loads (24 queries) | max **26.7 ms** each |
| A query sent to the **same** worker while that worker rebuilds | waited **1,138 ms** |
| `worker.terminate()` on the main thread / until the old worker's isolate is gone | 0.2 ms / 24 ms |
| Process RSS: one index / two indexes during a reload / after the old worker ended | 325 / 526 / 331 MB |
| `--import <hook>` in a worker's `execArgv` (how `selfCommand` loads tsx from source) | works |

What this shows:

1. **Option (b) (build in a worker, copy back) fails the 200 ms budget.** Structured clone uses the same serializer as
   `v8.deserialize`. Receiving the index costs 547 ms on the main thread. Receiving only the graph and rebuilding the
   index there costs 242 + 271 ms. Both numbers are from a quiet moment of a loaded machine, so a busy devbox is worse.
2. **Option (a) (a worker keeps the index and answers) keeps the main thread free.** The longest stall was 13 to 22 ms
   for a cold load of a 52k-node graph, under load average 22 to 37.
3. **One worker cannot serve its old index while it rebuilds.** Its event loop is busy for the whole synchronous
   `loadGraph` + `new GraphIndex`, so a query waited 1.1 s. Stale-while-reload therefore needs the new index to be built
   **somewhere else than where the old one answers**: a second worker.
4. **Terminating a worker releases its index at once** (RSS back from 526 to 331 MB). A worker per index generation
   therefore gives exact memory accounting: the number of live workers is the number of indexes.
5. **Worker threads work in this sandbox.** The GWP-680 child process hangs in shift sandboxes. Worker threads spawn no
   process, so the off-thread tests are expected to run inside shifts too. The skip-with-reason probe stays as a safety
   net.

## 3. Options compared

| | (a1) Worker thread per index generation (chosen) | (a2) One long-lived worker for all graphs, cooperative (yielding) build | (a3) Keep the index in the GWP-680 child process | (b) Build in a worker, copy back | (c) Main thread, time-sliced build |
|---|---|---|---|---|---|
| Main-thread stall | 13 to 22 ms measured | Same | Same, plus child IPC | **242 to 547 ms**: fails | About 20 to 50 ms slices, but 1 to 3 s of main-thread CPU |
| Old index answers during reload | Yes, the old worker is idle (≤ 27 ms) | Only between slices, so `loadGraph`/`GraphIndex` must be rewritten as async and chunked | Same problem as (a2) | Yes | Between slices |
| Answers byte-identical | Trivially: same `loadGraph`, `GraphIndex` and verb code, unchanged | Needs a careful async rewrite of the loader and the index constructor | Same code | Same code | Rewrite |
| Memory bound (≤ 2 indexes per repo) | Exact: live workers = indexes; `terminate` frees at once | GC-dependent: the old index lives until collected | GC-dependent | 2 copies transiently, plus the clone buffer | Same as today |
| Crash or kill | Only that generation is lost; the slot falls back or reloads | Every project's index is lost at once | An update timeout (SIGKILL) would drop the query index too | – | – |
| Requirement 1 ("must not run on the main thread") | Met | Met | Met | Fails the budget | **Not met** (it runs on the main thread) |
| Sandbox / vitest | Worker threads run here (measured) | Same | Child IPC hangs in shift sandboxes (ledger bc5a26fb) | – | – |
| Cost | One thread per loaded project graph, plus one during a reload | One thread | Turns a short-lived, low-priority job process into a server | – | – |

**Choice: (a1).** A worker thread (`node:worker_threads`, no new dependency) owns exactly one `GraphIndex` for one
graph dir and answers verbs. A reload starts a **new** worker. Queries keep going to the old worker until the new one
reports "loaded". Then the slot points to the new worker (an atomic pointer swap on the main thread) and the old worker
is terminated once its in-flight answers are back.

Why not the GWP-680 child (a3), although the card says to build on it: that child is a one-job process with a 15-minute
SIGKILL, low priority and per-job memory release. Keeping the query index there would couple query availability to
update jobs. It would also bring the shift-sandbox IPC hang into every `GraphService` test. What this design does take
from GWP-680:
- the same way of finding the runner's own entries (`selfCommand`'s bundled/tsx-hook rule, shared through a helper);
- the same tsup block (a second entry next to `graph-worker`);
- the same seam pattern (`GraphServiceDeps.indexLoader` next to `runJob`);
- the same test pattern (dist first, probe, skip with reason);
- the same "manifest written last" key rule and the `writing` set.

## 4. Design

### 4.1 Overview

```
aom graph ... / brief / graph.org                                          main thread
   └─ GraphService.rpc | briefSection | buildOrg        (now async)
        └─ acquire(scope): stat manifest → key
             ├─ slot.current.key === key ─────────────────▶ current handle
             ├─ slot.current exists, key differs ─▶ startLoad(key) (not awaited) ─▶ current handle (stale)
             └─ no current (cold) ───────────────▶ await startLoad(key) ─▶ new handle | null
        └─ handle.ask({op, ...}) ──postMessage──▶  ┌ worker thread "graph-index-worker" (one per index) ┐
                                                   │ load: loadGraph(dir, cacheDir); new GraphIndex(g)  │
                       ◀── answer (string/small) ──│ ask:  answerVerb | graphBriefSection | orgSource   │
                                                   └────────────────────────────────────────────────────┘
   GWP-680 update job done for graphDir ──▶ refresh(graphDir): startLoad only if a current index exists
```

### 4.2 Files and modules

| File | Change |
|---|---|
| `src/graph/verbs.ts` (new) | `answerVerb(index: GraphIndex, method: string, params: Record<string, unknown>): IpcRpcResponse`. It holds the body of today's `rpc()` from `const str = ...` to the final `fenceUntrusted` (`service.ts:290-318`), **moved verbatim**, with `MAX_BUDGET_TOKENS`. This includes the usage errors and the `is not a graph verb` error. Pure. |
| `src/graph/index-host.ts` (new) | The protocol and the handles (4.3): `IndexRequest`, `IndexHandle`, `IndexLoader`, `workerIndexLoader(opts)`, `inProcessIndexLoader`, `GraphLoadError`. |
| `src/graph/index-worker.ts` (new) | The worker entry (4.4). Imports `load.ts`, `query.ts`, `brief.ts`, `verbs.ts` and `org.ts` (`orgSource`) only. It must **never** import `git/git.ts`: extend GWP-680's `graph-worker-imports.test.ts` to this entry. |
| `src/graph/org.ts` | `export type OrgSourceGraph = Pick<LoadedGraph, 'nodes' \| 'edges' \| 'communityOf'>`. `OrgProject.graph: OrgSourceGraph \| null`. New `orgSource(g: LoadedGraph): OrgSourceGraph`: module and package nodes only, `depends_on` edges whose `from` is a module and whose `to` is a package, and `communityOf` entries of module ids. Filtering keeps insertion order, so `modulesOf` and `deriveLinks` give identical output (they read nothing else). `LoadedGraph` still satisfies the type, so `org-graph.test.ts` and other direct callers compile unchanged. |
| `src/graph/service.ts` | Replace `loaded` + `load()` with slots + `acquire()` + `startLoad()` + `refresh()` (4.5). `rpc()` → `async ... Promise<IpcRpcResponse>`. `briefSection()` → `async ... Promise<string \| null>`. `buildOrg()` asks each project's handle for `{op:'org'}`. New deps: `indexLoader?: IndexLoader` (default `workerIndexLoader()`), `indexLoadTimeoutMs?: number` (default 120 000), `onIndexWorker?: (w: Worker) => void` (tests: kill mid-load). New `stop(): Promise<void>` terminates every worker. After a successful job in GWP-680's `runQueued`: `this.refresh(graphDir)`. |
| `src/shims.ts` | `selfWorker(name: 'graph-index-worker'): { url: URL; execArgv: string[] }`. Bundled (`dist/graph-index-worker.mjs` next to this file): `execArgv: []`. From source: `src/graph/index-worker.ts` with `['--import', <tsx esm hook>]`. Move the tsx-hook lookup that `selfCommand` uses into one private helper shared by both. |
| `tsup.config.ts` | Add `'graph-index-worker': 'src/graph/index-worker.ts'` to the first block's `entry`, next to GWP-680's `graph-worker` (same banner, `@aom/shared` bundled). `scripts/package-runner.sh` already copies `dist/`. |
| `src/shifts/supervisor.ts:3198` | `const section = await this.deps.graph?.()?.briefSection(...)`. |
| `src/shifts/supervisor.ts:4984` | `const r = await g.rpc(...)`. |
| `src/chat/chat.ts:712` | `return g ? await g.rpc(...) : {...}` (or return the promise). |
| `src/runner.ts` | `stop()`: `await this.graph?.stop()` next to the other stops. The constructor is unchanged (the default loader is the worker). |
| `docs/design/project-graphs.md` §7 | A short note: where the query index lives (a worker thread per loaded project graph), stale-while-reload, and the bound. |

### 4.3 `index-host.ts`: the protocol

```ts
export type IndexRequest =
  | { op: 'verb'; method: string; params: Record<string, unknown> }   // → IpcRpcResponse
  | { op: 'brief'; input: BriefQueryInput }                            // → string | null
  | { op: 'org' };                                                     // → OrgSourceGraph

export interface IndexHandle {
  readonly nodes: number;
  ask<T>(req: IndexRequest): Promise<T>;          // rejects with GraphLoadError when the worker died
  close(): Promise<void>;                          // waits for in-flight asks (at most 5 s), then terminates
  onDeath(cb: (reason: string) => void): void;     // unexpected 'error'/'exit' (not after close())
}

/** Loads one graph dir. null: nothing indexed (no readable manifest, no repos). Rejects: the load failed. */
export type IndexLoader = (graphDir: string, cacheDir: string, opts: { signal: AbortSignal }) => Promise<IndexHandle | null>;
```

`workerIndexLoader({ script = selfWorker('graph-index-worker'), timeoutMs, onWorker })`:
- `new Worker(script.url, { execArgv: script.execArgv })`, then `worker.unref()` so an idle index never keeps a process
  (or a vitest run) alive, and `onWorker?.(worker)`.
- It posts `{type:'load', graphDir, cacheDir}` and waits for one of these:
  - `{type:'loaded', nodes}`: resolve a handle.
  - `{type:'empty'}`: terminate the worker, resolve `null`.
  - `{type:'failed', message}`, `'error'`, `'exit'`, the abort signal, or the timeout: terminate the worker, reject with
    `GraphLoadError` (the reason says which).
- Handle: `ask` posts `{type:'ask', id, req}` and keeps a `pending` map. On `'error'`/`'exit'` it rejects every pending
  ask and calls the `onDeath` callbacks (unless `close()` started it).
- Do not set `resourceLimits`. A worker that runs out of heap ends with `ERR_WORKER_OUT_OF_MEMORY`; only that worker
  ends, and it is handled as a death.

`inProcessIndexLoader` (the test seam, the same idea as `runJob`): `loadGraph` and `new GraphIndex` on the calling
thread. `ask` runs the same dispatch function the worker uses (export it from `index-worker.ts` as `answer(index, req)`,
or put it in `index-host.ts`). The ordinary `GraphService` tests therefore exercise the same answering code.

### 4.4 `index-worker.ts`

```ts
import { parentPort } from 'node:worker_threads';
let index: GraphIndex | null = null;            // exactly one index per worker; never a second load
parentPort?.on('message', (m) => {
  if (m.type === 'load') {
    try {
      const g = loadGraph(m.graphDir, m.cacheDir);
      if (!g) return parentPort.postMessage({ type: 'empty' });
      index = new GraphIndex(g);
      parentPort.postMessage({ type: 'loaded', nodes: g.nodes.size });
    } catch (err) { parentPort.postMessage({ type: 'failed', message: errMessage(err) }); }
  } else if (m.type === 'ask') {
    try { parentPort.postMessage({ type: 'answer', id: m.id, value: answer(index!, m.req) }); }
    catch (err) { parentPort.postMessage({ type: 'answer', id: m.id, error: errMessage(err) }); }
  }
});
export function answer(index: GraphIndex, req: IndexRequest) {
  switch (req.op) {
    case 'verb':  return answerVerb(index, req.method, req.params);
    case 'brief': return graphBriefSection(index, req.input);
    case 'org':   return orgSource(index.g);
  }
}
```

The index is never shared: it lives in the worker's own isolate, and only strings and the small org slice cross the
thread boundary (structured clone). The org slice of GuildwiseHQ is 17 modules plus their packages.

### 4.5 `GraphService`: slots, stale-while-reload, supersede, failure

```ts
interface Slot {
  current?: { key: string; handle: IndexHandle };                  // the last good index
  loading?: { key: string; abort: AbortController; done: Promise<IndexHandle | null> };
  retiring?: Promise<void>;                                        // the previous current, being closed
  loggedFailure?: string;                                          // key of the last failure logged (no log spam)
}
private readonly slots = new Map<string /* graphDir */, Slot>();
```

`acquire(scope): Promise<IndexHandle | null>`:
1. `!isSafeVaultFolder || !vaults.vault(id)`: return `null` (as today).
2. `dir = graphDir(...)`, `slot = slots.get(dir)`.
3. GWP-680 rule: `slot?.current && writing.has(dir)`: return `current.handle` without a stat.
4. `key = mtime:size` of `manifest.json` (`statSync` takes microseconds; keep it). If the stat fails, return
   `slot?.current?.handle ?? null`. This is a change: today a missing manifest gives `null` even with an index in
   memory. The card's requirement 4 asks to keep the last good index when graph files are missing.
5. `slot.current?.key === key`: return `current.handle` (the hot path; no worker work).
6. `const p = this.startLoad(dir, slot, key)`.
7. `slot.current`: return `current.handle`. This is **stale-while-reload**: the query does not wait.
8. Otherwise (cold): `return await p`. The query waits, but on a promise, so the main thread stays free.

`startLoad(dir, slot, key)`:
- `slot.loading?.key === key`: return `slot.loading.done`. Never two builds for the same key.
- Else, when an older load runs (`slot.loading` with another key), **supersede** it: `abort()` it, so its worker is
  terminated. The new load first `await`s the superseded `done` (it settles once its worker has ended) and
  `slot.retiring`. So at no moment do `current` + loading + any old worker exceed **two** live indexes.
- Then `indexLoader(dir, cacheDir, { signal })`:
  - **Handle**, and this load still owns `slot.loading`: **swap**. `old = slot.current`;
    `slot.current = { key, handle }`; `slot.loading = undefined`;
    `slot.retiring = old?.handle.close().finally(() => (slot.retiring = undefined))`. Register
    `handle.onDeath(reason => { if (slot.current?.handle === handle) slot.current = undefined; log.warn(...) })`.
    Then return the handle.
  - **Handle, but superseded meanwhile** (`signal.aborted`): `close()` it and return `null`.
  - **`null`** (no readable manifest, or no repos): clear `slot.loading` and keep `current`. Log once per key:
    `graph of <folder> has no readable manifest; the previous graph stays` (if there is one). Return `null`.
  - **Rejected** (corrupt file that throws, worker crash, killed, timeout): clear `slot.loading` and keep `current`.
    Log once per key: `graph of <folder> could not be loaded; the previous graph stays: <reason>` (or `no graph is
    served` when cold). Return `null`. **Never throws to the caller.**
- **Retry**: a failed key is not remembered as loaded, so the next `acquire` (a query) or the next update (a new key)
  starts a load again. The in-flight dedupe keeps that to one at a time per dir.

`refresh(graphDir)`: called after GWP-680's job for `graphDir` succeeded. If `slots.get(dir)?.current` exists, stat the
manifest and `startLoad` when the key changed. The result is not awaited. The reload therefore starts right after the
update, and the stale window is as short as the load. Never-loaded dirs are not preloaded, to keep memory for unused
projects at zero, as today.

Callers:

```ts
async rpc(method, params, scope): Promise<IpcRpcResponse> {
  if (!scope || scope.arm === 'off') return { ok: false, error: 'the code graph is not available for this work' };
  const r = await this.ask<IpcRpcResponse>(scope, { op: 'verb', method, params });
  return r ?? { ok: false, error: 'the code graph is not available on this workstation yet (it is built where the project vault is kept)' };
}
async briefSection(scope, card): Promise<string | null> {
  if (scope?.arm !== 'on') return null;
  return (await this.ask<string | null>(scope, { op: 'brief', input: {
    title: card.title,
    affectedAreas: typeof card.fields.affectedAreas === 'string' ? card.fields.affectedAreas : undefined,
    hints: cardHints(card.fields) } })) ?? null;
}
/** acquire + ask. A handle that died under the ask: one retry through acquire (a cold load in a fresh worker). */
private async ask<T>(scope, req): Promise<T | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const h = await this.acquire(scope);
    if (!h) return undefined;
    try { return await h.ask<T>(req); } catch (err) { if (!(err instanceof GraphLoadError)) throw err; }
  }
  return undefined;
}
```

The order of checks stays the same: arm, then "not available", then the verb's own usage errors (inside `answerVerb`).
Every text is therefore the same as today.

`buildOrg`: for each project with `p.graph`:
- `const h = await this.acquire({ ...p.graph, arm: 'on' })`;
- `graph = h ? await h.ask<OrgSourceGraph>({ op: 'org' }) : null`.

If the worker dies under that ask, let it throw. The existing `try` then returns `{ ok: false, reason: 'error' }`, the
same as a `loadGraph` exception today. That is safer than writing an org graph that says a project has no graph.

`stop()`: abort every loading slot and `close()` every current and retiring handle. Runner shutdown calls it, and so do
the tests in `afterEach`.

### 4.6 What stays on the main thread (all bounded)

- The `statSync` of one manifest.
- `postMessage` of a small request, and the arrival of an answer string (at most a few KB).
- `new Worker()` (the spawn is off-thread; 78 ms until `online`, not on the main thread).
- `terminate()` (0.2 ms).
- No O(nodes) work at any point.

### 4.7 Memory

- At most two indexes per graph dir: the `current` one, and one loading **or** one retiring. Supersede and swap both
  wait for the previous worker to end before a new one starts.
- A graph dir is a project graph (all repositories of a project in one `GraphIndex`, as today). The bound is therefore
  per project, which is at least as strict as "per repository".
- Steady state equals today: one index per loaded project. Plus one idle isolate per loaded project (a few MB). Plus,
  during a reload, a second index for about 1 to 3 s (measured on GuildwiseHQ: +200 MB RSS, returned at terminate).
- Not in scope, possible follow-up: evict a project's worker after a long idle time.

## 5. Risks

| Risk | Mitigation |
|---|---|
| The worker entry is missing from the installed runner, so every graph verb answers "not available". | tsup entry. Extend `graph-packaging.test.ts`: `tsup.config.ts` names `graph-index-worker`, and `selfWorker` resolves `dist/graph-index-worker.mjs` when it exists. Manual devbox check after install (7). |
| Answers drift because the verb switch moved. | Moved verbatim into `verbs.ts`. Golden tests in 6 (in-process vs worker vs a snapshot recorded with the pre-change code). |
| A query arrives while the old worker is being closed. | `close()` waits for in-flight asks. New asks after the swap go to the new handle. A late ask on a closed handle rejects with `GraphLoadError`, and `ask()` retries once through `acquire`. |
| Repeated failing loads (a persistently corrupt manifest) spin up workers. | One at a time per dir (dedupe). A missing or corrupt manifest returns `empty` within milliseconds. Logged once per key. An optional back-off is not required. |
| Many projects mean many idle threads. | One per loaded project graph, as many as today's in-memory indexes. `unref()`, so they never block exit. Idle eviction is a follow-up. |
| Worker threads behave differently under vitest or in a shift sandbox. | Measured: they work in this sandbox, including `--import` in `execArgv`. Ordinary tests use `inProcessIndexLoader`. The real-worker tests probe first and skip with a reason only if the worker cannot start (ledger bc5a26fb). |
| A cold brief at shift start waits 1 to 3 s for the load. | Today that same time blocks the whole runner. Now only that shift's start waits. The load timeout (120 s) caps it, and the section is then left out (`null`). |
| GWP-680 lands differently from its branch. | See "Assumptions about unlanded dependencies". The only touch points are `writing`, the post-job hook, the tsup block and `selfCommand`. |

## 6. Acceptance criteria mapped to design and tests

All tests are in `apps/runner/test/` (vitest). The "real worker" tests use `dist/graph-index-worker.mjs` when it exists,
else the source through `selfWorker` (tsx hook). They probe the worker first: if it cannot start or answer within 20 s,
they skip with that reason (as `graph-offthread.test.ts` of GWP-680 does). They must pass in CI and outside a shift, and
they are never weakened.

| AC | Design | Test |
|---|---|---|
| 1. A ≥ 48,000-node made-up graph: no main-thread stall above 200 ms during the first query after an update | 4.1, 4.5, 4.6 | **`graph-index-offthread.test.ts`** (new, real worker). Write a synthetic graph **directly as shard files**: `manifest.json` plus about 30 `repos/<rk>/m<i>.jsonl` files, ≥ 48,000 `n` lines and about 130,000 `e` lines (calls/imports with mixed `c`), about 25 MB. No parse is needed, so this takes seconds. Phase A (cold): `monitorEventLoopDelay({resolution: 10})` plus a 10 ms `setInterval` gap meter; `await svc.rpc('graph.query', …)`; assert the answer is correct and `h.max < 200e6`, max gap < 200 ms. Phase B (after an update): rewrite one shard (add a node `zzNewThing`) and then the manifest (a new key); call `svc.refresh(dir)` or just query. Assert the first query answers from the old index, poll until `graph.explain zzNewThing` answers (the swap), and keep the meters on throughout: max < 200 ms. Record the measured max on the card (AC 7). Generous timeout (120 s). |
| 2. Stale-while-reload: a held-back reload gives the old answer; released, the new answer | 4.5 | **`graph-index-reload.test.ts`** (new, seam). A gated loader wraps `inProcessIndexLoader`: each call returns a promise the test releases. Load v1 (released) and query to get answer A. Change the graph to v2 and query: the answer is still A, and the loader was called once more (held). Release: the next query gives B, and the v1 handle's `close()` was called (spy). |
| 3. Cold first query waits and answers; other IPC answered meanwhile | 4.5 step 8, 4.6 | Real worker, in `graph-index-offthread.test.ts`. Follow the GWP-680 AC 2 test: an `IpcServer` with a registered shift whose `rpc` calls `await svc.rpc(...)` for `graph.*` and answers `ping` directly. Start `runAom(['graph','query', …])` on a never-loaded 48k graph. While it is pending, a second `runAom` call (a non-graph verb) resolves first. Then the graph answer arrives and is correct. |
| 4. Failed load keeps the last good index, logs, no crash; next query/update reloads | 4.3, 4.5 | (a) Seam (`graph-index-reload.test.ts`): load v1. Then make the manifest unreadable JSON, and in another case make a shard a directory so `readFileSync` throws. The query answers from v1, the log has `could not be loaded; the previous graph stays` (or `no readable manifest`) once, and `svc` is alive. Repair the file (a new key) and query: the new answer. (b) Real worker: `onIndexWorker(w)` → `w.terminate()` during the v2 load. v1 still answers, the log names the failure, and the next query loads v2. (c) Real worker: terminate the **current** worker. The next query is answered after a fresh load (restart on next request). |
| 5. ≤ 2 indexes per repo; a second update during a load does not start a parallel build | 4.5 supersede, 4.7 | Seam with a counting loader: `live = loaded − closed` per dir, and `inFlight`. Load v1, then change to v2 (held). Change to v3 before releasing and query: the v2 load is aborted (signal) **before** the v3 loader is called (`inFlight` ≤ 1 at all times), and `live` ≤ 2 at every step. Release v3: `live` = 1 after the swap settles. |
| 6. Output of every `aom graph` verb and of the brief section identical to before | 4.2 (`verbs.ts` moved verbatim, same `GraphIndex`/`loadGraph`/`graphBriefSection`) | (a) **Golden, always on**: `graph-index-golden.test.ts`. On `makeGraphRepo()` (deterministic), run a fixed probe list (query/explain/impact/path, both usage errors, an unknown verb, arm off, no scope, not indexed) and `briefSection` for two cards. Do it through `GraphService` with `inProcessIndexLoader` **and** with the real worker. Both must equal `fixtures/graph-answers-golden.json`, which the builder **records with the base code before changing `service.ts`** (a small recording script, or the test in record mode with `AOM_GRAPH_GOLDEN_RECORD=1`). (b) GWP-680's `graph-snapshot.test.ts` (GuildwiseHQ, `AOM_GRAPH_SNAPSHOT=1`) still passes; only its `svc.rpc(...)` calls gain `await`. (c) `org-graph.test.ts` passes, with the same files byte for byte (it already checks a repeated build). (d) `aom-cli-graph.test.ts` is unchanged and passes (it does not touch `GraphService`). |
| 7. Choice and measured stall written on the card | Section 3 and 2.2 here | Builder: post the AC 1 test's measured max stall (cold and after-update) and the devbox manual check with `aom comment`. |

Existing tests that need a mechanical change only (no assertion changes):
- `graph-holdout.test.ts`: `await` on `svc.rpc(...)` and `svc.briefSection(...)`, and
  `indexLoader: inProcessIndexLoader` in its `GraphService` constructor (ledger bc5a26fb: ordinary `GraphService` tests
  use the seam).
- `org-graph.test.ts`, `graph-update.test.ts`, and GWP-680's `graph-offthread.test.ts` / `graph-snapshot.test.ts`: add
  the seam where they construct `GraphService` without one (the offthread/snapshot tests may keep the real worker), and
  `await` where they call `rpc`/`briefSection`.

Run `graph-*.test.ts`, `org-graph.test.ts`, `aom-cli-graph.test.ts`, `graph-packaging.test.ts`, the supervisor brief
tests and the chat graph tests (grep `briefSection`/`graph.` in `test/`) before handoff.

## 7. Manual check (devbox, outside a shift)

After the runner is installed with this change, merge something into GuildwiseHQ (or run a `graph.update`). While the
update finishes and the first `aom graph query` runs, run other `aom` commands from another shift or chat. They answer at
once, and the runner log shows no stall warnings. Post the AC 1 numbers and this observation on the card.

## 8. Assumptions about unlanded dependencies (GWP-680)

| Assumption | If it is wrong |
|---|---|
| A1. `GraphService` has GWP-680's `writing: Set<graphDir>` and `load()` serves the loaded index while a job writes that dir. | Drop step 3 of `acquire`; the stale-while-reload rule then covers the job window anyway (the manifest is written last). |
| A2. GWP-680's `runQueued` knows `graphDir` and reports success after the manifest is written, so `refresh(graphDir)` can be called right after a successful job. | Call `refresh` from `execute()` after an `ok` result, with `graphDir(vaults.dir(vaultId), folder)`; or skip it (the next query then starts the reload and is answered stale). |
| A3. `tsup.config.ts`'s first block has an `entry` map with `graph-worker`, and `selfCommand` resolves bundled `<name>.mjs` next to `shims.ts` or else the tsx esm hook. | Put the new entry wherever the `aom-runner` bundle is built, and resolve the worker path the same way the landed `selfCommand` does. |
| A4. GWP-680's tests (`graph-offthread.test.ts`, `graph-snapshot.test.ts`) call `svc.rpc(...)` synchronously. | If they go through the IPC handler only, they need no change. |
| A5. GWP-680 keeps `loadGraph`, `GraphIndex` and the on-disk format unchanged. | If it changed them, the worker uses the landed versions; nothing in this design depends on their internals. |

## 9. Out of scope

- Idle eviction of project workers. Back-off for persistently failing loads.
- The update path (GWP-680). The liveness check (GWP-681). Chat recovery (GWP-682).
- `route()` (`aom ceo route`) reads the small `org/graph/` files synchronously. That is unchanged and not part of this
  card.
