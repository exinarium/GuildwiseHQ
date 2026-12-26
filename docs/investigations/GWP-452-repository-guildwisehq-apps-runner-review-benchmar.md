# GWP-452: a run-scoped checkout root for the card-review benchmark

## Question

`review-benchmark run --target card-review` (GWP-409) put its per-sample card checkouts (`SHOP-<n>`) under the runner's
live worktrees folder (`runnerPaths.worktrees`). A DevOps shift running at the same time snapshotted that folder
(`snapshotCardWorktrees`), saw a new card worktree, and raised "DevOps changed a card worktree: check it by hand"
(SHOP-647, 2026-12-20). The fix: the benchmark gets a root of its own for the run, removes it when the run ends, and
never writes under the worktrees folder.

## Findings

Read on the GWP-409 card branch (`guildwise/gwp-409-seeded-defect-benchmark-for-the-board-ca`, tip `f7be7305c`). It
is not on development yet.

1. **GWP-409 already moved the checkout out of `worktrees/`, but only partly.** Commit `dce30ea07` ("Keep card-review
   benchmark checkouts out of the runner's live worktrees folder", 2026-12-21) replaced
   `paths.worktreePath(SHOP, ref, id)` in `card-run.ts` with `cardCheckoutPath(paths.root, ref)` =
   `<dataRoot>/review-checkouts/SHOP-00000000/<REF>` (`card-stage.ts`). The owner's run that raised the alert was at
   `fac326e`, before that commit (ledger 0f2b554e). So on the GWP-409 branch, AC1 and AC3 (nothing under `worktrees/`,
   no fence finding) already hold in practice. These parts are still missing:
   - The folder is shared and long-lived: `review-checkouts/` and `review-checkouts/SHOP-00000000/` stay behind after
     every run, and two runs at once would use the same `<REF>` path. The card asks for a root that belongs to one run
     and is removed when the run ends.
   - **No cleanup on interrupt.** The benchmark installs no SIGINT/SIGTERM handler (the only handlers in
     `apps/runner/src/cli.ts` belong to `start`). Ctrl-C kills the process at once. The `finally` in
     `runCardReviewSample` (which removes the checkout and the sample's sandbox `agents/<id>` folder and tmp) never
     runs. `whileAlive` (keep-alive.ts) only keeps the process alive and does no cleanup.
   - There is no run-level test that covers isolation, cleanup or the fence. `review-benchmark-card-run.test.ts`
     tests one sample: the cwd is not under `paths.worktrees`, and the checkout is gone after the sample.
2. **No git worktree registrations are made.** `checkoutCard` runs `git clone` from the bare `card-host.git`, not
   `git worktree add`. The staging (`stageCase`, `stageCardCase`) clones and pushes into bare repositories under
   `stageRoot = <dataRoot>/benchmarks/review/<checksum16>`. Nothing needs pruning. The builder must keep it that way.
3. **Only one place resolves the worktrees location for the benchmark shift: the checkout path in `card-run.ts`.**
   The other place, `ClaudeCodeAdapter` (`cardWorktreesRoot: this.paths.worktrees`, claude-code.ts:1095), feeds the
   command guard's `cardFence`, which refuses any write into a real card worktree. That is a protection of real cards,
   not a place the benchmark creates anything. It must stay on the real folder: a benchmark reviewer must not be able
   to write into a real card. Requirement 4 is therefore met by the checkout path alone. The adapter is left as it is.
4. **Sandbox read policy.** `claudeSandbox` (claude-policy.ts:~544) gives a read-only worktree role whose cwd is
   *inside* the runner data dir `denyAround(runnerRoot, cwd)`: everything under the data dir except the path down to
   the cwd is masked. If the cwd is *outside* the data dir, only the data dir is masked, and the cwd's siblings and
   parents stay readable.
5. **The default `--out` is `<set>/results/<UTC stamp>`** (cli.ts `defaultOutDir`). That is inside the seeded-defect
   set folder, which holds `manifest.json` with the expected findings, and next to the earlier samples' `final.txt`.
6. **pr-review (requirement 6): not affected.** `PrReviewCommands` → `prepareReviewerRun` puts each run in
   `paths.reviews/<runId>` (standalone clone, removed by `disposeReviewerRun`). It does not use `paths.worktrees` and
   makes no git worktrees, so the card fence never sees it. No change. A separate weakness, outside this card:
   `Runner` calls `sweepReviewRuns(paths, liveRunIds)` (runner.ts:2338), which removes every `reviews/<id>` the running
   runner does not own. If that sweep ran during a pr-review benchmark it could remove that benchmark's checkout in the
   middle of a review. Suggested as a backlog follow-up only.
7. The checkout path does not appear in `prompt.md`, `brief.json`, the texts or the result. The prompt fingerprint and
   the result format do not depend on it.

## Options for the root

| Option | For | Against |
|---|---|---|
| A. Inside `--out` | Easy to audit | The default `--out` is inside the set folder: the reviewer's cwd would sit below `manifest.json` (expected findings) and next to earlier samples' outputs, so it could read answers. It is outside the data dir, so `denyAround` masks nothing around it. The path holds "benchmarks/review-defects/results". **Rejected (contamination).** |
| B. `mkdtemp` in `os.tmpdir()` | Clearly temporary | The cwd is outside the data dir (different masking from production). `/tmp` is shared, and its handling inside the reviewer box (agent tmp roots, `otherAgentTmps`) differs from a real card. The checkout would run under conditions no real Review shift has. |
| C. **A run-scoped folder the run creates under the data dir, outside `worktrees/`**: `<dataRoot>/review-checkouts/<12 hex>/SHOP-00000000/<REF>` | Same masking as a real card (`denyAround`), so other runs' roots and the staging area are hidden. Not watched by the card fence (`listCardWorktrees` only scans `worktrees/<proj>/<card>`). Not swept by `sweepWorktrees`. Neutral name (hex cannot spell "bench", "seed" or "defect"). Builds on what GWP-409 already shipped and tested. | One extra level in the cwd path compared with production (not visible in the prompt). |

## Recommendation

**Option C.** At the start of the card-review loop the run creates its own root
`<paths.root>/review-checkouts/<randomBytes(6) hex>` with a non-recursive `mkdir` (mode 0700, so a collision fails
instead of being shared). All checkouts of the run go under it. The run removes it in `finally`, on a normal exit and
on an `exit` hook. A SIGINT/SIGTERM handler turns the first signal into an abort that stops the running review, so the
`finally` blocks run. The card wording "a temporary folder that the run creates" is met by this: the folder is created
and removed by the run.

## Design

### card-stage.ts

```ts
/** Holds one folder per card-review run; never the live `worktrees` folder (the runner and its fence watch that). */
export const CHECKOUTS_DIR = 'review-checkouts';

/** Creates this run's own checkout root: <dataRoot>/review-checkouts/<12 hex>. Never reused, never shared. */
export function createCheckoutRoot(dataRoot: string): string {
  const base = join(dataRoot, CHECKOUTS_DIR);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = join(base, randomBytes(6).toString('hex'));
  mkdirSync(root, { mode: 0o700 }); // not recursive: an existing folder throws instead of being shared
  return root;
}

/** Removes a root made by createCheckoutRoot (only a direct child of <dataRoot>/review-checkouts), then the
 * review-checkouts folder itself if it is empty. Never throws. */
export function removeCheckoutRoot(dataRoot: string, root: string): void {
  const base = resolve(dataRoot, CHECKOUTS_DIR);
  if (dirname(resolve(root)) !== base || !/^[0-9a-f]{12}$/.test(basename(root))) return; // never anything else
  rmSync(root, { recursive: true, force: true });
  try { rmdirSync(base); } catch { /* another run's root is still there, or already gone */ }
}

/** Where a sample's checkout lives: under this run's root (the reviewer sees it as its working folder). */
export const cardCheckoutPath = (checkoutRoot: string, ref: string): string =>
  join(checkoutRoot, `${BENCH_CARD_PROJECT.key}-${BENCH_CARD_PROJECT.id.slice(0, 8)}`, ref);
```

`cardCheckoutPath` changes its first parameter from `dataRoot` to `checkoutRoot`. Update its one caller and the
GWP-409 test that calls it. `checkoutCard` keeps using `git clone`. Do not switch it to `git worktree add` (that would
register worktrees in the host).

### card-run.ts

- `CardSampleInput` gets `checkoutRoot: string` (required) and `signal?: AbortSignal`.
- `checkoutPath = cardCheckoutPath(i.checkoutRoot, i.staged.ref)`.
- If `i.signal?.aborted` before the checkout, throw (inside the existing `try`, so `failure` is set and the `finally`
  cleans up).
- After `adapter.start`, wire the abort like the time limit:
  `const onAbort = () => { interrupted = true; void s.stop('interrupted'); }; i.signal?.addEventListener('abort', onAbort, { once: true });`.
  Remove it in the inner `finally` next to `clearTimeout`. An interrupted sample ends up `failed` / `error`.
  The run discards it (below).
- The existing `finally` (rm checkout, `agents/<id>`, sandbox tmp) stays as it is.

### run.ts

- `BenchmarkOptions` gets `signal?: AbortSignal`, documented as: "Aborting ends a card-review run: the running review
  is stopped, the run's checkout root is removed and the run rejects with BenchmarkInterrupted; no result.json is
  written." pr-review ignores it.
- Add `export class BenchmarkInterrupted extends Error`, or put it in cli.ts as a `BenchmarkRefusal` subclass and throw
  a plain `AbortError` here. Pick one and keep `run.ts` free of CLI imports.
- `runCardBenchmark`:
  1. Stage as today. Between cases, if `opts.signal?.aborted`, throw `BenchmarkInterrupted` (no root exists yet).
  2. `const checkoutRoot = createCheckoutRoot(opts.paths.root);`
     `const onExit = () => removeCheckoutRoot(opts.paths.root, checkoutRoot);`
     `process.once('exit', onExit);` (synchronous `rmSync` is valid in an `exit` listener: it covers a forced exit).
  3. Move `startCardIpc()` inside the `try`, or create the root after it. Either way, the `finally` must remove the root
     even if IPC fails to start.
  4. In the loop: check `opts.signal?.aborted` before each sample and again right after `runCardReviewSample` returns
     (or throws). When aborted, throw `BenchmarkInterrupted` and do not record or classify that sample. The sample
     folder files already written stay.
  5. Pass `checkoutRoot` and `signal: opts.signal` to `runCardReviewSample`.
  6. `finally { await ipc?.stop(); removeCheckoutRoot(opts.paths.root, checkoutRoot); process.removeListener('exit', onExit); }`
- Result building and writing stay as they are, after the `finally` (unchanged format: report.md, result.json,
  meta.target, fingerprint).
- `runBenchmark` / `whileAlive` stay as they are. The abort makes the work settle, so the interval is cleared.

### cli.ts (benchmark, source-only)

- `RunDeps` gets two test seams:
  `signals?: Pick<NodeJS.EventEmitter, 'on' | 'removeListener'>` (default `process`) and
  `exit?: (code: number) => void` (default `process.exit`).
- For `target === 'card-review'` only (pr-review behaviour stays exactly as today), `reviewBenchmarkRun` creates an
  `AbortController` and listens for `SIGINT` and `SIGTERM`:
  - First signal: print `Interrupted: stopping the running review and removing this run's checkouts (press Ctrl-C again to quit at once)` and `abort()`.
  - Second signal: `exit(130)` for SIGINT or `exit(143)` for SIGTERM. The `exit` listener from run.ts removes the root
    synchronously.
  - When `runBenchmark` rejects after an abort, throw
    `BenchmarkInterrupted extends BenchmarkRefusal('interrupted: no result.json written; sample folders written so far are kept in <out>')`.
  - Remove both listeners in `finally`.
- `apps/runner/src/cli.ts` (the commander action) needs no change, because the defaults are `process`. The benchmark
  stays behind `loadReviewBenchmark()` and out of the release package (GWP-327).

### Docs

- `benchmarks/review-defects/README.md` (card-review paragraph): "in a folder of its own under the runner data dir
  (`review-checkouts/<run>/`, created for the run and removed when it ends, also on Ctrl-C; never the live `worktrees/`
  folder…)".
- No change to `docs/benchmarks/card-review/GWP-409/run.md` (it records what happened in that run).

## Tests (vitest, apps/runner; temporary dirs only, no model or network)

New file `apps/runner/test/review-benchmark-card-isolation.test.ts`. It uses the real set (`loadSet(SET_ROOT, { caseIds: ['edge-01'] })`, as in
review-benchmark-run.test.ts), `runnerPaths(tmp())` as the data dir, a `tmp()` `--out`, and the GWP-409
`ScriptedAdapter` (test/scripted-adapter.ts) with `sandboxState: () => ({ state: 'enforced', reason: 'test' })`.

Before each run, seed one **real-looking card worktree** at `paths.worktreePath('GWP', 'GWP-1', <uuid>)` (`git init`,
one commit). This gives the fence snapshot something to compare. Helper: `tree(dir)` = a sorted list of every path
with its size and mtime, or a content hash.

1. **Isolation and fence (AC1, AC3).** `before = await snapshotCardWorktrees(paths.worktrees)` and
   `treeBefore = tree(paths.worktrees)`. Inside the scripted reviewer: record `input.cwd`. Assert that it is under
   `join(paths.root, 'review-checkouts')`, that it is not under `paths.worktrees`, and that
   `listCardWorktrees(paths.worktrees)` still equals the seeded one. Then call
   `enforceCardFence({ root: paths.worktrees, before, shiftId: randomUUID(), usedByOthers: () => false })` there
   (during the run) and assert `[]`. The reviewer then posts a `changes` outcome (as in the card-run test). After the
   run: `enforceCardFence(...)` → `[]` (so `fenceViolation` has nothing to report), `tree(paths.worktrees)` equals
   `treeBefore`, and `git worktree list --porcelain` of the seeded worktree, the staged `card-host.git` and the staged
   `seed` repo is identical before and after (one entry each).
   **Control:** `enforceCardFence({ root: <the run's checkoutRoot captured in the reviewer>, before: new Map(), … })`,
   called during the run, returns one finding. This shows the fence would have flagged a checkout in a watched
   folder, so the assertion above is not vacuous.
2. **Cleanup on success (AC2).** After 1: the recorded root does not exist, `join(paths.root, 'review-checkouts')`
   does not exist, `out/report.md` and `out/result.json` exist, `result.meta.target === 'card-review'`, and the
   sample is classified (`caught`, edge-01's expected finding at the right path).
3. **Cleanup when a case errors (AC2).** A fake adapter whose `start` rejects (a small subclass of ScriptedAdapter
   or a minimal RuntimeAdapter). The run resolves, the
   sample is `errored`, report.md and result.json are written, and the root and `review-checkouts/` are gone.
4. **Cleanup when the run itself throws.** A `log` callback that throws on the `reviewing` line. `runBenchmark`
   rejects, and the root and `review-checkouts/` are gone.
5. **Cleanup on interrupt (AC2).** An `AbortController`. The scripted reviewer calls `ac.abort()` and then waits for
   its own `ctl.signal` (the session stop; ScriptedAdapter does not record the stop reason, so the test asserts that
   the stop happened, not its text). `runBenchmark` rejects as interrupted. The root, `review-checkouts/` and the sample's `agents/<id>` folder are gone, `out/result.json`
   does not exist, `paths.worktrees` is unchanged, and `process.listenerCount('exit')` is back to its value before the
   run.
6. **Two roots do not collide.** Call `createCheckoutRoot` twice and get different paths. `removeCheckoutRoot` refuses
   (leaves in place) `paths.worktrees`, `paths.root`, and a non-hex child. When removing one root while another
   exists, `review-checkouts/` stays.
7. **CLI signals** (review-benchmark-cli.test.ts, card target, fake runtime): a fake `signals` EventEmitter. Emitting
   `SIGINT` once aborts the run (the scripted reviewer sees its stop) and `reviewBenchmarkRun` rejects with
   `BenchmarkInterrupted`. Emitting it a second time calls the fake `exit(130)`. Both listeners are removed afterwards.
   For `--target pr-review`, no listener is added.
8. Update `review-benchmark-card-run.test.ts`: pass `checkoutRoot: createCheckoutRoot(paths.root)` and expect
   `cardCheckoutPath(checkoutRoot, ref)`. Keep its assertions that the path is not under `paths.worktrees`, holds no
   "bench|defect|seed", and is gone after the sample. Add one case: an `AbortSignal` already aborted, or aborted
   mid-shift, stops the session and removes the checkout.

Regression: `review-benchmark-run.test.ts`, `review-benchmark-cli.test.ts`, `review-benchmark-keep-alive.test.ts`,
`review-benchmark-card.test.ts`, `devops-card-fence*.test.ts`, `chat-card-fence.test.ts` and the sweep tests run
unchanged. No file outside `apps/runner/src/review/benchmark/` changes in src.

## Acceptance criteria mapping

| AC | Design |
|---|---|
| 1. Nothing created under the worktrees folder, and `git worktree list` is unchanged | Checkouts go under `<data>/review-checkouts/<hex>/…` (card-stage `cardCheckoutPath`). They are `git clone`s, so there are no worktree registrations. Test 1 (tree and `git worktree list` before and after) |
| 2. Root gone after success, error or interrupt; report written | `finally` + `exit` hook + signal → abort (run.ts, card-run.ts, cli.ts). Tests 2–5 and 7 |
| 3. Fence snapshot shows no change | Nothing under `paths.worktrees`. Test 1 calls `enforceCardFence` during and after the run, with a positive control |
| 4. Real shifts, fence and sweep unchanged | No edits to paths.ts, card-fence.ts, guard.ts, sweep.ts, runner.ts or supervisor.ts. Their tests run unchanged |
| 5. Existing benchmark tests and results unchanged | Result format and fingerprint untouched. pr-review path untouched. Test 2 checks classification |

## Risks

- **Rebase onto GWP-409.** This card must be built on GWP-409 as merged. If GWP-409's review rework changes
  `cardCheckoutPath`, `runCardReviewSample` or `runCardBenchmark`, apply the same idea to whatever is there. Expect
  conflicts in run.ts with GWP-393 and GWP-426 (same function bodies). Keep their changes.
- **An `exit` listener in a library function.** It must be removed in `finally` (test 5 checks the count). Otherwise
  repeated runs in one process (tests) leak listeners.
- **SIGKILL or power loss** still leaves a `review-checkouts/<hex>` folder. It is not under `worktrees/`, so no fence
  alert can come from it. A later run does not delete it (constraint: delete only what this run created). It can be
  removed by hand. Do not add a stale-root sweep in this card.
- **A real runner sharing the data dir.** `review-checkouts/` is new and no runner sweep touches it (checked: the
  sweeps cover `worktrees/`, `reviews/`, the agent tmp roots and `aom-check-*`).

## Assumptions about unlanded dependencies (GWP-409)

1. GWP-409 lands with `runCardBenchmark` in run.ts, `runCardReviewSample` in card-run.ts and `cardCheckoutPath` /
   `checkoutCard` in card-stage.ts, as on its branch at `f7be7305c` (including `dce30ea07`). If it lands with the old
   `paths.worktreePath` checkout, the builder replaces that call the same way.
2. Per-sample checkouts are `git clone`s of a bare host, not `git worktree add`. If that changes, the run must also
   `git worktree prune` in the host after removing the root.
3. `test/scripted-adapter.ts` (ScriptedAdapter with `ctl.signal` / `ctl.post`) exists for tests, as used by
   review-benchmark-card-run.test.ts. If not, the builder writes an equivalent fake adapter in the new test.
4. The card-review target is selected by `target: 'card-review'` in `BenchmarkOptions` / `--target card-review`.
