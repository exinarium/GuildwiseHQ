# GWP-700: the limit of an end-to-end test follows its own waits

Status: design. Test-only change in `e2e/` (GuildwiseHQ, branch `development`). Depends on GWP-691.

## Note on sources

The read-only design checkout named for this shift
(`worktrees/GWP-bbaf3271/GWP-700-design`) was not on disk, so I could not read
`e2e/support/db.ts` or the local helpers line by line. This design is based on:

- the card, the planner's handoff (it describes `waitFor` in `e2e/support/db.ts`
  lines 28-42: a deadline loop on `Date.now()`, default 60 s, 200 ms poll) and the
  planner's list of files with their own poll loops;
- the code graph (172 importers of `e2e/support/db.ts`, including `e2e/support/vault.ts`,
  `e2e/combined/support/flow.ts` and `e2e/combined/support/host.ts`);
- the ledger (e2e/support unit tests run as "e2e/support node unit tests"; the
  post-shift guard refuses builder edits under `e2e/**`, decisions 9b9d0ba6 and c823d222);
- Playwright's documented `testInfo.setTimeout()` behaviour (version 1.65 in the
  sibling repository).

The implementer must check every file-level statement below against the real code
before changing it. Where the code differs, the mechanism stays the same and
only the call sites change.

## The question

103 tests (GWP-691 report) have waits whose limits add up to more than the
120 s test limit. On a busy machine, a test like this hits the Playwright test
timeout in the middle of a wait that would still have succeeded. GWP-668 and
GWP-691 each fixed one test by hand. This card fixes it once, centrally: every
wait extends the running test's limit by the time it really waited. Each wait
keeps its own limit and message, and an overall cap applies (15 min).

## Findings

1. **Playwright supports changing the limit mid-test.** `test.info().setTimeout(ms)`
   changes the timeout of the *currently running* test (or hook) and re-arms the
   timer. The new deadline is the slot start plus the new timeout, minus the time
   already used. `testInfo.timeout === 0` means "no timeout" (`--timeout=0`,
   debug runs). Calling `test.info()` outside a running test (global setup, worker
   fixtures, plain node scripts, unit tests) throws. That gives a clean way to detect
   "no running test" with try/catch.
2. **Extending only after a wait finishes is not enough.** If a test has used
   50 s and then starts a 100 s wait, the test deadline (120 s) passes while that
   wait is still within its own limit. The test then fails with the Playwright
   test-timeout message, which is the bug. So the limit has to be extended **when
   the wait starts**, by the wait's own maximum, and **settled** when the wait ends,
   so that the net extension is the time actually waited. This approach is
   called "reserve and settle" below.
3. **Waits nest and overlap.** A local helper may call `waitFor`, the callback of
   `waitFor` may call another `waitFor`, and specs use `Promise.all` over waits.
   Adding each wait's time separately would count the same seconds twice. The
   extension must be the length of the *union* of the wait intervals. One
   "wait window" per running test does that: it opens when the first wait starts and
   settles when the last overlapping wait ends.
4. **Module state can outlive a test.** A wait that is not awaited can keep polling
   after its test ended. The state must be keyed by the test's `TestInfo` object
   (a `WeakMap`), so a stale wait can never change the next test's limit.
5. **The 103 count probably includes inline Playwright waits.** Some of the
   over-budget tests likely add up `expect(...).toX({ timeout })` / `expect.poll`
   / `page.waitFor*` limits written directly in spec bodies. This card covers
   `waitFor` and the *helpers* that poll (requirement 2). Inline Playwright waits
   in spec bodies are not wrapped, because that would mean editing specs one by
   one, which the card forbids. Helpers that wrap `expect.poll` can use the same
   function. See Risks.

## Options compared

| Option | Verdict |
|---|---|
| A. Raise the global `timeout` in the configs | Forbidden by the card. Also hides real hangs. |
| B. Per-test `test.setTimeout` / `test.slow` in the 103 tests (what GWP-668/691 did) | Forbidden (not central). Also drifts again whenever a wait is added. |
| C. Extend after each wait by its elapsed time | Simple, but wrong: a wait that crosses the old deadline is still killed by the test timeout (finding 2). |
| D. Auto fixture that sets a large timeout and lets each wait police itself | Breaks "time outside waits counts as now": a hanging page action would run until the big limit. |
| **E. Reserve and settle, one window per test, capped (recommended)** | Each wait is covered for its whole own limit while it runs, the net extension equals the real waited time, nothing is double counted, and it does nothing outside a test. |

## Design

### New file `e2e/support/wait-budget.ts`

One shared function plus the cap constant. Nothing else in e2e changes limits.

```ts
import { test } from '@playwright/test';

/** Upper limit for the whole test once waits have extended it (GWP-700). */
export const TEST_TIMEOUT_CAP_MS = 15 * 60_000;

/** Head room so that a wait's own limit always fires before the test limit. */
export const WAIT_GRACE_MS = 5_000;

/** The part of Playwright's TestInfo used here (a fake in unit tests). */
export interface TimeoutTarget {
  readonly timeout: number;
  setTimeout(timeout: number): void;
}

export interface WaitBudgetOptions {
  /** Running test, or undefined when no test is running. */
  target?: () => TimeoutTarget | undefined;
  now?: () => number;
  capMs?: number;
  graceMs?: number;
}

function runningTest(): TimeoutTarget | undefined {
  try {
    return test.info();
  } catch {
    return undefined; // global setup, worker fixture, plain script, unit test
  }
}

interface WaitWindow {
  base: number;      // test timeout when the window opened
  openedAt: number;  // clock when the window opened
  active: number;    // overlapping waits still running
  reserved: number;  // extension currently applied, measured from openedAt
}

export function createWaitBudget(options: WaitBudgetOptions = {}) {
  const target = options.target ?? runningTest;
  const now = options.now ?? Date.now;
  const cap = options.capMs ?? TEST_TIMEOUT_CAP_MS;
  const grace = options.graceMs ?? WAIT_GRACE_MS;
  const windows = new WeakMap<TimeoutTarget, WaitWindow>();

  // Never above the cap, and never lower than the limit the test already had.
  const capped = (w: WaitWindow, value: number) => Math.min(value, Math.max(cap, w.base));

  return async function withWaitBudget<T>(limitMs: number, wait: () => Promise<T>): Promise<T> {
    const info = target();
    if (!info || info.timeout === 0 || !Number.isFinite(limitMs) || limitMs <= 0) return wait();
    const startedAt = now();
    let w = windows.get(info);
    if (!w) {
      w = { base: info.timeout, openedAt: startedAt, active: 0, reserved: 0 };
      windows.set(info, w);
    }
    w.active += 1;
    // Reserve: the test may run until this wait's own limit (+ grace) has passed.
    const horizon = startedAt - w.openedAt + limitMs + grace;
    if (horizon > w.reserved) {
      w.reserved = horizon;
      info.setTimeout(capped(w, w.base + horizon));
    }
    try {
      return await wait();
    } finally {
      w.active -= 1;
      if (w.active === 0) {
        windows.delete(info);
        // Settle: keep only the time really spent waiting.
        info.setTimeout(capped(w, w.base + (now() - w.openedAt)));
      }
    }
  };
}

/** Extends the running test's limit by the time `wait` really takes. */
export const withWaitBudget = createWaitBudget();
```

Properties (they map to the requirements):

- **Own limit and message stay** (req. 3): `withWaitBudget` never changes `limitMs`
  and never catches the wait's error. It only moves the *test* deadline. During
  the wait the test deadline is at least the wait's own deadline + grace, so a wait
  that never finishes rejects with its own message first.
- **Only waited time is added** (req. 1): after the window closes, the limit is
  `base + (window length)`. Code, page actions and assertions between waits do not
  extend anything. Overlapping and nested waits are counted once (union).
- **Cap** (req. 4): `TEST_TIMEOUT_CAP_MS` is the one named constant. An extension
  never goes past `max(cap, base)`, so a test that set its own higher limit is not
  shortened. When the cap clips, the test fails with Playwright's normal
  timeout at the cap (AC3).
- **No test running** (req. 5): `test.info()` throws → `wait()` runs unchanged.
  The same applies to `timeout === 0` (no limit) and to waits without a finite limit.
- **Configs untouched** (req. 6): nothing reads or writes the configs. The
  extension is relative to whatever limit the test has (config, `test.slow()`,
  GWP-668/691's `test.setTimeout`), so it works for all five configs.
- `base` is read once when the window opens and not re-read at settle. In
  `beforeAll`/`afterAll` hooks `testInfo.timeout` reports the test slot while
  `setTimeout` changes the hook slot. These are equal unless a hook set its own
  limit, and reading once keeps it consistent.

### `e2e/support/db.ts` (`waitFor`)

Keep the signature, the default (60 s), the 200 ms poll and the error message
exactly as they are. Wrap the existing loop:

```ts
import { withWaitBudget } from './wait-budget';

export async function waitFor<T>(fn: ..., timeoutMs = 60_000, /* existing params */): Promise<T> {
  return withWaitBudget(timeoutMs, () => pollUntil(fn, timeoutMs /*, existing params */));
}

/** The previous waitFor body, unchanged (own deadline, own message). */
export async function pollUntil<T>(...) { /* existing loop moved here verbatim */ }
```

Exporting the unchanged loop as `pollUntil` lets the unit test run the real loop
under a fake test. If the real `waitFor` takes an options object instead of
positional arguments, keep that shape. The only rule is that the limit given to
`withWaitBudget` is the same value the loop uses as its deadline.

All 172 importers keep calling `waitFor` unchanged. `vault.ts`, `combined/support/flow.ts`
and `combined/support/host.ts` get the extension automatically.

### Local wait helpers (requirement 2)

Rule for each helper that polls with its own deadline and does not call `waitFor`:
wrap the helper's loop in `withWaitBudget(<its own limit>, () => <loop>)`, with
no other change. Do not rewrite helpers onto `waitFor` unless the behaviour is
identical, because the messages must stay the same. A helper that already calls
`waitFor` needs nothing.

Leave a helper out, and name it in the PR with the reason, when:

- it only runs outside a test (global setups `e2e/global-setup.ts`,
  `guide-global-setup.ts`, `hosted-global-setup.ts`, worker-scoped fixtures,
  stand-alone scripts such as `e2e/video/seed-history.ts` if it runs under tsx).
  The function would be a no-op there anyway;
- it has **no own limit** (it relies on the test timeout to stop). Wrapping it would
  let a hang run until the cap;
- it is a fixed sleep (`setTimeout(r, n)` without a condition). That is not a wait
  for a condition;
- it is in a unit test (`e2e/support/server-clock.test.ts`, `*.test.ts`).

Candidates from the planner (verify each; expected default in brackets):

| File | Expected |
|---|---|
| `e2e/support/runner.ts`, `mail.ts`, `ci-script-host.ts` | wrap the bounded poll loops |
| `e2e/combined/support/gates.ts`, `server-control.ts`, `scenario-adapter.ts` | wrap bounded loops. Server start in worker fixtures is a no-op |
| `e2e/combined/specs/b-approvals.spec.ts` | wrap the local helper only, not inline expects |
| `e2e/tests/` journey-waits, owner-word, team, storage, storage-direct, devops, devops-codex-refused, safety-choice, approval-passkey, ada-api-messages, toolbox, phases, public-api-*, merge-check-queue, involvement-setup, interests, org-webhooks | wrap file-local poll helpers. Leave inline `expect` timeouts alone |
| `e2e/video/harness.ts`, `integrations.spec.ts` | wrap if they run inside a test |
| `e2e/video/seed-history.ts`, global setups | leave out (no running test) |
| `e2e/support/server-clock.test.ts` | leave out (unit test) |

Find the full set with `rg -n "Date.now\(\)|deadline|setTimeout\(" e2e --glob '!**/node_modules/**'`
and classify every hit. The PR lists each helper as "moved" or "left out: reason"
(last acceptance criterion).

### Unit tests: new `e2e/support/wait-budget.test.ts`

Use the same runner, import style and script as `e2e/support/playwright-config.test.ts`
(the ledger calls them the e2e/support node unit tests; check `e2e/package.json`).
Use a fake test that behaves like Playwright's timer:

```ts
function fakeTest(timeout: number, clock: () => number) {
  const start = clock();
  return {
    timeout,
    setTimeout(ms: number) { this.timeout = ms; },
    timedOut() { return this.timeout !== 0 && clock() - start > this.timeout; },
  };
}
```

Use a fake clock (`let t = 0; now: () => t`, waits advance `t`) for the
arithmetic cases, and real short times with the real `pollUntil` loop for the
message cases.

| Test | Acceptance criterion |
|---|---|
| Limit 1200, two waits of 1000 each (fake clock, grace 50): `timedOut()` is false after each wait and at the end, and the final limit is 1200 + 2000. Negative control: without the budget the same timeline is timed out at 2000. | AC1 |
| Limit 400, `withWaitBudget(300, () => pollUntil(() => false, 300, …))` with real time: rejects with **the loop's own message**. At rejection `timedOut()` is false, so Playwright's timeout had not fired. Afterwards the limit is about 400 + 300. | AC2 |
| Scaled cap 3000, limit 1200, three waits of 1000: the limit never exceeds 3000 and `timedOut()` is true at t = 3001. A test whose own limit is already above the cap is never lowered. | AC3 |
| Limit 1200: advance the clock 500 between two waits of 300; the final limit is 1200 + 600, not + 1100. | AC4 |
| `target: () => undefined`: `withWaitBudget` returns the wait's value and rethrows its error unchanged, and `setTimeout` is never called. Also call the real `waitFor` from db.ts in the unit runner (no Playwright test running): it resolves and fails exactly as before, with no throw from `test.info()`. | AC5 |
| Extras: nested waits and `Promise.all` of two waits count the union once; `timeout === 0` is never touched; a window left open on test A never changes test B's limit. | regression |

### Docs

Add a short section to `e2e/README.md`: "A test's limit follows its waits". Cover
`withWaitBudget`, `TEST_TIMEOUT_CAP_MS`, the rule that new poll helpers must
use it, and that inline `expect` timeouts are not covered.

## Acceptance criteria mapped

| AC | Where it is met |
|---|---|
| Two 100 s waits pass under 120 s (scaled) | reserve and settle in `wait-budget.ts`; unit test AC1 |
| Never-ending wait fails with its own message | reserve ≥ own limit + grace; unit test AC2 |
| Cap holds | `capped()` + `TEST_TIMEOUT_CAP_MS`; unit test AC3 |
| Time outside waits not added | settle to the window length; unit test AC4 |
| Outside a running test unchanged | try/catch around `test.info()`; unit test AC5 |
| dependency-kind:276, outbox:185, intake:302 pass under load | run on devbox after the change; attach the output (find them by name, the line numbers may move after GWP-691) |
| No config timeout/retries change, no assertion removed, no retry | diff touches only `e2e/support/wait-budget*.ts`, `db.ts`, helper wrappers and README |
| PR lists moved / left-out helpers | table from the classification above |

Test plan item 4 (sanity under the real runner): add a throwaway spec (not committed)
with `test.setTimeout(1200)` and two `waitFor(..., 1000)` that succeed after about
1 s each, plus one `waitFor(() => false, 500)`. The first must pass and the second
must fail with the waitFor message. This proves that Playwright honours the
mid-test `setTimeout`, which the fake-target unit tests cannot prove.

## Risks

- **Inline Playwright waits are not covered** (finding 5). After the change,
  report on the card roughly how many of the 103 still exceed 120 s only because
  of inline `expect`/`expect.poll`/`page.waitFor*` timeouts. If many remain, file a
  backlog suggestion (for example a lint rule or a shared `expectWithin` helper),
  not part of this card.
- **A hung non-wait action running alongside a wait** (`Promise.all` of a page action
  and a `waitFor`) can run until the wait's reserve ends. This is bounded by
  that wait's limit + grace. After settle the test fails normally.
- **Importing `@playwright/test` in `db.ts`.** This is fine for specs, setups and the
  node unit runner. If a stand-alone script imports `db.ts` and resolves a second
  copy of Playwright, switch `runningTest()` to a lazy `require` inside the try.
  The behaviour stays the same.
- **Sum-of-waits tests now run longer before failing** when a step is really slow
  (up to 15 min). That is the intent, and each wait still fails at its own limit.

## Assumptions about unlanded dependencies (GWP-691)

1. GWP-691 does not change `waitFor`'s signature, default or message (its design
   found no hang in the helpers). If it does, wrap the new body the same way.
2. GWP-691 adds `test.setTimeout(330_000)` to the split intake tests and `test.step`
   wrappers. The extension adds on top of whatever limit a test has, so those hand
   fixes stay and still work. They are not removed here.
3. GWP-691 changes `e2e/playwright.config.ts` project dependencies and
   `e2e/support/playwright-config.test.ts`. This card touches neither (its tests
   are a new file), so there is no conflict.
4. GWP-691 does not add its own limit-extending helper. If it does, merge it into
   `wait-budget.ts` so that only one mechanism exists.
5. The three named tests (`dependency-kind.spec.ts:276`, `outbox.spec.ts:185`,
   `intake.spec.ts:302`) are in the GWP-691 list. Line numbers may shift after the
   split, so identify them by test name.

## Who builds it

Every file is under `e2e/**`. The ledger confirms that the guard refuses builder edits
there (9b9d0ba6, c823d222), so this is handed off as tests-only and the tester
builds it.
