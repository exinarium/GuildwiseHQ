# Stop-loss counts stay correct (rebuild stability and the held finalize conflict)

Repository GuildwiseHQ, `apps/server`, base `development`.

## Questions

1. Why did GWP-236's review-round usage go from 4 to 3? Do the stop-loss counts (build passes, review rounds, shifts,
   granted extensions) come out the same from the live path and from a full projection rebuild?
2. Where is the decision point that makes a held finalize conflict, which DevOps could not resolve, cost a build pass?
   How do we make that pass free (the owner's GWP-411 rule), the same way live and on a rebuild?

## Findings

### 1. The GWP-236 "4 to 3" is a display over-count, not a lost count

The GWP-236 stop-loss items in the ledger, in order:

| Item | Limit | Build passes | Review rounds | Shifts | Extensions |
|---|---|---|---|---|---|
| 5a7c3cce | build passes | 5/5 | 3/4 | 19/30 | 1 |
| 1d8b2f81 | build passes | 7/6 | **4/5** | 26/35 | 2 |
| 326f478e | shifts | 10/7 | 3/6 | 40/40 | 3 |
| abc4c723 | shifts | 12/8 | 3/7 | 45/45 | 4 |
| f993b4f0 | shifts | 13/9 | 3/8 | 50/50 | 5 |

Item 1d8b2f81 was raised on a review rejection, because the limit was "build passes" while 3 + 1 rounds was below the
review cap. The code at the time (before commit `54d715f74`, 2026-12-20) had two parts that did not agree:

- `apps/server/src/commands/shifts.ts`, `applyShiftReport`, `case 'ChangesRequested'`, passed
  `{ ...usage, reviewRounds: usage.reviewRounds + 1 }` to `stopLossEvents` for **every** rejection.
- `apps/server/src/commands/stop-loss.ts`, `cardUsage`, counted only handoffs with `stage = 'review' AND outcome = 'changes'`.

A rejection from the lean `pre_review` (never a review round) or from `merge_review` (not counted before 2026-12-20) at
the build-pass cap therefore printed 3 + 1 = 4. The rejection itself was never counted, so every later item showed the
true 3. **The stored count never went down.** 3 was right under the rule of that time, and nothing stored needs
correcting. Commit `54d715f74` already fixed this: `usageWithRejection(usage, stage)` adds the +1 only for
`REVIEW_ROUND_STAGES` (`review`, `merge_review`), which are the stages `cardUsage` counts. Part 1 therefore needs
regression tests, not a product change.

The production data cannot be reached from here, so I cannot tell whether the rejection was in `pre_review` or in
`merge_review`. If it was in `merge_review`, GWP-236 counts 4 or more today, because merge-review rejections have been
counted since 2026-12-20 (a read-time rule change that raises counts; it never lowers them). The owner can check with:
`SELECT stage, outcome, created_at FROM card_handoffs WHERE card_id = <GWP-236 id> AND outcome = 'changes'`.

### 1b. The rebuild is deterministic for every input of the budget

| Input | Source | Live vs rebuild |
|---|---|---|
| Build passes | `card_handoffs` (stage `build`) + `card_transitions` + `events` (`rebaseOnlyWindow`) | `HandoffWritten` and `recordTransition` write `e.seq` and `e.createdAt` of the stored event (`pg-event-store.ts` `append` projects the row it got back from `RETURNING`; `project()` on rebuild gets the same row). The same values on both paths. |
| Review rounds | `card_handoffs` (review, merge_review, `changes`) + `TestFailed` events with `rework = true` | Same as above. The events are immutable. |
| Shifts | `shifts` (`kind='card'`, `started_at`, `outcome`, `stage`) | `CardClaimed` / `ShiftStarted` / `ShiftEnded` projectors use `e.createdAt`. The only live-only writes (`accepted_at`, `local_hold_at`, `progress_tail`, `mcp_calls`) are not read by the count. Agents, which the projector needs, are only ever written by projections. |
| Extensions | `desk_items` (stop_loss, answered/dismissed, `keep_blocked_until IS NULL`) | Projected from events. The only out-of-event write (`desk-attention-rearm`) touches `released_at`, which is not counted. |
| Baseline | `card_stop_loss_baseline` | No foreign key, not truncated by the rebuild (migration 2190). |

No projection the count reads depends on wall-clock time or on row order other than `events.seq`. No event resets a
count on purpose.

### 2. The held-finalize decision point

The flow (lean team, a workflow with `merge_review`):

1. `commands/finalize.ts` `applyFinalizeResult` (~L1198): `isRealConflict(result.conflictedFiles)` is true, so
   `cardConflictAttemptEvents` starts a DevOps attempt. With `merge_review` in the workflow, `held` is true and the card
   gets `FinalizeConflictHeld` + `ConflictAttemptStarted`. It waits in Finalize (`park_problem = 'conflict'`). No
   `RebaseConflict` is written yet.
2. DevOps fails. `dispatcher/bottleneck.ts` `unparkPass` (L102 to L179), branch
   `park_problem === 'conflict' && has_merge_review && stage === 'finalize'`, with `resolved === false` appends
   `RebaseConflict { stage: 'finalize', baseBranch: '', conflictedFiles: [] }` **without `realConflict`** (L155 to L168).
3. The projection moves the card to Build (`card_transitions.reason = 'RebaseConflict'`). `rebaseOnlyWindow` looks for a
   `RebaseConflict` entry marked `realConflict`, finds the unmarked one, and counts the builder's pass.

This is the "realConflict" the card names: the missing marker at `bottleneck.ts` ~L159. GWP-411 left it unmarked on
purpose and filed the backlog item that this card closes (GWP-411 report, "Held finalize conflict, DevOps fails"). The
other paths are free already:

- Non-held finalize conflict (no `merge_review`): `rebaseConflictEvents` (marked) moves the card to Build first, then
  the attempt parks it. Unpark (`TestEnvironmentReady`) is a status-only change inside Build, so the pass stays free.
- Third conflict after `MAX_CONFLICT_ATTEMPTS` (the "DevOps tried 2 times" desk item): no `ConflictAttemptStarted`,
  `held` is false, and `rebaseConflictEvents` (marked) runs. Free.

The held path only starts after `isRealConflict` in `applyFinalizeResult`, and the unpark branch only matches a card
parked in `finalize` with `park_problem = 'conflict'`, which only the held path produces (the non-held path parks the
card in Build). So the conflict behind this event is always a real one.

## Options for part 2

| | A. Mark the event in `unparkPass` (recommended) | B. Treat unmarked `RebaseConflict` with `stage = 'finalize'` as free in `rebaseOnlyWindow` | C. Also carry the files (add `conflictedFiles`/`baseBranch` to `FinalizeConflictHeld`) |
|---|---|---|---|
| Change | One field: `realConflict: true` in bottleneck.ts | SQL rule change | A + shared schema + a lookup of the held event |
| Old events | Unchanged: older unmarked events keep counting | **Lowers existing counts retroactively** (breaks "never goes down" and "old events replay to the same counts") | Unchanged |
| Live = rebuild | Yes (event payload) | Yes | Yes |
| Size | ~1 line + comment | small, but wrong | ~30 lines over 3 files |

B is rejected because it would lower the counts of cards that already have such events. C is only cosmetic (the
message and the event would name the files). It is not needed for any acceptance criterion and touches
`packages/shared`, so leave it out.

## Recommendation and design

### Product change (part 2 only)

`apps/server/src/dispatcher/bottleneck.ts`, `unparkPass`, the unresolved branch:

```ts
{
  streamId: streamId.card(c.id),
  event: {
    type: 'RebaseConflict' as const,
    payload: {
      cardId: c.id,
      stage: 'finalize',
      baseBranch: '',
      conflictedFiles: [],
      // A held finalize conflict is a real one (applyFinalizeResult holds only on isRealConflict): the build pass that
      // combines the branches after DevOps gave up is free, like any rebase-conflict rework (GWP-411).
      realConflict: true,
    },
  },
  actor: SYSTEM_ACTOR,
  scope,
},
```

Update the comments that describe the old rule. Only the wording changes, not the behaviour:

- `packages/shared/src/events/card.ts`, `RebaseConflict.realConflict` doc: "Set by the rebase path when git listed
  conflicting files, and by the held-finalize path when DevOps could not resolve the conflict. Absent on older events,
  which count."
- `apps/server/src/commands/rebase.ts` L95 comment: fine as it is. Optionally mention the second emitter.
- `apps/server/src/commands/stop-loss.ts` `rebaseOnlyWindow` doc: fine as it is.

Do **not** change: `rebaseOnlyWindow`, `cardUsage`, `limitReached`, `personGrantSinceLastBuild`, the limits, the
extensions, `stopLossRoute`, `rebuild.ts`, the thread message text, or old events.

Review rounds and shifts are unchanged, as GWP-411 defined them: a `RebaseConflict` is no review round, and the
builder's shift counts as a shift. A person's grant or another entry into Build in the same window still makes the pass
count (`rebaseOnlyWindow` clauses 2 and 3).

What the stop-loss item, card facts and the CEO see stays the same everywhere: all three read `cardUsage` (card-facts
L84, the claim gate in `dispatcher/claim.ts`, `stopLossEvents` text, and the CEO through card facts and the item text).
`pendingBuildPassFree` lets the claim gate start the combining pass even at the cap.

### Part 1: no product change

The over-count was fixed by `54d715f74`. Lock it in with tests (below). Do not add a stored "high-water mark" for
counts: it would be state outside the events, and it would make the rebuild differ from the live path.

### Tests (apps/server/test, vitest, unit only; no E2E)

New file `apps/server/test/stop-loss-rebuild.test.ts`. It needs its own file because a rebuild replays every agent, so
do not reset the world between its tests. Follow `design-held-rebuild.test.ts` and `rebuild.test.ts` for the world set
up and `rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store)`. Follow `code-v6-more.test.ts` ("a conflict DevOps
could not resolve goes back to Build as before", `cardAtFinalize`, `conflict()`, `dispatcher().run()`) for the held
path, and `rebase-conflict.test.ts` for `pipeline`, `p.reject(... 'rebase_conflict' ...)` and `cardUsage`.

Helper: `snapshot(cardId)` = `{ ...await cardUsage(pool, id), extensions: await stopLossExtensions(pool, id) }`, without
`failureKind` if that makes the comparison flaky (it should not).

1. **Rebuild stability (AC 2, 3).** One fixture card with several build passes, a review rejection (`changes`), a
   TestFailed rework, an answered stop-loss item (an extension; resolve it through the desk API or append
   `QuestionRaised` + `DeskItemResolved`), a rebase-conflict rework (marked), and a held finalize conflict that DevOps
   failed, followed by the builder's handoff. Take `before = snapshot`. Rebuild, `after1 = snapshot`. Rebuild again,
   `after2 = snapshot`. Assert `before == after1 == after2`, and `buildPasses`, `reviewRounds`, `shifts` and
   `extensions` are all > 0 (so the test cannot pass on zeros).
2. **GWP-236 regression (AC 1, 4).** A card at its build-pass cap (`projects.stop_loss` with a small `buildPasses`).
   A `pre_review` rejection raises the stop-loss: the item's text shows the same review-round number as
   `cardUsage().reviewRounds` after the append (no +1). Then a `merge_review` rejection at the cap shows N + 1, and
   `cardUsage` after the append is N + 1. Rebuild: the same numbers. If a lean workflow fixture is hard to reach for
   `pre_review`, `stop-loss-hard.test.ts` already drives one ("count merge-review rejections as review rounds", commit
   `54d715f74`); extend it there and add the rebuild check in the new file.
3. **Held finalize conflict, DevOps fails (AC 5, 6).** `cardAtFinalize`, `conflict()`, set the request to `failed`,
   `dispatcher().run()`, and the card is in Build. Assert the `RebaseConflict` event has `realConflict: true` and
   `cardUsage().pendingBuildPassFree === true`. Run the builder's handoff. `buildPasses` is unchanged from before the
   conflict, `reviewRounds` is unchanged, and `shifts` is +1. Repeat with the budget at its cap: the builder is claimed,
   no `stop_loss` desk item is created, and the card facts (`/card facts` RPC or `cardFactsRpc`) show the same usage.
   Rebuild: the same counts.
4. **Controls (AC 7).** A marked rebase-conflict rework is still free. A review-feedback rework (+1) and a TestFailed
   rework (+1) still count. A held conflict followed by a person's send-back to Build in the same window counts (+1).
5. **Existing test to adjust:** `rebase-conflict.test.ts` "an unmarked RebaseConflict (DevOps could not resolve, no
   files) still counts" appends an unmarked event directly. It stays correct for **older** events: rename it to "an
   older unmarked RebaseConflict still counts" and fix the comment. Do not change the assertion. `code-v6-more.test.ts`
   "goes back to Build as before" still passes. You may add the `realConflict` assertion there instead of in the new
   file.

Run `stop-loss-baseline`, `stop-loss-hard`, `rebase-conflict`, `rebase-error-routing`, `involvement-stop-loss`,
`test-rework`, `code-v6-more`, the `*rebuild*` tests, and then the whole `apps/server` unit suite, in the foreground
with a hang limit.

## Acceptance criteria to design

| AC | How it is met |
|---|---|
| Root cause in the thread, with file and function | Posted on the card thread: `shifts.ts` `applyShiftReport` `ChangesRequested` (+1 for every rejection) against `stop-loss.ts` `cardUsage` (counted `review` only), before `54d715f74` |
| Rebuild gives equal counts | Already true (section 1b). Test 1 locks it in on a fixture with every kind of input |
| Rebuilding twice is stable | Test 1 (`after1 == after2`) |
| A count never goes down | No product path lowers it. Option B rejected. Tests 1 to 3 compare before and after |
| Held conflict, DevOps fails: no build pass; the item, card facts and CEO agree | `realConflict: true` in `unparkPass`. All readers use `cardUsage`. Test 3 |
| Test live and after a rebuild | Test 3 + test 1 |
| GWP-411 still free, ordinary reworks still count, existing tests pass | Rule unchanged. Test 4 and the existing suites |

## Risks

- **Group overlap with GWP-475** (restored ids after a rebuild, `rebuild.ts`): this card does not touch `rebuild.ts`.
  Run the new rebuild test after GWP-475 is merged, if it lands first.
- **GWP-481** touches `shifts.ts`. This card does not change `shifts.ts`.
- An older runner or a direct event append without the marker still counts, which is the intended behaviour for old
  events.
- The `RebaseConflict` from `unparkPass` still has `conflictedFiles: []`, so the thread message for this case stays the
  DevOps message, not `rebaseConflictText`. Unchanged and intended.
