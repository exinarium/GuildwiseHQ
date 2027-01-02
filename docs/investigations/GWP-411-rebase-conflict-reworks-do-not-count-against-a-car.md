# GWP-411: rebase-conflict reworks do not count against a card's build-pass budget

## Question

Owner decision 2026-12-20: a rework a card gets only because its branch hit a real rebase conflict must not use one of
the card's build passes. Every other rework keeps counting. How do we record and apply that, and which counters, gates
and texts must follow?

## Findings

### Where build passes are counted

There is one counter: `cardUsage` in `apps/server/src/commands/stop-loss.ts`.

```sql
count(*) FILTER (WHERE stage = 'build') FROM card_handoffs WHERE card_id=$1 AND created_at >= SINCE
```

So a build pass is a build handoff (`HandoffWritten`, projected in `projections/cards.ts`). The handoff row does not
record why the card was in Build. Everything else reads this number:

| Reader | File | Use |
|---|---|---|
| Claim gate | `dispatcher/claim.ts` ~L145-160 | `limitReached(usage, budget, { buildPass: isBuild && !granted })` parks a card queued in Build at its cap. `granted` = `personGrantSinceLastBuild` (GWP-316/353). |
| Review rejection | `commands/shifts.ts` ~L595 (`ChangesRequested`) | `limitReached(..., { reviewRound: true } / { preReview: true })` checks `buildPasses >= budget` for the pass the rejection is about to cause. |
| Stop-loss text | `stopLossEvents` (same file) | `"<size> card: X/Y build passes, ..."` |
| Card facts | `commands/card-facts.ts` L84 | Shows the usage. |

The shifts budget comes from the `shifts` table, not from build passes. Requirement 6 therefore needs no change: a
conflict-resolving build shift still counts as a shift.

### The rebase-conflict path

`rebaseConflictEvents` (`commands/rebase.ts`) emits `RebaseConflict {cardId, stage, baseBranch, conflictedFiles}` and the
`rebaseConflictText` thread message. It has three callers, and all of them call it only after `isRealConflict(files)`:

- `commands/shifts.ts` ~L1829 `applyShiftRejected`: a pre-shift rebase in any stage (build, review, test, ...).
- `commands/runs.ts` ~L1338 `applyRunStatus`, which `applyRunStartResult` also reaches: a test environment whose rebase conflicted.
- `commands/finalize.ts` ~L1117 `applyFinalizeResult`: a finalize conflict that is not held for DevOps.

The projection (`projections/cards.ts` ~L772) runs `moveTo(build, rework_round + 1)` through `mutateCard`. That writes a
`card_transitions` row with `reason = 'RebaseConflict'`, the `from_stage` and the `event_seq`.

There is a second emitter: `dispatcher/bottleneck.ts` ~L158. When DevOps could not resolve a held finalize conflict, it
emits `RebaseConflict` with `conflictedFiles: []`. Per requirement 4 and the brief this is not a rebase-conflict rework
and keeps counting, so the rule must not key on the event type alone.

### What makes "only cause" decidable

Every projection that moves a card into Build goes through `mutateCard`: `moveTo`, `CardMovedByManager`, `StageCompleted`,
`EvidenceLapsed`, `InternalRefInHistory`, `RequirementGapKeptOpen`, ... (I checked every `UPDATE cards SET ... stage` in
`projections/`). So `card_transitions` holds every entry into Build with the event type that caused it. A build pass
covers the events between the previous build handoff and its own handoff, in `event_seq` order. The cause of the pass is
the set of entries into Build in that window.

A failed handoff check (`handoff-checks.ts`) writes no build handoff and does not move the card, so it is not a separate
case: the pass that eventually hands off is counted by whatever brought the card into Build.

## Options

| | A. Read-time rule on recorded transitions + an event marker (recommended) | B. Card column set by the projection, copied onto the handoff row | C. Cause on the build shift |
|---|---|---|---|
| Marker | New optional payload field `realConflict: true` on `RebaseConflict`, set only by `rebaseConflictEvents` | `cards.rebase_only_build` set or cleared in every projection that moves into Build; `card_handoffs.counts_build_pass` | `shifts.cause` set at claim |
| Changes | `events/card.ts` (1 optional field), `rebase.ts` (1 line), `stop-loss.ts` (SQL), `claim.ts` (1 condition) | A migration, `moveTo`, `CardMovedByManager`, `StageCompleted`, the code-v6 moves (every move into Build must clear it), HandoffWritten | A migration, claim, plus a rule like A to fill the cause |
| Mixed cause | Natural: any other entry into Build, or a person's grant in the window, makes it count | Every non-rebase move must remember to clear the flag (easy to miss in future moves) | Same problem as B at claim time |
| Forward only | Yes: old events have no `realConflict`, so existing cards keep their counts, even after a projection rebuild | Rebuild re-derives the column; forward only only if it also keys on the marker | Yes |
| bottleneck.ts `[]` emitter | No marker, so it counts | Must special-case | Must special-case |

**Recommendation: A.** It is the smallest change, all in one place (`stop-loss.ts`). It is decided from recorded data
(event type + `realConflict` marker + the transition that moved the card), never from message text. It is backward
compatible (optional field), and new moves into Build added later count by default, which is the safe failure.

## Design

### 1. Mark the real conflict (packages/shared, apps/server/src/commands/rebase.ts)

`packages/shared/src/events/card.ts` L391:

```ts
defineEvent(
  'RebaseConflict',
  z.object({
    cardId: Id, stage: Stage, baseBranch: z.string(), conflictedFiles: z.array(z.string()),
    /** Set by the rebase path when git listed conflicting files (isRealConflict). A build pass whose only cause is a
     *  marked conflict is not counted against the build-pass budget (GWP-411). Absent on older events and on the
     *  DevOps-failure event (dispatcher/bottleneck.ts), which therefore count. */
    realConflict: z.boolean().optional(),
  }),
),
```

`rebaseConflictEvents` payload: `{ cardId, stage, baseBranch, conflictedFiles: [...files], realConflict: true }`. Leave
`bottleneck.ts` alone, so it stays unmarked. Keep `rebaseConflictText` and the thread message unchanged (requirement 7).

### 2. The rule (apps/server/src/commands/stop-loss.ts)

A **build-pass window** is `(lo, hi)` in `events.seq` order. `lo` is the `event_seq` of the card's previous build handoff
(0 if none). `hi` is the `event_seq` of this build handoff (or +infinity for the pass about to start). The pass is
**rebase-only** when all of these hold:

1. at least one `card_transitions` row in the window has `to_stage='build'`, `from_stage IS DISTINCT FROM 'build'`,
   `reason='RebaseConflict'`, and its event (`events.seq = t.event_seq`) has `payload->>'realConflict' = 'true'`;
2. no other row in the window has `to_stage='build'` and `from_stage IS DISTINCT FROM 'build'` (ChangesRequested,
   TestFailed, StageCompleted, EvidenceLapsed, CardMovedByManager, an unmarked RebaseConflict, CardCreated with
   from_stage NULL, ...);
3. no person grant in the window: the same event clause `personGrantSinceLastBuild` uses for stage `build`, windowed
   by `ev.seq`. Extract that WHERE clause into one shared SQL fragment so the two cannot drift.

Only stage entries are considered (from_stage ≠ build). This keeps two things right. A conflict at the builder's own
pre-shift rebase while the card is already in Build for a review finding is mixed, because the ChangesRequested entry
counts (requirement 3). Status-only transitions inside Build (claim, release, DevOps park and unpark, TestEnvironmentReady) are
ignored.

Sketch (the builder adapts it to the file's helpers):

```ts
/** SQL: the build pass in the event window (lo, hi) was caused only by a real rebase conflict (GWP-411). $1 = card id, $2 = card stream. */
const rebaseOnlyWindow = (lo: string, hi: string) => `(
  EXISTS (SELECT 1 FROM card_transitions t JOIN events ev ON ev.seq = t.event_seq
           WHERE t.card_id = $1 AND t.to_stage = 'build' AND t.from_stage IS DISTINCT FROM 'build'
             AND t.event_seq > COALESCE(${lo}, 0) AND t.event_seq < COALESCE(${hi}, 9223372036854775807)
             AND t.reason = 'RebaseConflict' AND ev.payload->>'realConflict' = 'true')
  AND NOT EXISTS (SELECT 1 FROM card_transitions t LEFT JOIN events ev ON ev.seq = t.event_seq
           WHERE t.card_id = $1 AND t.to_stage = 'build' AND t.from_stage IS DISTINCT FROM 'build'
             AND t.event_seq > COALESCE(${lo}, 0) AND t.event_seq < COALESCE(${hi}, 9223372036854775807)
             AND NOT (t.reason = 'RebaseConflict' AND COALESCE(ev.payload->>'realConflict', '') = 'true'))
  AND NOT EXISTS (SELECT 1 FROM events ev WHERE ev.stream_id = $2 AND ev.actor_kind = 'user'
             AND ev.seq > COALESCE(${lo}, 0) AND ev.seq < COALESCE(${hi}, 9223372036854775807)
             AND ${PERSON_GRANT_CLAUSE /* with 'build' as the stage */})
)`;
```

`cardUsage` builds:

```sql
WITH bh AS (
  SELECT h.event_seq, h.created_at,
         lag(h.event_seq) OVER (ORDER BY h.event_seq, h.created_at) AS prev_seq
    FROM card_handoffs h WHERE h.card_id = $1 AND h.stage = 'build'
)
SELECT count(*) FILTER (WHERE bh.created_at >= ${SINCE} AND NOT ${rebaseOnlyWindow('bh.prev_seq', 'bh.event_seq')})::int AS builds
  FROM bh
```

`lag` runs over all build handoffs (before the `SINCE` filter), so the first pass after the baseline gets the right
window. Keep the review-round count (`changes`) query as it is, as a separate query or the same CTE. `card_handoffs.event_seq`,
`card_transitions.event_seq` and `events.seq` are all bigint.

New `CardUsage` field, filled by the same function:

```ts
/** The build pass about to start (since the last build handoff) was caused only by a real rebase conflict: it will not be counted. */
pendingBuildPassFree?: boolean;
```

computed as `rebaseOnlyWindow('(SELECT max(event_seq) FROM card_handoffs WHERE card_id=$1 AND stage=\'build\')', 'NULL')`.

### 3. The claim gate (apps/server/src/dispatcher/claim.ts ~L153)

```ts
const limit = limitReached(usage, budget, {
  buildPass: isBuild && !granted && !usage.pendingBuildPassFree,
  reviewStart: isReview && !granted,
});
```

Do not put the flag into `limitReached` itself. Its `reviewRound` and `preReview` branches check the pass a rejection
is about to cause, which is never rebase-only. `limitReached` stays pure and unchanged (the GWP-316 unit test stays as it is).
The shifts check after it is unchanged (requirement 6). A card that is at its shifts cap too still parks on shifts, as
today.

### 4. Nothing else changes

- `projections/cards.ts` `RebaseConflict`: `rework_round + 1` stays (the rework is visible as a rework, and the review-round
  count does not read rework_round).
- `personGrantSinceLastBuild`, the review-round count, TestFailed rework, `limitReached`, stop-loss routing and
  extensions are unchanged, apart from extracting the shared grant clause.
- Runner code, `isRealConflict` and the GWP-112 empty-file rule are unchanged. `costs/causes.ts` and `costs/benchmark.ts`
  already treat `RebaseConflict` on their own.
- No migration. No change to recorded data.

### Data and compatibility

- Forward only: events written before this change have no `realConflict`, so their passes keep counting. A projection
  rebuild gives the same numbers, because the rule reads the marker on the event, not a derived column. The count is
  derived on read from `card_handoffs` + `card_transitions` + `events`, but because of the marker it only exempts passes
  whose conflict was recorded after the deploy.
- The new field is optional, so older events still parse. Older runners are irrelevant (the server sets it).

## Risks

- **A future move into Build that bypasses `mutateCard`** would not be seen as another cause. The risk is small: all
  current moves use it, and an unseen entry only matters when a marked conflict is also in the same window. The comment
  on `rebaseOnlyWindow` should say the rule relies on `card_transitions`.
- **Test fixtures with `event_seq = 0`.** `stop-loss-hard.test.ts` inserts handoffs with `event_seq 0` and no
  transitions. Their windows are empty, so they are not exempt and the existing tests still count. New tests must use
  real events (the pipeline helpers), or insert events, transitions and handoffs with consistent `seq` values.
- **Query cost**: three correlated EXISTS per build handoff, run per claim and per review rejection. A card has a few
  handoffs and transitions, and `card_transitions(card_id)` and `events(stream_id)` are already used per card the same
  way. Acceptable. Check that there is an index on `card_transitions(card_id)` (0007_cards.sql), and do not add one in
  this card unless it is missing.
- **Held finalize conflict, DevOps fails** (`bottleneck.ts`, `conflictedFiles: []`). The cause is a real conflict at
  finalize, but per requirement 4 and the brief it keeps counting. This is a conscious choice. I filed it as a backlog
  suggestion so the owner can decide whether to mark it later (it would be one `realConflict: true` in bottleneck.ts).

## Acceptance criteria → design

| AC | How it is met | Test |
|---|---|---|
| Only cause real conflict → count unchanged, budget shown the same | Marked `RebaseConflict` is the only entry into Build in the window, so the handoff is excluded in `cardUsage`. `card-facts` and the stop-loss text read the same usage | T1, T6 |
| At cap + real conflict → back to Build, not escalated | `pendingBuildPassFree` lifts the claim gate's build-pass check, and the resolving handoff is not counted | T2 |
| Review / test / handoff-check / person send-back still +1 | Their entries (ChangesRequested, TestFailed, StageCompleted, CardMovedByManager, ...) are non-rebase entries, or the person grant clause matches | T3 |
| Mixed cause +1 | Rule clauses 2 and 3 | T4 |
| Non-real conflict unchanged | Callers only emit on `isRealConflict`. The `[]` bottleneck event is unmarked, so it counts | T5 |
| GWP-316/353 cap rules unchanged | `limitReached` and `personGrantSinceLastBuild` unchanged. Only `buildPass` at claim gets the extra `!pendingBuildPassFree` | existing stop-loss-hard, stop-loss-baseline, question-loop-stop-loss |
| Thread still shows the message | `rebaseConflictEvents` keeps the `rebaseConflictText` message | T1 asserts it |
| Server tests both ways | T1-T6 below | — |

## Test plan for the builder (apps/server, vitest)

Extend `apps/server/test/rebase-conflict.test.ts` (helpers: `pipeline(w, r)`, `p.toTest`, `p.reject('Tess', 'rebase_conflict', {conflictedFiles})`, `p.run`, `cardRow`, `eventsOfType`) and use `cardUsage` from `stop-loss.ts`:

1. **T1 rebase-only pass not counted**: `toTest` (1 build pass). Tester rejects with `rebase_conflict` + files, so the card
   is in build, `RebaseConflict.realConflict === true`, and the thread has the message. Run the builder's handoff:
   `cardUsage().buildPasses` is still 1, and `rework_round` is 1.
2. **T2 at cap**: set `projects.stop_loss` so the card size has `buildPasses: 1`. `toTest`, then the conflict. Run the
   dispatcher: the card is claimed by a builder (no `stop_loss` desk item, status not blocked). After the handoff the
   usage is still 1/1.
3. **T3 normal rework counts**: a reviewer `ChangesRequested` then the build handoff gives +1. A TestFailed rework then
   the build handoff gives +1. A person's send-back gives +1 (reuse the stop-loss-hard grant fixtures).
4. **T4 mixed**: the reviewer requests changes (card in build), then the builder's own pre-shift rebase conflicts
   (`p.reject('Bea', 'rebase_conflict', {conflictedFiles})`), then the handoff gives +1. And: a conflict sends the card to
   build, then the owner moves it to build / sends it back (a person grant), then the handoff gives +1.
5. **T5 non-real**: `p.reject('Tess', 'rebase_conflict', {conflictedFiles: []})` behaves as today (no RebaseConflict
   event, no Rework). The bottleneck-style unmarked `RebaseConflict` with `[]` (append the event directly, or drive
   `unparkPass`) followed by a build handoff gives +1.
6. **T6 every entry path**: the same "count unchanged" assertion for a finalize conflict (`applyFinalizeResult`, see the
   existing finalize conflict tests for the fake runner's finalize result) and a test-environment run conflict
   (`applyRunStatus`, see `rebase-error-routing.test.ts`). T1 covers `applyShiftRejected`.

Run the whole `apps/server` unit suite in the foreground with a hang limit. In particular `rebase-conflict`,
`rebase-error-routing`, `stop-loss-hard`, `stop-loss-baseline` and `question-loop-stop-loss` must stay green.
