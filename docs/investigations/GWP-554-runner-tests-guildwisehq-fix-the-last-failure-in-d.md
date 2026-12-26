# GWP-554: the last runner test failure in `devops-request-folders.test.ts`

## The question

CI run 51240314602 (commit 78cc6649f) has one failure in the 'Runner tests' job:
`apps/runner/test/devops-request-folders.test.ts`, test 'start-up removes the old folders and keeps the young; the
periodic sweep applies the same rules'. It expected the log line `devops sweep: removed 1 (agent a1 request <REQ2>
clone 1 MB), freed 1 MB in total` and found nothing. Is the sweep wrong, or the test?

**Answer: the test is wrong. The sweep is correct.** The test stops waiting as soon as the clone folder is gone on disk.
The sweep writes its log line only later, after `rm` has resolved and the sweep has returned. On a loaded machine (the CI
job runs 8715 tests across parallel workers) the test reads the log before the line is written.

## Findings (base `e70fda45d`)

### The sweep matches GWP-158 section 3

- `sweepDevopsFolders` (`apps/runner/src/devops/request-folders.ts:93`) applies the rules from GWP-158: a request
  folder whose newest entry is older than 72 h is removed; inside a younger folder, `clone.removing-*` leftovers are
  removed at any age and `clone/` is removed when its newest entry is older than 24 h; links are unlinked and never
  followed; `inUse(id)` is checked before the agent and again before each removal.
- `Runner.sweepDevops` (`apps/runner/src/runner.ts:3671`) runs one sweep at a time. A call made while a sweep is running
  returns that sweep's promise. It runs `sweepDevopsFolders`, then logs
  `describeRemovals('devops sweep', ...)` when something was removed, then clears `devopsSweeping` in `finally`.
- `Runner.startScratchSweeps` (`runner.ts:3626`) runs `sweepDevops()` at start-up and then on an interval of
  `Math.max(1000, devopsSweepMs ?? 1 h)`. The test's `devopsSweepMs: 100` therefore gives a 1 s period. That is fine
  and intended (the clamp protects production).
- The running-request guard (`devopsAgentInUse`: a shift in progress, a held or handed-over `devops.task`, or a shift
  about to resume) is covered by the 'in use: ...' test in the same file and is not involved in this failure.

Nothing here needs to change. The age rules stay as they are.

### The test races the log line

The failing part of the test (`devops-request-folders.test.ts:297-302`):

```ts
age(young, Date.now() - 30 * HOUR);
await waitUntil(() => !existsSync(join(young, 'clone')), 10_000, 'periodic sweep');
expect(existsSync(join(young, 'note.txt'))).toBe(true);
expect(lines.join('\n')).toMatch(/devops sweep: removed 1 \(agent a1 request <REQ2> clone 1 MB\), freed 1 MB in total/);
```

During the periodic sweep, the steps happen in this order:

1. `removeEntry` → `fs.promises.rm(clone)`. The last `rmdir` runs on a libuv thread-pool thread, so **the folder is gone
   on disk now**.
2. Later, the main thread handles that completion and `rm` resolves. `sweepDevopsFolders` records the removal and goes on
   through the remaining entries and agent folders (more `readdir`/`lstat` round trips through the thread pool), then
   returns.
3. `sweepDevops` writes the `devops sweep: removed 1 ...` line.

`waitUntil` polls `existsSync` from a 25 ms `setTimeout`. When the timer fires between steps 1 and 3, the predicate is
true. The test then resumes in the same microtask turn and asserts on `lines` before step 3 has run. The regex finds
nothing, which is exactly the CI message.

The test already met this race once, at start-up. Commit `74660bf5f` ('Runner test: wait for the start-up devops sweep
before ageing the clone') added `await h.runner.sweepDevops()` after the start-up wait (line 294). The periodic half
of the test never got the same fix.

### Reproduction

- The file alone on the devbox passes 1/1, and the single test passes 10 times out of 10 in a row
  (`pnpm --dir apps/runner exec vitest run test/devops-request-folders.test.ts -t "periodic sweep"`). The window is
  small when the machine is idle.
- I ran a standalone probe outside the repository (inline `node -e`, nothing committed). It copies the shape of the test:
  a 1 MB `clone/.git/pack`, an async `rm` that sets a flag right after it resolves, and a 25 ms `existsSync` poll. The poll
  saw the folder gone **before** the code after `rm` had run in 1 of 300 rounds, with the machine idle. In the real
  sweep the window is wider: after `rm` there are more async filesystem calls before the log line, and in CI the thread
  pool and the CPU are shared with the other test files. This matches a failure that is rare locally and shows up in
  the full CI job.
- I found no sign that the line is never logged. The periodic sweep removes the clone (the `waitUntil` on the clone
  passed in CI, because the failure was in the assertion and not a 'timed out waiting for periodic sweep' error), and
  the code always logs after a removal.

## Options compared

| Option | What | Assessment |
| --- | --- | --- |
| A. Settle the in-flight sweep after the wait | After `waitUntil(clone gone)`, `await h.runner.sweepDevops()`, then the unchanged assertions | **Recommended.** It is deterministic. If the removing sweep is still running, `sweepDevops()` returns its promise, which resolves only after the line is logged. If that sweep has already ended, its line is already in `lines`, and the call starts a new sweep that finds nothing to remove and logs nothing. It is the same pattern the test already uses at line 294 (commit `74660bf5f`). On failure, `toMatch` still prints a clear diff. |
| B. Wait on the log line itself | `waitUntil(() => re.test(lines.join('\n')), 10_000, 'periodic sweep log')`, then the asserts | Also correct, and it does not depend on how `sweepDevops` handles a second call. On a wrong line (for example `removed 2`), though, it fails with 'timed out waiting for periodic sweep log' after 30 s instead of a diff. Acceptable as a fallback. |
| C. Change the sweep (log before `rm` resolves, or per removal) | Product change | Wrong: the sweep is correct. Logging before removal would report removals that may still fail. Rejected. |
| D. Longer timeout, retry, skip | — | Forbidden by the card, and it would not fix the race (the race is in the ordering, not in the timeout). |

## Recommendation and design

The test is wrong. Fix only `apps/runner/test/devops-request-folders.test.ts`. No product code changes.

In the test 'start-up removes the old folders and keeps the young; the periodic sweep applies the same rules', change
the periodic half to:

```ts
// a clone that gets old while the runner runs goes on a later sweep, the folder stays
age(young, Date.now() - 30 * HOUR);
await waitUntil(() => !existsSync(join(young, 'clone')), 10_000, 'periodic sweep');
// the clone is gone before that sweep has returned and logged: let it end (an idle runner starts a fresh sweep that
// finds nothing) before reading the log
await h.runner.sweepDevops();
expect(existsSync(join(young, 'note.txt'))).toBe(true);
expect(lines.join('\n')).toMatch(
  new RegExp(`devops sweep: removed 1 \\(agent a1 request ${REQ2} clone 1 MB\\), freed 1 MB in total`),
);
```

Keep everything else as it is: the regex, the 10 000 ms wait bounds, the 60 s test timeout, the young-folder checks
(`clone/.git/pack` kept after start-up, `note.txt` kept after the periodic sweep), the start-up wait and its
`sweepDevops()` settle.

Optional, same test, if the builder wants an extra check that does not weaken anything: assert that the young request
folder itself still exists (`existsSync(young)`). It is already implied by `note.txt`, so it is not needed.

### Why this does not weaken the test

- The same regex is asserted, with `removed 1`, the agent, the request, `clone 1 MB` and the total.
- No skip, no retry, no longer timeout. The new `await` changes when the line is read, not what is checked.
- The periodic sweep is still what removes the clone. The settling call cannot be the one that removes it: the clone
  is already gone when `waitUntil` returns, so a fresh sweep finds nothing and logs nothing. The asserted line can
  therefore only come from the interval sweep.
- Each sweep starts at most one sweep of its own and never runs at the same time as another (`devopsSweeping`), so the
  line cannot count the start-up removal and the young clone together. The start-up settle at line 294 already ensures
  that.

### Risks

- If `sweepDevops()` stops returning the in-flight promise one day, the settle call would start a second, concurrent
  sweep. That second sweep would find nothing, so the test would still be correct, only less tight. Option B would be
  the fallback then.
- `measure` counts allocated blocks (`st.blocks * 512`). On a compressing filesystem a 1 MB file of zeros could
  measure below 0.5 MB and print `0 MB`. This is not the CI case (ext4 on the GitHub runners, and the message was
  'nothing', not a wrong size), and it is not changed here.

### Running request folder (card test plan item 3)

The sweep is not changed, so no new sweep test is needed (item 3 applies only 'if the sweep changed'). The rule that a
running request's folder is never removed stays covered by the existing tests: 'skips an agent in use, even with old
folders, and checks again before each removal' and 'in use: a shift in progress, a held or handed-over DevOps request,
or a shift about to resume'.

## Files to change

| File | Change |
| --- | --- |
| `apps/runner/test/devops-request-folders.test.ts` | In the periodic half of the test at line 276, add `await h.runner.sweepDevops();` (with a short comment) after the `waitUntil` on the young clone and before the assertions. |

This is a unit test file under `apps/runner/test/`, not an E2E path (`e2e/**`, `tests/e2e/**`, `playwright/**`), so the
builder makes the change.

## Acceptance criteria → design

| Criterion | How it is met |
| --- | --- |
| The test passes and still asserts `devops sweep: removed 1` | The same regex is asserted after the removing sweep has been settled, so the line is always written by then. |
| The assertion is not weakened | No expectation is removed or loosened, no skip, no retry, timeouts unchanged. One `await` is added before the asserts. |
| The hand-off note says which side was wrong | The test was wrong: it waited for the folder to disappear, which happens inside `rm` before the sweep returns and logs, and then read the log at once (a race). The sweep is correct per GWP-158 section 3. |
| 'Runner tests' green, no flakiness | Builder: run the file 20 times in a row (`for i in $(seq 1 20); do timeout 120 pnpm --dir apps/runner exec vitest run test/devops-request-folders.test.ts || break; done`), and if possible also with load (for example several runs at the same time) to exercise the window. The full 'Runner tests' job on `development` is confirmed in CI after the merge. Use the unit job only: no integration or E2E suites. |
