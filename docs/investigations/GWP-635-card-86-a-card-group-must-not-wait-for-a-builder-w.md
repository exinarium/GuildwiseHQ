# GWP-635: a card group must not wait for a builder who is busy with another card

Base: `4114746267` (origin `development`). Type: bug, dispatcher. Must land on `development` before GWP-508 is released.

## 1. Question

A build card of a card group is held for the group's builder (the reservation holder) until the reservation expires
(24 h) or the holder is paused. The rule never checks whether the holder is free. On 24 December GWP-605 (priority 3)
waited more than 40 minutes for Niklaus, who was building GWP-626 (priority 5, not in the group), while another builder
who may take large cards was idle.

What should the rule be so that a group stays with one builder when that helps (one session moves from card to card)
but never waits for a builder who is busy elsewhere? Who keeps the rest of the group after a hand-over, so that the
group does not bounce between builders? And how does a queued card say why it waits?

## 2. Findings (current code)

| Where | What it does today |
|---|---|
| `apps/server/src/dispatcher/candidates.ts:231-237` (`CANDIDATES_SQL`, "Group builder affinity") | Hard clause. A build-stage card with `group_id` is not offered to agent `$1` when a `card_groups` row exists for `(project_id, group_id)` that has not expired, whose holder is active and unpaused and may take the card (`reserveHolderCanTake`), and whose holder is not `$1`. **It does not check whether the holder is free.** |
| `candidates.ts:182-185` `reserveHolderCanTake(a)` | The holder may take the card: review guard (build stages always pass) and risk tier. It uses the aliases `c` and `st`. |
| `candidates.ts:276-277` ORDER BY `0b` | The holder's next group card sorts first in the holder's own list. |
| `candidates.ts:225-230` card affinity clause | While `affinity_until` is valid, only the affinity agent may claim the card (a converted question, or review findings back to the builder; `AFFINITY_HOURS = 4`). |
| `dispatcher/claim.ts:299-319` | Every build-stage claim of a group card by a `builder` emits `GroupBuilderAssigned {agentId, cardId, until: now + 24 h}`. |
| `projections/code-v6.ts:67-78` | `GroupBuilderAssigned` upserts `card_groups` (one row per `(project_id, group_id)`: `builder_agent_id`, `last_card_id`, `until`, `assigned_at`). `GroupBuilderCleared` deletes the row, but nothing emits it. |
| `dispatcher/dispatcher.ts:209-260, 411-436` | `freeAgents` lists the online agents with their `active` claim count. The pass asks `candidateCards` for each agent in turn and claims the first card it can. `previousBuilderSql` is only used to order agents (a previous builder goes first). |
| `cloud/tick.ts:14-37` `hasQueuedWork` (not exported) | Calls `candidateCards` for every agent on a stopped Codespace, to decide whether to wake it. |
| `queries/workability.ts` | "Could anyone take it": it uses the `eligibility()` clauses only and ignores reservations. A held card whose other builders are free is `ok`, so the board says nothing about why it waits. |
| `packages/shared/src/api/board.ts:25-32` `BlockedReason` | The desk item that holds a card whose status is `blocked`. `BlockedReasonNotice` prints "Blocked: …" in red with an "Answer on the desk" link. |
| `runner-gateway/brief.ts:1285-1308` `affinityResume` | A builder's next build card in a group resumes the session of **that builder's** last build shift in the group. After a hand-over, the new holder starts a fresh session on its first group card and resumes from the second one on. |

How "busy" can be measured: an agent's open claims are `cards WHERE claimed_by_agent_id = a.id AND claim_id IS NOT NULL`.
The claim capacity check uses this, and so do `freeAgents.active` and `workability.busy`. It is indexed
(`cards_claimed`, migration 0007). Group ids are scoped to their project (the PK of `card_groups` is
`(project_id, group_id)`).

### A trap the new rule opens (card affinity against group hold)

Today the group holder almost never changes while it is active, so a card's affinity agent and the group holder are
the same builder. Once a hand-over is possible they can differ:

1. A builds G1. Review sends it back, so G1 gets card affinity to A for 4 h.
2. Meanwhile A took an outside card. G2 is queued, and B takes it under the new rule. B is now the holder.
3. G1 is queued again. The affinity clause says only A may take it. The group clause says only B may take it, because
   B is building G2 in the group. **Nobody can claim G1 until the affinity expires (4 h).**

The same deadlock can already happen today after a pause and unpause, but rarely. The design must close it (see D3).

## 3. Options

### Rule for "the reservation holds"

| Option | Holds while | Pros | Cons |
|---|---|---|---|
| **A. Free or in the group (chosen)** | the holder has no open claim outside the group, or has an open claim on a card of the same group | This is R1 word for word. Pure SQL on indexed data. Same answer for every caller. | A holder with capacity > 1 that is busy outside loses the hold even though it has a free slot. Acceptable: R1 counts that holder as busy, and the card goes to whoever claims it first. |
| B. Free slot (claims < capacity) or in the group | holder has spare capacity | Respects capacity > 1 | Does not match the card's words. A capacity-2 holder busy outside would still hold the card, and the 24-December wait could come back. |
| C. Also require the holder to be online | free and online | No wait for a holder whose runner is offline | Out of scope (the card says "free = no active build shift"). For Codespaces it competes with `hasQueuedWork` waking the holder. Filed as a backlog suggestion. |

### Where the hand-over is decided (R3)

| Option | How | Verdict |
|---|---|---|
| **H1. Reuse `GroupBuilderAssigned` from `claim()` (chosen)** | Each build claim of a group card already writes the claimer as holder. Under rule A a non-holder can only claim when the hold does not apply, so that claim is the hand-over. One guard is added: a claim that came through card affinity while the hold is live for someone else does not move the reservation (D3). | No new event and no migration. The projection stays as it is. |
| H2. New `GroupBuilderHandedOver` event | Explicit audit of the hand-over | More code for nothing the board or the dispatcher needs. The event payload already holds the new agent and card. |

### Where the wait reason lives (R4)

| Option | Verdict |
|---|---|
| Extend `BlockedReason` (what the card text suggests) | **Rejected.** `BlockedReason` describes a card in status `blocked` held by a desk item. Its notice is red, says "Blocked:", and links to the desk. A reserved card is `queued` and nobody needs to act on it. Reusing the type would put a wrong label and a wrong action on the card, and would mix two meanings in one schema. |
| Put it in `workability` (`level: 'waiting'`) | **Rejected.** `workability` answers "could anyone take this card" and feeds the CEO "unclaimed" detector. A reservation would hide the other verdicts (offline, placement, and so on) and would wake Ada for a state that resolves itself. |
| **New `groupReservation` field on `BoardCard`, rendered by a new `GroupReservationNotice` next to `BlockedReasonNotice` in `BoardCardNotices.tsx` (chosen)** | Structured, from the server, computed by the dispatcher's own SQL fragment. Absent when the reservation does not hold. Same file and same rendering slots as the card names. |

## 4. Design

### D1. The rule (recorded for R1 to R3)

> **Group reservation (lean team).** The holder of a group is the builder who last claimed one of its cards at a build
> stage, except a claim that came through card affinity while the reservation held for someone else. Each claim renews
> the reservation for 24 h. The reservation holds the group's queued build cards for the holder, and only for the
> holder, while **all** of these are true:
> it has not expired; the holder is active, not paused, and may take the card (risk tier); the card has no card
> affinity in force; and the holder is **free** (no open claim) **or building a card of the same group** (an open claim
> on a card with the same `project_id` and `group_id`).
> Otherwise, and in particular when the holder is busy with a card outside the group, any builder the other clauses
> allow may claim the card, and that claim makes the claimer the holder.
>
> **No ping-pong.** While the holder is free or building in the group, no other builder can claim a queued build card
> of the group, except the card's own affinity agent. A claim through affinity does not move the reservation. So the
> group cannot alternate between builders while its holder is available. The old holder becoming free changes nothing:
> the hold depends only on the current holder's state.

Cards of the group that are already being built stay with whoever claimed them, because claims are never taken away.

### D2. Shared SQL fragments (`apps/server/src/dispatcher/candidates.ts`)

Add two exported builders next to `reserveHolderCanTake`. Both use the aliases `c` (cards) and `st` (workflow_stages),
the same as `reserveHolderCanTake`:

```ts
/**
 * Card affinity in force on card `c` at `now`: valid, and its agent is active, unpaused and may take the card. The
 * affinity clause then decides alone who claims the card (it is more specific than a group reservation).
 */
export const affinityInForceSql = (now: string): string =>
  `(c.affinity_agent_id IS NOT NULL AND c.affinity_until IS NOT NULL AND c.affinity_until > ${now}
    AND EXISTS (SELECT 1 FROM agents aa WHERE aa.id = c.affinity_agent_id AND aa.status = 'active'
                 AND aa.paused_at IS NULL AND ${reserveHolderCanTake('aa')}))`;

/**
 * The group reservation that holds build card `c` (stage `st`) for its holder at `now` (GWP-635): `FROM`/`WHERE` body
 * naming the reservation `g` and its holder `ga`. It holds while it is valid, the holder is active, unpaused and may take
 * the card, and the holder is free or building a card of the same group. Shared by the candidate query, the claim's
 * hand-over guard and the board's reservation notice, so the three can never disagree.
 */
export const groupHoldSql = (now: string): string => `card_groups g
  JOIN agents ga ON ga.id = g.builder_agent_id AND ga.status = 'active' AND ga.paused_at IS NULL
 WHERE g.project_id = c.project_id AND g.group_id = c.group_id AND g.until > ${now}
   AND ${reserveHolderCanTake('ga')}
   AND (NOT EXISTS (SELECT 1 FROM cards hc WHERE hc.claimed_by_agent_id = ga.id AND hc.claim_id IS NOT NULL
                     AND hc.id <> c.id
                     AND (hc.project_id <> c.project_id OR hc.group_id IS DISTINCT FROM c.group_id))
        OR EXISTS (SELECT 1 FROM cards hc WHERE hc.claimed_by_agent_id = ga.id AND hc.claim_id IS NOT NULL
                     AND hc.id <> c.id AND hc.project_id = c.project_id AND hc.group_id = c.group_id))`;
```

Replace the "Group builder affinity" clause in `CANDIDATES_SQL` with the following and update its comment to the D1
wording:

```sql
  AND (c.group_id IS NULL OR ${stageRoleSql('c', 'st')} IS DISTINCT FROM 'builder'
       OR ${affinityInForceSql('$9::timestamptz')}
       OR NOT EXISTS (SELECT 1 FROM ${groupHoldSql('$9::timestamptz')} AND g.builder_agent_id <> $1))
```

The rest of the query does not change:
- the card affinity clause above it;
- ORDER BY `0b`, the holder's preference. It only matters in the holder's own list, and when the holder is free the
  hard clause already keeps the card from everyone else. That is how R2 holds even when the dispatcher reaches another
  free agent first in its loop;
- `previousBuilderSql` and the dispatcher's `yieldsTo`.

`candidateCards`, `isCandidate` and therefore `hasQueuedWork` and the dispatcher pass all go through this one query
(R5 and constraint "one SQL path").

Optional: the card affinity clause may use `affinityInForceSql` too (`AND (c.affinity_agent_id = $1 OR NOT
affinityInForce)`). That is the same logic. Do it only if it reads better, and keep `affinity_until IS NULL` meaning
"no affinity".

### D3. Hand-over in `claim()` (`apps/server/src/dispatcher/claim.ts`)

Keep the `GroupBuilderAssigned` emission and add one guard. Do not emit when the group's reservation is live for
**another** holder at the moment of the claim. The only way the claim got past `isCandidate` then is the card affinity
exemption: a rework going back to its builder. The reservation stays with its holder (D1, no ping-pong).

```ts
const keepsHolder =
  card.group_id && stage?.claimRole === 'builder' && a.role_key === 'builder'
    ? !!(await one(
        tx,
        `SELECT 1 FROM cards c JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
          WHERE c.id = $1 AND EXISTS (SELECT 1 FROM ${groupHoldSql('$2::timestamptz')} AND g.builder_agent_id <> $3)`,
        [card.id, now, a.id],
      ))
    : false;
// ...emit GroupBuilderAssigned only when !keepsHolder (the condition at line 301 gains `&& !keepsHolder`).
```

In every other case the event is emitted as today:
- first claim of the group: assign;
- the holder's own claim: renew;
- holder busy outside the group, paused, not allowed, or expired: **hand-over**, with a new 24 h window from the claim.

Evaluate the guard inside the same transaction. Placing it after the `UPDATE cards SET claim_id…` is fine:
`hc.id <> c.id` keeps the card being claimed out of the holder's busy test.

No event schema change, no projection change and no migration.

### D4. Wait reason on the board (R4)

**Shared type** (`packages/shared/src/api/board.ts`), next to `BlockedReasonSchema`:

```ts
/** A queued build card the group's reservation holds for its builder (GWP-635): who, and what that builder works on. */
export const GroupReservationSchema = z.object({
  agentId: z.uuid(),
  name: z.string(),
  /** The card of the same group the holder is building; null when the holder is free (it is offered the card next). */
  workingOn: z.object({ id: z.uuid(), ref: z.string() }).nullable(),
  /** Free but its workstation is offline: the card waits until it is back or the reservation ends at `until`. */
  online: z.boolean(),
  until: IsoTime,
});
```

On `BoardCardSchema`, add `groupReservation: GroupReservationSchema.optional()` (absent when nothing is held).

**Server** (`apps/server/src/queries/cards.ts`, `boardNotices`): add a `reserved: Map<string, GroupReservation>` built
by one query over the board's open cards. It uses the same fragments, so the notice shows exactly when the dispatcher
holds the card:

```sql
SELECT c.id AS card_id, h.agent_id, h.name, h.until, h.online, w.id AS working_id, w.ref AS working_ref
  FROM cards c
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
  CROSS JOIN LATERAL (
    SELECT ga.id AS agent_id, ga.name, g.until,
           EXISTS (SELECT 1 FROM workstations ws WHERE ws.id = ga.workstation_id AND ws.connected
                     AND ws.last_seen_at > $3) AS online
      FROM ${groupHoldSql('$2::timestamptz')}) h
  LEFT JOIN LATERAL (
    SELECT hc.id, hc.ref FROM cards hc
     WHERE hc.claimed_by_agent_id = h.agent_id AND hc.claim_id IS NOT NULL AND hc.id <> c.id
       AND hc.project_id = c.project_id AND hc.group_id = c.group_id
     ORDER BY hc.claimed_at DESC LIMIT 1) w ON true
 WHERE c.id = ANY($1::uuid[]) AND c.status = 'queued' AND c.claim_id IS NULL AND c.group_id IS NOT NULL
   AND ${stageRoleSql('c', 'st')} = 'builder'
   AND NOT ${affinityInForceSql('$2::timestamptz')}
```

`$2` is now, and `$3` is `now - ONLINE_WINDOW_MS` (import it from `candidates.ts`). In `getBoard`, set
`groupReservation` when the map has the card. Use the agent's `name` column (the display name the board already uses
for `assignee`).

**Web** (`apps/web/src/components/BoardCardNotices.tsx`): add `GroupReservationNotice({ reservation })`, level
`warning`, test id `group-reservation`. It renders nothing when `reservation` is absent. Texts (plain language, the
builder's display name and the card ref):

| State | Summary |
|---|---|
| `workingOn` set | `Reserved for Niklaus, who works on GWP-604 of the same group` |
| free, online | `Reserved for Niklaus (free, will be offered next)` |
| free, offline | `Reserved for Niklaus, who is offline (until 14:05 at the latest)` |

Detail, for all states: `The group's cards go to one builder in order. If Niklaus starts other work, any builder who may
take this card can claim it.`

Render it in `BoardView.tsx` `CardTile` right after `BlockedReasonNotice`, and in `MobileBoard.tsx` in the same notice
block (extend the block's condition with `|| !!card.groupReservation`).

The example in the card, "reserved for Niklaus, who works on GWP-626", names a card **outside** the group. Under D1
that is exactly the case where the reservation no longer holds, so that text never appears. If nobody else may take
the card (AC 4), the existing workability verdict already says "Waiting: Niklaus is busy with other work." after
10 minutes. The busy wording of the new notice names the holder's card **in** the group.

`workability.ts` and the CEO detector do not change. A reserved card whose other builders are free stays `ok` there.

### D5. Docs

Update `docs/ARCHITECTURE.md`. The "Groups" bullet at line 2547 gets the D1 rule. Section 9.3 (candidate query)
mentions that the group clause now looks at whether the holder is busy and yields to card affinity.

## 5. Files to change

| File | Change |
|---|---|
| `apps/server/src/dispatcher/candidates.ts` | `affinityInForceSql`, `groupHoldSql` (exported). Group clause rewritten (D2). Comments updated. |
| `apps/server/src/dispatcher/claim.ts` | `keepsHolder` guard before `GroupBuilderAssigned` (D3). Update the `GROUP_BUILDER_HOURS` and emission comments. |
| `apps/server/src/cloud/tick.ts` | Export `hasQueuedWork` (for the consistency test only, no logic change). |
| `packages/shared/src/api/board.ts` | `GroupReservationSchema`, `BoardCard.groupReservation`. Export it from the package index if board types are listed there. |
| `apps/server/src/queries/cards.ts` | `boardNotices` returns `reserved`; `getBoard` sets `groupReservation`. |
| `apps/web/src/components/BoardCardNotices.tsx`, `BoardView.tsx`, `MobileBoard.tsx` | `GroupReservationNotice` and its two render sites. |
| `docs/ARCHITECTURE.md` | D5. |
| Tests | see section 7. |

About 200 to 250 changed lines including tests. The risk tier is already set to large.

## 6. Risks

- **Overlap with GWP-611** (same group, being built now). It edits the dependency clauses of the same `CANDIDATES_SQL`.
  The two do not share logic, so a merge is mechanical. Whoever lands second rebases and keeps both clauses.
  GWP-613 (wait reason and wait-since) touches the board DTO and `workability.ts`. Keep `groupReservation` a separate
  field so GWP-613 can show it next to its own wait reason.
- **Session continuity after a hand-over.** The new holder's first group card starts a fresh session
  (`affinityResume` only resumes the same agent's group session). This is intended: the old holder's session is busy
  or gone.
- **Capacity > 1.** A holder busy outside with a free slot loses the hold (option A). This is documented.
- **Offline free holder.** Still held up to 24 h, unchanged. The notice now says so ("who is offline"), and there is a
  backlog suggestion to release on offline.
- **Query cost.** Two indexed `EXISTS` on `cards_claimed` per grouped build card in the candidate window. They are
  negligible next to the existing clauses.
- **Card affinity exemption** slightly loosens the group clause: it yields to a valid card affinity. This only removes
  a deadlock (§2). The affinity agent still has to pass every eligibility clause.

## 7. Acceptance criteria → design → tests

Server tests: a new `apps/server/test/group-reservation.test.ts`, using the harness of
`code-v6.test.ts` › "a reservation only holds a card for an agent that may take it" (`team({ builders: [...] })`,
`cardInBuild`, `candidateCards(ctx.pool, agentView(...))`). Set up one project with group `g` and two queued build cards
G1 and G2, one outside card O, and builders A (holder, `card_groups` row) and B. To make an agent busy, set a claim on a
card directly (`UPDATE cards SET status='claimed', claim_id=gen_random_uuid(), claimed_by_agent_id=$1`). For the claim
behaviour call `claim(ctx, …)` and read `card_groups`.

| AC | Design | Test |
|---|---|---|
| 1. Holder busy outside the group, B free: B gets the card on the next pass | D2: `groupHoldSql` false when A has a claim outside and none inside | A claims O. G2 is in `candidateCards(B)`. `dispatcher().runPass()` (A busy, B free) claims G2 for B. |
| 2. Holder building in the group: not claimed by others | D2: the in-group `EXISTS` keeps the hold | A claims G1. G2 is not in `candidateCards(B)`, and `isCandidate(B, G2)` is false. |
| 3. Holder free: holder gets it even when others are free | D2 hard clause (holder free) plus `0b` | A and B free. G2 is not offered to B, it is offered to A, and `runPass` gives it to A whatever the agent order. |
| 4. Holder busy outside, nobody else allowed: stays queued | D2 keeps every other clause; R1 only lifts the group clause | A claims O. B gets `riskTiers ['small']` on a large G2: not a candidate for B, `isCandidate` false, `hasQueuedWork(B's ws)` false. G2 stays `queued`. |
| 5. Hand-over; the old holder becomes free and does not take the next card | D3 (claim moves the reservation), D1 (hold depends on the current holder only) | After AC 1, `card_groups.builder_agent_id = B` and `until ≈ now + 24 h`. Release O (A free) while B builds G1: G2 is not a candidate for A. Then B is free: still not for A, and offered to B. |
| 6. Reason shown | D4 | Server: `getBoard` gives G2 a `groupReservation` with A's name and `workingOn.ref = G1.ref` (A building G1); with `workingOn: null` (A free); with no `groupReservation` when A is busy with O, paused, or expired, or when the card has affinity in force. Web, `apps/web/src/test/board-notices.test.tsx`: `group-reservation` shows each of the three texts, and is absent for a plain card. |
| 7. `candidateCards`, `isCandidate` and `hasQueuedWork` agree | D2 single query | One table-driven helper, `agree(agent, card)`, that asserts all three give the same answer, run for cases 1 to 5. |
| 8. Unchanged for paused holders, expired reservations and non-group cards | D2 keeps those terms | A paused: G2 offered to B. `until` in the past: offered to B. A card without a group: offered to both. The existing tests in `code-v6.test.ts` (groups, tier) still pass unchanged. |
| (trap, §2) Affinity against group hold | D2 `affinityInForceSql`, D3 `keepsHolder` | Holder B building G2. G1 has affinity to A (A free): G1 is a candidate for A and not for B. `claim(A, G1)` leaves `card_groups.builder_agent_id = B`. |

Run the unit and server tests only (`pnpm --filter server test -- group-reservation code-v6 dispatcher-order
cloud-workstations workability board-notices`, and the web `board-notices` test). Manual check for the tester, on a
local deploy: replay the 24 December scenario. A builds an outside card, a group build card is queued, and B is free.
B starts the card within one dispatcher pass, and the board then shows no reservation notice on the card.
