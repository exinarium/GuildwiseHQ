# core-loop AC6 and desk AC3: wait while the cards make progress, not for a fixed time

## Question

Under heavy load on the host, two browser tests time out:

- `e2e/tests/core-loop.spec.ts` AC6 stopped twice in its 90 s wait "both cards reach Test" (load about 60 to 70 on 16 cores).
- `e2e/tests/desk.spec.ts` AC3 stopped the whole sharing chain at load about 107. Its only wait is the 120 s wait
  "both cards reach test".

For each one: is the cause a **race** (the test waits for a state that can come and go before the poll sees it) or
**slowness only** (everything happens in the right order, but later than the fixed window)? And what should the wait
be instead?

## Findings

### What each wait looks for (base commit 24a4b163b)

| Test | Lines | Wait | Condition | Limit |
|---|---|---|---|---|
| core-loop AC6 | 292-297 | `waitFor('both cards reach Test', …)` | `SELECT ref FROM cards WHERE ref = ANY($1) AND stage='test'` returns 2 rows | 90 000 ms |
| desk AC3 | 198-203 | `waitFor('both cards reach test', …)` | the same query | 120 000 ms |

Both are `waitFor` from `e2e/support/db.ts`: `withWaitBudget(limit, pollUntil(...))`. `pollUntil` polls every 200 ms and
fails with `timed out waiting for <what>; last: <json>`. On a timeout, the message shows at most the refs that are
already in `test`. It does not say which card is missing or where that card stopped.

### Can a card pass through `test` before the poll sees it? No.

A race would need a card to enter `test` and leave it again within the 200 ms between two polls. In this chain
(`auth → pairing → core-loop → desk`) no card ever leaves `test`:

- `test` is the tester's stage (`claim_role='tester'`, `apps/server/src/dispatcher/bottleneck.ts` 277, `candidates.ts`
  70). No spec in the chain and no setup file hires a tester. `e2e/global-setup.ts`, `e2e/support/*`, `auth`,
  `pairing`, `core-loop` and `desk` hire only Alan and Grace (builders) and Linus (reviewer) in core-loop AC3. So a card
  in `test` stays queued there.
- `pairing.spec.ts` 59-68 turns integration tests on (`mode: 'local'`). Cards therefore do go to `test` after review
  and do not skip it.
- The tests already rely on this. Core-loop AC5 checks that TOY-1's history ends with `review>test` and nothing after
  it. GWP-924 (AC8) states "it waits in Test, because core-loop hires no tester".
- `bottleneck.ts` 338 skips projects that never hired a tester, so no "hire a tester" action can start in between.
- Neither spec gives A and B a mock script. The stand-in defaults to `ok` for build and review, so no review bounces
  either card back.

So `cards.stage='test'` is a **persistent** state in both tests. Once a card reaches it, every later poll sees it. The
condition itself cannot be missed.

### How much work each window has to hold

A mock shift is: runner start of the session, Node start of the stand-in, `aom card`, three steps of
`AOM_MOCK_STEP_MS=1000` (`e2e/support/runner.ts` 38), handoff, git commit in the worktree, and the server's handoff
processing. On a quiet computer that takes a few seconds. Almost all of it is CPU-bound process start-up, so it grows
about linearly with the load.

- **core-loop AC6**: two builders and one reviewer. The builds run in parallel. Linus then reviews the two cards one
  after the other. Critical path: **3 shifts** plus dispatch.
- **desk AC3**: core-loop AC8 fired one builder, so desk has **one builder** and Linus. (The comment at desk line 10,
  "Alan and Grace … are still hired", is out of date.) Before AC3's cards, the queue can still hold: the
  "Lease expiry" card that core-loop AC7b left requeued in `build` (a build, then a review), and the reviews of AC1's
  "Next card while blocked" and AC2's answered card (AC1 and AC2 wait only until `review`). Reviews are claimed oldest
  first. Critical path: build A, build B, **up to 3 leftover reviews**, review A, review B, so **up to 7 shifts** in a
  120 s window.

At a load of 60 to 70 on 16 cores (about 4 runnable processes per core), 3 shifts no longer fit in 90 s. At a load of
107 (about 7 per core), 7 shifts do not fit in 120 s. This matches the report: both failed only under load and passed
at lower load.

### What could turn slowness into a real hang, and why it does not apply here

- A lost shift (runner reconnect, `runner_lost_shift`) releases the claim and requeues the card. That is a recorded
  transition, so it is progress and not a hang. The next attempt of the stand-in is `ok` again.
- The GWP-924 hang (the second builder replaying `hang`) is fixed on this base (`waitHanging` before the fire in AC8).
  It came from AC8, not AC6. If something like it came back, AC3 of desk would stall, and the new wait below names the
  stuck card instead of only timing out.
- No product code is involved: every step in the windows is the normal dispatcher → runner → stand-in loop. **No
  product race was found.**

### Finding

| Test | Verdict | Evidence |
|---|---|---|
| core-loop AC6 "both cards reach Test" | **slowness only** | the polled state (`stage='test'`) is terminal in this chain (no tester); 3 CPU-bound shifts on the critical path against a fixed 90 s; failed only at load 60-70 |
| desk AC3 "both cards reach test" | **slowness only** | same terminal state; with one builder after core-loop AC8 and leftover reviews from AC1/AC2/AC7b, up to 7 shifts against a fixed 120 s; failed only at load ~107 |

**Limits of this evidence.** The design shift cannot run browser suites, and no traces of the loaded runs are left on
this computer (no card attachments, no `test-results`). The verdict comes from the code path above. The new wait
(below) prints one summary line per wait: elapsed time, the longest gap with no progress, and each card's stage hops.
The tester's loaded run therefore records the runtime evidence the card asks for. "Slowness only" is confirmed when
that run shows the normal hop order (`spec>build, build>review, review>test`) and an elapsed time over the old limit
(90 s / 120 s) while the longest quiet gap stays well below the stall limit.

## Options

1. **Progress-aware wait on the same persistent state (chosen).** The success condition is unchanged: both cards are
   in `test`. The fixed window goes. The test keeps waiting while the project's cards still move (a new
   `card_transitions` row, a new shift, an ended shift). It fails when nothing has moved for a stall limit, or at one
   overall limit. The message names every card that is not there yet, with its stage, status, holder and last move.
2. **Wait on `card_transitions` with `to_stage='test'`** (the planner's race fix). It is not needed, because there is no
   race. It would also change the condition from "is in Test" to "was in Test once", which a reviewer could read as a
   looser check. Rejected.
3. **Raise 90 s / 120 s.** Forbidden by the card. It also moves the problem to a higher load and still gives a message
   that does not name the card. Rejected.
4. **Progress = only the two watched cards' own transitions.** This is wrong for desk: A and B sit `queued` while the
   one builder and Linus work on older cards, so they show no change for minutes while the fleet is busy. The progress
   has to be measured over the project the cards are in. Rejected.
5. **Progress = `shifts.progress_tail` updates.** A hanging stand-in emits `mock hanging` every 100 ms forever, so a
   hung fleet would look busy and only the overall limit would catch it. Rejected. Transitions and shift rows move only
   when work really advances.

## Design

Only files under `e2e/` change. `e2e/support/wait-budget.ts` is **not** changed; the new wait reuses `withWaitBudget` as
it is, so its 13 importers keep their behaviour. `waitFor` and `pollUntil` stay as they are.

### 1. `e2e/support/db.ts`: a generic progress-aware poll and a card-stage wait built on it

Put them next to `pollUntil`, in the same style (short doc comment, no Playwright import: `db.ts` is loaded by the
support unit tests).

```ts
/** How long the project's cards may show no movement at all before a card wait gives up. */
export const CARD_STALL_MS = 180_000;
/** The one overall limit of a card wait, however much the cards still move. Below the 15 min test cap (wait-budget). */
export const CARD_WAIT_CAP_MS = 480_000;

export interface ProgressWaitOptions<T> {
  /** Give up when `progress()` has returned the same value for this long. */
  stallMs: number;
  /** Give up at this point even while there is progress. */
  capMs: number;
  /** What the failure message says about the last value (which card, which stage). */
  describe: (last: T | undefined) => string;
  intervalMs?: number; // 200, as pollUntil
  now?: () => number; // fakes for the unit test
  sleep?: (ms: number) => Promise<void>;
}

export interface ProgressWaitResult<T> {
  value: T;
  elapsedMs: number;
  /** The longest time with no change of `progress()`. */
  longestQuietMs: number;
}

/**
 * Polls until `pred` holds. Keeps waiting as long as `progress()` still changes; gives up when it has not changed for
 * `stallMs`, or at `capMs`. Both messages carry `describe(last)`.
 */
export async function pollWhileProgress<T>(
  what: string,
  get: () => Promise<T>,
  pred: (v: T) => boolean,
  progress: () => Promise<unknown>,
  opts: ProgressWaitOptions<T>,
): Promise<ProgressWaitResult<T>> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const startedAt = now();
  let token = JSON.stringify(await progress());
  let movedAt = startedAt;
  let longestQuietMs = 0;
  let last: T | undefined;
  for (;;) {
    last = await get();
    const t = now();
    if (pred(last)) return { value: last, elapsedMs: t - startedAt, longestQuietMs: Math.max(longestQuietMs, t - movedAt) };
    const next = JSON.stringify(await progress());
    if (next !== token) {
      longestQuietMs = Math.max(longestQuietMs, t - movedAt);
      token = next;
      movedAt = t;
    }
    const secs = (ms: number) => Math.round(ms / 1000);
    if (t - movedAt >= opts.stallMs)
      throw new Error(`gave up waiting for ${what}: nothing moved for ${secs(t - movedAt)} s (waited ${secs(t - startedAt)} s). ${opts.describe(last)}`);
    if (t - startedAt >= opts.capMs)
      throw new Error(`gave up waiting for ${what}: not there after the ${secs(opts.capMs)} s limit, although the cards were still moving. ${opts.describe(last)}`);
    await sleep(opts.intervalMs ?? 200);
  }
}
```

The card wait:

```ts
export interface CardStageRow {
  ref: string;
  title: string;
  stage: string;
  status: string;
  holder: string | null; // name of the claiming agent
  hops: string[]; // 'build>review', … from card_transitions, in order
  last_move_at: Date | null;
}

/**
 * Waits until every card in `refs` is in `stage`, for as long as the cards of their project keep moving (a new
 * transition, a new shift, an ended shift), under one overall limit. On giving up, names each card that is not there
 * with the stage it stopped in. Prints one summary line, the evidence of how long it took under load.
 */
export async function waitForCardsInStage(
  what: string,
  refs: string[],
  stage: string,
  opts: { stallMs?: number; capMs?: number } = {},
): Promise<CardStageRow[]> {
  const stallMs = opts.stallMs ?? CARD_STALL_MS;
  const capMs = opts.capMs ?? CARD_WAIT_CAP_MS;
  const get = () => q<CardStageRow>(CARD_STAGES_SQL, [refs]);
  const progress = () => q(PROJECT_PROGRESS_SQL, [refs]);
  const describe = (rows?: CardStageRow[]) => describeCards(refs, stage, rows);
  const r = await withWaitBudget(capMs, () =>
    pollWhileProgress(what, get, (rows) => rows.length === refs.length && rows.every((x) => x.stage === stage), progress, {
      stallMs, capMs, describe,
    }),
  );
  console.log(`[wait] ${what}: ${Math.round(r.elapsedMs / 1000)} s, longest quiet ${Math.round(r.longestQuietMs / 1000)} s; ${r.value.map((x) => `${x.ref} ${x.hops.join(', ')}`).join('; ')}`);
  return r.value;
}
```

SQL (names are suggestions):

```sql
-- CARD_STAGES_SQL: the watched cards, where each one is, who holds it, how it got there
SELECT c.ref, c.title, c.stage, c.status, a.name AS holder,
       COALESCE((SELECT array_agg(t.from_stage || '>' || t.to_stage ORDER BY t.id) FROM card_transitions t
                  WHERE t.card_id = c.id AND t.from_stage IS NOT NULL AND t.from_stage <> t.to_stage), '{}') AS hops,
       (SELECT max(t.at) FROM card_transitions t WHERE t.card_id = c.id) AS last_move_at
  FROM cards c LEFT JOIN agents a ON a.id = c.claimed_by_agent_id
 WHERE c.ref = ANY($1) ORDER BY c.ref

-- PROJECT_PROGRESS_SQL: anything the fleet of this project did (the watched cards may be queued behind other cards)
SELECT (SELECT max(t.id) FROM card_transitions t JOIN cards c ON c.id = t.card_id WHERE c.project_id = p.id)::text AS moves,
       (SELECT count(*) FROM shifts s JOIN cards c ON c.id = s.card_id WHERE c.project_id = p.id)::int AS shifts,
       (SELECT count(*) FROM shifts s JOIN cards c ON c.id = s.card_id
         WHERE c.project_id = p.id AND s.ended_at IS NOT NULL)::int AS ended
  FROM (SELECT DISTINCT project_id AS id FROM cards WHERE ref = ANY($1)) p
```

`describeCards` (local to `db.ts`) lists **the cards not yet in the stage first**, then the ones that are. A ref that
has no row (a typo, a deleted card) is listed as `not found`:

```
Not in test: TOY-6 "Concurrent B" in review (claimed, held by Linus), last move 2027-01-01T12:03:11.000Z,
hops spec>build, build>review. In test: TOY-5 "Concurrent A".
```

So a timeout message reads, for example:
`gave up waiting for both cards reach Test: nothing moved for 180 s (waited 251 s). Not in test: TOY-6 "Concurrent B" in review (claimed, held by Linus), …`

**Why these limits.** The stall limit must be longer than the longest gap between two recorded moves under load. That
gap is one shift, from its start to its handoff. On a quiet computer a shift takes seconds; 180 s leaves a wide margin
at 7 runnable processes per core. The overall limit of 480 s is 4 to 5 times the old windows. `withWaitBudget(480 000)`
reserves limit plus 5 s grace on top of the test's current limit (120 s plus what earlier waits in the test used). That
stays below the 15 min test cap of `wait-budget.ts`, so the wait's own message always fires before Playwright's test
timeout. Keep both as exported constants so a spec can pass its own values.

### 2. `e2e/tests/core-loop.spec.ts` AC6 (lines 292-297)

Replace only the wait. The import line gets `waitForCardsInStage`. Everything else (the claim wait, the board checks,
`assertExclusiveClaims`, the duplicate-claim query) stays as it is.

```ts
  // Let both finish their pipeline so the next tests start from an idle fleet. Under load this takes longer, not
  // differently ('test' is final here: no tester is hired), so wait while the cards still move, under one limit.
  await waitForCardsInStage('both cards reach Test', [a, b], 'test');
```

### 3. `e2e/tests/desk.spec.ts` AC3 (lines 198-203)

```ts
  // The one builder and the reviewer may still be busy with the cards of AC1, AC2 and core-loop's AC7b: wait while
  // the cards still move, under one limit.
  await waitForCardsInStage('both cards reach test', [a.ref, b.ref], 'test');
```

Also correct the out-of-date header comment at desk line 10-11 ("the builders Alan and Grace … are still hired"). After
core-loop AC8 only one of them is left. It is a comment, not an assertion, and it is what makes AC3's window long.
Optional, but recommended.

### 4. Unit test: `e2e/support/progress-wait.test.ts` (new, picked up by `pnpm -C e2e test:unit`)

Same style as `wait-budget.test.ts` (`node:test`, `node:assert/strict`, a fake clock whose `sleep` advances it). No
database: `pollWhileProgress` takes its getters as arguments.

1. Returns at once when `pred` holds, and `elapsedMs` is 0.
2. **Keeps waiting past the stall limit while there is progress**: stall 1 000, the token changes every 500 fake ms,
   `pred` holds at 5 000. It resolves, and `longestQuietMs` is at most 500.
3. **No progress → gives up at the stall limit**: the token never changes. It rejects after ≥ 1 000 fake ms and
   < 1 000 + interval. The message contains `nothing moved` and the `describe` text (for example
   `TOY-6 "B" in review`).
4. **Progress without arrival → gives up at the cap**: the token changes on every poll, cap 3 000. It rejects with
   `limit` and the `describe` text, and not earlier than 3 000.
5. Keep `wait-budget.test.ts` green unchanged (it proves `withWaitBudget` and `pollUntil` still behave).

### Files

| File | Change |
|---|---|
| `e2e/support/db.ts` | add `CARD_STALL_MS`, `CARD_WAIT_CAP_MS`, `pollWhileProgress`, `waitForCardsInStage`, local `describeCards` and two SQL constants; `waitFor`/`pollUntil` unchanged |
| `e2e/support/progress-wait.test.ts` | new unit test (4 cases above) |
| `e2e/tests/core-loop.spec.ts` | AC6: the Test wait uses `waitForCardsInStage`; import |
| `e2e/tests/desk.spec.ts` | AC3: the test wait uses `waitForCardsInStage`; header comment corrected |

No file outside `e2e/`. `wait-budget.ts` unchanged.

## Acceptance criteria → design

| Criterion | Met by |
|---|---|
| Written finding for AC6 and desk AC3, "race" or "slowness only", with evidence | Findings table above (both **slowness only**), posted on the card thread; the tester adds the runtime evidence from the `[wait]` summary line of the loaded run |
| A race waits on a persistent state | No race found. The condition already reads a persistent state (`test` is final in this chain), and it is kept |
| Slowness waits while the cards progress, one generous upper limit, no fixed window deciding | `waitForCardsInStage`: stall limit 180 s over the project's moves, one cap of 480 s; the old 90 s / 120 s are gone |
| Giving up names the card and stage | `describeCards` in both messages (stall and cap); unit cases 3 and 4; the tester's hang check |
| Assertions unchanged | Only the two waits change. The condition is the same (`stage='test'` for both refs). Every `expect` after them is untouched |
| No product code | Only `e2e/` files; no product race found |
| Both specs 3× quiet and 1× with 16 busy loops | Verification 2 and 3 (tester) |
| `wait-budget.ts` callers and `wait-budget.test.ts` | `wait-budget.ts` is not changed; `test:unit` runs both unit files |

## Verification (for the tester)

Run as `e2e/README.md` says. For example, `aom-env --timeout 30 -- pnpm -C e2e regression -- --project=desk` runs
`auth → pairing → core-loop → desk` in chain order, so one run covers both specs.

1. `pnpm -C e2e typecheck`, lint, and `pnpm -C e2e test:unit` (this runs `wait-budget.test.ts` and
   `progress-wait.test.ts`).
2. **Quiet**: the desk project (with its dependencies, so core-loop too) three times in a row. All pass. Record the
   `[wait]` lines.
3. **Loaded**: start 16 busy loops just before the run, for example
   `for i in $(seq 16); do timeout 1800 sh -c 'while :; do :; done' & done`, and record `uptime` during the run.
   Run once; both pass. The `[wait]` lines of this run are the runtime evidence for the finding. Elapsed time above the
   old 90 s / 120 s, normal hops, and a longest quiet gap far below 180 s confirm "slowness only". Post them on the
   card.
4. **Hang check** (local, not committed): in desk AC3 create card A with `createCard('Standing order A', { build: ['hang'] })`.
   With one builder, A hangs in build and B waits queued. After 180 s with no moves, AC3 must fail with
   `gave up waiting for both cards reach test: nothing moved …  Not in test: TOY-n "Standing order A" in build (claimed, held by …)`.
   Revert it afterwards. The unit cases 3 and 4 cover the same message path deterministically.
5. A sample of the other `wait-budget.ts` importers is not needed, because the file does not change. If the builder
   changes it after all, run `desk-chat` and `toolbox` once.
6. `git diff 24a4b163b...HEAD --stat` shows only `e2e/` and this report.
7. Sandbox limit (ledger GWP-884): if core-loop AC5 cannot start an agent session inside the sandbox, do not report a
   pass. Ask for the runs on a host without that limit and name them as run outside the sandbox.

## Risks

- **GWP-928 (same group) also edits `core-loop.spec.ts`.** This change touches only AC6's wait (6 lines) and the
  import line. If GWP-928 lands first, expect at most a one-line conflict in the import.
- **A real hang now takes up to 180 s to fail instead of 90/120 s.** That is the price of not failing a slow run, and
  the message is now specific.
- **Other projects running at the same time cannot hide a hang.** Progress is scoped to the watched cards' project,
  and the e2e config runs one worker.
- **A shift that takes longer than 180 s under extreme load** would fail as "nothing moved". The message names the
  card and its holder, so it is easy to tell apart from a hang. If it happens, pass a larger `stallMs`; do not remove
  the cap.
- **Follow-up, not in this card:** other fixed waits in the same chain have the same shape (desk AC1 "next card
  reaches review" 90 s, AC2 "card moves on after the answer" 90 s, AC4 90 s). They can switch to
  `waitForCardsInStage` later if they show up under load.
