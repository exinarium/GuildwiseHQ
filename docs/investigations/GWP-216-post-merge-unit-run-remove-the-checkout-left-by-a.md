# Post-merge unit run: remove the checkout left by a run cut by a runner restart

## Question

`PostMergeRuns.run` (`apps/runner/src/checks/post-merge.ts`) answers `interrupted` when
`<data>/post-merge/<runId>/started.json` exists, but the checkout of that run
(`<data>/post-merge/<runId>/checkout`, a git worktree of the local clone with installed dependencies) is never removed
and its worktree entry stays registered in the clone. How should the runner clean it up without changing the answer,
without touching other runs, and without delaying the answer?

## Findings

1. **Where the checkout comes from.** `execute()` writes `started.json` (`{ at }`), sends `postmerge.progress`, then
   calls `detachedCheckout` (`apps/runner/src/delivery/checkout.ts`) with `dest: join(dir, 'checkout')`. That runs
   `git worktree add --detach <dest> <commit>` in the clone found by `findRepo(p.repo.remoteUrlNormalized)`. Its
   `cleanup()` (`worktree remove --force`, `rmSync`, `worktree prune` when the remove failed, because git refuses
   `worktree remove` on a worktree with submodules) only runs in `execute()`'s `finally`. A process that is killed or
   restarted mid-run never reaches it.
2. **The interrupted branch** (`run()`, line 128) returns `notRun(p, 'interrupted', …)` and does nothing else.
   `started.json` stores only `at`, so the clone must come from the payload: `this.deps.findRepo(p.repo.remoteUrlNormalized)`.
3. **The run id is safe as a path segment.** The `postmerge.run` payload is parsed with
   `CommandPayloadSchemas['postmerge.run']` (`runId: z.uuid()`, `packages/shared/src/runs/post-merge.ts`) before it
   reaches `run()`.
4. **The interrupted branch alone does not catch most restarts.** The server queues `postmerge.run` with
   `expiresAt = dispatch + POST_MERGE_DELIVERY_MS` (60 min). A reconnect re-queues sent commands
   (`requeueSentCommands`), but `claimPendingCommands` skips expired ones. A run can wait up to `POST_MERGE_QUEUE_MS`
   (6 h) for an idle workstation and then run for the sum of its suite timeouts, so a restart more than an hour after
   dispatch is **never redelivered**: `run()` is never called again for that run id, and its checkout leaks forever.
   The optional start-up sweep (requirement 4) is therefore the only cleanup for most cut runs. It is cheap and is
   included in this design.
5. **The stale worktree entry is pruned anyway later, but not right away.** `Runner.sweepWorktrees`
   (`apps/runner/src/git/sweep.ts`) runs `git worktree prune` in every configured clone, 15 s after the first
   connection and then on its interval. `prune` only drops entries whose folder is gone, so removing the folder is
   the essential step; pruning in the right clone straight away makes acceptance criterion 2 hold immediately.
6. **git behaviour checked.** In a scratch repository, `git worktree remove --force <path>` with the folder already
   deleted exits 0 and drops the entry, so the missing-folder case needs no special path.
7. **Event loop.** `rmSync` on a checkout with `node_modules` blocks the runner's event loop for seconds. The
   existing `cleanup()` gets away with it because `worktree remove` (a child process) has usually deleted the tree
   already. The new fallback must use `fs/promises.rm`, not `rmSync`.
8. **No live-run race.** `run()` returns the in-flight promise first (`this.inflight.get`), and `inflight` holds the
   run id from the moment `run()` queues it until after `result.json` is written. So the interrupted branch is only
   reached for a run id that is not running in this process. A concurrent redelivery of the same run id can still
   reach the branch twice, so the cleanup is de-duplicated per run id.
9. **Logs and results.** Run logs live under `<logsDir>/post-merge/<runId>` (pruned by `pruneLogs`, keeps 20).
   `result.json`, `started.json` and `images/` live next to `checkout`. None of them are touched.

## Options

| Topic | Option | Verdict |
| --- | --- | --- |
| Bounding the answer | a) fire-and-forget, answer at once | Tests need a hook to wait for it. Fine at runtime, awkward to test. |
| | b) await the cleanup with no bound | A hung git call or a huge tree would delay the answer. Breaks a constraint. |
| | **c) await the cleanup, raced against a short unref'd timer (10 s); the cleanup keeps going in the background when it overruns** | **Chosen.** The answer comes after at most 10 s, and in tests (small repo) after the cleanup, so tests stay deterministic. |
| Finding the clone | **a) `findRepo(p.repo.remoteUrlNormalized)`** (interrupted branch) | **Chosen.** Trusted payload data, the same lookup `detachedCheckout` used. |
| | b) read the `.git` pointer file inside the checkout | Rejected. Suites write inside the checkout, so the pointer is not trusted. |
| Finding the clone in the start-up sweep (no payload) | **a) record `remote` (the normalized remote URL) in `started.json`; the sweep calls `findRepo(remote)`** | **Chosen.** One extra field. For a `started.json` from an older runner (no `remote`), the folder is removed and the entry is left to the regular worktree sweep (finding 5). |
| | b) new dep listing every clone, prune them all | Works, but needs a new dep and prunes clones that are unrelated to the run. |
| Start-up sweep | **include it** | Needed (finding 4), small, and it reuses the same helper. |

## Recommendation and design

Runner only. No server, shared-package or protocol change. The `interrupted` answer stays exactly the same.

### Files

- `apps/runner/src/checks/post-merge.ts`: the helper, the interrupted branch, `remote` in `started.json`, the sweep.
- `apps/runner/src/runner.ts`: one call in `start()` (next to the post-merge `cleanupLeftovers` call, before
  `this.client.start()`).
- `apps/runner/test/post-merge-runs.test.ts`: new cases.

### New deps on `PostMergeRunsDeps` (all optional, for tests)

```ts
/** Tests swap these: git in the clone, the recursive folder removal. */
git?: (cwd: string, args: string[], o?: { timeoutMs?: number }) => Promise<{ exitCode: number; stderr: string }>;
rm?: (path: string) => Promise<void>;
/** How long the interrupted answer waits for the checkout cleanup (default POST_MERGE_CLEANUP_WAIT_MS). */
cleanupWaitMs?: number;
```

Defaults: `git` from `../git/git.ts` (it is called with `reject: false`, so a non-zero exit is a result, not a
throw; still wrap it in a try/catch). For `rm`, use `(p) => rm(p, { recursive: true, force: true })` from
`node:fs/promises`. Export `POST_MERGE_CLEANUP_WAIT_MS = 10_000`. Use a real `setTimeout(...).unref()` for the bound,
**not** `deps.sleep`: the test harness stubs `sleep` to resolve at once, so it would end the wait immediately.

### The helper

```ts
private readonly cleaning = new Map<string, Promise<void>>();

/** Removes the checkout a cut run left behind and its worktree entry. Never throws; one cleanup per run id at a time. */
private removeLeftCheckout(runId: string, remote: string | null): Promise<void> {
  if (this.inflight.has(runId)) return Promise.resolve();          // never the active run
  const going = this.cleaning.get(runId);
  if (going) return going;
  const job = this.doRemove(runId, remote)
    .catch((err) => this.log.warn(`post-merge ${runId}: the left checkout could not be removed: ${errText(err)}`))
    .finally(() => this.cleaning.delete(runId));
  this.cleaning.set(runId, job);
  return job;
}

private async doRemove(runId: string, remote: string | null): Promise<void> {
  const base = resolve(this.deps.root, 'post-merge');
  const dest = resolve(base, runId, 'checkout');
  // exactly <root>/post-merge/<runId>/checkout: runId is one plain segment
  if (!UUID_RE.test(runId) || dest !== resolve(this.dir(runId), 'checkout') || dirname(dirname(dest)) !== base)
    return this.log.warn(`post-merge ${runId}: refused to remove ${dest}`);
  const git = this.deps.git ?? defaultGit;
  const rmDir = this.deps.rm ?? defaultRm;
  const repo = remote ? await this.deps.findRepo(remote).catch(() => undefined) : undefined;
  let removed = false;
  if (repo) {
    const r = await git(repo.localPath, ['worktree', 'remove', '--force', dest], { timeoutMs: 60_000 })
      .catch((err) => ({ exitCode: -1, stderr: errText(err) }));
    removed = r.exitCode === 0;
    if (!removed) this.log.warn(`post-merge ${runId}: git worktree remove failed: ${r.stderr.trim().slice(0, 200)}`);
  }
  await rmDir(dest);      // async: a node_modules tree must not block the event loop; force: a missing folder is fine
  if (repo && !removed) {
    const pr = await git(repo.localPath, ['worktree', 'prune'], { timeoutMs: 60_000 });
    if (pr.exitCode !== 0) this.log.warn(`post-merge ${runId}: git worktree prune failed: ${pr.stderr.trim().slice(0, 200)}`);
  }
  this.log.info(`post-merge ${runId}: removed the checkout a restart left behind`);
}
```

Notes:

- Use the UUID check from `@aom/shared` if there is a ready helper. Otherwise use a local
  `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`. The schema already guarantees it, but the sweep
  reads folder names from disk.
- Never pass anything but `dest` to `rm`. Do not remove `dir`, `started.json`, `result.json`, `images/`, or anything
  under `logsDir`.
- With no clone found (`findRepo` gives undefined: the repository was removed from the workstation), removing the
  folder is still right. The entry is pruned by the regular worktree sweep, if the clone still exists at all.
- A `rm` that throws (permission) goes to the `.catch` in `removeLeftCheckout` and is logged. Keep the order: run
  `worktree remove` first, then `rm`, then `prune`. If `rm` throws after a failed `remove`, `prune` is skipped (the
  folder still exists, so pruning would do nothing for it). That is logged.

### The interrupted branch

```ts
if (existsSync(join(dir, 'started.json'))) {
  const answer = this.notRun(p, 'interrupted', 'the workstation restarted during the run');
  return this.boundedCleanup(this.removeLeftCheckout(p.runId, p.repo.remoteUrlNormalized)).then(() => answer);
}
```

`boundedCleanup(job)` resolves on whichever comes first: `job` or an unref'd timer of
`this.deps.cleanupWaitMs ?? POST_MERGE_CLEANUP_WAIT_MS`. It never rejects (`job` never rejects; add
`.catch(() => undefined)` anyway). Clear the timer when `job` wins. The answer object is the same as today.

`run()` keeps its current order: the `inflight` check, then `result.json`, then `started.json`. The unreadable
`result.json` case also falls through to this branch. That is harmless: `execute()`'s own cleanup has already run,
and the missing-folder path is a no-op plus a prune.

### `started.json`

In `execute()` write `JSON.stringify({ at: started, remote: p.repo.remoteUrlNormalized })`. Keep `at`. This is the
only line of `execute()` this card changes (GWP-215 edits `waitIdle`, the suite loop and the progress sends of the
same function, so keep the change to that one line to make the group merge easy).

### Start-up sweep

```ts
/** At runner start: removes the checkouts of runs a restart cut (started.json, no result.json), never an active one. */
async sweepLeftCheckouts(): Promise<number> {
  const base = join(this.deps.root, 'post-merge');
  let names: string[];
  try { names = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); }
  catch { return 0; }                                           // no post-merge folder yet
  let n = 0;
  for (const runId of names) {
    const dir = this.dir(runId);
    if (!UUID_RE.test(runId) || this.inflight.has(runId)) continue;
    if (!existsSync(join(dir, 'checkout')) || !existsSync(join(dir, 'started.json')) || existsSync(join(dir, 'result.json'))) continue;
    let remote: string | null = null;
    try { const s = JSON.parse(readFileSync(join(dir, 'started.json'), 'utf8')); remote = typeof s?.remote === 'string' ? s.remote : null; } catch {}
    await this.removeLeftCheckout(runId, remote);              // re-checks inflight right before it starts
    n++;
  }
  return n;
}
```

Runs one candidate at a time. It is not bounded by the 10 s wait: it runs in the background and every git call has
its own timeout. The `inflight` check in `removeLeftCheckout` is synchronous with starting the job, and a run
puts its id in `inflight` (in `run()`) before `execute()` writes `started.json`, so a run that starts during the sweep
is never a candidate. A redelivery of a cut run that arrives during the sweep shares the same job through `cleaning`.

In `Runner.start()` (`apps/runner/src/runner.ts`, next to the post-merge image `cleanupLeftovers` call, before
`this.client.start()`):

```ts
void this.postMerge
  .sweepLeftCheckouts()
  .then((n) => n && this.log.info(`post-merge sweep: removed ${n} checkout(s) a restart left behind`))
  .catch((err) => this.log.warn(`post-merge checkout sweep failed: ${String(err)}`));
```

### Doc

The `PostMergeRuns` class comment ("does not hold a runner restart") gains one sentence: a checkout a restart cuts is
removed when the run is answered `interrupted` and at runner start. No README change is needed (no doc names the
path).

## Risks

- **Deleting the wrong folder.** Mitigated by the UUID check, by the exact `resolve` comparison with
  `<root>/post-merge/<runId>/checkout`, and because only `dest` is passed to `rm`. `fs.rm` does not follow a symlink
  at `dest` (it removes the link).
- **Blocking the runner.** Mitigated by async `rm` and the 10 s bound on the answer.
- **Concurrent git in the same clone** (a shift's git call holding a lock while we prune). The `git()` wrapper retries
  lock races. Otherwise the failure is logged, and the regular worktree sweep prunes later.
- **Overlap with GWP-215** (same file, same group). This card touches `run()`, one line of `execute()` and adds new
  members. It does not touch `waitIdle`, the suite loop, progress sends or deadlines.

## Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Interrupted answer unchanged, checkout gone | Interrupted branch awaits `removeLeftCheckout` (bounded), returns the same `notRun` |
| `git worktree list` no longer lists it | `worktree remove --force` in the clone from `findRepo`; `prune` fallback |
| Missing folder or failure → still `interrupted`, logged, no crash | `rm` with `force`; `removeLeftCheckout` catches and logs everything; the bound never rejects |
| Logs, results and other runs untouched | Only `dest` is removed; `inflight` check; the sweep requires started.json, no result.json, not in flight |
| Unit tests | Below |

## Tests (`apps/runner/test/post-merge-runs.test.ts`)

Use a real temporary git repository: `git init`, one empty commit with `-c user.name -c user.email`, and
`findRepo: async () => ({ localPath: src })`. Extend `harness` with `findRepo`, `git`, `rm`, `log` overrides and a
`root` option, or write a small second factory. Collect `log.warn` calls in an array.

1. **Cleanup.** `git worktree add --detach <root>/post-merge/<RUN>/checkout HEAD`, write `started.json`, a
   `result`-free dir, `<logsDir>/post-merge/<RUN>/unit-x.log`, and a sibling run dir `<root>/post-merge/<RUN2>/checkout/f`.
   Call `run(payload(RUN, …))`. Expect `status: 'not_run'` and `reasonKind: 'interrupted'`, the checkout gone,
   `git worktree list --porcelain` without the path, `started.json`, the log file and RUN2's folder still present, and
   no launches.
2. **Missing folder.** `started.json` only, no checkout. Expect `interrupted`, no throw, and no warn from `rm`.
3. **Failure.** `git` stub returning `{ exitCode: 128, stderr: 'boom' }` and an `rm` stub throwing `EACCES`. Expect
   `interrupted`, at least one warn logged, and the promise resolves.
4. **Bound.** A `git` stub that never resolves and `cleanupWaitMs: 20`. Expect `run()` to resolve with `interrupted`.
5. **Sweep.** Three dirs: a stale one (started.json + checkout, a worktree of the temp repo with `remote` in
   started.json), a finished one (result.json + checkout), and an active one. For the active one, start a run whose
   `checkout` stub blocks on a promise you control, so it sits in `inflight` with `started.json` written. Call
   `sweepLeftCheckouts()`. Expect the stale checkout removed and unlisted, and the finished and active checkouts kept.
   Then release the active run.
6. Regression: the existing file passes unchanged (`vitest run apps/runner/test/post-merge-runs.test.ts`, plus the
   runner suite as usual).
