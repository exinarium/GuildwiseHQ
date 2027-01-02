# GWP-868: a card reserved for one builder while its group is reserved for another waits, nobody may take it

Base: `development` at `a8c75467e`. Type: bug, dispatcher (server only). Risk: small.

## 1. Question

On GWP-832 (29 December, 01:19 to 01:42 UTC) a queued build card had a card affinity for builder A (review findings
went back to A) while its group was reserved for builder B in `card_groups`. The card report says both are hard
clauses in the candidate query, so A was refused by the group clause and B by the affinity clause. Every builder was
free and the card stood still until B was paused by hand. The workability answer said "ok" and the board showed no
notice.

What does `development` do in this situation today? What must change so that the affinity holder A gets the card, B
and every other builder are still refused, the claim, the workability answer and the board notice agree, and the group
keeps one builder?

## 2. Findings

### 2.1 The rule the card asks for is already on `development`

The exemption was designed in GWP-635 (`docs/investigations/GWP-635-card-86-a-card-group-must-not-wait-for-a-builder-w.md`,
section "A trap the new rule opens (card affinity against group hold)", decision D3) and landed on `development` on
24 December in `810bba3f3` ("Group reservation holds a card only while its builder is free or building in the group;
board names the builder"). It is **not** on `main`: `origin/main` (`cf3f8ce0e`, 10 December) still has the old group
clause with no affinity exemption, the exact deadlock this card describes.

| Where (development) | What it does today |
|---|---|
| `apps/server/src/dispatcher/candidates.ts:202` `reserveHolderCanTake(a)` | A reservation only holds for an agent that may take the card: not excluded (review stages) and the card's risk tier is one of the agent's tiers. |
| `candidates.ts:211` `affinityInForceSql(now)` | Card affinity in force: `affinity_agent_id` and `affinity_until > now` set, and the affinity agent is active, unpaused and passes `reserveHolderCanTake`. |
| `candidates.ts:224` `groupHoldSql(now)` | The group reservation holds the card for its holder `ga` while valid, the holder is active, unpaused, passes `reserveHolderCanTake`, and is either building a card of the same group or free with its workstation seen within the offline grace (GWP-639). |
| `candidates.ts:275-278` affinity clause | While the affinity is valid and its agent active, unpaused and able to take the card, only that agent (`$1`) passes. Written inline; logically identical to `NOT affinityInForceSql(now) OR c.affinity_agent_id = $1` (see 2.3). |
| `candidates.ts:284-286` group clause | `c.group_id IS NULL OR role <> builder OR affinityInForceSql(now) OR NOT EXISTS (groupHold for someone other than $1)`. **While A's affinity is in force the group clause passes for every agent**, and the affinity clause then admits only A. |
| `candidates.ts:333-338` ORDER BY | Affinity cards of `$1` first, then the next card of `$1`'s group. Unchanged by this card. |
| `apps/server/src/dispatcher/claim.ts:308-316` `keepsHolder` | A build claim of a group card normally writes `GroupBuilderAssigned` for the claimer (hand-over or renewal). When `groupHoldSql` still holds for another builder, the claim can only have come through the card affinity, and the reservation is **not** moved or renewed (`claim.ts:351`). |
| `claim.ts` (`isCandidate`) | The claim re-runs `CANDIDATES_SQL` for that one card, so it accepts and refuses exactly as the candidate query. |
| `apps/server/src/queries/cards.ts:629-664` `groupReservations` | The board's reservation notice uses `groupHoldSql` and skips a card with `affinityInForceSql` true (`cards.ts:654`). It never names B as the one builder of a card whose affinity is in force. |
| `apps/server/src/queries/workability.ts:52-70` `AGENTS_SQL`, `judge()` | Uses only `eligibility()` (role, senior, tier, review guard, placement, env) plus online / busy / endpoint load. It reads **neither** the affinity clause nor the group clause. With free builders online it answers `ok`. |
| `apps/server/src/dispatcher/dispatcher.ts:309` `pass()` | Each free agent asks `candidateCards`; `yieldsTo` only lets a card's previous builder pick first. No other path reads `card_groups` or the affinity. `cloud/tick.ts hasQueuedWork` also goes through `candidateCards`. |

Walking the GWP-832 situation through `development` (A free, affinity for A in force; B free and online, holds the
group, not building; C free):

- A: affinity clause passes (`affinity_agent_id = $1`), group clause passes (`affinityInForceSql` true), A gets the card
  (it also sorts first for A).
- B: affinity clause fails (in force for A). Refused. Same for C.
- A's claim: `isCandidate` true; `keepsHolder` true (B free and seen within the grace, so `groupHoldSql` holds for B),
  so no `GroupBuilderAssigned`: the `card_groups` row (holder B, `until`, `last_card_id`) is unchanged.
- Next group card G3: A now has an open claim in the group but is not the holder; `groupHoldSql` still holds for B, so
  only B is offered G3.
- Board: no reservation notice on the affinity card; G3's notice names B.
- Workability: `ok`, which is true (A can take it).

So the deadlock cannot occur on `development`. The incident almost certainly ran on a server build without
`810bba3f3` (the `main` line, or a build older than 24 December). The planner's reading (planning note) is confirmed.
I could not run the server tests here (the test database at 127.0.0.1:5433 is not reachable from the design sandbox),
so this is from reading the code; the builder's new test proves it.

### 2.2 What is still missing on `development`

1. **No test of the exact GWP-832 situation.** The only test of the conflict,
   `group-reservation.test.ts:210` ("card affinity in force beats the group"), has B **busy building G2**. The incident
   had B **free and online**, which goes through the other branch of `groupHoldSql` (free and seen within the grace).
   Nothing tests that branch together with an affinity, nor C, nor the fallbacks (A paused, A's affinity expired, A
   outside its tiers), nor a real dispatcher pass, nor workability for this card.
2. **Two spellings of "affinity in force".** The affinity clause (`candidates.ts:275-278`) is written inline, while the
   group exemption, the board notice and the claim's reasoning use `affinityInForceSql`. Today they are logically the
   same, but if someone later tightens one (for example adds an online check to `affinityInForceSql`) and not the other,
   the group exemption vanishes while the affinity still blocks B: this exact deadlock comes back. The card's
   constraint asks for one shared fragment so they cannot drift.

### 2.3 The two spellings are equivalent

Inline clause: `affinity_agent_id IS NULL OR affinity_until IS NULL OR affinity_until <= now OR affinity_agent_id = $1
OR NOT EXISTS (active, unpaused, reserveHolderCanTake)`.

`NOT affinityInForceSql(now)` = `NOT (affinity_agent_id IS NOT NULL AND affinity_until IS NOT NULL AND affinity_until >
now AND EXISTS (...))` = `affinity_agent_id IS NULL OR affinity_until IS NULL OR affinity_until <= now OR NOT EXISTS
(...)` (when both columns are not null the comparison is never NULL, so no three-valued surprise). Adding
`OR c.affinity_agent_id = $1` gives the inline clause term for term. The `EXISTS` subqueries are the same text
(`aa`, `status = 'active'`, `paused_at IS NULL`, `reserveHolderCanTake('aa')`).

## 3. Options

| Option | What | Pros | Cons |
|---|---|---|---|
| **A. Test plus single fragment (chosen)** | New server test file for the GWP-832 situation and its fallbacks; the inline affinity clause is replaced by one exported fragment built on `affinityInForceSql`. No behaviour change. | Proves the incident is closed on `development`; removes the drift risk the card names; tiny diff; no existing test touched. | The "fails before the fix" proof has to be shown by removing the exemption locally (section 6), because the fix is already in. |
| B. Test only | Only the new test. | Smallest. | Leaves the two spellings that can drift (constraint: "one shared SQL fragment ... so they cannot drift"). |
| C. Also teach workability the reservations | `judge()` narrows the takers to the affinity agent or the group holder and reports "Waiting: reserved for A ..." when that one is busy or offline. | Board would explain every reservation wait. | Workability does not read these clauses today (card MUST 3 applies only "if it reads these clauses"); it is a new wording/feature, risks the AC "no new false blocker", and the conflict itself is already gone. Filed as a backlog suggestion instead. |

## 4. Recommendation and design

Option A.

**Which builder keeps the group: the current group builder B keeps the group; A taking its affinity card neither moves,
ends nor extends the `card_groups` row (already so in `claim.ts keepsHolder`).**

### 4.1 `apps/server/src/dispatcher/candidates.ts`

Add, next to `affinityInForceSql`, the one fragment for "the card affinity lets agent `agent` claim card `c`":

```ts
/**
 * The card affinity lets `agent` claim card `c` at `now`: no affinity is in force, or `agent` holds it. While it is in
 * force it decides alone who claims the card, ahead of the group reservation (affinityInForceSql exempts the card from
 * the group clause), so the two clauses can never hold one card for two different agents.
 */
export const affinityAllowsSql = (agent: string, now: string): string =>
  `(NOT ${affinityInForceSql(now)} OR c.affinity_agent_id = ${agent})`;
```

In `CANDIDATES_SQL` replace lines 275-278 (keep the comment above them) with:

```sql
  AND ${affinityAllowsSql('$1', '$9::timestamptz')}
```

Leave everything else as it is: the group clause (284-286) keeps `OR ${affinityInForceSql('$9::timestamptz')}`, the
`ORDER BY` (including its own `c.affinity_agent_id = $1 AND c.affinity_until > $9` sort key), `LIMIT 5`, every other
clause. Extend the group clause comment by one line: "The affinity holder is exempt only for the card it holds the
affinity on; everyone else is still held back (GWP-868)." No other file in `src` changes.

Name: follow the file's `...Sql` convention (`affinityInForceSql`, `groupHoldSql`, `previousBuilderSql`). Callers to
check after the change: `CANDIDATES_SQL` is used by `candidateCards` and `isCandidate` only; `affinityInForceSql` stays
exported and used by `cards.ts:654` unchanged.

### 4.2 `claim.ts`, `cards.ts`, `workability.ts`, `dispatcher.ts`

No change. `claim` goes through `isCandidate` (same SQL) and `keepsHolder` already keeps B; the board notice already
skips affinity cards; workability reads neither clause and its `ok` is true for this card; the dispatcher only calls
`candidateCards`.

### 4.3 New test file `apps/server/test/group-affinity-conflict.test.ts`

Do not edit `group-reservation.test.ts` or `rework-previous-builder.test.ts`. Copy the small helpers you need from
`group-reservation.test.ts` (world with `lean: true`, `workflowKey: 'code'`, `integrationTests: 'off'`,
`w.connectRunner()`, `freshState()`, `resetLean()`, `agree()`, `claimFor()`, `holderOf()`, `reservationOf()`); do not
import from another test file. Hire builders Ann (A), Bob (B) and Cid (C) with `hireLeanTeam(w, { builders: ['Ann',
'Bob', 'Cid'] })`. Clear `ctx().services.dispatcher.cooldown` in setup.

Setup (the GWP-832 situation): group `g-conflict` with G1 (A built it: `original_builder_agent_id = Ann`) and G2 (Bob
built it; set it out of build, e.g. `stage='done', status='done'`, so every builder is free). `card_groups` row:
holder Bob, `last_card_id` G2, `until = now() + interval '24 hours'`. G1: `stage='build', status='queued'`,
`affinity_agent_id = Ann`, `affinity_reason = 'review'`, `affinity_until = now() + interval '4 hours'`. Nobody holds an
open claim. Remember the `card_groups` row (builder, until, last_card_id) to compare later.

Cases:

1. **Dispatcher pass (AC1, AC8).** Before the pass: `agree(Ann, G1)` true, `agree(Bob, G1)` false, `agree(Cid, G1)`
   false. `cardWorkability(ctx(), [G1 row]).get(G1)` is `{ ok: true }` (not blocked, not waiting), and
   `reservationOf(G1)` is undefined (no notice naming Bob). Then `await ctx().services.dispatcher.runPass()`: G1 is
   claimed by Ann (`claimed_by_agent_id = Ann`); no claim of G1 by Bob or Cid. This is the assertion that fails without
   the exemption.
2. **Claim path (AC4, AC6).** Fresh setup: `claimFor(Bob, G1)` null, `claimFor(Cid, G1)` null, `claimFor(Ann, G1)` not
   null. The `card_groups` row is identical (same builder Bob, same `until`, same `last_card_id`). No
   `GroupBuilderAssigned` event for Ann.
3. **Group integrity (AC6).** After case 2, add G3 in build, queued, same group. `agree(Bob, G3)` true, `agree(Ann,
   G3)` false, `agree(Cid, G3)` false; `reservationOf(G3)` names Bob. `card_groups` still unchanged.
4. **Fallbacks (AC2, AC3).** Fresh setup each:
   - Ann paused (`paused_at = now()`): `agree(Bob, G1)` true, `agree(Cid, G1)` false; `reservationOf(G1)` names Bob.
   - Ann's affinity expired (`affinity_until = now() - interval '1 minute'`): `agree(Ann, G1)` false, `agree(Bob, G1)`
     true, `agree(Cid, G1)` false.
   - Ann may not take the card (G1 `risk_tier='large'`, Ann's `permissions.riskTiers = ["small"]`): `agree(Bob, G1)`
     true, `agree(Cid, G1)` false.
   - Ann fired (`UPDATE agents SET status='retired'`, as the existing tests do it): `agree(Bob, G1)` true,
     `agree(Cid, G1)` false.
5. **Single fragment (AC7).** A plain unit assertion that `affinityAllowsSql('$1', 'NOW')` contains
   `affinityInForceSql('NOW')`, so the two cannot drift silently.

### 4.4 Data model, API, UI

None. No migration, no new event, no new screen. Reservation lengths (`GROUP_BUILDER_HOURS`, affinity hours)
unchanged.

## 5. Risks

- **Changing the text of the affinity clause.** It is a 1:1 logical rewrite (section 2.3). The existing affinity tests
  (`question-flow.test.ts` "waiting inside the shift and card affinity", `code-v6.test.ts:1033`,
  `group-reservation.test.ts:210`, `rework-previous-builder.test.ts`) guard it; run them.
- **Parameter positions.** The candidate query binds `$1` = agent id and `$9` = now; pass exactly `'$1'` and
  `'$9::timestamptz'`.
- **Dispatcher pass in a test.** Both builders share the world's workstation; the workstation shift limit could stop a
  second claim in the same pass. Case 1 asserts only who got G1, so this does not matter; keep G3 out of case 1.
- **Main line.** `main` still has the deadlock. This card lands on `development` (2.0); GWP-832-like incidents on a
  `main` build end only when 2.0 ships. Not in this card's scope; worth saying in the handoff.

## 6. Proving "fails before the fix"

The fix is already on `development`, so prove the test locally: delete the line
`OR ${affinityInForceSql('$9::timestamptz')}` in the group clause, run the new file and see case 1 (and the claim case)
fail (Ann refused by the group clause), then restore the line. Do not commit that state. Say in the handoff that this was
done and what failed.

## 7. Acceptance criteria mapping

| AC | Covered by |
|---|---|
| A gets the card at the next pass, B does not | Existing exemption (`candidates.ts:285`); test case 1 |
| A paused/fired/excluded or affinity expired: only B | `affinityInForceSql` checks (unchanged); test case 4 |
| Third builder C refused | Affinity clause; cases 1, 2, 3, 4 |
| Claim accepts A, refuses B and C | `isCandidate`; test case 2 |
| Workability takeable, notice not naming B for G1 | Workability reads neither clause (answers `ok`, true); `cards.ts:654`; case 1 and 4 |
| Group keeps one builder (B), `card_groups` unchanged | `claim.ts keepsHolder`; cases 2 and 3 |
| Order and other clauses unchanged, lengths unchanged | Only the affinity clause text is replaced by its equivalent; section 2.3 |
| New test fails before, passes after | Section 6 |
| Existing affinity/group tests green and unmodified | New file only; run `group-reservation.test.ts`, `rework-previous-builder.test.ts`, `question-flow.test.ts`, `code-v6.test.ts`, `workability.test.ts`, `dependency-kind.test.ts` |

## 8. Follow-up (outside this card)

Workability ignores card affinity and group reservations entirely: a card held for an affinity agent or group builder
who is busy or offline reads `ok` while other builders are free. Suggested on the backlog as a separate item.
