# GWP-639: group reservation, do not hold a card for a builder whose workstation is offline

Base: the read-only checkout of the working branch, with GWP-635's design report
(`docs/investigations/GWP-635-card-86-a-card-group-must-not-wait-for-a-builder-w.md`, commit `db0f392f1`). GWP-635
has not landed yet. Type: bug, dispatcher. Risk: small.

## 1. Question

After GWP-635, a queued build card of a group is held for the group's builder (the holder) while the holder is free or
building in the group. When the holder is free but its workstation is offline, the card can wait up to 24 hours (the
reservation's `until`) while other allowed builders are idle.

What persisted state says "the holder's workstation has been offline for more than 10 minutes"? How does the rule fit
into `groupHoldSql` so that the dispatcher, the claim, the cloud tick and the board agree? What does a stopped
Codespace need? What does the board notice show?

## 2. Findings

| Where | What it does today |
|---|---|
| `apps/server/migrations/0003_workstations.sql` | `workstations.connected boolean` and `workstations.last_seen_at timestamptz`, both "operational" columns (written directly, not rebuilt from events, kept across restarts). |
| `runner-gateway/handlers.ts:1414` (hello) and `:1780` (heartbeat) | Every hello and every heartbeat sets `last_seen_at = ctx.clock.now()`. Nothing else writes it. Once a runner stops talking, `last_seen_at` stays at the last moment it was heard from. |
| `dispatcher/reaper.ts:81-95` `markStalePresence` | A connected workstation not heard from for 45 s (`STALE_HEARTBEAT_MS`) gets `WorkstationDisconnected` and `connected = false`. The projection (`projections/workstations.ts:116`) changes only `connected`, it keeps no "disconnected at" time. |
| `candidates.ts:13` `ONLINE_WINDOW_MS = 45_000` | Online everywhere in the server means `ws.connected AND ws.last_seen_at > now - 45 s` (dispatcher `freeAgents`, workability, bottleneck, BA tasks, consultations). |
| `dispatcher/dispatcher.ts:151` | The pass runs every 10 s on a timer, and also on events. A hold that ends because time passed is noticed within 10 s. |
| `cloud/tick.ts:14-37` `hasQueuedWork(ctx, workstationId)` | Runs `candidateCards` for every active agent of the workstation with `now = ctx.clock.now()`. It does not look at whether the workstation is online (it is used precisely for stopped Codespaces). |
| `cloud/tick.ts:56-75` | A `stopped` Codespace is woken when it is inside its office hours and `hasQueuedWork` is true. It then stays `starting` until the runner connects (`checkStarting`: problem after 2 min if GitHub reports it shut down, after 15 min if the runner did not connect). |
| GWP-635 design, D2 | `groupHoldSql(now)` is a `FROM … WHERE` body with aliases `g` (card_groups) and `ga` (holder agent). The hold needs: not expired, holder active, unpaused and may take the card, and the holder is free (no open claim) or has an open claim on a card of the same group. The candidate query uses `NOT EXISTS (SELECT 1 FROM ${groupHoldSql(now)} AND g.builder_agent_id <> $1)`. The claim's `keepsHolder` guard and the board query use the same fragment. |
| GWP-635 design, D4 | `BoardCard.groupReservation = { agentId, name, workingOn, online, until }`. `online` is computed in the board query from `ws.connected AND ws.last_seen_at > now - ONLINE_WINDOW_MS`. The free-and-offline text is "Reserved for Niklaus, who is offline (until 14:05 at the latest)", where 14:05 is the reservation's `until`. |

**Source of the offline time.** `workstations.last_seen_at` is the persisted "last heard from" time. It is written by
the server's own clock on every heartbeat, it is in the database (all callers read the same value, a server restart
does not lose it), and every online check in the server is already built on it. The moment a workstation went offline
is, within one heartbeat, its `last_seen_at`: from then on nothing updates it. So the offline duration is
`now - last_seen_at`, and **no schema change or migration is needed**. A workstation that was never heard from
(`last_seen_at IS NULL`) counts as offline for longer than any grace.

While a workstation is online its `last_seen_at` is never more than 45 s old (the reaper marks it disconnected after
that, and the runner reconnects with a fresh hello). So "last seen more than 10 minutes ago" can only be true for an
offline workstation; the rule does not need `connected` at all.

## 3. Options

### Where the offline time comes from

| Option | Verdict |
|---|---|
| **A. `workstations.last_seen_at` (chosen)** | Persisted, server clock, updated by every heartbeat, already the basis of "online" everywhere. No migration. The offline time is "last heard from", which is what the card's constraint allows ("went offline / was last seen"). |
| B. New `workstations.disconnected_at`, set by the `WorkstationDisconnected` projection | Needs a migration and a projection change, and the value is 0 to 45 s later than `last_seen_at` (the reaper fires after 45 s of silence). A socket that drops without the reaper (gateway close) and a server crash would need care. More code, no gain. |
| C. Process memory (gateway registry) | Ruled out by the card: callers would disagree and a restart would lose it. |

### How a stopped Codespace "counts as available for those 10 minutes"

| Option | Verdict |
|---|---|
| **W1. Same clock as every workstation (chosen)** | During the 10-minute grace every offline holder keeps the hold, a stopped Codespace included. `hasQueuedWork` runs the candidate query **as the holder**, and the group clause never excludes the holder itself, so the held card is queued work for the holder's Codespace and the tick wakes it (inside office hours). Other builders cannot take the card during the grace. After 10 minutes the release applies to it as well. This is requirement 3 as written, including its last sentence, and test plan step 6 ("At 11 minutes the card is released"). It needs no Codespace-specific SQL. |
| W2. Restart the clock when the tick wakes it (`GREATEST(last_seen_at, cloud_workstations.last_wake_at)`) | Gives a woken Codespace a full 10 minutes to connect. But it contradicts requirement 3's "after 10 minutes offline the release applies to it as well" and test plan step 6 (woken at minute 5, still held at minute 11), and it puts Codespace state into the hold fragment. Rejected. |
| W3. Restart the clock when the card is queued, for wakeable Codespaces only | Would let a Codespace that stopped hours ago (idle stop) still get the group's next card. It is a different rule from the card's ("offline for more than 10 minutes"), and an online builder would wait for a cold start. Rejected; noted as a limitation in section 6. |

## 4. Design

### D1. The rule (adds to GWP-635 D1)

> The reservation holds a queued build card of the group for the holder while it has not expired, the holder is
> active, unpaused and may take the card, the card has no card affinity in force, **and** one of these is true:
> - the holder has an open claim on a card of the same group (building in the group), whatever its workstation's state;
> - the holder is free (no open claim) **and its workstation was last seen at most 10 minutes ago**
>   (`last_seen_at + 10 min >= now`).
>
> A free holder whose workstation has not been seen for more than 10 minutes (or never) no longer holds the card. Any
> builder the other clauses allow may claim it, and that claim makes the claimer the holder (GWP-635 D3, unchanged).

Boundary: offline exactly 10 minutes is held (`>=`), 10 minutes and 1 ms is released. An online holder is always
within the grace (its `last_seen_at` is at most 45 s old), so online behaviour is identical to GWP-635.

### D2. The constant and the fragment (`apps/server/src/dispatcher/candidates.ts`)

Next to `ONLINE_WINDOW_MS`:

```ts
/**
 * A free group holder whose workstation has not been heard from for longer than this no longer holds the group's
 * queued build cards (GWP-639). Measured from `workstations.last_seen_at`: more than this releases, exactly this holds.
 */
export const GROUP_HOLD_OFFLINE_GRACE_MS = 10 * 60_000;

/**
 * When a free holder's hold ends because its workstation `ws` is offline: last seen + the grace. NULL when the
 * workstation was never seen (then the hold never applies to a free holder).
 */
export const holdReleaseAtSql = (ws: string): string =>
  `(${ws}.last_seen_at + make_interval(secs => ${GROUP_HOLD_OFFLINE_GRACE_MS / 1000}))`;
```

(`make_interval(secs => ${CONST / 1000})` follows `dispatcher/devops.ts:73`.)

In `groupHoldSql`, join the holder's workstation and replace GWP-635's "free or building in the group" disjunction:

```ts
export const groupHoldSql = (now: string): string => `card_groups g
  JOIN agents ga ON ga.id = g.builder_agent_id AND ga.status = 'active' AND ga.paused_at IS NULL
  LEFT JOIN workstations gws ON gws.id = ga.workstation_id
 WHERE g.project_id = c.project_id AND g.group_id = c.group_id AND g.until > ${now}
   AND ${reserveHolderCanTake('ga')}
   -- building a card of the same group: held whatever its workstation's state
   AND (EXISTS (SELECT 1 FROM cards hc WHERE hc.claimed_by_agent_id = ga.id AND hc.claim_id IS NOT NULL
                 AND hc.id <> c.id AND hc.project_id = c.project_id AND hc.group_id = c.group_id)
        -- free: held only while its workstation was seen within the grace (GWP-639)
        OR (NOT EXISTS (SELECT 1 FROM cards hc WHERE hc.claimed_by_agent_id = ga.id AND hc.claim_id IS NOT NULL
                         AND hc.id <> c.id)
            AND ${holdReleaseAtSql('gws')} >= ${now}))`;
```

This is the same as GWP-635's `NOT EXISTS(outside claim) OR EXISTS(inside claim)` with the "free" branch narrowed:
"no claim outside the group and none inside" is "no open claim at all". A holder that has claims both in and outside
the group (capacity > 1) still holds through the first branch, as in GWP-635. A NULL `last_seen_at` makes the
comparison NULL, so the free branch is false (released). The `LEFT JOIN` does the same for an agent without a
workstation row.

Update the doc comment of `groupHoldSql` and the comment over the group clause in `CANDIDATES_SQL` with the D1 wording.
Nothing else in `CANDIDATES_SQL` changes, and none of its callers change:

| Caller | Effect |
|---|---|
| `candidateCards`, `isCandidate` | Same query: a released card is offered to other builders (and to the holder). |
| `Dispatcher.pass` / `overflowPass` | Use `candidateCards` / `isCandidate`; within 10 s of the grace ending the next free allowed builder claims it. |
| `claim()` | `isCandidate` passes for the claimer; GWP-635's `keepsHolder` guard runs `groupHoldSql`, which is now false, so `GroupBuilderAssigned` is emitted and the claimer becomes the holder with a new 24 h window. **No code change in `claim.ts`.** |
| `hasQueuedWork` (cloud tick) | Same query per agent. For the holder the group clause never excludes the card, so its stopped Codespace is woken during the grace (and after, like any queued work). For another builder on a stopped Codespace the card counts only after release. **No code change in `tick.ts`.** |
| Board query (GWP-635 D4) | Selects `FROM ${groupHoldSql(...)}`, so a released card gets no `groupReservation`. |

The rule exists once, in `groupHoldSql`. No TypeScript in the dispatcher, claim, tick or board computes it.

### D3. Board notice: until when the card waits

**Shared type** (`packages/shared/src/api/board.ts`, GWP-635's `GroupReservationSchema`): add one field.

```ts
  /**
   * The latest time the card waits for this holder: set while the holder is free and its workstation is offline (the
   * offline grace ends then, or the reservation if that is sooner); null otherwise (GWP-639).
   */
  waitsUntil: IsoTime.nullable(),
```

**Server** (`apps/server/src/queries/cards.ts`, GWP-635's reservation query in `boardNotices`): take the workstation
from the fragment's own `gws` alias instead of a separate `EXISTS` on `workstations`, and compute the time in SQL with
the same `holdReleaseAtSql`:

```sql
CROSS JOIN LATERAL (
  SELECT ga.id AS agent_id, ga.name, g.until,
         COALESCE(gws.connected AND gws.last_seen_at > $3, false) AS online,
         CASE WHEN NOT COALESCE(gws.connected AND gws.last_seen_at > $3, false)
                   AND NOT EXISTS (SELECT 1 FROM cards hc WHERE hc.claimed_by_agent_id = ga.id
                                    AND hc.claim_id IS NOT NULL AND hc.id <> c.id)
              THEN LEAST(g.until, ${holdReleaseAtSql('gws')}) END AS waits_until
    FROM ${groupHoldSql('$2::timestamptz')}) h
```

(`$3` stays `now - ONLINE_WINDOW_MS`.) Map `waits_until` to `waitsUntil` (ISO or null) where GWP-635 maps the other
fields. A row exists only while the hold is live, so after release the card has no `groupReservation` and no notice.

**Web** (`apps/web/src/components/BoardCardNotices.tsx`, GWP-635's `GroupReservationNotice`): the free-and-offline
text uses `waitsUntil` instead of the reservation's `until`:

| State | Summary |
|---|---|
| `workingOn` set (offline or not) | unchanged: `Reserved for Niklaus, who works on GWP-604 of the same group` |
| free, online | unchanged: `Reserved for Niklaus (free, will be offered next)` |
| free, offline (`waitsUntil` set) | `Reserved for Niklaus, who is offline. Waits until 14:05, then any builder may take it.` |

Format the time as a local clock time (`toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })`); add a
small `formatClockTime(iso)` to `apps/web/src/lib/time.ts` next to `formatDateTime` if no such helper exists when
GWP-635 lands (reuse GWP-635's if it added one). Keep the test id `group-reservation`. Keep the wording style in line
with GWP-613 ("waits on … since …") if it has landed: "Waits until <time>".

### D4. Docs

`docs/ARCHITECTURE.md`, the "Groups" bullet that GWP-635 updates: add one sentence, "A free holder whose workstation has
not been seen for more than 10 minutes (`GROUP_HOLD_OFFLINE_GRACE_MS`, from `workstations.last_seen_at`) no longer
holds the group's cards; a stopped Codespace is woken by the cloud tick during those 10 minutes." `docs/RUNNER.md`
"Cloud workstations": one line saying the same about group cards.

## 5. Files to change

| File | Change |
|---|---|
| `apps/server/src/dispatcher/candidates.ts` | `GROUP_HOLD_OFFLINE_GRACE_MS`, `holdReleaseAtSql` (exported), `groupHoldSql` joins `workstations gws` and narrows the free branch (D2). Comments. |
| `packages/shared/src/api/board.ts` | `GroupReservationSchema.waitsUntil`. |
| `apps/server/src/queries/cards.ts` | Reservation query: `online` and `waits_until` from `gws` (D3). |
| `apps/web/src/components/BoardCardNotices.tsx` (+ `lib/time.ts` if needed) | Offline text with the wait-until time. |
| `docs/ARCHITECTURE.md`, `docs/RUNNER.md` | D4. |
| Tests | Section 7. |

No change in `claim.ts`, `dispatcher.ts` or `cloud/tick.ts`. No migration. About 60 lines of product code and 150
lines of tests. Risk stays small.

## 6. Risks

- **Existing tests with an old or empty `last_seen_at`.** A test that makes an agent the holder on a workstation that
  never sent a hello (`last_seen_at` NULL), or advances `ctx.clock` by more than 10 minutes without a heartbeat, now
  sees the hold released. GWP-635's tests and `code-v6.test.ts` › groups must be re-run; where a test means "online
  holder", set `last_seen_at` to the test's `now` (as `markOnline` does) rather than changing the assertion. Report any
  test that had to be adjusted in the handoff.
- **Server outage longer than 10 minutes.** After a restart every `last_seen_at` is old. The first builder whose runner
  reconnects could take a group card before the holder's runner reconnects (runners reconnect within seconds, and the
  pass needs the claimer online). Accepted: the window is seconds, and the card still goes to an allowed builder.
- **Codespace stopped long before the card is queued** (idle stop): its grace is already over, so the card goes to an
  online builder at once; the tick may still wake the Codespace, which then finds nothing and stops after its idle
  time. This is the card's rule (W1). If the owner wants such Codespaces to keep their groups, that is a separate rule
  (W3) for a follow-up.
- **Slow Codespace start.** A Codespace woken late in the grace (say at minute 9) may lose the card before it connects.
  Accepted by requirement 3 ("after 10 minutes the release applies to it as well").
- **Query cost.** One more `LEFT JOIN` on the workstations primary key per grouped build card in the window. Negligible.
- **Overlap with GWP-611 / GWP-613** (same group): no shared clauses. GWP-613 touches the board DTO and wait texts;
  keep `waitsUntil` inside `groupReservation`.

## 7. Acceptance criteria → design → tests

Extend GWP-635's `apps/server/test/group-reservation.test.ts` (same harness: one project, group `g` with queued build
cards G1/G2, builders A (holder, `card_groups` row) and B, each on **its own workstation** so their online states
differ). Helpers: `seen(ws, msAgo)` sets `workstations.last_seen_at = now - msAgo` and `connected = msAgo <= 45_000`;
`busyIn(agent, card)` sets a claim directly as GWP-635 does. Use a fixed `now = ctx.clock.now()` for
`candidateCards`/`isCandidate` so `hasQueuedWork` (which reads `ctx.clock`) sees the same instant. Reuse GWP-635's
`agree(agent, card)` helper (candidateCards, isCandidate and `hasQueuedWork(B's workstation)` give one answer).

| AC | Design | Test |
|---|---|---|
| 1. Holder free, offline 11 min: another free builder gets the card on the next pass and becomes holder | D2 free branch false | `seen(A, 11 min)`, B online. G2 in `candidateCards(B)`, `isCandidate(B, G2)` true, `agree`. `dispatcher().runPass()` claims G2 for B; `card_groups.builder_agent_id = B`, `until ≈ now + 24 h`. |
| 2. Offline 5 min: still held, nobody else can claim | D2 grace | `seen(A, 5 min)`. G2 not in `candidateCards(B)`, `isCandidate` false, `agree`; `claim(B, G2)` refused; G2 still `queued`, holder A. |
| Boundary (test plan 3) | `>=` in D2 | `seen(A, 10 min)` held; `seen(A, 10 min + 1 s)` released. |
| 3. Holder online (free or building in group): as GWP-635 | online ⇒ within grace | GWP-635's tests unchanged and passing; plus `seen(A, 0)` free: held; `busyIn(A, G1)` online: held. |
| 4. Holder has an open claim in the group while offline: held | D2 first branch | `busyIn(A, G1)`, `seen(A, 11 min)`. G2 not offered to B, `agree`. |
| 5. Stopped wakeable Codespace, offline 5 min: tick wakes it, card not offered to others | W1: `hasQueuedWork` runs as the holder | A's workstation gets a `cloud_workstations` row (`provider='codespaces'`, `state='stopped'`, as in `cloud-workstations.test.ts` › "wakes when a card is queued"), `seen(A, 5 min)`, `connected=false`. `hasQueuedWork(A's ws)` true; `cloudTick` returns A's row in `woke`; G2 not in `candidateCards(B)`. Advance to 11 min: G2 in `candidateCards(B)`. |
| 6. The three agree in every case | single query | `agree` in every row above. |
| 7. Rule only in `groupHoldSql` | D2 | Review check: `GROUP_HOLD_OFFLINE_GRACE_MS` and `last_seen_at` appear in the hold only through `holdReleaseAtSql` inside `groupHoldSql` and the board query's `waits_until`; nothing in `claim.ts`, `dispatcher.ts`, `tick.ts`. |
| 8. Notice shows until when; gone after release | D3 | Server: `getBoard` with `seen(A, 5 min)` gives G2 `groupReservation.waitsUntil = last_seen_at + 10 min` (or `until` if sooner); with `seen(A, 0)` `waitsUntil` null; with `busyIn(A, G1)` and offline `waitsUntil` null; with `seen(A, 11 min)` no `groupReservation`. Web (`apps/web/src/test/board-notices.test.tsx`): the offline text shows the formatted time; the other two texts unchanged. |
| 9. Existing dispatcher, claim and cloud tick tests pass | no other change | Run `group-reservation`, `code-v6`, `dispatcher-order`, `cloud-workstations`, `workability`, the web `board-notices` test, and typecheck of server, web and shared. |

## 8. Assumptions about unlanded dependencies (GWP-635)

1. `groupHoldSql(now)` exists in `candidates.ts`, is exported, returns a `FROM … WHERE` body with aliases `g` and `ga`
   evaluated against the outer `c` and `st`, and has a "free or building in the same group" disjunction that this card
   narrows. If its shape differs, keep the semantics of D1 and put the grace condition on the "free" branch of whatever
   GWP-635 wrote.
2. The candidate query, the claim's `keepsHolder` guard and the board's reservation query all use `groupHoldSql`, and
   the claim emits `GroupBuilderAssigned` (hand-over) when the hold is not live. If the claim's hand-over is written
   differently, AC 1's "becomes the new holder" must be checked against it; no change is expected.
3. `hasQueuedWork` is exported from `cloud/tick.ts` (GWP-635 exports it for its agreement test). If not, export it here.
4. `BoardCard.groupReservation` with `online` and `until`, `GroupReservationNotice` with test id `group-reservation`,
   and its offline text exist. If the field or notice is named differently, add `waitsUntil` to whatever carries the
   reservation reason.
