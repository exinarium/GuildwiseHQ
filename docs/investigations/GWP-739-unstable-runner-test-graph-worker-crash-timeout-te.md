# GWP-739: unstable test "a worker that crashes or times out" (graph-offthread.test.ts)

## Question

In core CI run 51857229693 the test `a worker that crashes or times out: the runner logs it, keeps serving the old
graph, and a later update succeeds` (`apps/runner/test/graph-offthread.test.ts`) failed. It passed in the next run.
The failure header showed `graph indexed fixture: ...` and no `graph job for fixture failed; the previous graph stays`.
Why, and where does the fix belong?

## Findings

### The cause

`runGraphJob` (`apps/runner/src/graph/job.ts`) can settle on either of two events when the worker dies early. The
first one to arrive decides the error message:

```ts
opts.onStart?.(child.pid);                 // the test's hook: process.kill(pid, 'SIGKILL'), before the job is sent
child.send({ type: 'job', spec }, (err) => {
  if (err) finish(new GraphJobError(`the graph worker did not take the job: ${err.message}`)); // path A
});
child.on('close', (code, signal) => finish(new GraphJobError(`ended without an answer (code ..., signal ...)`))); // path B
```

The test kills the worker in `onStart`. `runGraphJob` calls `onStart` right after `spawn` and before `child.send`. So
two things race: the kernel tearing down the killed child (which closes its end of the IPC socket), and the parent
serializing and writing the job.

- If the write lands first, the send succeeds. Only `close` settles: `ended without an answer (code none, signal
  SIGKILL)`. The test passes.
- If the child's socket is already closed, the write fails with `EPIPE`. The send callback runs on `nextTick`, long
  before `close`, so it settles first: `the graph worker did not take the job: write EPIPE`. The test's regex does not
  match, and the test fails.

Both paths give `{ ok: false, reason: 'error' }`, which is why the assertion on line 253 passes and the one on line 254
fails. The header `expected 'graph indexed fixture: 20 files, 57 n…'` is only chai cutting the joined log after 40
characters. The full log has both lines, and the second one is the EPIPE line.

### Evidence

1. **The real test, reproduced in this worktree** (16-core workstation, idle):
   `pnpm --dir apps/runner exec vitest run test/graph-offthread.test.ts -t "crashes or times out"`, run 21 times.
   **13 of 21 failed.** Every failure is the same:

   ```
   AssertionError: expected 'graph indexed fixture: 20 files, 57 n…' to match /graph job for fixture failed; the pre…/
   + Received:
   "graph indexed fixture: 20 files, 57 nodes, 30 edges in 835 ms (...)
   graph job for fixture failed; the previous graph stays: the graph worker did not take the job: write EPIPE"
     ❯ test/graph-offthread.test.ts:254:29
   ```

   The header is the same as the one quoted from CI. The timeout half (`jobTimeoutMs: 1`) never failed.

2. **The race on its own** (plain Node 22, no runner code): spawn a child with an IPC channel, `SIGKILL` it, then
   `child.send(...)`, 300 times.
   - Idle: `{"send error: write EPIPE": 26, "close code null signal SIGKILL": 274}`.
   - With 32 busy-loop processes on 16 CPUs: `{"send error: write EPIPE": 1, "close ...": 299}`.

   The rate depends on the machine and its load, which fits a test that fails now and then in CI. (Under load the
   killed child is torn down later, so the write wins more often.)

3. **Forcing path A every time:** after the `SIGKILL`, wait until `/proc/<pid>/stat` shows state `Z`, then send. That
   gave 100 of 100 `write EPIPE`. If, after the send error, the child is killed again and the code waits for `close`,
   then 100 of 100 end with `close null SIGKILL after write EPIPE`. So `close` always comes, and waiting for it cannot
   hang.

### Hypotheses from planning, ruled out

- **(a) `prepareUpdate` took the "done" path, so no worker ran.** That would answer `ok: true`, so line 253 would fail.
  Line 253 passed, and the log names the worker's EPIPE.
- **(b) The kill flag hit another job's worker.** While `kill` is true, only one `runGraphJob` runs (the update). The
  index reload after a job uses `inProcessIndexLoader` (a deps seam), not a worker process.
- **(c) A leftover queued job or refresh.** Every step is awaited one after another, the queue is empty between them,
  and the `slow` service has its own queue.

### Is the cause in the product or in the test?

It is in the product. `runGraphJob` reports the same event (the worker died before it read its job) in two different
ways, depending on a microsecond race. On the EPIPE path it also drops the exit code, the signal and the stderr tail,
which are the useful facts. The design it was built from (GWP-680 report, section 4.4) says a crash is logged as
`ended without an answer (code X, signal Y): <stderr tail>`. If the send fails while the child is still alive (rare),
path A settles and clears the timeout, and the child is never killed. It then waits for a job until the channel
disconnects.

The test only exposed this, and its assertion states the designed behaviour. So the test's assertions stay as they are.

## Options

| Option | What | Verdict |
| --- | --- | --- |
| 1. Product: a send error does not settle on its own. `close` settles, with exit status, stderr tail and a note that the job was not handed over | `job.ts` only, about 10 lines | **Recommended.** One deterministic message for one event; nothing lost from the log; no orphan worker |
| 2. Product seam: call `onStart` from the send callback (after handover), so the test really kills "mid-job" | `job.ts`, a few lines | Hides the race for the test only. A real worker that dies at start still gets the EPIPE message. Not a fix |
| 3. Test: loosen the regex to accept `did not take the job` too | test only | Weakens the assertion and keeps the product race. Rejected |
| 4. Test: wait or retry before the kill | test only | A clock wait or retry. The card forbids it. Rejected |

## Design (option 1)

### `apps/runner/src/graph/job.ts`, `runGraphJob`

- Add `let notHandedOver: Error | null = null;` next to `timedOut`.
- Send callback: do not call `finish`. Remember the error and make sure the worker goes away. It can no longer get
  its job, and `close` then settles the job:

  ```ts
  child.send({ type: 'job', spec }, (err) => {
    if (!err || settled) return;
    notHandedOver = err;
    // the worker cannot get its job now: make sure it ends, so 'close' settles with its exit status and stderr
    child.kill('SIGKILL');
  });
  ```

  `child.kill` on a child that has already exited returns `false` and does not throw. On a child not yet reaped
  (a zombie), it is a harmless no-op.
- In `close`: the timeout keeps priority. Otherwise the message keeps its current prefix and adds the send failure
  before the stderr tail:

  ```ts
  const tail = stderr.trim() ? `: ${stderr.trim()}` : '';
  if (timedOut) finish(new GraphJobError(`timed out after ${timeoutMs} ms${tail}`));
  else
    finish(
      new GraphJobError(
        `ended without an answer (code ${code ?? 'none'}, signal ${signal ?? 'none'})` +
          `${notHandedOver ? `; the job was not handed over: ${notHandedOver.message}` : ''}${tail}`,
      ),
    );
  ```

- Leave as they are:
  - the `'error'` handler (a spawn failure has no `close`, so it still settles there);
  - the timer (it stays armed until `close` and is a backstop);
  - the `message` handler.
- Update the JSDoc of `RunGraphJobOptions.onStart`. It is called "once the worker started, before the job is handed
  over". The current text says "tests use it to kill the worker mid-job", which is not what happens.
- Update the function's doc comment. It should say that every worker that ends without an answer is reported from its
  exit (code, signal, stderr tail), including one that died before it took its job.

There is no API change. `GraphJobError` stays, `service.ts` is unchanged (it logs whatever message it gets), and so is
the `{ ok: false, reason: 'error' }` answer to the server. The only caller of `runGraphJob` is `GraphService.runJob`.
`onStart` is only set by `GraphService` from `deps.onJobStart`, and only this test uses that.

### `apps/runner/test/graph-offthread.test.ts`

- Do not change the crash test (lines 233-274). Its three checks stay as they are:
  - the logged line `ended without an answer (code none, signal SIGKILL)`;
  - `graph.explain` returns the same answer as before;
  - the later update succeeds and serves `extra`.

  With the fix, its message no longer depends on the race. On the EPIPE path the line is
  `... ended without an answer (code none, signal SIGKILL); the job was not handed over: write EPIPE`, which the
  existing regex matches.
- **Add a regression test** in the same `describe`, also skipped when `skipReason` is set, that forces path A every
  time:

  ```ts
  it('a worker that is gone before it takes its job is reported from its exit, not from the failed send', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    if (process.platform !== 'linux') ctx.skip('needs /proc to see the worker gone');
    // a zombie (or no entry) means the worker's end of the IPC channel is closed: the send must fail with EPIPE
    const gone = (pid: number) => {
      try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] === 'Z'; } catch { return true; }
    };
    const job = runGraphJob({ /* minimal GraphJobSpec cast */ } as never, {
      command: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
      onStart: (pid) => { process.kill(pid, 'SIGKILL'); while (!gone(pid)) {} },
    });
    await expect(job).rejects.toThrow(
      /^ended without an answer \(code none, signal SIGKILL\); the job was not handed over: write EPIPE$/,
    );
  }, 30_000);
  ```

  If lint flags the empty `while` body, put a comment in it (`// spin until the kernel closed the worker's fds`).

  This test fails every time without the product change (the message is `the graph worker did not take the job:
  write EPIPE`) and passes every time with it. That is the evidence that the fix closes the race and does not just
  shift it. The spin loop stops on a kernel state, not on a clock. Its bound is the time the kernel needs to tear down
  a killed process. Use `rejects.toThrow` with `GraphJobError` too if you like (`rejects.toBeInstanceOf`). The child
  command is a plain `node -e`, so it needs no tsx and no build. Import `runGraphJob` from `../src/graph/job.ts` and
  `readFileSync` from `node:fs`.

  Building a `GraphJobSpec`: the worker never reads it here, so `{} as never` is enough (the spec only has to
  serialize). Keep the cast local, as the file already does with `as never` for deps.

## Risks

- **A send error while the worker is alive** now leads to an explicit `SIGKILL` and settles on `close`, not at once. The
  answer is the same (`reason: 'error'`). Before, the worker was left running without a job until the channel
  disconnected. That is an improvement.
- **A spawn failure** (`ENOENT` and similar) has no `pid`. The `'error'` handler still settles, the send callback sees
  `settled` and returns, and nothing waits for a `close` that never comes.
- **Timeout path:** unchanged, and the `timedOut` check comes first. The timeout half of the test never failed in 21
  runs. Its send succeeds before the 1 ms timer can fire, because the write is synchronous for a small spec.
- **Other tests:** no other test asserts these messages (searched `did not take the job` and `ended without an answer`
  across `apps/runner`). `graph-update.test.ts` and `graph-queue.test.ts` use the `runJob` seam and are not affected.

## Acceptance criteria → design

| Criterion | How it is met |
| --- | --- |
| Cause found and written on the card, with evidence | This report: 13 of 21 reproduction runs failed with `write EPIPE` and the same header as CI; the race measured on its own; path A forced 100 of 100 |
| If the cause is in the runner product, fix it there; do not change the test to hide it | Fix in `apps/runner/src/graph/job.ts`. The crash test's assertions are unchanged |
| No longer time limit, retry, skip or flaky marker | None. The settle logic is made deterministic. The only skip is the new test's platform guard, plus the file's existing worker probe |
| The test still checks all three behaviours | Lines 252-273 stay as they are |
| 30 runs in a row idle and 30 under CPU load, commands and results on the card | Builder runs the loops below and posts the counts |
| Full runner suite, type check and lint pass | `pnpm --dir apps/runner test`, `pnpm --dir apps/runner typecheck`, `pnpm lint` |

### Commands for the builder (for the card)

```bash
# idle, 30 runs in a row
for i in $(seq 1 30); do timeout 180 pnpm --dir apps/runner exec vitest run test/graph-offthread.test.ts > $TMPDIR/idle-$i.log 2>&1 && echo "$i pass" || echo "$i FAIL"; done
# under load: two busy-loop processes per CPU, started and killed by the same command, around 30 runs in a row
node -e "const {spawn}=require('node:child_process');const n=require('node:os').cpus().length*2;const b=[];for(let i=0;i<n;i++)b.push(spawn(process.execPath,['-e','for(;;){}'],{stdio:'ignore'}));const r=require('node:child_process').spawnSync('bash',['-c','for i in \$(seq 1 30); do timeout 300 pnpm --dir apps/runner exec vitest run test/graph-offthread.test.ts >/dev/null 2>&1 && echo \$i pass || echo \$i FAIL; done'],{stdio:'inherit'});b.forEach(p=>p.kill('SIGKILL'));"
```

Before the change, the idle loop on this workstation fails about half the runs. The regression test above fails
every time.

Check that the test catches a broken product (test plan step 3). Temporarily break one thing at a time, then put it
back. For example:
- make `GraphService.runQueued` delete the old graph or drop the loaded index on failure: the `toEqual(before)` check
  fails;
- put back the old send-callback `finish`: the new regression test fails.
