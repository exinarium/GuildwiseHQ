# GWP-316: the rework cap is hard (review hardening 1/4)

## Question

Once a card has used its build-pass or review-round budget, can it get another build pass or review round without a
recorded decision (a CEO stop-loss arbitration or an owner decision)? Is the CEO's extension limit enforced on the
server? Is every extra pass traceable to a decision tied to the card? And what does the GWP-236 history (13/9 build
passes, 3/8 review rounds, 50/50 shifts after 5 extensions) show?

Short answer: **no, the cap is not hard today.** The review-round budget holds. The shift budget holds. The
**build-pass budget is soft**: it is only checked when a reviewer or a test failure sends the card back, so every other
route to Build skips it. The **CEO limit is enforced only by routing**: the fourth stop-loss item goes to the owner's
desk, but the server still accepts the CEO answering it, or dismissing it by moving the card. All four gaps can be fixed
in this card (about 150 to 250 lines with tests). Nothing needs to be split out.

## How the budget works today (apps/server/src/commands/stop-loss.ts)

- `cardUsage` counts, from the card's baseline: build passes = `card_handoffs` rows with `stage='build'`; review
  rounds = review handoffs with `outcome='changes'` plus `TestFailed{rework:true}` events; shifts = card shifts outside
  design and closing stages.
- `stopLossBudget` = project setting (else `DEFAULT_STOP_LOSS`: small 2/2/10, medium 3/2/15, large 4/3/25) plus
  `stopLossExtensions × STOP_LOSS_EXTENSION` (1/1/5).
- `stopLossExtensions` = resolved (`answered` or `dismissed`, not `keep_blocked_until`) `stop_loss` desk items of the
  card since the baseline. So every extension is one desk item tied to the card (`desk_items.card_id`).
- `limitReached(usage, budget, next)`:
  - `next.reviewRound`: refuses when `reviewRounds + 1 >= budget.reviewRounds` or `buildPasses >= budget.buildPasses`.
  - `next.preReview`: build passes only.
  - no `next`: shifts only.
- `stopLossEvents` raises one blocking, pinned `stop_loss` question (the card goes to `blocked`). It raises nothing
  when one is already open, or when the loop breaker already parked the card.
- `stopLossRoute`: with an active, reachable CEO, the item is held for the CEO (`triage` pending) until
  `ceoStopLossArbitrations >= CEO_STOP_LOSS_ARBITRATIONS` (3). After that it goes to the owner's desk without a hold.
  Without a CEO it goes to the card's architect until `stopLossExtensions >= AGENT_STOP_LOSS_EXTENSIONS` (3), then to
  the owner's desk. `tester_loop` uses the same route, with its own CEO count.

The "CEO extension limit" in this card is `CEO_STOP_LOSS_ARBITRATIONS = 3` per card and per subkind (`stop_loss`,
`tester_loop`). It is a code constant. It is not one of the `CeoLimits` in `packages/shared/src/ceo/policy.ts`: those
are hires, actions per hour and similar, and are a different mechanism even though the CEO engine also uses a field
called `limitReached`.

## Findings: every path that starts a build pass or a review round

| # | Path | Starts | Budget check today | Verdict |
|---|------|--------|--------------------|---------|
| 1 | Dispatcher `claim()` (`dispatcher/claim.ts` ~L136). This is the only place any card shift starts: overflow, preferred and resume all go through it | any shift | `limitReached(usage, budget)` with no `next`, so it checks **shifts only** | Shifts are hard. **Build passes and review rounds are not checked here (G1, G2)** |
| 2 | Shift report `ChangesRequested` from review, merge_review or pre_review (`commands/shifts.ts` ~L560) | rework build pass, counts a review round | `reviewRound: true` (pre_review: `preReview`). Parks through `stopLossEvents` and gives no builder affinity | Hard |
| 3 | Test failure `testReworkEvents` (`commands/test-rework.ts` ~L107), called from `testing.ts` | rework build pass, counts a review round | `reviewRound: true`, parks | Hard |
| 4 | Tester-loop answer "builder" (`tester-loop.ts testerLoopAnswered`) | rework build pass | goes through `testReworkEvents` (row 3) | Hard |
| 5 | Tester rework `TestReworkRequested` (tester to tester) | tester shift (not a build pass, not a review round) | `TESTER_REWORK_CAP` / `TESTER_TOTAL_REWORK_CAP`, then a `tester_loop` question through `stopLossRoute`. Its shifts count toward the shift budget at claim | Hard for this guarantee. The CEO answer gap (G3) applies to its arbitration |
| 6 | `RebaseConflict` (rebase.ts, and the DevOps conflict failure in dispatcher/bottleneck.ts) | build pass | none | **Soft (G1)** |
| 7 | `EvidenceLapsed`, `InternalRefInHistory` (system, back to Build) | build pass | none | **Soft (G1)** |
| 8 | Generic `StageCompleted{rework}` from an agent outcome (custom templates "Not good enough", `shifts.ts` ~L945) | build pass | none | **Soft (G1)** |
| 9 | Person send-backs: approval `sendBackStep` (`approval.ts`, user actor), `QaSentBack`, `RequirementGapKeptOpen`, `reopenCard` | build pass | none, but each one *is* an owner or person decision recorded on the card stream with a user actor | Allowed (owner decision). Must keep working |
| 10 | Owner or manager move `moveCardWithNotice` (routes/cards.ts) | build pass or review | none. It dismisses an open stop-loss item, which counts as an extension | Allowed (owner decision) |
| 11 | CEO `card.move` (`ceo/actions6.ts`, through `moveCardWithNotice` with the CEO agent as actor) | build pass or review | none. It dismisses the card's open stop-loss item, which counts as an extension and a CEO arbitration, **even when the item was routed to the owner past the CEO limit** | **Gap (G1, G4)** |
| 12 | CEO `desk.answer_question` (`ceo/actions.ts` `answer`) on a `stop_loss` or `tester_loop` item | extension (one more build pass and review round) | `deskItem()` returns any open item of the org, and policy `question:stop_loss` is `decide`. **No check of `ceoStopLossArbitrations`** | **Gap (G3)** |
| 13 | CEO `desk.triage dismiss` | n/a | only plain alerts (not blocking, not pinned), and stop-loss items are both | Safe |
| 14 | Architect answer (`escalation.ts applyQuestionReport`) | extension | refused unless `item.routed_agent_id === agent.id`. Past 3 extensions the item is routed to the manager | Hard (server-side through routing and the answer guard) |
| 15 | Resume or retry after a stop: stop-loss, loop-park or repeat answer (`projections/desk.ts unblock`), back-off expiry | re-queues the card, then claim (row 1) | through claim | Inherits row 1 (G1, G2) |
| 16 | `startPrReviewRound` (`commands/pr-review-rounds.ts`) | **not a card review round**. It reviews an external pull request in a PR-only repository. `pr_reviews` has no card link (migration 2900) | own caps: `mayStart` allows one round per PR, retried only on `no_token` or `heads_differ` (at most `MAX_HEADS_DIFFER_ROUNDS`). A manual round is for the spend owner only | Out of scope for the card budget. The planner's "likely gap" does not apply |
| 17 | `@mention` work in the card folder (`card_mentions`) | comment session, no handoff | claim waits while one runs | Not a build pass (no handoff) |

### Gaps

- **G1, the build-pass budget is soft.** Build passes are checked only in rows 2 to 4. Rows 6, 7, 8 and 11 put the card in
  Build with no check, and claim checks only shifts. So build passes pile up until the shift budget stops the card.
  That is exactly the GWP-236 pattern below.
- **G2, there is no review-round check when a review starts.** The rejection that reaches the budget does park the card
  (row 2), so rework never runs without a decision. But a card that reaches Review again with
  `reviewRounds >= budget` gets another review shift without a decision. It can get there through a CEO move to review,
  or through a `keep_blocked_until` answer that does not count as an extension and is released later.
- **G3, a CEO answer past the CEO limit is accepted.** `stopLossRoute` stops *holding* the fourth item for the CEO,
  but the CEO's `answer` action still resolves it (`deskMode('question','stop_loss')` is `decide`). Each such answer is
  a fifth, sixth, ... CEO arbitration and an extension. The same holds for `tester_loop`.
- **G4, a CEO move past the limit dismisses the owner's item.** `card.move` dismisses every open blocker of the card
  (`moveCardIn`). A dismissed stop-loss item counts as an extension. Because the actor is the CEO agent, it also counts
  as a CEO arbitration past the limit.

The existing test `ceo-authority.test.ts › goes to the owner on the 4th arbitration` only checks the routing of the
fourth item. It never tries the CEO answer or the CEO move on that item, so G3 and G4 are untested.

## GWP-236: what the history shows

Sources: the ledger (`aom ledger search "GWP-236 used its budget"`, `"... build passes budget"`) and the vault
decisions `projects/gwp/decisions/2026-12-17-gwp-236-used-its-shifts-budget-*`.

GWP-236 is a large card. Large default 4/3/25 plus 5 × (1/1/5) = **9/8/50**, which matches the reported budget, so 5
extensions were counted. The stop-loss items in order:

| Stop-loss | Usage at the time (build / review / shifts) | Extensions before | Decided by | Record |
|---|---|---|---|---|
| 1 | about 4/4 build passes (build passes) | 0 | not found by ledger search. Most likely a CEO dismissal by moving the card (a dismissal writes no ledger entry) | desk item (a SQL check is below) |
| 2 | 5/5, 3/4, 19/30 (build passes) | 1 | **CEO** (Ada), option o1 | ledger 5a7c3cce |
| 3 | **7/6**, 4/5, 26/35 (build passes) | 2 | **CEO** (Ada), o1 | ledger 1d8b2f81 |
| 4 | **10/7**, 3/6, 40/40 (shifts) | 3 | **owner**, o1 | ledger 326f478e, vault decision |
| 5 | **12/8**, 3/7, 45/45 (shifts) | 4 | **owner**, o1 | ledger abc4c723, vault decision |
| 6 | **13/9**, 3/8, 50/50 (shifts) | 5 | **owner**, o1 (sixth extension) | ledger f993b4f0, vault decision |

Conclusions:

1. **Every extension was a recorded decision tied to the card, and the CEO stayed within its limit.** From the fourth
   stop-loss on, the owner answered: three owner decisions, recorded in the ledger and the vault. That matches
   `stopLossRoute` sending the fourth item to the owner after 3 CEO arbitrations. Two CEO answers are in the ledger.
   The third CEO arbitration is most likely stop-loss 1, a dismissal by a CEO move, which `ceoStopLossArbitrations`
   counts. The five extensions behind 9/8/50 are therefore within the CEO limit (3) plus owner decisions (2, and a
   third owner decision afterwards). Nothing shows the CEO going past its limit. G3 and G4 were not used here, but
   nothing would have stopped them.
2. **The passes were not all covered by decisions.** Build passes ran ahead of the budget between stop-losses: 7/6 when
   stop-loss 3 fired, then 10/7, 12/8 and 13/9. Four build passes ran with no decision that allowed them. The ledger
   shows where they came from: repeated conflict rework (for example "GWP-236 has a conflict DevOps could not resolve
   ... Send to builder (owner rule, twice before)" and "the card is parked at its 4th stop-loss: grant that pass
   first"). That is G1: conflict rework (`RebaseConflict`) and the other system send-backs never check build passes,
   and from stop-loss 4 on only the shift budget stopped the card.
3. Review rounds stayed within budget (3/8). One anomaly: review-round usage dropped from 4 (stop-loss 3) to 3
   (stop-loss 4). Usage should never go down. Explained by GWP-353 (see
   `GWP-353-part-of-2-0-before-the-production-release-rework-c.md`): the stored count never went down. Stop-loss 3 was
   raised by a `pre_review` or `merge_review` rejection, and the stop-loss text added that rejection (+1) although
   `cardUsage` counts only `review` handoffs. The real count was 3. Stop-losses 4 to 6 were raised at claim and show the
   real count. GWP-353 fixes it: the +1 applies only to counted stages, and a `merge_review` rejection now counts as a
   review round. (A projection rebuild cannot cause it: `card_handoffs` is append-only and re-derived row for row.)

SQL for whoever has database access, to confirm row 1 and the CEO count:
`SELECT d.id, d.status, d.created_at, d.answered_by_agent_id, d.data->'ceoDecision' IS NOT NULL AS ceo, (SELECT actor_kind || ':' || actor_id FROM events e WHERE e.stream_id='desk-'||d.id AND e.type IN ('DeskItemResolved','QuestionAnswered') LIMIT 1) AS by FROM desk_items d JOIN cards c ON c.id=d.card_id WHERE c.ref='GWP-236' AND d.subkind='stop_loss' ORDER BY d.created_at;`

## Options

**Where to enforce the build-pass budget.**

- A. A check at every emitter of a send-back to Build (rows 6, 7, 8, 11 and any future one). This is spread over 6+
  places, and every new send-back route reopens the gap.
- B. **One backstop at the place a build pass starts: `claim()`** (recommended). Claim is the only way a card shift
  starts (checked: the only `status='claimed'` update is in `claim.ts`). It already parks for shifts, so all current and
  future routes are covered. Rows 2 to 4 stay as they are: they park earlier, at the rejection, with the reviewer's
  context.

**What counts as the owner's decision at claim.** A person sending a card back (rows 9 and 10) must keep working
("a legitimate recorded decision must still unlock exactly what it grants"). When the card had an open stop-loss item,
the owner's move already dismisses it, and that counts as an extension. The remaining case is a person sending back a
card that is not parked (an approval or QA send-back at budget). Options:

- B1. Let it park at claim, so a stop-loss item comes up and the owner or the CEO answers it. This is safe, but the
  owner decides twice, and the CEO could make the second decision for them.
- B2. **Treat one person send-back since the last build handoff as the grant for that one pass** (recommended). It is
  read from the card's event stream: `actor_kind='user'` and type in a fixed list. Exactly one pass is granted, because
  the next build handoff moves the window.

**Where to enforce the CEO limit.** In the two CEO actions that can resolve a stop-loss or tester-loop item: `answer`
in `prepare` and `card.move` in `prepare`. Both are server-side; the CEO only reaches them through the action RPC. A
refusal in `prepare` is the existing pattern for CEO authority rules (see the environment-problem and tester-loop
cancel refusals). The CEO can still *recommend* an answer to the owner (`engine.ts` recommend path).

## Recommendation and design

### 1. `apps/server/src/commands/stop-loss.ts`

a. Extend `limitReached` (pure function) with two claim-time flags:

```ts
export function limitReached(
  usage: CardUsage,
  budget: StopLossBudget,
  next: { reviewRound?: boolean; preReview?: boolean; buildPass?: boolean; reviewStart?: boolean } = {},
): 'review rounds' | 'build passes' | 'shifts' | null {
  if (next.preReview) return usage.buildPasses >= budget.buildPasses ? 'build passes' : null;
  const rounds = usage.reviewRounds + (next.reviewRound ? 1 : 0);
  if (next.reviewRound && rounds >= budget.reviewRounds) return 'review rounds';
  if (next.reviewRound && usage.buildPasses >= budget.buildPasses) return 'build passes';
  // claim: a build pass about to start, a review about to start
  if (next.buildPass && usage.buildPasses >= budget.buildPasses) return 'build passes';
  if (next.reviewStart && usage.reviewRounds >= budget.reviewRounds) return 'review rounds';
  if (!next.reviewRound && usage.shifts >= budget.shifts) return 'shifts';
  return null;
}
```

The existing semantics do not change: rows 2 and 3 pass exactly what they pass today. Note `>=` in both new checks:
pass N+1 may start only while `usage < budget`. That is consistent with row 2, which parks when
`buildPasses >= budget`. A build pass that spans several shifts (a question, a crash) does not trip it, because usage
grows only at the build handoff.

b. New helper, the owner grant (B2):

```ts
/** A person (owner or manager, not an agent) sent the card back to work since its last build handoff: that decision
 *  grants the next pass. Exactly one: the next build handoff moves the window. */
export const PERSON_PASS_EVENTS = ['CardMovedByManager', 'CardReopened', 'QaSentBack', 'RequirementGapKeptOpen', 'StageCompleted'] as const;
export async function personGrantSinceLastBuild(db: Queryable, cardId: string): Promise<boolean> {
  const r = await one(db,
    `SELECT 1 FROM events ev
      WHERE ev.stream_id = $2 AND ev.actor_kind = 'user' AND ev.type = ANY($3::text[])
        AND ev.created_at > COALESCE((SELECT max(h.created_at) FROM card_handoffs h WHERE h.card_id=$1 AND h.stage='build'),
                                     '-infinity'::timestamptz)
      LIMIT 1`, [cardId, `card-${cardId}`, PERSON_PASS_EVENTS]);
  return !!r;
}
```

Use `streamId.card(cardId)` rather than the literal if the helper is available. `StageCompleted` with a user actor
only comes from person steps (`approval.ts` send-back, and the design gate approval, which is the first build and
harmless). The CEO's card move has `actor_kind='agent'` (asserted by an existing test), so it is never a person grant.
Check once that no CEO action appends card-stream events with `userActor(owner)`. The CEO's
`QuestionAnswered`/`LedgerEntryAdded` do use the owner as actor, but on desk and ledger streams, which this query does
not read.

c. New helper, the CEO limit, server-side:

```ts
/** Why the CEO may not resolve this card's stop-loss (or tester-loop) item: it already arbitrated it
 *  CEO_STOP_LOSS_ARBITRATIONS times. Null when it may. */
export async function ceoArbitrationRefusal(db: Queryable, cardId: string, subkind: string): Promise<string | null> {
  const done = await ceoStopLossArbitrations(db, cardId, subkind);
  if (done < CEO_STOP_LOSS_ARBITRATIONS) return null;
  const what = subkind === DESK_SUBKIND.stopLoss ? 'stop-loss' : 'tester loop';
  return `you arbitrated this card's ${what} ${done} times already (the limit is ${CEO_STOP_LOSS_ARBITRATIONS}): only the owner can let it go on. Recommend an answer to the owner instead.`;
}
```

d. Optional, for tracing: `stopLossGrants(db, cardId)` lists the resolved stop-loss items that `stopLossExtensions`
counts: id, status, created_at, resolver (`answered_by_agent_id`, or the actor of the `DeskItemResolved` /
`QuestionAnswered` event), and ledger entry id. Share the WHERE clause with `stopLossExtensions` (one SQL constant) so
the two cannot drift. The test for "each extra pass is traced" uses it. `card-facts.ts` may show it next to the budget.
This is nice to have; the test can also query directly.

### 2. `apps/server/src/dispatcher/claim.ts` (the backstop, G1 and G2)

In the existing stop-loss block (~L136):

```ts
if (row?.status === 'queued') {
  const usage = await cardUsage(tx, row.id);
  const budget = await stopLossBudget(tx, row);
  const granted = (row.stage === 'build' || REVIEW_STAGES.has(row.stage)) && (await personGrantSinceLastBuild(tx, row.id));
  const limit = limitReached(usage, budget, {
    buildPass: row.stage === 'build' && !granted,
    reviewStart: REVIEW_STAGES.has(row.stage) && !granted,
  });
  if (limit) { ...unchanged: stopLossEvents, append, return null }
}
```

`REVIEW_STAGES = new Set(['review', 'merge_review'])`. Not `pre_review`: it is not a review round. Only the stage id
`build` counts, because `cardUsage` counts only `card_handoffs.stage='build'`. Note that `limitReached` keeps its
shifts check whenever `reviewRound` is false, so the shift cap is unchanged.

Behaviour change to call out in the PR: a card at its build-pass budget that is sent back by a conflict, lapsed
evidence, a refused history or a CEO move now stops for a decision before the builder runs. That is the guarantee the
card asks for. The GWP-236 ledger shows the owner already expected it ("grant that pass first or the builder will not
run").

### 3. `apps/server/src/ceo/actions.ts` (`answer.prepare`, G3)

After the existing refusals:

```ts
if (item.card_id && (item.subkind === DESK_SUBKIND.stopLoss || item.subkind === DESK_SUBKIND.testerLoop)) {
  const why = await ceoArbitrationRefusal(tx, item.card_id, item.subkind);
  if (why) return { ...base, refuse: why };
}
```

### 4. `apps/server/src/ceo/actions6.ts` (`move.prepare`, G4)

Before returning `data`: for the card's open blockers that `moveCardIn` would dismiss, with subkind `stop_loss` or
`tester_loop` (`card_blockers JOIN desk_items` where `status='open'`), apply `ceoArbitrationRefusal`. If it refuses,
the move is refused with the same text ("... the owner decides; recommend instead"). A move of a card with no open
stop-loss item is still allowed: if the card is at its budget, the claim backstop parks it and the new item goes
through `stopLossRoute`. That is either a counted CEO arbitration or the owner.

Do not touch the owner's move, the owner's desk answer, or `routes/*`: those are the owner decisions that must keep
unlocking (one extension per resolved item, unchanged).

### Data model and events

No schema change, no new event, no migration. Everything is read from `card_handoffs`, `events`, `desk_items`. The
projections are untouched, so replay is safe.

### Risks

- **More stop-loss items** on cards that hit conflicts at their build budget. That is intended. The item text already
  names the limit ('build passes').
- **The person-grant list** must include every person send-back type, or the owner's send-back parks once more (a
  B1-style extra decision, not a bypass). The failure mode is safe.
- **The CEO in owner chat:** an owner who tells the CEO in chat to "go on" past the limit gets a refusal and answers on
  the desk. That is intended: the recorded decision must be the owner's.
- **Concurrency:** claim runs under the append lock with the card read in the same transaction, and the CEO prepare
  reads outside the execute transaction. A race between two CEO answers on two items of one card cannot happen,
  because only one stop-loss item per card is open at a time (`stopLossEvents` dedups).
- **GWP-318 (verdict binding)** may add another send-back to Build (an approval lapse). The claim backstop covers it
  with no change. No code overlap.

## Tests (apps/server/test). They need the test Postgres (see CLAUDE.md), and the server tests are DB-backed

Extend `stop-loss-baseline.test.ts`, or add `stop-loss-hard.test.ts` next to it with the same `createWorld` setup, plus
`ceo-authority.test.ts` and `test-rework.test.ts`. Seeding `card_handoffs` rows (`stage='build'`, `outcome`,
`note`, `event_seq`, `created_at`) by SQL is fine for usage, as the baseline test already does with `shifts`.

Build passes (a):
1. **claim, build pass at budget:** a card queued in `build` with `buildPasses = budget` and no decision. Run the
   dispatcher: the card is `blocked`, one open `stop_loss` item says 'build passes', and no shift or claim exists.
2. **conflict route:** a card at its build budget gets a `RebaseConflict` (use `rebaseConflictEvents`, or another
   system send-back such as `EvidenceLapsed`). After a dispatcher run it is parked, not claimed.
3. **shift report:** a reviewer `ChangesRequested` with `buildPasses = budget` parks the card, with no builder
   affinity event. A neighbour of the existing review-round case.
4. **test rework:** already covered for review rounds in `test-rework.test.ts › one counter`. Add the build-pass
   variant.
5. **tester loop:** a `tester_loop` item answered "builder" on a card at budget leaves the card parked with a
   `stop_loss` item.
6. **person grant:** the owner moves a card at budget to Build (owner route, user actor). It is claimed once. After
   the next build handoff, a system send-back parks it again: exactly one pass was granted.

Review rounds (b):
7. **claim, review at budget:** a card queued in `review` with `reviewRounds = budget` and no decision parks at the
   dispatcher ('review rounds').
8. `ChangesRequested` at the review budget parks. Already covered; keep it.

CEO (c, d):
9. **one arbitration = one pass:** the CEO answers a stop-loss item. The budget goes up by exactly
   `STOP_LOSS_EXTENSION`, the card is claimed for one build pass, and after one more build handoff and a send-back it
   parks again.
10. **CEO limit, answer:** after `CEO_STOP_LOSS_ARBITRATIONS` CEO arbitrations, the fourth item goes to the owner
    (existing). The CEO `answer` on it is **refused**. The item stays open, the card stays blocked, and the
    arbitration count and budget are unchanged.
11. **CEO limit, move:** the same setup. CEO `move` of the card is **refused** and the item is still open.
12. **owner past the limit:** the owner answers the fourth item through the desk API. It is accepted, the extensions
    go +1, and the card is queued.
13. **tester_loop:** the same CEO-limit refusal for a `tester_loop` item.

Tracing:
14. For a card with several extensions, every extension maps to a resolved `stop_loss` desk item with this `card_id`.
    Answered ones have a `LedgerEntryAdded` with `cardId` and `sourceDeskItemId`. Dismissed ones have a
    `DeskItemResolved` event whose actor is the owner or the CEO agent. Use `stopLossGrants` if built.

Mutation proof (attach both runs to the handoff):
- `limitReached` returns `null`: tests 1 to 5 and 7 fail.
- The claim flags are removed (`limitReached(usage, budget)` as before): 1, 2 and 7 fail.
- `ceoArbitrationRefusal` returns `null`: 10, 11 and 13 fail.

Restore the code, run the touched files, then the full server suite (`--maxWorkers=1` in the sandbox). Name the
suites left out (integration, E2E) in the handoff.

## Acceptance criteria and the design

| AC | Design |
|----|--------|
| Every path listed with its enforcement | Findings table (rows 1 to 17), copied into the hand-off with "fixed by" for G1 to G4 |
| No build pass past budget without a decision, refused server-side, the card stops | claim backstop (`buildPass`) plus the existing rows 2 to 4. Tests 1 to 6 |
| No review round past budget without a decision | the existing row 2 and 3 checks plus the claim `reviewStart`. Tests 7 and 8 |
| A CEO extension past the limit is refused; only the owner lets the card go on | `ceoArbitrationRefusal` in CEO `answer` and `move`. Tests 10 to 13 |
| Each extra pass traced to a decision tied to the card | extensions are resolved `stop_loss` items with `card_id` (with a ledger entry or a resolve event), and person grants are user-actor events on the card stream. Test 14 (`stopLossGrants`) |
| The test fails when the check is removed; both runs shown | the mutation runs above |
| Unfixed gaps filed as high-priority bugs | none. G1 to G4 are fixed here, and the review-round drop on GWP-236 is a backlog suggestion (data anomaly, not a bypass) |
| GWP-236 finding stated | the section above: extensions recorded and within the CEO limit; 4 build passes ran without a decision because of G1 |

Out of scope: budget sizes, `CEO_STOP_LOSS_ARBITRATIONS` / `AGENT_STOP_LOSS_EXTENSIONS` values, prompts,
`startPrReviewRound` (no card), and the seeded-defect benchmark run (GWP-319).
