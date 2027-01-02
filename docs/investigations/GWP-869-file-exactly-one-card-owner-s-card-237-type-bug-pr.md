# GWP-869: the board says a held card can start while it waits for one builder

This is the design for the build stage. It was first written against `development` at `0dc9847ba`. It was revised on 2026-12-29 against `22efa49f9`, after GWP-868 landed (commit `1ff2bc3a3`). The revision changes two things:

- Section 8 now records how each assumption was checked against the landed code. All three hold.
- The scope the owner added on the card thread on 2026-12-29 is in. A paused agent is no longer a possible taker for an unheld card (section 4.7, D3, T12). It replaces backlog item 458431c4, which this design had listed as a follow-up.

## 1. The question

`cardWorkability` (`apps/server/src/queries/workability.ts`) judges a queued card against every hired agent. It uses the dispatcher's eligibility clauses (`eligibility()` in `dispatcher/candidates.ts`). It does not look at the two reservation clauses of `CANDIDATES_SQL`:

- **Card affinity** (`candidates.ts:281-283`, `affinityAllowsSql`): while the affinity is in force, only `c.affinity_agent_id` may claim the card.
- **Group reservation** (`candidates.ts:284-292`, `groupHoldSql`): at a build stage of a grouped card, only the group's holder may claim it.

When the holder is busy or offline, the dispatcher refuses every other agent. Workability still finds some other free builder and answers `ok`. The card stands still and no reason is shown.

## 2. Findings (current code, after GWP-868)

| Piece | Where | What it does today |
|---|---|---|
| `reserveHolderCanTake(a)` | candidates.ts:202 | A hold only holds for an agent who may take the card: its risk tiers allow the card, and the review guard does not exclude it. |
| `affinityInForceSql(now)` | candidates.ts:211 | True when `affinity_until > now` and the agent is active, **unpaused** and passes `reserveHolderCanTake`. It does not check whether the agent is online or busy, so an offline or busy affinity holder keeps the card until `affinity_until`. It applies at **every** stage, including a question affinity. |
| `affinityAllowsSql(agent, now)` | candidates.ts:221, used at :283 | Added by GWP-868. It is `NOT affinityInForceSql(now) OR c.affinity_agent_id = agent`, a 1:1 restatement of the old inline clause. |
| `groupHoldSql(now)` | candidates.ts:232 | The reservation is valid, and the holder is active, **unpaused** and passes `reserveHolderCanTake`. The holder must also be either building a card of the same group (whatever its workstation does), or free with its workstation seen within `GROUP_HOLD_OFFLINE_GRACE_MS` (`holdReleaseAtSql(gws) >= now`). A holder busy **outside** the group holds nothing. It applies only at a builder stage of a grouped card. |
| Group vs affinity | candidates.ts:290-292 | An affinity in force switches the group clause off (`OR affinityInForceSql`, GWP-635, kept by GWP-868). The group builder keeps the group; `group-affinity-conflict.test.ts` pins this. |
| Board group notice | cards.ts `groupReservations` | Already uses `groupHoldSql`, `NOT affinityInForceSql` and `holdReleaseAtSql`. `GroupReservationNotice` shows it on the desktop tile (`BoardView.tsx`) and on the mobile row (`MobileBoard.tsx`). It does **not** cover affinity holds. |
| Workability on the web | `WorkabilityWarning.tsx` | Shown on the desktop tile (`BoardView.tsx`) and on the card detail (`CardDetail.tsx`). The mobile row does not show it. |
| Time in server texts | `dispatcher/shift-wait.ts` `utcClock` | Gives "14:05 UTC", because the server does not know the viewer's time zone. The web formats local time (`formatClockTime`, `formatDateTime`). |
| Shared phrase pattern | `packages/shared/src/api/board.ts` `freeShiftWaitSince(clock)` | One phrase builder that both the server and the web use. The caller passes in the clock text. |
| Paused agents in workability | workability.ts:52-71 `AGENTS_SQL` | Filters `a.status = 'active'` but not `a.paused_at`. A paused agent therefore counts as a possible taker. The dispatcher skips paused agents (`dispatcher.ts:232`). |
| Consumers | `ceo/detectors.ts` `detectUnclaimed`, `ceo/operator-queues.ts`, board (`cards.ts`), card detail (`cards.ts`) | Each reads the `Workability` object as it is. The public API (`routes/public-api/read-cards.ts`) and `routes/cards.ts` go through the board and card DTOs and have no workability code of their own. |

These facts shape the design:

- **A paused holder releases the hold in the dispatcher.** Both helpers require `paused_at IS NULL`. Two existing tests pin this: `group-reservation.test.ts:195` ("a paused holder ... release the card as before") and `group-affinity-conflict.test.ts:172`. See D3.
- **A group holder busy outside its group releases the hold.** This is by design: the claim then moves the reservation. Only a group holder busy **inside** the group keeps the card. An affinity holder keeps it whatever it is busy with.
- **`reserveHolderCanTake` does not test seniority, scope or placement.** A holder can therefore keep a card it cannot start right now, for example when its workstation lacks the repository. The dispatcher then refuses everybody, and workability must say so too (the `unavailable` state below).
- **The batched `AGENTS_SQL` already has most of what is needed.** Per (card, agent) it has the clause booleans plus `online` and `busy`. Three things about the holder are missing: who the holder is, the release time, and the holder's current card.

## 3. Options

**A. Add a "who holds this card" SQL expression next to the dispatcher clauses, and let workability read it (recommended).**
In `candidates.ts`, export `holdHolderSql(now)`, built only from `affinityInForceSql`, `groupHoldSql` and `stageRoleSql`. It returns the one agent the affinity and group clauses let through, or NULL.

Workability runs one extra batched query, covering all open cards at once, to get the holder, its release time and its current card. `judge()` then looks only at the holder's row from `AGENTS_SQL`.

`CANDIDATES_SQL` stays as GWP-868 left it. The only duplicated logic is the short composition "affinity first, then group at a build stage". The new agreement tests pin it to `isCandidate`.

**B. Option A, and also rewrite the affinity and group clauses of `CANDIDATES_SQL` as `AND (holdHolderSql IS NULL OR holdHolderSql = $1)`.**
This is logically equivalent, because `card_groups` has at most one row per project and group, and it would leave a single expression. It is rejected for this card for two reasons:

- It changes the dispatcher's claim-guard query, which the card says not to change.
- It carries plan and performance risk for a bug that only affects the board.

It is a possible follow-up now that GWP-868 has landed.

**C. Compute holds in TypeScript from the `affinity_*` columns and `card_groups`.**
Rejected. It would be a second copy of the in-force rules (grace period, busy in group, pause, holder may take the card), which is exactly what the card forbids.

## 4. Recommendation and design (option A)

### 4.1 `apps/server/src/dispatcher/candidates.ts` (add only, no behaviour change)

```ts
/**
 * The one agent a reservation keeps card `c` (stage `st`) for at `now`, or NULL: the card affinity's agent while
 * affinityInForceSql holds, else (a grouped card at a build stage) the group's holder while groupHoldSql holds.
 * These are exactly the agents the candidate query's affinity and group clauses let through: with a holder only it may
 * claim, without one those two clauses refuse nobody. The board's workability reads it (queries/workability.ts).
 * Change it together with those two clauses.
 */
export const holdHolderSql = (now: string): string => `(CASE
  WHEN ${affinityInForceSql(now)} THEN c.affinity_agent_id
  WHEN c.group_id IS NOT NULL AND ${stageRoleSql('c', 'st')} = 'builder'
    THEN (SELECT ga.id FROM ${groupHoldSql(now)} LIMIT 1)
  END)`;
```

Also add a one-line comment above the affinity clause (`AND ${affinityAllowsSql(...)}`, line 283) and above the group clause (line 290) of `CANDIDATES_SQL`: "holdHolderSql mirrors these two clauses for the board: change both together". This follows the existing `dependencyHoldsStage` comment at line 304. Do not change anything else in the query.

### 4.2 `packages/shared/src/api/board.ts`

```ts
/** A queued card a reservation keeps for one agent who cannot start it now: who, why, and until when at the latest. */
export const HeldForSchema = z.object({
  agentId: z.uuid(),
  name: z.string(),
  /** affinity: the card is kept for the agent who worked it; group: the group's cards go to one builder in order. */
  hold: z.enum(['affinity', 'group']),
  /** busy: on another card; offline: its computer is not connected; unavailable: online and free but cannot start it (detail says why). */
  state: z.enum(['busy', 'offline', 'unavailable']),
  /** The card it works on (busy, same project only; null otherwise). */
  workingOn: z.object({ id: z.uuid(), ref: z.string() }).nullable(),
  /** The latest time the card waits for this agent: the end of the affinity or reservation, or the offline grace. */
  until: IsoTime,
  /** unavailable only: why the agent cannot start it (plain text). */
  detail: z.string().optional(),
});
export type HeldFor = z.infer<typeof HeldForSchema>;
// in WorkabilitySchema:
  /** The card is kept for one agent who cannot start it now (a card affinity or group reservation); nobody else may take it. */
  heldFor: HeldForSchema.optional(),

/** "Waits for Jean, who works on GWP-832, until 14:30 at the latest." (`until`: the time already formatted for the reader). */
export function heldForText(h: Pick<HeldFor, 'name' | 'state' | 'workingOn' | 'detail'>, until: string): string {
  const who =
    h.state === 'busy' ? `, who works on ${h.workingOn ? h.workingOn.ref : 'another card'},`
    : h.state === 'offline' ? ', who is offline,'
    : '';
  const why = h.state === 'unavailable' && h.detail ? ` ${h.name} cannot start it now: ${h.detail}` : '';
  return `Waits for ${h.name}${who} until ${until} at the latest.${why}`;
}
```

There is no new level: a held card is `level: 'waiting'` (amber), because it moves on its own. `BlockedReason` and `GroupReservation` stay as they are.

### 4.3 `apps/server/src/queries/workability.ts`

1. **Add one batched query** for all `open` card ids, run once next to `AGENTS_SQL`, with parameters `[ids, now, onlineCutoff]`:

```sql
SELECT c.id AS card_id, hold.agent_id, ha.name,
       ${affinityInForceSql('$2::timestamptz')} AS by_affinity,
       c.affinity_until, g.until AS group_until,
       ${holdReleaseAtSql('hws')} AS release_at,
       COALESCE(hws.connected AND hws.last_seen_at > $3, false) AS seen,
       w.id AS working_id, w.ref AS working_ref
  FROM cards c
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
  CROSS JOIN LATERAL (SELECT ${holdHolderSql('$2::timestamptz')} AS agent_id) hold
  JOIN agents ha ON ha.id = hold.agent_id
  LEFT JOIN workstations hws ON hws.id = ha.workstation_id
  LEFT JOIN card_groups g ON g.project_id = c.project_id AND g.group_id = c.group_id
  LEFT JOIN LATERAL (
    SELECT hc.id, hc.ref FROM cards hc
     WHERE hc.claimed_by_agent_id = ha.id AND hc.claim_id IS NOT NULL AND hc.id <> c.id
       AND hc.project_id = c.project_id
     ORDER BY (hc.group_id IS NOT DISTINCT FROM c.group_id) DESC, hc.claimed_at DESC LIMIT 1) w ON true
 WHERE c.id = ANY($1::uuid[])
```

   Compute the release time (`until`) in TypeScript:
   - Affinity hold: `affinity_until`.
   - Group hold, holder has an open claim (which is then always in the group): `group_until`.
   - Group hold, holder free and `seen`: `group_until`.
   - Group hold, holder free and not seen: `min(group_until, release_at)`.

   This is the same rule as `groupReservations.waits_until` in cards.ts.

   `workingOn` names only a card of the same project. For a card in another project it is null and the text says "another card", so the board never shows a ref from a project the viewer may not see.

2. **In `judge()`**, add the hold check after step 4 (the review guard) and before step 5 (placement). The hiring checks stay first and unchanged, because "nobody hired could take it" is the bigger news. The check is:

```ts
const hold = holds.get(c.id);
if (hold) return heldVerdict(c, hold, free, roleLower);
```

   `heldVerdict` looks at the holder's own row (`row = free.find(a => a.agent_id === hold.agentId)`) and checks, in this order:

| Holder | Verdict |
|---|---|
| Not in `free` (fails role, scope, seniority or the review guard at this stage) | `unavailable`, detail: "they may not work this stage now." |
| Fails placement (`home_ok … office_ok`) | `unavailable`, detail = `placementReason(c, [row], roleLower)` |
| `!row.online` | `offline` |
| `row.busy` | `busy` (with `workingOn`), reported **at once**. The `BUSY_REPORT_AFTER_MS` delay is for a normal queue; a held card cannot be taken by anyone else. |
| Local endpoint at its limit (step 6b on `[row]`) | `unavailable`, detail = the endpoint text. Extract step 6b into a helper so both paths use it. |
| Otherwise | `OK`: the holder is free and allowed, the same answer as before (AC4). |

   A result that is not OK is `{ ok: false, level: 'waiting', reason: heldForText(h, utcUntil(until, now)), heldFor: h }`. `utcUntil` gives "14:30 UTC", or "30 Dec 14:30 UTC" when the time is not on today's UTC date. Reuse the format of `utcClock` in `shift-wait.ts`: export it, or move it to a small shared server helper.

   The holder is unpaused by construction, because both helpers require `paused_at IS NULL`. The paused filter in 4.7 therefore never affects the held path.

3. **The `last_rejection` override** (line 193) must not replace a held verdict. Change the condition to `verdict.level !== 'blocked' && !verdict.heldFor && c.last_rejection`. When the holder is free, the verdict is `OK` and the rejection still shows, as today.

When there is no hold, `holdHolderSql` is NULL and `judge()` runs exactly as today. That covers no holder, an expired hold, a paused holder and a holder that fails `reserveHolderCanTake`, and so AC5, AC6 and requirement 4. The only exception is the paused-agent filter in 4.7, which the owner asked for.

### 4.4 `apps/server/src/ceo/detectors.ts` `detectUnclaimed`

Add `|| v.heldFor?.state === 'busy'` to the existing skip of order-held cards, with a comment in the same style. A card kept for a builder who is working is the designed flow: a group's cards wait in order, and a rework waits for its builder. The card moves on its own, so it is not news. Without this skip, every later card of a group would raise "queued and nobody can take it" after 30 minutes.

Offline and unavailable holders still raise the signal, because a person should see those cases (the GWP-832 case). A card that waits only for paused agents (4.7) also still raises it. `operator-queues.ts` needs no change: its diagnosis simply gets the better reason.

### 4.5 Web (no new screen)

- **`WorkabilityWarning.tsx`:** when `workability.heldFor` is set, the summary is `heldForText(heldFor, localUntil(heldFor.until))`. `localUntil` is `formatClockTime` when the time is on the same local day, else `formatDateTime`. Add one detail line:
  - group hold: "The group's cards go to one builder in order. After that time any builder who may take it can claim it."
  - affinity hold: "The card is kept for the agent who worked on it. After that time anyone who may take it can claim it."

  This covers the desktop tile and the card detail (AC8).
- **`BoardCardNotices.tsx` `GroupReservationNotice`:** add an optional prop `heldFor?: HeldFor` and render nothing when it is set. `BoardView.tsx` passes `card.workability?.heldFor`. The tile then never shows two notices that say the same thing, and it cannot show "free, will be offered next" next to "Waits for Ann …: cannot start it now" (requirement 5). Existing web tests call the component without the prop and stay green.
- **`MobileBoard.tsx` (CardRow):** unchanged. It already shows the group notice, which agrees with the held state for group holds. It shows no workability today, so affinity holds stay hidden on mobile, as every other workability reason is today. Note this in the handoff; it is not a regression.
- **`apps/web/src/help/articles/board-and-cards.md`, "Why a card does not move":** add two bullets:
  - **Amber, "Waits for <name>"**: a card kept for one builder (it came back to them, or their group's cards go to them in order) waits while that builder is busy or offline, at most until the time shown. After that any builder may take it.
  - **Amber, "<name> is paused"**: the only agents who could take the card are paused. It starts when one of them is resumed.

### 4.6 Data model, API, migrations

There is no migration. The only API change is the optional `heldFor` on `Workability`. It reaches the board tile, the card detail, the public API card reads and the CEO detectors through the existing DTOs. The builder should confirm that the public API response schema is the shared `WorkabilitySchema`, so the field is not stripped.

### 4.7 Paused agents are not possible takers (scope added by the owner on 2026-12-29)

The dispatcher never offers a card to a paused agent (`dispatcher.ts:232`, `a.paused_at IS NULL`), but workability counts one as a possible taker. If the only eligible agent is paused, the board says the card can start, and it stands still.

**Change in `AGENTS_SQL`:** add the column `(a.paused_at IS NOT NULL) AS paused`. Do **not** filter paused agents in the SQL `WHERE` clause. If they were filtered there, steps 1-4 would no longer see them, and a project whose only builder is paused would read "Not workable: no builder is hired ... Hire a builder". That is wrong advice, and it could not name who is paused, which the owner asked for. Paused agents still count as *hired* in steps 1-4 and are left out of the *possible takers* from step 5 on. This is exactly the dispatcher's split: eligibility first, then only unpaused agents may claim.

**Change in `judge()`**, as a new step 5b between placement (5) and online (6):

```ts
// 5b. Paused: the dispatcher never offers a card to a paused agent (dispatcher.ts). Said at once: nothing moves until one is resumed.
const unpaused = placed.filter((a) => !a.paused);
if (unpaused.length === 0) {
  const names = placed.map((a) => `${role} ${a.name}`);
  return waiting(
    placed.length <= 3
      ? `${nameList(names)} ${placed.length === 1 ? 'is' : 'are'} paused. The card starts when ${placed.length === 1 ? placed[0].name : 'one of them'} is resumed.`
      : `all ${placed.length} eligible ${roleLower}s are paused. The card starts when one of them is resumed.`,
  );
}
```

Steps 6, 6b and 7 then use `unpaused` wherever they use `placed` today. The filter goes after placement and not before it, so that this case reads correctly: Ann is paused but has the repository, and Bob is active but lacks it. The right answer is "Builder Ann is paused" (resume her). The repository reason for Bob alone would be the wrong advice.

Example texts:

- "Waiting: Builder Ann is paused. The card starts when Ann is resumed."
- With a second, active builder who may take the card, the answer is `ok`, as before.

This changes the answer only for an unheld card whose every placed eligible agent is paused. No existing unit test pins that case. No E2E spec pauses an agent and reads workability (checked with grep over `e2e/tests`), so no `aom e2e-change` is needed.

## 5. Decisions taken in this design

- **D1, group holder vs affinity holder.** When both exist, the holder is the affinity agent. This is the GWP-635/GWP-868 rule, applied by putting `affinityInForceSql` first in `holdHolderSql`. The group builder keeps the group.
- **D2, timing.** A busy holder is reported at once, not after 10 minutes.
- **D3, paused holder.** A paused holder releases the hold in the dispatcher, so workability judges the card as unheld. Since the 2026-12-29 scope (4.7), it then also leaves the paused agent out of the possible takers:
  - If Bob may take the card, it reads `ok` (as the dispatcher acts).
  - If the paused holder was the only possible taker, it reads "Builder Ann is paused. The card starts when Ann is resumed."

  That reason names the builder and says they are paused, as AC3 asks. It gives no release time, because the hold no longer holds. Constraints that outrank AC3's literal wording: AC6, AC7, requirement 1 and "do not change dispatcher behaviour".

  A workstation that is switched off or inactive counts as **offline**: `AGENTS_SQL.online` already includes `ws.status`.
- **D4, CEO detector.** `detectUnclaimed` skips holds whose holder is busy (section 4.4).
- **D5, no duplicate notices.** On the desktop tile, the workability warning replaces the group notice while `heldFor` is set.
- **D6, paused agents (owner scope).** Paused agents count as hired (steps 1-4) but are not possible takers (step 5b on). Section 4.7 explains why they are not filtered in SQL.

## 6. Acceptance criteria mapped to the design and tests

New tests go in `apps/server/test/group-reservation.test.ts`, in a new `describe('workability of a held card')`. Reuse `setup`, `busyWith`, `agree` and `seen`, and hoist `ownWorkstation` to file scope. Read workability through `cardWorkability(ctx(), [row])`, and for AC8 through `getBoard` (the tile's `.workability`) and the card detail.

T7 fits best in `apps/server/test/group-affinity-conflict.test.ts` (added by GWP-868). Its `setup()` already builds the combination it needs: affinity Ann on g1, group held by Bob.

The agreement helper is `startable(card) = builders.some(a => !busyOf(a) && onlineOf(a) && !pausedOf(a) && isCandidate(a, card))`. Every case asserts that `(workability ok) === startable`.

| AC | Design | Test |
|---|---|---|
| 1. Affinity, holder busy, others refused | 4.1, 4.3 `busy` | **T1:** outside card, affinity Ann +4h, `busyWith(Ann, g1)`. Expect `heldFor {hold:'affinity', state:'busy', workingOn:{ref of g1}, until: affinity_until}`, reason `Waits for Ann, who works on <ref>, until HH:MM UTC at the latest.`, `agree(Bob)` false, and the agreement check. |
| 2. Group, holder busy | same | **T2:** `busyWith(Ann, g1)`. g2 gets `hold:'group'`, `until = card_groups.until`. |
| 3. Offline (and paused) | 4.3 `offline`, D3, 4.7 | **T3a:** group hold, Ann's own workstation seen 5 min ago, so `until = last_seen + 10 min`. **T3b:** affinity hold, Ann offline, so `until = affinity_until`. **T3c:** Ann paused, Bob active. The hold is released, the card reads ok, `agree(Bob)` true. **T3d:** Ann paused and the only builder. The reason names Ann and says she is paused, no `heldFor`, and the agreement check holds (nobody startable). |
| 4. Holder free and allowed: unchanged | 4.3, last row | **T4:** a free online holder gives the same value as the same card after `DELETE FROM card_groups` or clearing the affinity (both `ok`). `group-affinity-conflict.test.ts:133` (`toEqual({ ok: true })`) also pins this: the OK verdict carries no `heldFor`. |
| 5. Expired | `holdHolderSql` NULL | **T5:** affinity_until −1 min and card_groups.until −1 min, with the holder busy. Expect ok and `agree(Bob)` true. |
| 6. Holder may not take it | `reserveHolderCanTake` in the helpers | **T6:** card `risk_tier='large'`, Ann `riskTiers ['small']`, Ann busy. Expect ok and `agree(Bob)` true, for both affinity and group. |
| 7. Agreement | `holdHolderSql` mirrors the clauses | Asserted in T1-T6. **T7** (group-affinity-conflict setup): Ann holds the affinity on g1 and is busy; Bob holds the group and is free. The reason names Ann, not Bob; `agree(Bob)` false. |
| 8. Board notice and card detail | 4.5 | **T8 (server):** the tile's `workability.heldFor` and the card detail's `workability.heldFor` are set. **Web:** `apps/web/src/test/workability.test.tsx` checks that `WorkabilityWarning` with `heldFor` shows "Waits for Niklaus, who works on TOY-4, until <local time> at the latest."; `board-notices.test.tsx` checks that `GroupReservationNotice` with `heldFor` renders nothing. |
| 9. Suites green | — | Full `apps/server` unit suite and `apps/web` tests. Also: **T9** `unavailable` (Ann on her own workstation without the repo; the reason names Ann and the placement reason); **T10** `last_rejection` does not hide a held verdict; **T11** `detectUnclaimed` stays silent for a busy hold but raises for an offline hold (in `workability.test.ts` next to the existing `detectUnclaimed` use, or in `group-reservation.test.ts`). |
| Owner scope: paused agents | 4.7 | **T12** (in `workability.test.ts`): unheld queued card, only eligible builder Ann paused. Expect `ok:false`, `level:'waiting'`, a reason containing "Ann is paused" and "resumed", and no `heldFor`. Then hire or activate a second eligible, online, free builder: expect `ok`. Check the dispatcher agrees in both halves (`isCandidate` false for Ann; true for the second builder). |

The regression files named in the card must stay green unchanged: `workability.test.ts`, `group-reservation.test.ts`, `group-affinity-conflict.test.ts`, `rework-previous-builder`, `test-env-limit-wait` / `test-env-wait-notes`, `dependency-*`, `question-loop-*`, `question-flow` (affinity) and `code-v6` (tier holds). No existing E2E spec asserts these texts. `e2e/tests/workability.spec.ts` covers unheld cards with active agents only, so no `aom e2e-change` is needed.

## 7. Risks

- **Query cost.** One extra batched query per `cardWorkability` call, and no per-card queries. `holdHolderSql` runs `affinityInForceSql` and one `groupHoldSql` subquery per card; `CANDIDATES_SQL` already does the same per candidate. The `paused` column costs nothing.
- **Drift between `holdHolderSql` and `CANDIDATES_SQL`.** Mitigated by the "change both together" comments and by agreement assertions in every new test. Option B can remove the duplication later.
- **Wording.** The server reason (API, agents, CEO) uses UTC time, while the web shows local time. The free-shift wait has the same split today.
- **Mobile** shows affinity holds no better than before (section 4.5).
- **Paused filter position.** If a builder writes the filter into the SQL `WHERE` instead of step 5b, a project whose only builder is paused gets the "hire a builder" advice. T12 asserts the "paused" text, which catches this.

## 8. Assumptions about GWP-868 (checked against the landed code at `22efa49f9`)

1. **GWP-868 keeps the names, signatures and meaning of `affinityInForceSql`, `groupHoldSql`, `reserveHolderCanTake`, `holdReleaseAtSql` and `stageRoleSql`, and only restates the inline affinity clause as `affinityAllowsSql`. HOLDS.**
   `git show 1ff2bc3a3` changes only `candidates.ts` (+8/−4) and adds `test/group-affinity-conflict.test.ts`. All five helpers are unchanged (candidates.ts:32, 69, 202, 211, 232). `affinityAllowsSql(agent, now)` = `(NOT affinityInForceSql(now) OR c.affinity_agent_id = agent)` replaces the old inline clause 1:1 (line 283). The old clause's four disjuncts are exactly the negation of `affinityInForceSql` plus the holder check. `holdHolderSql` is built as designed.
2. **The group clause still yields to an affinity in force, and the group builder keeps the group. HOLDS.**
   Lines 290-292 still contain `OR ${affinityInForceSql('$9::timestamptz')}`. GWP-868's tests assert that Bob keeps the group unchanged while Ann holds the affinity card (`group-affinity-conflict.test.ts:140,150,163`). They also assert that workability reads `{ ok: true }` while Ann is free (line 133), which matches the free-holder row of 4.3. The CASE order (affinity first) and T7 stand.
3. **GWP-868 does not edit `queries/workability.ts` or `queries/cards.ts`. HOLDS.**
   Their last changes come before GWP-868 (`git log` on both files: the latest is `bcbdfe440`, which is older than `bbe805608` and `1ff2bc3a3`).

## 9. Follow-ups (outside this card)

- Option B (section 3), now that GWP-868 has landed and once this card lands.
- (The former follow-up "workability counts paused agents for unheld cards" is now in scope as section 4.7, replacing backlog item 458431c4.)
