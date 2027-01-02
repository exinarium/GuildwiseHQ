# GWP-506: runner tests and handoff checks, three small fixes

Repository: GuildwiseHQ, target branch `development`. Areas: `apps/runner` (tests and `src/checks/run.ts`). No change to
`packages/shared`, `apps/web` or `apps/server`.

## The question

1. Why does the tree-pins case in `apps/runner/test/devops-box-runner-built.test.ts` fail when vitest is started from a
   shell that has `AOM_SHIFT_*` set, and how do we isolate it?
2. Why does the `pr-review-run.test.ts` timeout case fail under load, and how do we make it robust without weakening
   what it proves?
3. How do parallel unit runs that time out together overrun the timeout retry allowance (GWP-454 + GWP-119), and how
   do we reserve the allowance and keep the handoff text truthful?

## Findings

### 1. Tree pins: the write guard reads the caller's environment

Reproduced in a shift shell (`AOM_SHIFT_ID` and `AOM_SHIFT_ENV_FILE` are set):

```
FAIL devops-box-runner-built.test.ts > nothing box-writable runs unboxed: tree pins and the tool box >
     a pinned tool folder stays on PATH only while unchanged; ...
Error: the local approval settings are never written from an agent session
 ❯ assertNotAgentSession src/policy/integrity.ts:137
 ❯ TreePins.write src/box/tool-box.ts:347
 ❯ TreePins.pin src/box/tool-box.ts:577
 ❯ test/devops-box-runner-built.test.ts:659
```

- `TreePins.write()` (`src/box/tool-box.ts:346-347`) calls `assertNotAgentSession()` with its default argument
  `process.env`; that guard throws when `AOM_SHIFT_TOKEN` or `AOM_SHIFT_ID` is set (`src/policy/integrity.ts:135-138`).
  This is a deliberate security guard (pins are written by the owner, never from an agent session) and must stay.
- The failing case is the tree-pins test at `devops-box-runner-built.test.ts:646` (`pins.pin([], [bin])` at line 659).
  The planning note pointed at lines 625-641 (`ownerBoxEnv` with `AOM_SHIFT_ID: 's'`): that case passes its own env
  object explicitly and does not read the shell; it is not the cause.
- `src/box/launch.ts` and `src/box/config-dir.ts` read no `AOM_SHIFT_*`.
- The repository already has a convention for exactly this: `tool-pin-lib.test.ts:59-75` (save/clear/restore),
  `runner-pdf-repair.test.ts:205-209` and `toolchain-playwright-markers.test.ts:146-150`:
  ```ts
  beforeEach(() => {
    vi.stubEnv('AOM_SHIFT_TOKEN', '');
    vi.stubEnv('AOM_SHIFT_ID', '');
  });
  afterEach(() => vi.unstubAllEnvs());
  ```
  `vi.unstubAllEnvs()` restores the exact earlier values (or absence), so nothing leaks to later tests in the worker.
- Other failures of this file in a shift shell are sandbox limits, not `AOM_SHIFT_*`: `listen EPERM` on a unix socket
  (S10 proxy, rebinding) and `/bin/true belongs to another user` (S12, uid mapping in the sandbox). They are out of
  scope; they pass on CI and on the workstation.

### 2. pr-review-run: real git processes run on the 50 ms clock before the reviewer starts

Reproduced in this shell: `AC2 > a session that never ends is stopped and the run answers timeout (review phase)`
fails; the run answers `{ outcome: 'timeout', phase: 'checkout' }` instead of `phase: 'review'`.

- `runPrReview` (`src/review/run.ts:249-583`) arms one timer for the whole run at `payload.timeoutMs`
  (`run.ts:550-556`). That is intended production behaviour (a hanging checkout must also time out, see the test at
  `pr-review-run.test.ts:360`) and must not change.
- The `phase` flips from `checkout` to `review` only right before `startChat` (`run.ts:424`). Between `t0` and that
  point the test fixture (`pr-review-run.test.ts:131-161`) stubs `heads`, `prepare`, `dispose` and `diff`, but NOT
  `numstat`, `guide`, `houseRules` and `changedPaths`. Their defaults spawn real `git` processes in the fake checkout
  (`gitNumstat`, `readGuide` = `git ls-tree`/`cat-file`, `readHouseRules`, `gitChangedPaths`, `run.ts:595-735`), plus
  real `mkdir`/`writeFile`. Four sequential-ish process spawns easily exceed 50 ms under load or in a sandbox.
  `git()` also has `setTimeout`-based lock retries (`src/git/git.ts:243,247`).
- The other two AC2 cases are not at real risk: the hanging-checkout case (line 360) times out while `prepare` waits on
  a gate (instant `heads`), and the post-limit case (line 379) answers `timeout` whatever the setup time. They are
  still worth moving to the same deterministic clock for consistency (optional for the second; see design).

### 3. Handoff timeout retry: the allowance is checked, then claimed after two awaits

`runHandoffChecks` (`src/checks/run.ts`), inside `runJob`:

```ts
// run.ts:871
let extraMs = 0;
...
// run.ts:1005-1027
const retryMin = timeoutRetryMin(job.timeoutMin);
const grantMs = Math.min(retryMin * minuteMs, i.timeoutRetry.allowanceMs - extraMs);   // check
if (grantMs < ownMs) { retryNote = '; not retried: ...'; }
else if (!(await reapGroup(cap.pid))) { ... }          // await #1 (kills the group, polls until gone)
else if (!i.signal?.aborted) {
  l2 = await i.launch(...);                            // await #2
  extraMs += grantMs;                                  // claim
  group.budget += grantMs;
  i.timeoutRetry.onRetry?.({ ..., retryMs: grantMs });
```

- Unit jobs run through `runScheduled(..., limit = concurrency)` (`run.ts:1187-1235`, GWP-119). When N units time out
  at about the same moment, each computes `grantMs` against the same `extraMs` while the others sit in `reapGroup` /
  `launch`. All N get a full grant; the sum can reach N x `retryMin` and exceed `allowanceMs`. The supervisor then grows
  the in-flight deadline by each `retryMs` (`src/shifts/supervisor.ts:6510-6516`), so the handoff can take longer than
  "the budget again" that GWP-454 promised.
- Text: the per-row texts are already tied to what ran (`retryLimitMin` is set only for a retry that started;
  `timedOutText` says "retried with ... timed out again" only with `firstMin`). Two weak spots:
  - The denied note says "the timeout retries of this handoff already added N minutes" computed from `extraMs`, which
    excludes in-flight claims (with parallel units it can say "0 minutes" while other retries are being started).
  - The one-line handoff summary (`bits`, `run.ts:1286-1301`) renders a denied unit as `unit tests "u" not finished
    (no failures)` / `x timeout`: it never says that the run was not retried, so the reader cannot tell it from a run
    that was retried and timed out again.
  - `retryText` ("Timeout retries added up to N min ...", `run.ts:1302-1305`) uses `extraMs`; with the race N can be
    larger than the handoff budget.
- Schema (`packages/shared/src/cards/lean-v6.ts:184-194`): `timeoutRetry.retryLimitMin` absent already means "not run
  again". No schema change is needed, so cached results and stored evidence parse as before. The per-job cache
  (`i.cache`) never stores `timeout`/`error` rows (`run.ts:1181`); a passed-on-retry row renders exactly as today.

## Options compared

### Item 1

| Option | Pros | Cons |
| --- | --- | --- |
| A. Test stubs `AOM_SHIFT_TOKEN`/`AOM_SHIFT_ID` to `''` in `beforeEach` of the tree-pins `describe`, `vi.unstubAllEnvs()` in `afterEach` | Matches three sibling tests; no product change; `unstubAllEnvs` restores exactly | Must name the keys the guard reads |
| B. Inject `env` into `TreePins` (option `env?: NodeJS.ProcessEnv` passed to `assertNotAgentSession`) | Test reads no env at all | Touches a security guard's call site; a mistaken wiring in production could bypass it; no other store does this |

Recommendation: **A**.

### Item 2

| Option | Pros | Cons |
| --- | --- | --- |
| A. Stub the remaining git-backed deps in the fixture only | Small | Still a race between real fs I/O and a real 50 ms timer; not deterministic |
| B. A: plus fake `setTimeout`/`clearTimeout` in the AC2 cases; the test advances the clock only after the reviewer started | Deterministic; still proves the exact 50 ms limit; no product change | Must keep fake timers away from real I/O (they are: see below) |
| C. Product seam `deps.setTimer` | Fully deterministic | New production surface for a test; not needed |
| D. Start the production timer at reviewer start | — | Weakens the product (hanging checkout no longer times out); forbidden |

Recommendation: **B** (with C as a fallback only if B shows a hidden timer on the path).

### Item 3

| Option | Pros | Cons |
| --- | --- | --- |
| A. Claim the share synchronously (same tick as the check), refund it if the retry does not start | Cheap, no lock, no deadlock (single-threaded JS), parallel runs kept | Needs a separate counter so the deadline (`extraMs`) only counts started retries |
| B. A mutex/queue around the retry decision | Obvious | Serialises retries; adds await chains; overkill |
| C. Serialise unit runs | — | Forbidden (keeps GWP-119) |

Recommendation: **A**.

## Design

### 1. Tree-pins test isolation (test only)

File: `apps/runner/test/devops-box-runner-built.test.ts`.

- Import `beforeEach`, `afterEach`, `vi` from `vitest` (line 18 imports `afterAll, describe, expect, it` today).
- In `describe('nothing box-writable runs unboxed: tree pins and the tool box', ...)` (line 645) add:
  ```ts
  // pins are written by the owner at the terminal: the caller's shift variables must not change the result
  beforeEach(() => {
    vi.stubEnv('AOM_SHIFT_TOKEN', '');
    vi.stubEnv('AOM_SHIFT_ID', '');
  });
  afterEach(() => vi.unstubAllEnvs());
  ```
  `''` is falsy for the guard (`env.AOM_SHIFT_TOKEN || env.AOM_SHIFT_ID`), same as the sibling tests. Stub
  `AOM_SHIFT_ENV_FILE` to `''` too if the builder finds any reader on the path (none today).
- Leak check (AC2): add one small case in the same file (outside that `describe`, after it) that records the
  `AOM_SHIFT_TOKEN`/`AOM_SHIFT_ID` values captured at module load (`const callerShift = { ... }` at the top) and
  asserts `process.env` holds the same values (or absence) after the tree-pins block ran. Vitest runs cases of a file in
  order, so this proves the stubs were undone.
- Do not touch `TreePins` or `assertNotAgentSession`.

### 2. pr-review-run timeout cases (test only)

File: `apps/runner/test/pr-review-run.test.ts`.

a. Fixture (`beforeEach`, lines 131-161): add stubs so no process is spawned before the reviewer starts (this also
   speeds up the whole file):
   ```ts
   numstat: async () => '1\t1\tsrc/a.ts\n2\t0\tsrc/new.ts\n',
   guide: async () => ({ file: null, reason: 'missing' }),   // use a valid GuideSource variant; check the type
   houseRules: async () => null,
   changedPaths: async () => ['src/a.ts', 'src/new.ts'],
   ```
   Check first that no other test in the file relies on the real defaults (e.g. a test that asserts the "could not
   count the changed lines" log, or numstat-based caps). Where one does, that test sets its own dep, or the stub goes
   into the AC2 `describe` only. The REVIEW.md tests (`gives the reviewer REVIEW.md`, line 304) write a real file and
   may rely on `readHouseRules`: keep the default `houseRules` there (i.e. put the `houseRules` stub in the AC2 block if
   needed).
b. Add a `started` signal to the fixture: `startChat` resolves a promise (e.g. `fx.started`) on its first call.
c. AC2 case "a session that never ends ... (review phase)": use fake timers for `setTimeout`/`clearTimeout` only,
   advance the clock only once the reviewer started:
   ```ts
   vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
   try {
     const p = runPrReview(fx.deps, payload({ timeoutMs: 50 }));
     await fx.started;                       // setup and checkout took real time: the fake clock did not move
     await vi.advanceTimersByTimeAsync(49);
     expect(fx.stops).toEqual([]);           // not stopped before the limit
     await vi.advanceTimersByTimeAsync(1);
     const out = await p;
     expect(out).toMatchObject({ outcome: 'timeout', phase: 'review' });
     expect(fx.stops).toEqual(['pr_review.timeout']);
     expect(fx.disposed).toHaveLength(1);
   } finally {
     vi.useRealTimers();
   }
   ```
   Why it works: nothing on the path between `runPrReview` and the end of `settled` uses `setTimeout` once the git deps
   are stubbed (`readSession` has none; `cleanAgentTmp`/`wipeAgent` in `src/sandbox/sandbox.ts` have none). After the
   limit fires, `session.stop` ends the scripted events, `work` settles on its own, and the fake grace timer is never
   needed. `Date` stays real (not in `toFake`), so `durationMs` is still measured.
   Negative check (do locally, do not commit): comment out the timer body in `run.ts:551-555`; the case must then fail
   (`p` never settles: wrap the final await in a race with a real 2 s guard captured before `useFakeTimers`, or rely on
   the test timeout).
d. Slow checkout (AC3): a second case with the same shape whose `prepare` first waits a real 500 ms (use a
   `realSetTimeout` captured at module scope before any fake timers, i.e. `const realSetTimeout = globalThis.setTimeout`)
   and then returns the normal run. It must answer `timeout` in phase `review`. This proves a slow checkout no longer
   eats the reviewer's limit in the test.
e. "a finding the model produced after the limit is not returned" (line 379, 40 ms): move to the same pattern (the
   script's 120 ms `setTimeout` is then fake too and never fires before the 40 ms advance). Optional but recommended.
f. "a checkout that hangs" (line 360): leave on real timers (heads is instant; post-release work is microtasks only).
   If the builder wants extra safety, replace the trailing `setTimeout(r, 50)` with
   `await vi.waitFor(() => expect(fx.disposed).toHaveLength(1))`.
- `runPrReview` and `PrReviewRunDeps` do not change.

### 3. Reserve the timeout retry allowance (product + tests)

File: `apps/runner/src/checks/run.ts`.

Data model (closure variables next to `extraMs`, line 871):

```ts
/**
 * The share of the timeout retry allowance claimed so far (ms). A retry claims its share in the same tick as the
 * allowance check, before any await, so unit runs that time out together never claim the same share; a retry that does
 * not start gives it back.
 */
let reservedMs = 0;
/** What the timeout retries that really started added to the handoff deadline (ms). */
let extraMs = 0;
```

Invariant: `sum(grants of started retries) <= reservedMs <= allowanceMs` at all times.

`runJob` retry block (replaces lines 1005-1050; same structure):

```ts
const retryMin = timeoutRetryMin(job.timeoutMin);
const grantMs = Math.min(retryMin * minuteMs, i.timeoutRetry.allowanceMs - reservedMs);
timeoutRetry = { firstLimitMin: job.timeoutMin, firstDurationMs: durationMs };
if (grantMs < ownMs) {
  retryNote = `; not retried: the timeout retries of this handoff already added ${plural(Math.ceil(reservedMs / 60_000), 'minute')}`;
} else {
  reservedMs += grantMs; // claimed now: no await between the check above and this line
  let started = false;
  try {
    if (!(await reapGroup(cap.pid))) {
      retryNote = "; not retried: the first run's processes did not stop";
    } else if (!i.signal?.aborted) {
      let l2: CheckLaunch;
      try {
        l2 = await i.launch(...);
      } catch (err) {
        return fail('error', `... (the timeout retry could not start)`, durationMs);
      }
      started = true;
      extraMs += grantMs;
      group.budget += grantMs;
      ... // onRetry, attempt(l2, grantMs, '-retry'), retryNote as today
    }
  } finally {
    if (!started) reservedMs -= grantMs; // the share goes back
  }
}
```

Notes for the builder:
- Keep the check and `reservedMs += grantMs` in one synchronous block; do not move any `await` between them.
- `retryMin`, `grantMs >= ownMs` rule, `retryLimitMin` formula, `timeoutRetryMin` and `allowanceMs` are unchanged
  (GWP-454 constraints). A partial grant (between `ownMs` and `retryMin`) still works as today.
- `extraMs` keeps its two existing uses (units' budget after the checks group, `run.ts:1228-1229`, and `retryText`),
  now meaning "started retries" only. With the fix it can never exceed the allowance.
- No lock, no queue: JS runs one callback at a time, so the claim is atomic; nothing waits on the counter, so nothing
  can deadlock when every unit times out.
- The denied note keeps its existing wording (so `check-timeout-retry.test.ts:216-227` stays unchanged) but counts
  `reservedMs`, i.e. includes retries being started by parallel units, so it never says "0 minutes" while others hold
  the allowance.

Handoff summary text (`bits`, `run.ts:1286-1301`): say "not retried" for a row whose retry did not run.

```ts
const notRetried = e.timeoutRetry !== undefined && e.timeoutRetry.retryLimitMin === undefined;
...
: e.unfinished === 'not_run' ? `${n} not run (deadline reached)`
: e.unfinished ? (notRetried ? `${n} timed out (no failures), not retried` : `${n} not finished (no failures)`)
: e.status === 'timeout' && notRetried ? `${n} timed out, not retried`
: `${n} ${e.status}`;
```

- Rows without `timeoutRetry` (no retry option: conflict pre-move, or a timeout not eligible) render exactly as today.
- Rows whose retry ran keep today's text (`passed on retry (...)`, or the summary's "retried with N minutes, timed out
  again"). "retried" therefore appears only for retries that ran.
- `retryText` stays as it is (it uses `extraMs`, started retries only).
- Evidence schema unchanged; cached results and stored rows parse as before.

Callers: `ShiftSupervisor.handoffChecks` (passes `timeoutRetry`, `supervisor.ts:6508-6516`; `onRetry` is now called at
most within the allowance, so `checksInFlight.totalMs` grows by at most the allowance) and
`ShiftSupervisor.conflictPreMoveChecks` (passes no `timeoutRetry`: unaffected). `units.ts` (`handoffUnitRuns`) is not
touched.

Tests (`apps/runner/test/check-timeout-retry.test.ts`, reuse its `run()` helper, `MINUTE = 200`):

1. **Three parallel units time out together.** `units: [unit('u1','sleep 30'), unit('u2','sleep 30'),
   unit('u3','sleep 30')]` (limit 5 min = 1 s, retry 10 min = 2 s), `concurrency: 3`, `suites: []`, allowance
   `3000` ms. Make the race window certain: the test's `launch` delays retry launches (keys matching `/r-/`) by a real
   300-500 ms, so on the old code every unit computes its grant before any claim. Expect:
   - `onRetry` called exactly twice; grants `2000` and `1000` (a partial grant: `retryLimitMin` 5); the sum of
     `retryMs` `<= 3000` (the allowance).
   - Launch keys: exactly two retry keys (`/r-/`), each matching an `onRetry` call (no retry without a share).
   - The third unit's row: `status: 'timeout'`, `timeoutRetry.retryLimitMin` undefined, summary contains
     `not retried`; `r.summary` contains `unit tests "<that unit>" timed out (no failures), not retried`.
   - `r.summary` mentions a retry only for the two units that ran (e.g. count `not retried` = 1, and the two others
     show "retried with" in their evidence summary).
   - On the old code this test fails (three grants of 2000 ms). Confirm this once locally before committing the fix.
   Which unit is denied depends on scheduling: assert on counts and on "the denied one", not on a fixed name.
2. **Single unit timeout still gets its one retry** (GWP-454 regression, unit kind with `concurrency: 3` and two other
   passing units): `onRetry` once with `retryMs: 2000`, row `retryLimitMin: 10`.
3. **A retry that cannot start gives its share back** (optional, recommended): two units time out; the first's retry
   launch throws; with an allowance of exactly one full grant (2000 ms), the second unit still gets its retry.
   (Order: let the throwing one be the first to claim, e.g. by giving it a shorter limit.) If ordering cannot be made
   reliable, skip this case and note it.
4. Existing cases in `check-timeout-retry.test.ts` and `packages/shared/test/timeout-retry.test.ts` must pass unchanged.

Expected runtime of the new parallel case: about 1 s + 0.5 s + 2 s; fine within the 30 s test timeout.

## Acceptance criteria mapping

| AC | Design |
| --- | --- |
| Tree-pins passes in a clean shell and with bogus `AOM_SHIFT_*` exported | 1: `vi.stubEnv` of both keys the guard reads, in the tree-pins `describe` |
| Tree-pins leaves `process.env` as found | 1: `vi.unstubAllEnvs()` in `afterEach` + the leak-check case |
| pr-review-run timeout case passes with a slow (>= 500 ms) checkout / under load; still fails without enforcement | 2: stubbed git deps, fake `setTimeout` advanced only after `startChat`, 49/50 ms boundary asserted; slow-`prepare` case; local negative check |
| Both tests pass 10 runs in a row under load and in an agent shell | 1 + 2 remove the env and timing dependency (run `vitest run <file>` 10x while the full runner suite runs alongside) |
| New test: >= 3 parallel units time out together; total granted <= allowance; no retry without a reserved share | 3: test 1 (sum of `retryMs`, retry launches == `onRetry` calls) |
| Units without allowance reported "timed out, not retried"; Desk text mentions a retry only where it ran | 3: `bits` wording + per-row `not retried` note; asserted in test 1 |
| Existing single-retry tests pass unchanged | 3: wording of the denied note kept; test 2 adds a unit-kind regression |
| apps/runner + packages/shared suites and typecheck pass | Builder runs both suites and `pnpm -r typecheck` (unit only; no integration suites) |

## Risks

- **Fake timers and hidden timers (item 2).** If any step between `runPrReview` start and `settled` uses `setTimeout`
  (now or later), the fake-timer case hangs. Mitigation: all git-backed deps are stubbed; if a hang shows up, fall back
  to a `deps.setTimer` seam (option C) defaulting to `setTimeout`, documented as a test seam like `graceMs`/`now`.
- **Fixture stubs changing other pr-review tests (item 2).** Some tests may depend on the real `readHouseRules` or the
  numstat log line; scope the stubs per `describe` where needed.
- **Refund path (item 3).** Every non-start path must refund: `reapGroup` false, aborted signal, `launch` throws (the
  early `return fail(...)` inside the `try` is covered by `finally`).
- **Wording change (item 3).** Only rows that carry `timeoutRetry` without `retryLimitMin` change in the one-line
  summary. Search tests for `not finished (no failures)` and `timeout"`-style expectations on `r.summary` for handoffs
  with `timeoutRetry` set; today only `check-timeout-retry.test.ts` sets it, and its expectations stay valid.
- **Flaky ordering in the parallel test (item 3).** Assert counts and sums, not which unit won.

## Out of scope

- The other failures of `devops-box-runner-built.test.ts` inside a sandboxed shell (`listen EPERM` for unix sockets,
  `/bin/true belongs to another user`): sandbox limits, unrelated to `AOM_SHIFT_*`.
- No docs, no web change (the Desk shows the runner's text).
