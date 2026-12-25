# GWP-688 Build ahead: ask for a rebuild again as soon as the shift that made the runner busy has ended

Design report. Repository GuildwiseHQ, target branch development, apps/server, plus one event definition in
packages/shared. First written against development at 81c1442c3 (before GWP-672 landed). Reviewed against development at
9e92204ca, after GWP-672 had landed (see section 7 for what changed).

## 1. The question

When the runner answers `busy` to `card.rebuild` (a shift is working in the card's worktree), `applyRebuildResult`
returns without storing anything. `rebuildRetryPass` cannot tell "busy" from "no answer". It asks again only once
`REBUILD_TIMEOUT_MS` (30 min) has passed since the request, even when the shift ended a minute later. The card should
be asked again on the first pass after the shift that made the runner busy has ended. The 30-minute rule stays for
requests that got no answer at all.

## 2. Findings (code as it is on development)

- `apps/server/src/commands/dependency-decisions.ts`
  - `requestBranchRebuild` (~688) appends `CardBranchRebuildRequested` and enqueues `card.rebuild` in the same tx.
    Callers: `rebuildRetryPass`, the desk answer paths (`commands/desk.ts`, `desk/decide.ts`, `push/*`, `ceo/actions*`).
  - `REBUILD_TIMEOUT_MS = 30 * 60_000` (~738).
  - `rebuildRetryPass` (~745) selects `rebuild_state='pending' AND rebuild_requested_at < now-30min AND b.status NOT IN
    ('done','cancelled') AND b.claim_id IS NULL`. Then, for each row in `withAppendTx`, it selects the decision again with
    `FOR UPDATE SKIP LOCKED` (repeating the pending and stale checks), locks the card `FOR UPDATE` and calls
    `requestBranchRebuild`. The new `CardBranchRebuildRequested` moves `rebuild_requested_at` to now. So a second pass
    finds nothing, and there is only ever one open request per decision.
  - `applyRebuildResult` (~782) locks the card, then the decision. On `{ok:false, busy:true}` it `return`s (~802-807).
    GWP-672 changed only the comments here (section 7). Its comments now describe the old rule: "asks again once
    REBUILD_TIMEOUT_MS has passed since the request and the card is not claimed". This card replaces that wording.
- `apps/server/src/runner-gateway/handlers.ts:765-768`: the `card.rebuild` result completes the runner command and calls
  `applyRebuildResult`. The command row is `done` after a busy answer.
- `apps/server/src/projections/dependency-decisions.ts`: the only writer of `dependency_decisions`. Every column is
  derived from events:
  - `CardBranchRebuildRequested` sets `pending` and `rebuild_requested_at = e.createdAt`.
  - `CardBranchRebuilt` sets `done` or `failed`.
  - `DependencyDecisionReopened` sets `failed`.
  - `DependencyDecisionSuperseded` clears `pending`.

  Commands never UPDATE projection tables directly. The only exceptions in src are the claim and lease columns on
  `cards`. `projections:rebuild` replays events, so a marker written by a plain UPDATE would be lost.
- Event definitions: `packages/shared/src/events/card.ts` ~513-538 (`CardBranchRebuildRequested`, `CardBranchRebuilt`).
  No other registry, docs list or exhaustiveness test names these events. The one exception is `RELEASES_HELD_DESIGNS`
  in `projections/index.ts`, which spreads `Object.keys(dependencyDecisionProjectors)`. A new key there only adds one
  more cheap release check.
- "Running shift" means `cards.claim_id IS NOT NULL` (the pass already uses `claim_id IS NULL`).
  - A shift's end is `shifts.ended_at`. The `ShiftEnded` projector sets it from `e.createdAt`, the same server clock as
    every event time.
  - `ShiftEnded` and `ClaimReleased` are dispatcher trigger events (`dispatcher.ts` `TRIGGER_TYPES`), so a pass runs
    right after a shift ends.
  - `rebuildRetryPass` runs on every pass (`dispatcher.ts:317`, comment at :316), before the claims.
  - The new `shifts.reserved` column (3076_reserved_shifts) does not change this: it only marks a shift for waiting work.
- While the rebuild is pending the card is held (`decisionHoldSql`), so it cannot be claimed again in between. After the
  shift ends, the card stays unclaimed until the rebuild is answered.
- Migrations: the highest numbers on development are now `3076_*` (four files from other cards) and `3077_*` (two
  files). GWP-672 added none. `migrate.ts` tracks each applied file by its file name and checks its checksum, and it
  applies files in name order. New behaviour therefore goes in a new file numbered **3078**, the next free number.
- Test clock: `w.t.clock.advance(ms)` exists (`apps/server/src/clock.ts`), and events take `created_at` from it. The
  existing retry test backdates `rebuild_requested_at` by SQL instead. Other tests insert `shifts` rows directly
  (`workstation-shift-limit.test.ts:270`).
- Existing tests that must stay green (see 4.5):
  - `dependency-decisions.test.ts:238` ("busy stays pending and is not sent again at once", without a pass).
  - `:428` ("not answered in 30 minutes is asked again").

## 3. Options compared

### 3.1 How to store the busy answer

| Option | For | Against |
|---|---|---|
| **A. New event `CardBranchRebuildBusy {cardId, decisionId}` + projector sets `rebuild_busy_at = e.createdAt`** | Same shape as every other `dependency_decisions` write. Survives `projections:rebuild`. The busy answer shows in the card's event stream, which helps when diagnosing. | One small change in packages/shared (event definition only; no protocol change). |
| B. Direct `UPDATE dependency_decisions SET rebuild_busy_at=...` in `applyRebuildResult` | Server only. | Breaks the event-sourcing convention. The marker is lost on `projections:rebuild`, so a pending rebuild would silently wait 30 min again. |
| C. Reuse `CardBranchRebuilt` with a new outcome `busy` | No new event type. | `CardBranchRebuilt` means "answered and finished". Its projector, the trigger list and its readers treat it as terminal, so widening the enum risks every reader. |

**Chosen: A.** "Server only" in the card refers to the runner and the `card.rebuild` protocol, and both stay unchanged.
Adding one event to the shared events catalogue is how this repository normally persists server state.

### 3.2 When a stored busy answer is due

| Option | Rule (card unclaimed in all cases) | Against |
|---|---|---|
| A. Busy stored → ask on the next pass | As the card text says. | The runner can still hold the worktree while the server shows no shift (end-of-shift cleanup, or a manager release whose runner process has not stopped yet). Then every pass (every ~10 s and on each trigger) asks, gets busy, and asks again: an unbounded loop of events and runner commands. |
| **B. Busy stored → ask at once if a shift of the card has ended at or after the busy answer; otherwise ask once the busy answer is `REBUILD_BUSY_RETRY_MS` (5 min) old** | Meets every AC literally: busy during a shift, then that shift ends, means the next pass asks at once. A busy answer while the server knows of no shift is retried at most every 5 min, never in a tight loop. | One `EXISTS` on `shifts`. |
| C. Store the id of the busy shift and wait for exactly that shift | Most precise. | Extra column. The runner's busy answer does not name a shift, and B gives the same result. |

**Chosen: B.** It matches the card title ("as soon as the shift that made the runner busy has ended"): a shift that ended
at or after the busy answer was running when the runner answered. The 5-minute floor applies only to a busy answer that
came while the server knew of no running shift on the card, which is the cleanup race. Today that case waits 30 min;
after this card it waits 5.

B also handles a manager release well. There `ClaimReleased` comes first and the runner's `ShiftEnded` later. The pass
waits for the shift's real end, which is the moment the worktree is free, instead of asking while the runner is still
stopping the shift.

## 4. Design

### 4.1 Files

| File | Change |
|---|---|
| `apps/server/migrations/3078_dependency_rebuild_busy.sql` | New: `ALTER TABLE dependency_decisions ADD COLUMN IF NOT EXISTS rebuild_busy_at timestamptz;` with a 2-3 line comment header in the style of 3075/3077: what the column is, that null means no busy answer, and the retry pass rule. No backfill: existing rows are null, which is case c (today's behaviour). Use 3078, not 3076: 3076 and 3077 are taken on development. |
| `packages/shared/src/events/card.ts` | New `defineEvent('CardBranchRebuildBusy', z.object({ cardId: Id, decisionId: Id }))` right after `CardBranchRebuildRequested`, with a doc comment: "The runner could not rebuild the card branch yet: a shift works in the card's worktree. The request stays pending; the retry pass asks again once that shift has ended." |
| `apps/server/src/projections/dependency-decisions.ts` | New projector `CardBranchRebuildBusy`: `UPDATE dependency_decisions SET rebuild_busy_at=$2 WHERE id=$1 AND rebuild_state='pending'` (`e.createdAt`). Clear the marker (`rebuild_busy_at=NULL`) in `CardBranchRebuildRequested`, `CardBranchRebuilt`, `DependencyDecisionReopened` and `DependencyDecisionSuperseded`. In the last one, clearing only where it clears `pending` or always are both fine. |
| `apps/server/src/commands/dependency-decisions.ts` | The `applyRebuildResult` busy branch appends the event. Add `REBUILD_BUSY_RETRY_MS`. New due rule in `rebuildRetryPass`. Docstrings and comments (4.4) replace GWP-672's wording. |
| `apps/server/src/runner-gateway/handlers.ts:765-766` | Comment only (4.4); replaces GWP-672's wording. |
| `apps/server/src/dispatcher/dispatcher.ts:316` | Comment only (4.4). |
| `apps/server/test/dependency-decisions.test.ts` | New tests (4.5) in the `describe('when the decision is no longer needed, or the runner does not answer')` block (:373), next to the 30-minute test. |

Not changed: apps/runner, `packages/shared/src/protocol/runner.ts`, `requestBranchRebuild` and its other callers, and the
dispatcher's code (no new trigger type; `ShiftEnded` and `ClaimReleased` already trigger the pass). Migration 3074 also
stays as it is.

### 4.2 applyRebuildResult (busy branch)

```ts
if (r && !r.ok && 'busy' in r) {
  // a shift works in the card's worktree: the request stays pending, and the busy answer is recorded so that
  // rebuildRetryPass asks again as soon as that shift has ended (not on every delivery while it runs)
  await ctx.store.append(
    [{
      streamId: streamId.card(card.id),
      event: { type: 'CardBranchRebuildBusy', payload: { cardId: card.id, decisionId: p.decisionId } },
      actor: SYSTEM_ACTOR,
      scope,
    }],
    { tx },
  );
  return;
}
```

The guards above this branch stay: a decision whose `rebuild_state` is not `pending` returns, and so does a stale
`withoutSha`. So a busy answer to an older request that arrives after a newer success does nothing.
`ctx.services.dispatcher.trigger()` already runs after the tx. Leave it: it is harmless, and the pass asks only if the
rule says the request is due.

### 4.3 rebuildRetryPass

```ts
/** A busy answer that came while no shift of the card was running (the runner still freeing the worktree) is asked
 *  again after this time rather than on every pass. */
export const REBUILD_BUSY_RETRY_MS = 5 * 60_000;

// $1 = now - REBUILD_TIMEOUT_MS, $2 = now - REBUILD_BUSY_RETRY_MS; x = dependency_decisions
const REBUILD_DUE_SQL = `x.rebuild_state = 'pending' AND (
    (x.rebuild_busy_at IS NULL AND x.rebuild_requested_at < $1)
    OR (x.rebuild_busy_at IS NOT NULL AND (
          x.rebuild_busy_at < $2
          OR EXISTS (SELECT 1 FROM shifts s WHERE s.card_id = x.card_id AND s.ended_at >= x.rebuild_busy_at))))`;

export async function rebuildRetryPass(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now().getTime();
  const stale = new Date(now - REBUILD_TIMEOUT_MS);
  const busyStale = new Date(now - REBUILD_BUSY_RETRY_MS);
  const due = await rows<{ id: string }>(ctx.pool,
    `SELECT x.id FROM dependency_decisions x JOIN cards b ON b.id = x.card_id
      WHERE ${REBUILD_DUE_SQL} AND b.status NOT IN ('done','cancelled') AND b.claim_id IS NULL
      ORDER BY x.rebuild_requested_at LIMIT 20`, [stale, busyStale]);
  ...
  // inside withAppendTx: same rule re-checked under the row lock
  const decision = await one(tx,
    `SELECT x.* FROM dependency_decisions x WHERE x.id=$3 AND ${REBUILD_DUE_SQL} FOR UPDATE SKIP LOCKED`,
    [stale, busyStale, id]);
  if (!decision) return false;
  const b = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [decision.card_id]);
  if (!b || b.claim_id) return false;   // new: a claim taken between the scan and the lock waits for the next pass
  return requestBranchRebuild(ctx, tx, b, decision, SYSTEM_ACTOR);
}
```

Cases:

| Card state | Marker | Result |
|---|---|---|
| Unclaimed, a shift ended at or after the busy answer | set | **a.** Asked on this pass, at once. |
| Claimed (shift running) | set | **b.** Not due (`claim_id IS NULL` fails), also past 30 min: the timeout branch needs a null marker. |
| Unclaimed, no shift ended since the busy answer | set | Asked once the busy answer is 5 min old (cleanup race or unknown busy). |
| Unclaimed | null | **c.** Today's rule: asked when `rebuild_requested_at` is 30 min old. |

Why there is only one open request: `requestBranchRebuild` appends `CardBranchRebuildRequested`. Its projector moves
`rebuild_requested_at` to now and clears `rebuild_busy_at`, all inside the locked tx. A second pass then either skips
the locked row (`SKIP LOCKED`) or, after the commit, fails the re-check (no marker, fresh request time). The decision
stays one row. The earlier runner command is already `done` (busy answer) or stays as it is today (no answer).

Use `>=` in the `EXISTS` check: in tests the busy answer and the shift end can share one clock value.

### 4.4 Comments (replace GWP-672's wording on the same lines)

GWP-672 (commit 34e7eaf4f) rewrote these comments to describe the old 30-minute rule for busy answers. Replace them;
do not keep both versions.

- `REBUILD_TIMEOUT_MS` (GWP-672: "... or a busy answer while a shift worked in the card's worktree"): "A rebuild the
  runner has not answered within this time is asked again (an offline runner, a lost answer). A busy answer is recorded
  and follows its own rule (rebuildRetryPass)."
- `rebuildRetryPass` docstring: pending rebuilds of an unclaimed card are asked again in three cases:
  - (a) the runner answered busy and a shift of the card has ended since: at once;
  - (b) it answered busy while no shift was running: after REBUILD_BUSY_RETRY_MS;
  - (c) it has not answered: after REBUILD_TIMEOUT_MS.

  A claimed card is never asked. Run by the dispatcher next to the build-ahead stack pass. Returns how many were asked
  again.
- `applyRebuildResult` docstring, the "Busy (...)" sentence: "Busy (a shift works in the card's worktree): recorded
  (`CardBranchRebuildBusy`); the request stays pending and rebuildRetryPass asks again once that shift has ended." Do
  the same in the inline comment of the busy branch (4.2).
- `handlers.ts:765-766`: "Terminal: a busy answer is recorded on the request; rebuildRetryPass asks again once the card's
  shift has ended (a cancelled dependency)."
- `dispatcher.ts:316`: "A rebuild without a cancelled dependency's commit that the runner answered busy (once the shift
  ends) or did not answer in time is asked again." (comment only)

### 4.5 Tests (`apps/server/test/dependency-decisions.test.ts`)

Setup for each test:
- `reset()`, `world()`, `cancel(a.id)`, `answer(item, 'rebuild')`.
- `cmd` is the first `card.rebuild` command.

Helpers local to the block:

```ts
const rebuildCount = async () => (await q(`SELECT 1 FROM runner_commands WHERE type='card.rebuild'`)).length;
const decisionOf = async (cardId: string) => (await q('SELECT * FROM dependency_decisions WHERE card_id=$1', [cardId]))[0]!;
/** B2 is worked by a running shift (claimed), as the runner sees it when it answers busy. */
async function startShift(cardId: string, agentId: string): Promise<string> { /* INSERT INTO shifts (... status 'running',
   started_at = clock) as workstation-shift-limit.test.ts:270, then UPDATE cards SET claim_id=gen_random_uuid(),
   claim_shift_id=$shift, claimed_by_agent_id=$agent, claim_workstation_id=$ws, status='claimed' */ }
async function endShift(cardId: string, shiftId: string) { /* UPDATE shifts SET status='ended', outcome='reported',
   ended_at = $clockNow; UPDATE cards SET claim_id=NULL, claim_shift_id=NULL, claimed_by_agent_id=NULL,
   claim_workstation_id=NULL, status='queued' */ }
```

Use `ctx().clock.now()` for `started_at` and `ended_at` (event times come from that clock), not SQL `now()`. If the
`shifts` insert needs more NOT NULL fields, copy them from the nearest existing insert (`reserved` has a default). The
tests do not need to drive a real claim through the dispatcher: the pass only reads `cards.claim_id` and
`shifts.ended_at`.

1. **"a busy answer while the shift runs is asked again at once when the shift ends"** (AC1):
   - `startShift(b2)`; `applyRebuildResult(busy)`; check that `rebuild_busy_at` is set.
   - `endShift(b2)`; `rebuildRetryPass` → `1`, with no clock move.
   - Then: 2 `card.rebuild` commands; exactly one `dependency_decisions` row for b2, with `rebuild_state='pending'` and
     `rebuild_busy_at` null (cleared by the new request); a second `rebuildRetryPass` → `0`.
2. **"a busy answer while the shift still runs sends nothing, also after 30 minutes"** (AC2):
   - `startShift(b2)`; busy; `rebuildRetryPass` ×3 → `0`.
   - Backdate both `rebuild_requested_at` and `rebuild_busy_at` by 31 min (SQL, relative to the stored values); run the
     pass ×2 → `0`.
   - Still 1 command, and no `CardBranchRebuildRequested` event beyond the first.
3. **No answer** (AC3): keep or extend the existing 30-minute test at :428 and add a 29-minute step. Its existing
   assertions stay.
   - `SET rebuild_requested_at = rebuild_requested_at - interval '29 minutes'` → pass `0`.
   - Another `- interval '2 minutes'` → pass `1`; 2 commands.
   - Next pass → `0`.
4. **Marker cleared and the fallback holds** (AC4):
   - After the re-send in case 1, `rebuild_busy_at` is null.
   - Backdate `rebuild_requested_at` by 29 min → pass `0`. The re-sent request falls back to the 30-minute rule, and the
     old shift end no longer counts because the marker is gone.
   - Apply a `rebased` success to the second command's payload → `rebuild_state='done'` and `rebuild_busy_at` null.
     After another 31-minute backdate, the pass → `0`.
   - Separate short check: busy, then `{ok:false, error:'git broke'}` → `rebuild_busy_at` null (`failed`).
5. **Busy with no running shift** (the 5-minute floor):
   - Card unclaimed; busy → pass `0` at once (no shift has ended since).
   - Backdate `rebuild_busy_at` by 6 min → pass `1`.
   - This also checks, with a pass, what the existing test at :238 promises ("not sent again at once"). Leave :238 as it
     is.
6. **Two passes close together** (AC5):
   - Busy during a shift; end the shift.
   - `await Promise.all([rebuildRetryPass(ctx()), rebuildRetryPass(ctx())])` → the results sum to `1`.
   - Exactly 2 `card.rebuild` commands and one decision row.
7. **Projection rebuild** (optional): a busy marker survives a projection replay. Add it only if this test file already
   has a helper for that; the event/projector pair covers it by construction.

Then run:
- `pnpm --filter ./apps/server exec vitest run test/dependency-decisions.test.ts test/merge-check-queue.test.ts
  test/build-ahead-restack.test.ts test/build-ahead-stack.test.ts --reporter=dot`
- the packages/shared tests
- the typecheck and lint of apps/server and packages/shared.

### 4.6 The GWP-672 end-to-end spec (tester)

GWP-672 landed `e2e/tests/build-ahead-rebuild.spec.ts`. Its third test ("the runner answers busy: not asked again at
once; the next retry pass asks again and the rebuild completes", :406-504) pins the old rule:

- :454 `still not asked again before the retry pass`: after the release of B's hanging review and a further dispatcher
  pass, it expects exactly one `card.rebuild` command.
- :463-468 cancels the unrelated card U so that a clock jump only moves the retry.
- :470-490 loops clock jumps of `REBUILD_TIMEOUT_MS + 60_000` (at most 3) and asserts `jumps + 1` commands
  (`every new request followed a clock jump`).

After this card, the second command comes on the first pass after B's review shift has ended (`ShiftEnded`, so
`shifts.ended_at >= rebuild_busy_at`), without a clock jump. The :454 and :490 assertions then fail. Builders may not
edit e2e specs, so the tester changes this spec in the Test stage (filed with `aom e2e-change`):

- Keep everything up to :442 (one command while B's review runs, proven by the dispatcher passes that claim U).
- After the release (:445-447), wait until B's review shift has `status='ended'`. Then wait for a **second**
  `card.rebuild` command with no clock jump. Drop the `toHaveLength(1)` at :454.
- Keep the "shows what it waits for" check only if it still holds before the rebuild answer. The card stays held while
  the decision is pending, so it should, but it may already be done by then: assert it before the release or drop it.
- Replace :463-490: drop the U cancel and the 31-minute jumps. Wait for `rebuild_state='done'` and `rebased`. If the
  runner answers busy once more while it frees the worktree, allow clock jumps of `5 * 60_000 + 60_000`
  (`REBUILD_BUSY_RETRY_MS` + 1 min), at most 2, and assert commands = jumps + 2.
- Tests 1 and 2 of the spec are unchanged.

## 5. Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| Busy, then the shift ends → the next pass asks at once; one open request | 4.3 case a (`EXISTS shifts.ended_at >= rebuild_busy_at`, claim null) | 4.5 #1 |
| Busy while the shift runs → no request and no command, on repeated passes and also past 30 min | 4.3 case b (`claim_id IS NULL`; the timeout applies only to a null marker) | 4.5 #2 |
| No answer → nothing before 30 min, re-sent after, as now | 4.3 case c (unchanged SQL branch for a null marker) | 4.5 #3 (existing :428 + 29-min step) |
| Marker cleared on success, failure or a new request; a later no-answer falls back to 30 min | The projector clears it in `CardBranchRebuildRequested`, `CardBranchRebuilt`, `DependencyDecisionReopened` and `Superseded` | 4.5 #4 |
| Never more than one open request, also with two passes close together | One decision row; `FOR UPDATE SKIP LOCKED`, the rule re-checked under the lock, and the new request clears the marker; `claim_id` re-checked under the card lock | 4.5 #1, #6 |
| Existing tests, typecheck, lint | :238 and :428 keep their assertions; other callers of `requestBranchRebuild` are untouched | Run list in 4.5 |

## 6. Risks

- **Lock order (existing, not made worse):** `applyRebuildResult` locks the card and then the decision; the retry pass
  locks the decision (`SKIP LOCKED`) and then the card. If a result for the same decision arrives during a retry,
  Postgres can detect a deadlock and abort one tx. This is rare and the same as today. Do not reorder in this card.
- **Busy loop:** bounded by 4.3: at once only after a real shift end, otherwise at most every 5 min.
- **Shared change:** one event added to the catalogue. The runner never sees it (a server-side event, no protocol
  change).
- **GWP-672 overlap:** it changed the same comment lines (replace them, 4.4), and its e2e test 3 asserts the old rule
  (4.6, the tester's change).

## 7. Assumptions about GWP-672, checked after it landed

1. **Holds.** GWP-672's only server commit (34e7eaf4f) changes comments in `dependency-decisions.ts` and `handlers.ts`.
   The code of `applyRebuildResult`, `rebuildRetryPass` and `REBUILD_TIMEOUT_MS` is the same as at 81c1442c3, and it
   made no product fix in the busy path. Its new comments describe the old rule and are replaced (4.4).
2. **Holds.** `e2e/tests/build-ahead-rebuild.spec.ts` landed. Its test 3 asserts no second `card.rebuild` after the
   release and then waits for clock jumps of 31 min. 4.6 now names the exact lines (a loop of up to 3 jumps, not a
   single jump).
3. **Holds as written** (GWP-672 adds no migration), **but the number has changed.** Other cards have since landed
   `3076_ceo_desk_chat`, `3076_merge_check_switch`, `3076_reserved_shifts`, `3076_test_env_waits`,
   `3077_ceo_turn_retry` and `3077_merge_check_progress`. The new migration is therefore
   **`3078_dependency_rebuild_busy.sql`**. The name would not clash, because files are tracked by name, but 3078 keeps
   the order and the convention of one new number per change.

## 8. Recommendation

Build as designed:
- The event `CardBranchRebuildBusy` sets `rebuild_busy_at` (migration **3078**).
- A busy request of an unclaimed card is asked again at once when a shift of the card has ended since the busy answer,
  otherwise after 5 min. A request with no answer keeps the 30-minute rule.
- Replace GWP-672's comments (4.4).
- Add tests 4.5 #1-#6 in `dependency-decisions.test.ts`.
- The tester updates test 3 of `e2e/tests/build-ahead-rebuild.spec.ts` (4.6).
