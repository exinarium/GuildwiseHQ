# GWP-353: only a person's send-back passes the rework cap

## Question

1. At claim, which recorded events let a card that used its build-pass (or review-round) budget start one more pass
   without a stop-loss decision? Do an owner's forward approval and a needs-split answer (by the CEO or the owner)
   wrongly count?
2. Why did GWP-236's review-round usage go from 4 (stop-loss 3) to 3 (stop-loss 4 to 6)? Is it a counting bug?

Short answer:

1. **Yes, the grant is too wide.** `personGrantSinceLastBuild` accepts *any* of five event types with
   `actor_kind='user'` since the last build handoff, whatever the event did and wherever it sent the card. An owner
   approval, a design-gate approval, the owner moving the card to design, and the **CEO's** needs-split answer (the
   CEO acts as the owner there, so its events have `actor_kind='user'`) all count as a grant today.
2. **The real count never went down: it was 3 from stop-loss 3 on.** The "4/5 review rounds" in the stop-loss 3 text was
   one too high. When a rejection raises the stop-loss, the text adds the rejection it is reporting (+1), even when that
   rejection is never counted as a review round: a `pre_review` rejection (on purpose, not a review round) or a
   `merge_review` rejection (by mistake, see below). The next stop-losses were raised at claim and showed the real count.
   This is a display bug plus a real counting gap for `merge_review`. Both are in this code and are fixed in this card.

## Findings

### 1. What counts as a grant today (apps/server/src/commands/stop-loss.ts)

```ts
export const PERSON_PASS_EVENTS = ['CardMovedByManager', 'CardReopened', 'QaSentBack', 'RequirementGapKeptOpen', 'StageCompleted'];
// SELECT 1 FROM events WHERE stream_id=card AND actor_kind='user' AND type = ANY(list) AND created_at > last build handoff
```

Its only caller is `dispatcher/claim.ts` (~L151): `granted = (isBuild || isReview) && personGrantSinceLastBuild(...)`,
which turns off the `buildPass` / `reviewStart` checks of `limitReached`. The shift check is not affected.

Every place that writes one of these five types on a card stream, and what it means:

| Event | Writer | Actor | What it is | Grant today | Should be |
|---|---|---|---|---|---|
| `StageCompleted` `{outcome:'send_back', rework:true}` | `approval.ts decide` (~L470), approval step send back | user (the approver) | **person send-back** | yes | **yes** |
| `StageCompleted` `{outcome:'approve'}` (no `rework`) | `approval.ts decide`, approval step / design gate approve | user | **owner forward approval** | **yes (bug)** | no |
| `StageCompleted` design → build (no `rework`) | `design-size.ts needsSplitQuestionAnswered` → `designCompletionEvents(by.actor)`, answer "build it as designed" | user: the owner on the desk, **and the CEO** (`ceo/actions.ts` ~L289 passes `userActor(env.owner.id)`) | needs-split answer | **yes (bug)** | no |
| `StageCompleted` (others) | `shifts.ts` (agent), `subworkflows.ts`, `test-environments.ts`, `bottleneck.ts` (system), design handoff (agent) | agent / system | not a person | no | no |
| `QaSentBack` `{toStage}` | `qa.ts sendBackQa` (manual QA, comment required) | user | **person send-back** | yes | **yes** |
| `RequirementGapKeptOpen` | `finalize.ts resolveRequirementGapIn('rejected')`, desk only | user | **person send-back** (the projection puts the card in `build`, `rework_round+1`) | yes | **yes** (build only) |
| `CardMovedByManager` `{toStage}` | `cards.ts moveCardIn` from the owner's move route | user | person puts the card in a stage | yes | **yes, when `toStage` is the stage now claimed** |
| `CardMovedByManager` | `moveCardIn` from the CEO `card.move` (`ceo/actions6.ts`) | **agent** | CEO move | no | no |
| `CardMovedByManager` to the first stage | `needs-split.ts requestNeedsSplitIn` (owner confirm `confirmNeedsSplit`, owner "BA again", owner or **CEO** "split" answer) | user | needs-split | **yes (bug)**: the window stays open while the card goes BA → design → build | no |
| `CardMovedByManager` back to `fromStage` | `needs-split.ts needsSplitAnswered` "continue" (owner desk) | user | needs-split | **yes (bug)** | no |
| `CardMovedByManager` to the design gate | `design-gate.ts` (owner switches the gate on) | user | not a send-back to Build | **yes (bug)** | no |
| `CardReopened` `{toStage}` | `cards.ts reopenCard` (owner reopen route, owner's undo of a CEO cancel) | user | person puts a closed card back to work | yes | **yes, when `toStage` is the stage now claimed** |

The CEO cannot decide approvals, manual QA or requirement gaps (no CEO action calls `approval.ts`, `qa.ts` or
`resolveRequirementGapIn`). The CEO's `answer` on a `needs_split_decision` item only appends `QuestionAnswered` and
runs no action, so `needsSplitAnswered` is only reached from the owner's desk. The CEO's `card.move` is an agent actor.
The CEO's other "as owner" writes on card streams (`CardReassigned`, `CardModelRaised`, `TestReworkRequested`,
`LedgerEntryAdded`) are not in the list.

So the bugs are exactly two shapes:

- **B1. A `StageCompleted` by a user that is not a send-back.** An approval and a needs-split "build" answer are
  forward moves. The approval event itself says which it is: a send back carries `rework: true`, an approval does not.
- **B2. A user event that did not put the card in the stage now being claimed.** The grant ignores where the event sent
  the card. A needs-split move to the first stage (BA), a move back to design, a design-gate move, or the owner moving a
  card to design all open the window. The card then goes forward through agent stages and claims a build pass "on the
  strength of" an event that never sent it to Build. `CardMovedByManager`, `CardReopened`, `QaSentBack` and the
  approval `StageCompleted` all record `toStage`.

Needs-split moves never target the build stage in practice: `needsSplitRefusal` refuses a needs split once the card has
any build handoff (`needs_split_too_late`), so their `toStage` is the first stage or the design stage. The only theoretic
case, an owner confirming needs split on a card queued in Build that never built and then answering "continue", moves it
back to `build` with no build pass used, so no budget is passed. B2's stage filter therefore covers needs-split
completely, without reading message text and without a new event field.

### 2. The builder brief (apps/server/src/runner-gateway/brief.ts `personSendBack`)

It shows the builder the newest send-back of a person from `card.qa.lastSendBack` (projected from `QaSentBack`) and
`card.approval.lastSendBack` (projected from `ApprovalDecided{decision:'sent_back'}`, written in the same append as the
`StageCompleted{rework:true}`). Both are send-backs in the corrected grant. The brief never treats an approval or a
needs-split answer as a send-back. So after the fix the two agree: everything the brief presents as "a person sent it
back" is a grant. The grant is wider in two places, on purpose: a requirement gap kept open and an owner's manual move
or reopen into the stage. Their notes reach the builder through the thread, as today. No behaviour change in
`brief.ts`; a short comment that points to the grant check, and a test that ties them together (test 7 below).

### 3. GWP-236: why review rounds went from 4 to 3

How review rounds are counted (`cardUsage`): `card_handoffs` rows with `stage='review' AND outcome='changes'` plus
`TestFailed{rework:true}` events, since the card's baseline. `card_handoffs` is append-only (only a project deletion
removes rows; a projection rebuild re-inserts the same rows from `HandoffWritten`), and events are immutable. The
counting code did not change between 9 Dec (GWP-214) and 18 Dec (GWP-316, which changed only `limitReached` and claim).
So the stored count cannot go down, and the earlier guess in the GWP-316 doc (a projection rebuild) does not hold.

Where the stop-loss text gets its numbers:

| Raised by | Usage passed to the text |
|---|---|
| claim (`dispatcher/claim.ts`) | `cardUsage` as it is |
| test failure rework (`test-rework.ts` ~L118) | `reviewRounds + 1`. Correct: the `TestFailed{rework}` event is appended in the same batch and is counted from then on |
| review rejection (`shifts.ts` ~L600) | `reviewRounds + 1` **for every rejecting stage**: `review`, `pre_review` and `merge_review` |

The handoff is recorded with `stage: card.stage` (`shifts.ts` ~L1061). So:

- `review` rejection: the +1 is the handoff about to be counted. Correct.
- `pre_review` rejection: the lean pre-review is not a review round on purpose (`limitReached` `preReview`, comment in
  `shifts.ts`). Its handoff is never counted, but the text still adds 1. **Display bug.**
- `merge_review` rejection: the rejection check treats it as a review round (`limitReached(..., {reviewRound: true})`)
  and claim treats a `merge_review` start as a review start (GWP-316), but `cardUsage` never counts its handoff
  (`stage='review'` only). The text adds 1 that is then lost. **Counting gap**: the review-round cap never advances on
  merge-review rejections.

GWP-236 is a `code` (lean team) card: every build pass goes through `pre_review`, and its many DevOps conflict rounds
(vault decisions of 16 and 17 Dec) go through `merge_review`. Its stop-losses:

| Stop-loss | Text | Raised by | Real review rounds |
|---|---|---|---|
| 2 | 5/5 build, **3/4** review (build passes) | a rejection (claim checked only shifts before GWP-316) | 2 or 3 |
| 3 | 7/6 build, **4/5** review (build passes) | a rejection | **3** |
| 4 | 10/7, 3/6, 40/40 (shifts) | claim | 3 |
| 5 | 12/8, 3/7, 45/45 (shifts) | claim | 3 |
| 6 | 13/9, 3/8, 50/50 (shifts) | claim | 3 |

Today `aom card facts GWP-236` shows `reviewRounds: 3`. Before GWP-316 (18 Dec), the only places that could raise a
"build passes" stop-loss were a rejection (`shifts.ts`) or a test failure (`test-rework.ts`). A test failure and a
`review` rejection would have left a durable 4. The count stayed 3, so stop-loss 3 was raised by a **`pre_review` or
`merge_review` rejection** on a card already at 7/6 build passes, and its "4/5" was the uncounted +1.

The events involved: the `HandoffWritten` of that rejection (`stage` `pre_review` or `merge_review`, `outcome`
`changes`), with the `ChangesRequested` and the stop-loss `QuestionRaised` in the same append. Which of the two it
was needs the database. For someone with access:

```sql
SELECT h.created_at, h.stage, h.outcome
  FROM card_handoffs h JOIN cards c ON c.id = h.card_id
 WHERE c.ref = 'GWP-236' AND h.outcome = 'changes' ORDER BY h.created_at;
SELECT d.created_at, d.title FROM desk_items d JOIN cards c ON c.id = d.card_id
 WHERE c.ref = 'GWP-236' AND d.subkind = 'stop_loss' ORDER BY d.created_at;
```

The handoff with the same `created_at` as the third stop-loss item is the one. Either way the conclusion is the same.

**Verdict.** The drop is not a lost review round. The real count was 3 from stop-loss 3 on, and 3 was right for the
pre-review case. It is a counting bug in the same code, in two parts: (a) the text adds a round that is not counted
(pre-review), and (b) a merge-review rejection is checked as a review round but never counted (if stop-loss 3 was a
merge-review rejection, GWP-236's true count was 4). Both are fixed here. Nothing else needs a separate change.

## Options

**Narrowing the grant.**

- A. Remove types from the list (for example drop `StageCompleted` and `CardMovedByManager`). This also drops the
  approval send-back and the owner's manual move to Build, which must keep working. Rejected.
- B. Add a payload marker to the needs-split and approval events (`cause: 'needs_split'`). This needs a shared schema
  change and does not apply to events already recorded. Rejected.
- C. **Read what each event recorded** (recommended): `actor_kind='user'` (who acted) plus, per type, the recorded
  payload: `StageCompleted` only with `rework=true`, and every event only when its `toStage` is the stage the card is
  claimed in. No message text, no schema change, no migration, and it applies to past events at the next evaluation.

**The GWP-236 counting.**

- Display only: add +1 only when the rejecting stage counts. This fixes pre-review, but leaves merge-review checked as a
  round that is never counted.
- **Display plus counting** (recommended): one list of review-round stages, `review` and `merge_review`, used by
  `cardUsage`, by the +1 in the text, and by claim's `isReview`. `pre_review` stays out (owner decision in the lean
  flow). This tightens the cap for cards with merge-review rejections. That is in line with GWP-316 (the cap must not
  loosen) and with the claim, which already treats a merge-review start as a review start.

## Design

### 1. `apps/server/src/commands/stop-loss.ts`

a. One list of the stages whose rejection is a review round (exported, used by claim and `shifts.ts`):

```ts
/** Stages whose "changes" verdict is a review round. The lean pre-review is not one: only build passes cap its loop. */
export const REVIEW_ROUND_STAGES: readonly string[] = ['review', 'merge_review'];
```

b. `cardUsage`: count both stages.

```sql
count(*) FILTER (WHERE stage = ANY($2::text[]) AND outcome = 'changes')::int AS changes
-- params: [cardId, [...REVIEW_ROUND_STAGES]]
```

(Keep `SINCE` as it is; it refers to `$1`.)

c. Replace `PERSON_PASS_EVENTS` and `personGrantSinceLastBuild` with a stage-aware check. Keep the function name so
callers and tests stay recognisable; add a `stage` parameter that defaults to `'build'` (the existing tests call it
with two arguments; claim always passes `row.stage`).

```ts
/**
 * A person's send-back since the card's last build handoff grants the pass about to start in `stage`, exactly one (the
 * next build handoff closes the window). Decided by who acted (a user) and what the event recorded, never by message
 * text: an approval send back (`StageCompleted` with `rework`), a manual QA send back, a requirement gap kept open, or
 * a person moving or reopening the card into this stage. Not a grant: an approval that approves, a design-gate move, a
 * needs-split confirm or answer (owner or CEO; they record forward moves or moves to other stages), any agent or system
 * event. Extensions are counted separately (resolved stop-loss items, `stopLossExtensions`).
 * The builder brief's `personSendBack` (approval and QA send-backs) is a subset of this.
 */
export async function personGrantSinceLastBuild(db: Queryable, cardId: string, stage = 'build'): Promise<boolean> {
  const r = await one(
    db,
    `SELECT 1 FROM events ev
      WHERE ev.stream_id = $2 AND ev.actor_kind = 'user'
        AND ev.created_at > COALESCE((SELECT max(h.created_at) FROM card_handoffs h WHERE h.card_id=$1 AND h.stage='build'),
                                     '-infinity'::timestamptz)
        AND (   (ev.type IN ('QaSentBack', 'CardMovedByManager', 'CardReopened') AND ev.payload->>'toStage' = $3)
             OR (ev.type = 'StageCompleted' AND ev.payload->>'rework' = 'true' AND ev.payload->>'toStage' = $3)
             OR (ev.type = 'RequirementGapKeptOpen' AND $3 = 'build'))
      LIMIT 1`,
    [cardId, streamId.card(cardId), stage],
  );
  return !!r;
}
```

If a named list is wanted for documentation, export `PERSON_SEND_BACK_EVENTS` with the five types, but the SQL above is
the rule. Remove the old `PERSON_PASS_EVENTS` export (only `stop-loss.ts` uses it; check with grep).

Notes:
- `payload->>'rework'` is `'true'` for the JSON boolean, the same way `cardUsage` reads `TestFailed`.
- The window (last build handoff) is unchanged, so "used once" holds: the pass it unlocked ends in a build handoff
  and the same event is then before the window.
- A build pass that spans several shifts (a crash, a question) keeps its grant, as today: usage and the window move only
  at the build handoff.

### 2. `apps/server/src/dispatcher/claim.ts` (~L148)

```ts
const isReview = REVIEW_ROUND_STAGES.includes(row.stage);
const granted = (isBuild || isReview) && (await personGrantSinceLastBuild(tx, row.id, row.stage));
```

Nothing else changes: no grant → `limitReached` with `buildPass` / `reviewStart` → `stopLossEvents` raises the stop-loss
question through `stopLossRoute` (CEO, architect or owner) as today. The explicit extension ("Go on: one more build pass
and review round") is untouched: `stopLossExtensions` counts the resolved `stop_loss` items and `stopLossBudget` adds
`STOP_LOSS_EXTENSION`.

### 3. `apps/server/src/commands/shifts.ts` (~L585-602), the stop-loss text at a rejection

```ts
const counted = REVIEW_ROUND_STAGES.includes(card.stage); // the handoff about to be written is a review round
...stopLossEvents(ctx, tx, card, limit, counted ? { ...usage, reviewRounds: usage.reviewRounds + 1 } : usage, budget)
```

Better: a small exported pure helper in `stop-loss.ts`, `usageWithRejection(usage, stage)`, so it can be unit tested
without driving a shift. `test-rework.ts` keeps its +1 (correct).

### 4. `apps/server/src/runner-gateway/brief.ts`

No behaviour change. Add a one-line comment on `personSendBack` that it reads the approval and QA send-backs, which
are person grants in `personGrantSinceLastBuild` (stop-loss.ts); keep the two in step.

### 5. Docs

- This report.
- `docs/investigations/GWP-316-...md`, "GWP-236: what the history shows", conclusion 3: replace the projection-rebuild
  guess with the explanation above (done in this design commit).

### Data model, events, migrations

None. Everything is read from `events`, `card_handoffs` and `desk_items`. Past events are not rewritten. The corrected
rules apply at the next claim. Extensions already granted stay (they are desk items, not touched).

### Risks

- **Fewer implicit passes.** A card at budget that an owner approves, or that goes through the design gate or a move
  to design, now stops at claim with the stop-loss question. That is the purpose of the card. The failure mode is safe:
  one more decision, not a bypass.
- **Owner moves into another stage than the one claimed.** For example, the owner moves a card at budget to Review and
  the reviewer rejects it. The rejection check parks it as today. A move to Build grants exactly one build pass.
- **Counting `merge_review` rejections** raises the review-round usage of cards that had them. In-flight cards may
  reach their review-round budget sooner and get a stop-loss question. That is intended (the cap was soft there). The
  budget line and the question show the new count everywhere, because both read `cardUsage`.
- **Existing test fixture.** `stop-loss-hard.test.ts › a person send-back grants one pass` inserts a
  `CardMovedByManager` with payload `{}`. Real events always carry `toStage`. Give the `personEvent` helper a payload
  argument that defaults to `{"toStage":"build"}`, so that test's body stays as it is.
- `test/needs-split-question-answer.test.ts` moves the card to `investigate` by the owner's route first. That event no
  longer grants (`toStage` is not the claimed stage), which is the intended change. No assertion there depends on the
  grant.

## Tests (apps/server/test, vitest, DB-backed like the existing stop-loss tests)

Extend `stop-loss-hard.test.ts`, using its `setup`, `handoff` and `personEvent` helpers (with a payload argument). Seed
`card_handoffs` with `budget.buildPasses` build handoffs, then append the event each path really writes (same type,
actor and payload as in the table above), or call the real command where a helper exists. Then run
`dispatcher.run()`.

1. **Person send-back (approval):** user `StageCompleted {fromStage:'owner_approval', toStage:'build', outcome:'send_back', rework:true}`.
   Claimed once. After a new build handoff, `personGrantSinceLastBuild(..., 'build')` is false. Re-queue it, run the
   dispatcher: blocked with one `stop_loss` item ('build passes').
2. **Person send-back (QA, requirement gap, owner move to build):** each grants (`personGrantSinceLastBuild` true for
   `build`). The existing `CardMovedByManager` test stays green.
3. **Owner forward approval:** user `StageCompleted {toStage:'build', outcome:'approve'}` (no `rework`). Not claimed:
   blocked, one `stop_loss` item. **Fails on the current code.** Preferably also through the real approval command
   (`approveStep`, see `approval-step.test.ts` / `design-gate.test.ts` AC4).
4. **CEO needs-split answer:** (a) user `StageCompleted {fromStage:'investigate', toStage:'build', outcome:<design outcome>}`
   as `needsSplitQuestionAnswered` writes for "build"; (b) user `CardMovedByManager {toStage:<first stage>}` as
   `requestNeedsSplitIn` writes for "split", then the card set back to `build`/`queued`; (c) user `CardMovedByManager
   {toStage:'investigate'}` as `needsSplitAnswered` "continue" writes. Each: blocked, not claimed. **(a) to (c) fail on
   the current code.** If practical, drive (a) through `needsSplitQuestionAnswered` with the CEO's `by`
   (`{ user: owner, actor: userActor(owner.id), name: 'Ada (CEO)' }`), see `needs-split-question-answer.test.ts`.
5. **Explicit extension:** keep `a recorded arbitration grants exactly one more pass`. Add the check that
   `stopLossExtensions` is 1 and the budget is `base + STOP_LOSS_EXTENSION` (build passes and review rounds).
6. **Mixed sequence:** after the last build handoff, append an owner approval and a CEO needs-split answer (as in 3
   and 4a). `personGrantSinceLastBuild(id, 'build')` is false. Then append a person send-back to Build (as in 1): it is
   true, and the dispatcher claims the card once. After the next build handoff, re-queue it: parked, one `stop_loss`
   item.
7. **Brief and grant agree:** a real approval send-back (`sendBackStep`) makes `personGrantSinceLastBuild(id, 'build')`
   true, and a real `approveStep` does not.
8. **Review stages:** a person `CardMovedByManager {toStage:'review'}` grants a review start, and the same event does
   not grant a build claim.

GWP-236 regression (in `stop-loss-hard.test.ts` or `stop-loss-baseline.test.ts`):

9. `cardUsage` counts a `merge_review`/`changes` handoff as a review round and not a `pre_review`/`changes` one.
10. `usageWithRejection` (or the inline rule): `pre_review` gives the same review rounds; `review` and `merge_review`
    give +1. If a lean-flow shift helper is at hand, also: a `pre_review` rejection at the build-pass budget raises a
    stop-loss whose title shows the same review-round count `cardUsage` returns afterwards (it fails today: shows +1).

Run `stop-loss-hard`, `stop-loss-baseline`, `test-rework`, `ceo-authority`, `ceo-send-to-tester`, `question-flow`,
`needs-split-question-answer`, `approval-step`, `design-gate` with a hang limit, then typecheck and lint for
apps/server. Mutation proof for the handoff: restore the old SQL (no `rework`/`toStage` filter) and show 3 and 4 fail.

## Acceptance criteria and the design

| AC | Design |
|---|---|
| Person send-back at budget: exactly one more build pass | grant on a user send-back into the claimed stage. Tests 1, 2 |
| Owner approval at budget: no pass, stop-loss raised | `StageCompleted` only with `rework`. Test 3 |
| CEO needs-split answer at budget: no pass | no `rework` on its `StageCompleted`, and its moves are not into the claimed stage. Test 4 |
| Explicit extension still one pass and one round, counted | untouched `stopLossExtensions` / `stopLossBudget`. Test 5 |
| Send-back used once | window = last build handoff (unchanged). Tests 1, 6 |
| Tests cover the four cases and fail before the fix for approval and needs-split | Tests 1 to 6, mutation proof |
| Existing stop-loss suites pass | fixture payload default keeps `stop-loss-hard` green. Others untouched |
| GWP-236 drop explained, bug fixed with a test | section 3 of the findings, the card thread, the GWP-316 doc. Fix: `REVIEW_ROUND_STAGES` in `cardUsage` and in the text +1. Tests 9, 10 |
| Requirement 6: question and budget line reflect the counting | both read `cardUsage`; the text +1 only for counted stages |

Out of scope: budget sizes, `STOP_LOSS_EXTENSION`, CEO and agent arbitration limits, `brief.ts` content, Guildwise-Cloud.

## Build result

Built as designed. `personGrantSinceLastBuild(db, cardId, stage = 'build')` now grants only a user send-back into the
claimed stage (`QaSentBack`, `CardMovedByManager`, `CardReopened` with `toStage` = stage; `StageCompleted` with
`rework` and `toStage` = stage; `RequirementGapKeptOpen` for build). `PERSON_PASS_EVENTS` is gone. Claim passes
`row.stage` and uses `REVIEW_ROUND_STAGES` (`review`, `merge_review`). `cardUsage` counts `changes` handoffs of both
stages; the rejection stop-loss text adds the rejection through `usageWithRejection`, which adds nothing for
`pre_review`.

GWP-236, in short: the "4/5 review rounds" in its third stop-loss was raised by a `pre_review` or `merge_review`
rejection, and the text added that rejection (+1) although `cardUsage` never counted it. The later stop-losses were
raised at claim and showed the stored count, 3. No round was lost. For a `pre_review` rejection 3 was right. For a
`merge_review` rejection the true count was 4: merge-review rejections were checked as review rounds but never
counted. Both are fixed: the text adds +1 only for a counted stage, and merge-review rejections count. Covered by
`stop-loss-hard.test.ts`, "review rounds (GWP-236)".

Mutation check: with the old grant SQL (any of the five types by a user), the owner-approval case, the three
needs-split cases, the mixed sequence and the review-stage case fail. With the fix all 18 tests in
`stop-loss-hard.test.ts` pass.
